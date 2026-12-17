const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const XLSX = require('@e965/xlsx');

const { queryOne } = require('../../../db/client');
const { getBeijingTimestamp } = require('../../../time');
const { getAppSettingValue } = require('../../app-settings');
const { OCR_MODES, OUTPUT_TYPES } = require('../constants');
const { buildManagedPath, outputsRoot, resolveStoredDocumentPath, toProjectRelativePath } = require('../paths');

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function safeParseJson(value, fallback = null) {
    try {
        return value ? JSON.parse(value) : fallback;
    } catch (_err) {
        return fallback;
    }
}

function baseName(value) {
    const raw = path.basename(String(value || 'ocr-result'), path.extname(String(value || ''))).trim() || 'ocr-result';
    return raw.replace(/[\\/:*?"<>|\0\r\n\t]/g, ' ').replace(/\s+/g, ' ').slice(0, 80) || 'ocr-result';
}

function outputTypeMeta(type) {
    if (type === OUTPUT_TYPES.MARKDOWN) return { extension: '.md', mimeType: 'text/markdown; charset=utf-8' };
    if (type === OUTPUT_TYPES.JSON) return { extension: '.json', mimeType: 'application/json; charset=utf-8' };
    if (type === OUTPUT_TYPES.HTML) return { extension: '.html', mimeType: 'text/html; charset=utf-8' };
    if (type === OUTPUT_TYPES.DOCX) return { extension: '.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
    if (type === OUTPUT_TYPES.XLSX) return { extension: '.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
    if (type === OUTPUT_TYPES.SEARCHABLE_PDF) return { extension: '.pdf', mimeType: 'application/pdf' };
    return { extension: '.txt', mimeType: 'text/plain; charset=utf-8' };
}

function serializeOutput(row) {
    if (!row) return null;
    return {
        id: row.id,
        jobId: row.job_id,
        fileId: row.file_id,
        outputType: row.output_type,
        fileName: row.file_name,
        mimeType: row.mime_type,
        fileSize: Number(row.file_size || 0),
        status: row.status === 'staged' ? 'ready' : row.status,
        pageCount: Number(row.page_count || 0),
        sha256: row.sha256 || '',
        quality: safeParseJson(row.quality_json, {}),
        versionKey: row.version_key || '',
        expiresAt: row.expires_at || '',
        createdAt: row.created_at
    };
}

async function sha256Output(filePath) {
    const digest = require('crypto').createHash('sha256');
    const stream = fs.createReadStream(filePath);
    for await (const chunk of stream) digest.update(chunk);
    return digest.digest('hex');
}

async function registerOutput({ userId, fileId, jobId, outputType, filePath, fileName, mimeType, status = 'ready', pageCount = 0, quality = {}, expiresAt = null, versionKey = '' }) {
    const stat = await fs.promises.stat(filePath);
    if (!stat.size) throw new Error('生成文件为空，请检查源文件后重试。');
    const sha256 = stat.size ? await sha256Output(filePath) : '';
    const configuredRetention = Number.parseInt(getAppSettingValue('document_processing_output_retention_days'), 10);
    const retentionDays = Math.min(Math.max(configuredRetention || Number.parseInt(process.env.DOCUMENT_PROCESSING_OUTPUT_RETENTION_DAYS || '30', 10) || 30, 1), 365);
    const expiry = expiresAt || new Date(Date.now() + retentionDays * 24 * 60 * 60 * 1000).toISOString();
    return await queryOne(`
        INSERT INTO document_outputs (
            user_id, file_id, job_id, output_type, file_path, file_name, mime_type, file_size, status, page_count, sha256, quality_json, version_key, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN EXISTS (
            SELECT 1 FROM document_jobs WHERE id = ? AND source_module = 'pdf_tools'
        ) THEN 'staged' ELSE ? END, ?, ?, ?, ?, ?, ?)
        RETURNING *
    `, [
        userId,
        fileId,
        jobId,
        outputType,
        toProjectRelativePath(filePath),
        fileName,
        mimeType,
        stat.size,
        jobId,
        status,
        Number(pageCount || 0),
        sha256,
        JSON.stringify(quality && typeof quality === 'object' ? quality : {}),
        String(versionKey || `${jobId}-${crypto.randomUUID()}`).slice(0, 120),
        expiry,
        getBeijingTimestamp()
    ]);
}

async function writeOutputFile({ userId, fileId, jobId, originalName, outputType, content, pageCount = 0, quality = {}, versionKey = '' }) {
    const meta = outputTypeMeta(outputType);
    const diskName = String(jobId) + '-gc1-' + String(outputType) + '-' + crypto.randomUUID() + meta.extension;
    const targetPath = await buildManagedPath(outputsRoot, userId, diskName);
    if (Buffer.isBuffer(content)) await fs.promises.writeFile(targetPath, content);
    else await fs.promises.writeFile(targetPath, String(content || ''), 'utf8');
    const fileName = baseName(originalName) + '-' + outputType + meta.extension;
    return await registerOutput({
        userId,
        fileId,
        jobId,
        outputType,
        filePath: targetPath,
        fileName,
        mimeType: meta.mimeType,
        pageCount,
        quality,
        versionKey
    });
}

function pageBody(page) {
    const body = String(page.text || '').trim();
    if (body) return body;
    return (page.processing_state || page.processingState) === 'failed' ? '本页识别失败。' : '本页无可用文字。';
}

function pagesToText(pages = []) {
    return pages
        .map(page => String(page.text || '').trim())
        .filter(Boolean)
        .join('\n\n')
        .trim();
}

function literalMarkdown(value) {
    return String(value ?? '').replace(/([\\`*_{}\[\]()#+.!|~$=-])/g, '\\$1')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildMarkdown({ file, text, job = {}, pages = [] }) {
    const title = baseName(file?.original_name || file?.originalName || 'ocr-result');
    const config = safeParseJson(job.config_json, job.config || {});
    if (config.ocrMode === OCR_MODES.VL) {
        const sections = pages.map((page, index) => {
            const result = safeParseJson(page.result_json, page.result || {});
            const pageNumber = Number(page.page_number || page.pageNumber || index + 1);
            const state = page.processing_state || page.processingState || page.ocr_status || page.ocrStatus;
            const revised = (page.alignment_status || page.alignmentStatus) === 'unaligned';
            let body = result.markdown;
            if (state === 'failed') body = '本页解析失败。';
            else if (revised) body = `> 本页已修订，以下为修订后的文本。\n\n${literalMarkdown(page.text || '')}`;
            else if (!body) body = literalMarkdown(page.text || '') || '本页没有可导出的内容。';
            return `## 第 ${pageNumber} 页\n\n${body}`;
        });
        const omitted = safeParseJson(job.omitted_pages_json, job.omittedPages || []);
        const note = Array.isArray(omitted) && omitted.length ? `\n\n> 未解析页：${omitted.map(Number).filter(Number.isSafeInteger).join('、')}` : '';
        return `# ${literalMarkdown(title)}${note}\n\n${sections.join('\n\n')}\n`;
    }
    return ['# ' + title, '', String(text || '').trim()].join('\n').trim() + '\n';
}

function safeSpreadsheetValue(value) {
    const text = String(value ?? '');
    return /^[=+\-@]/.test(text) ? `'${text}` : text;
}

function tableToRows(table = {}) {
    const rowCount = Number(table.rowCount || 0);
    const columnCount = Number(table.columnCount || 0);
    if (!Number.isSafeInteger(rowCount) || !Number.isSafeInteger(columnCount) || rowCount > 10000 || columnCount > 200) {
        throw new Error('表格超过 10000 行或 200 列，请拆分后重新导出。');
    }
    if (!rowCount || !columnCount) return [];
    const rows = Array.from({ length: rowCount }, () => Array(columnCount).fill(''));
    (Array.isArray(table.cells) ? table.cells : []).forEach(cell => {
        const row = Number.parseInt(cell?.rowIndex, 10);
        const column = Number.parseInt(cell?.columnIndex, 10);
        if (!Number.isSafeInteger(row) || !Number.isSafeInteger(column) || !rows[row] || column >= columnCount) return;
        rows[row][column] = safeSpreadsheetValue(cell.text || '');
    });
    return rows;
}

function buildXlsx({ pages = [] }) {
    const workbook = XLSX.utils.book_new();
    const usedNames = new Set();
    let sheetIndex = 0;
    const plain = [];
    pages.forEach((page, pageIndex) => {
        const result = safeParseJson(page?.result_json, page?.result || {});
        const revised = (page.alignment_status || page.alignmentStatus) === 'unaligned';
        const tables = !revised && Array.isArray(result?.tables) ? result.tables : [];
        if (!tables.length) {
            const pageNumber = Number(page.page_number || page.pageNumber || pageIndex + 1);
            const chunks = pageBody(page).match(/[\s\S]{1,16000}/gu) || [];
            for (const body of chunks) plain.push([pageNumber, safeSpreadsheetValue(body), revised ? '已修订或未对齐，按正文导出' : '']);
        }
        tables.forEach((table, tableIndex) => {
            if (sheetIndex >= 50) throw new Error('表格超过 50 个，请分批导出。');
            const rows = tableToRows(table);
            if (!rows.length) throw new Error('表格缺少行列信息，请核对后导出。');
            let name = `第${Number(page.page_number || page.pageNumber || pageIndex + 1)}页表${tableIndex + 1}`.slice(0, 31);
            let suffix = 2;
            while (usedNames.has(name)) name = `${name.slice(0, 28)}-${suffix++}`;
            usedNames.add(name);
            const sheet = XLSX.utils.aoa_to_sheet(rows);
            sheet['!merges'] = (table.cells || []).filter(cell => cell.rowSpan > 1 || cell.columnSpan > 1).map(cell => ({
                s: { r: cell.rowIndex, c: cell.columnIndex },
                e: { r: cell.rowIndex + (cell.rowSpan || 1) - 1, c: cell.columnIndex + (cell.columnSpan || 1) - 1 }
            }));
            XLSX.utils.book_append_sheet(workbook, sheet, name);
            sheetIndex += 1;
        });
    });
    if (plain.length || !sheetIndex) {
        const rows = [['页码', '识别文本', '说明'], ...plain];
        XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), '识别文本');
    }
    return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

function parseBlockBbox(block) {
    return safeParseJson(block?.bbox_json, block?.bbox || []) || [];
}

function buildJson({ file, job, pages = [], blocks = [] }) {
    const payload = {
        file: {
            id: file.id,
            originalName: file.original_name || file.originalName || '',
            fileType: file.file_type || file.fileType || '',
            pageCount: Number(file.page_count || file.pageCount || pages.length || 0)
        },
        job: {
            id: job.id,
            jobType: job.job_type || job.jobType || '',
            status: job.status || '',
            omittedPages: safeParseJson(job.omitted_pages_json, job.omittedPages || []),
            failedPages: pages.filter(p => p.processing_state === 'failed').map(p => p.page_number),
            contentRevision: Math.max(Number(job.content_revision || job.contentRevision || 1), 1)
        },
        pages: pages.map(page => ({
            id: page.id,
            pageNumber: Number(page.page_number || page.pageNumber || 1),
            width: Number(page.width || 0),
            height: Number(page.height || 0),
            text: page.text || '',
            rawText: page.raw_text || page.rawText || page.text || '',
            confidence: page.confidence ?? null,
            ocrStatus: page.ocr_status || page.ocrStatus || '',
            alignmentStatus: page.alignment_status || page.alignmentStatus || 'aligned',
            contentRevision: Math.max(Number(page.content_revision || page.contentRevision || 1), 1)
        })),
        blocks: blocks.map(block => ({
            id: block.id,
            pageId: block.page_id || block.pageId,
            pageNumber: Number(block.page_number || block.pageNumber || 1),
            sortOrder: Number(block.sort_order || block.sortOrder || 0),
            text: (block.alignment_status || block.alignmentStatus) === 'unaligned' ? '' : block.effective_text || block.effectiveText || block.text || '',
            rawText: block.raw_text || block.rawText || block.text || '',
            bbox: parseBlockBbox(block),
            confidence: block.confidence ?? null,
            confidenceSource: block.confidence_source || block.confidenceSource || 'engine',
            alignmentStatus: block.alignment_status || block.alignmentStatus || 'aligned',
            language: block.language || '',
            engine: block.engine || ''
        }))
    };
    return JSON.stringify(payload, null, 2);
}

function imageMimeType(filePath) {
    const ext = path.extname(filePath || '').toLowerCase();
    if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
    if (ext === '.webp') return 'image/webp';
    if (ext === '.gif') return 'image/gif';
    if (ext === '.bmp') return 'image/bmp';
    return 'image/png';
}

async function imageDataUri(page) {
    const imagePath = resolveStoredDocumentPath(page?.image_path || page?.imagePath || '');
    if (!imagePath) return '';
    try {
        return 'data:' + imageMimeType(imagePath) + ';base64,' + (await fs.promises.readFile(imagePath)).toString('base64');
    } catch (_err) {
        return '';
    }
}

function bboxToRect(bbox) {
    if (!Array.isArray(bbox) || !bbox.length) return null;
    if (Array.isArray(bbox[0])) {
        const points = bbox
            .map(point => Array.isArray(point) ? point : [])
            .filter(point => Number.isFinite(Number(point[0])) && Number.isFinite(Number(point[1])));
        if (!points.length) return null;
        const xs = points.map(point => Number(point[0]));
        const ys = points.map(point => Number(point[1]));
        const minX = Math.min(...xs);
        const maxX = Math.max(...xs);
        const minY = Math.min(...ys);
        const maxY = Math.max(...ys);
        return { x: minX, y: minY, width: Math.max(maxX - minX, 1), height: Math.max(maxY - minY, 1) };
    }
    if (bbox.length >= 4) {
        const x = Number(bbox[0]);
        const y = Number(bbox[1]);
        const third = Number(bbox[2]);
        const fourth = Number(bbox[3]);
        if (![x, y, third, fourth].every(Number.isFinite)) return null;
        const width = third > x ? third - x : third;
        const height = fourth > y ? fourth - y : fourth;
        return { x, y, width: Math.max(width, 1), height: Math.max(height, 1) };
    }
    return null;
}

function pct(value, total) {
    const n = Number(value || 0);
    const d = Math.max(Number(total || 0), 1);
    return Math.min(Math.max((n / d) * 100, 0), 100).toFixed(4) + '%';
}

function groupBlocksByPage(blocks = []) {
    const map = new Map();
    blocks.filter(block => (block.alignment_status || block.alignmentStatus || 'aligned') === 'aligned').forEach(block => {
        const pageId = Number(block.page_id || block.pageId || 0);
        const list = map.get(pageId) || [];
        list.push(block);
        map.set(pageId, list);
    });
    return map;
}

function renderOverlayBlocks({ page, blocks }) {
    const width = Number(page.width || 0) || 1;
    const height = Number(page.height || 0) || 1;
    if ((page.alignment_status || page.alignmentStatus) === 'unaligned') return '';
    return blocks.map(block => {
        const rect = bboxToRect(parseBlockBbox(block));
        if (!rect) return '';
        const confidence = block.confidence === null || block.confidence === undefined ? null : Number(block.confidence);
        const classes = confidence === null ? 'ocr-box is-unknown' : (confidence < 0.75 ? 'ocr-box is-low' : 'ocr-box');
        const style = [
            'left:' + pct(rect.x, width),
            'top:' + pct(rect.y, height),
            'width:' + pct(rect.width, width),
            'height:' + pct(rect.height, height)
        ].join(';');
        const label = confidence === null ? '置信度未知' : Math.round(confidence * 100) + '%';
        return '<span class="' + classes + '" style="' + style + '" title="' + escapeHtml(label + ' ' + String(block.effective_text || block.effectiveText || block.text || '').slice(0, 80)) + '"></span>';
    }).join('');
}

async function renderHtmlPage({ page, blocks }) {
    const pageNumber = Number(page.page_number || page.pageNumber || 1);
    const width = Math.max(Number(page.width || 0), 1);
    const height = Math.max(Number(page.height || 0), 1);
    const src = await imageDataUri(page);
    const visual = src
        ? [
            '<div class="page-visual" style="max-width:' + width + 'px;aspect-ratio:' + width + '/' + height + '">',
            '<img alt="page ' + pageNumber + '" src="' + src + '">',
            '<div class="ocr-layer">' + renderOverlayBlocks({ page, blocks }) + '</div>',
            '</div>'
        ].join('')
        : '<div class="page-placeholder">\u6682\u65e0\u9875\u9762\u56fe\u50cf</div>';
    return [
        '<section class="page-section">',
        '<h2>第 ' + pageNumber + ' 页</h2>',
        visual,
        '<pre>' + escapeHtml(pageBody(page)) + '</pre>',
        '</section>'
    ].join('\n');
}

async function buildHtml({ file, pages = [], blocks = [], text }) {
    const title = baseName(file?.original_name || file?.originalName || 'ocr-result');
    const blocksByPage = groupBlocksByPage(blocks);
    const body = pages.length
        ? (await Promise.all(pages.map(page => renderHtmlPage({ page, blocks: blocksByPage.get(Number(page.id)) || [] })))).join('\n')
        : '<pre>' + escapeHtml(text || '') + '</pre>';
    return [
        '<!DOCTYPE html>',
        '<html lang="zh-CN">',
        '<head>',
        '<meta charset="UTF-8">',
        '<title>' + escapeHtml(title) + '</title>',
        '<style>',
        'body{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;line-height:1.7;margin:32px;color:#111827;background:#f8fafc;}',
        'h1,h2{line-height:1.35;margin:0 0 16px;}',
        '.page-section{margin:0 0 28px;padding:20px;border:1px solid #e5e7eb;border-radius:8px;background:#fff;}',
        '.page-visual{position:relative;width:100%;margin:0 0 16px;background:#e5e7eb;border-radius:6px;overflow:hidden;}',
        '.page-visual img{display:block;width:100%;height:100%;object-fit:contain;}',
        '.ocr-layer{position:absolute;inset:0;pointer-events:none;}',
        '.ocr-box{position:absolute;border:1.5px solid rgba(37,99,235,.85);background:rgba(37,99,235,.09);box-sizing:border-box;}',
        '.ocr-box.is-low{border-color:rgba(217,119,6,.95);background:rgba(245,158,11,.18);}',
        '.page-placeholder{display:grid;place-items:center;min-height:160px;border:1px dashed #cbd5e1;border-radius:6px;color:#64748b;}',
        'pre{white-space:pre-wrap;word-break:break-word;background:#f8fafc;border:1px solid #e5e7eb;border-radius:8px;padding:16px;margin:0;}',
        '</style>',
        '</head>',
        '<body>',
        '<h1>' + escapeHtml(title) + '</h1>',
        body,
        '</body>',
        '</html>',
        ''
    ].join('\n');
}

function createCrcTable() {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
        let c = i;
        for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        table[i] = c >>> 0;
    }
    return table;
}

const CRC_TABLE = createCrcTable();

function crc32(buffer) {
    let crc = 0xffffffff;
    for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
    const year = Math.max(date.getFullYear(), 1980);
    const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
    const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
    return { dosDate, dosTime };
}

function createZip(entries) {
    const localParts = [];
    const centralParts = [];
    const { dosDate, dosTime } = dosDateTime();
    let offset = 0;
    entries.forEach(entry => {
        const name = Buffer.from(entry.name, 'utf8');
        const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data || ''), 'utf8');
        const crc = crc32(data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x0800, 6);
        local.writeUInt16LE(0, 8);
        local.writeUInt16LE(dosTime, 10);
        local.writeUInt16LE(dosDate, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(name.length, 26);
        local.writeUInt16LE(0, 28);
        localParts.push(local, name, data);

        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0x0800, 8);
        central.writeUInt16LE(0, 10);
        central.writeUInt16LE(dosTime, 12);
        central.writeUInt16LE(dosDate, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(data.length, 20);
        central.writeUInt32LE(data.length, 24);
        central.writeUInt16LE(name.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE(0, 38);
        central.writeUInt32LE(offset, 42);
        centralParts.push(central, name);
        offset += local.length + name.length + data.length;
    });
    const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(offset, 16);
    end.writeUInt16LE(0, 20);
    return Buffer.concat([...localParts, ...centralParts, end]);
}

/**
 * OCR / 文本抽取结果导出 DOCX。
 *
 * 落地方案 v1.2 §7.2 与阶段 2.4：原实现是手写最小 OOXML（无样式表、无表格、
 * 无页眉页脚，且页码行字面写着损坏的 ASCII 问号占位），现已整体迁移为
 * 「OCR pages → Document IR → 统一渲染器」，使 DOCX 出口在全项目唯一。
 * 页码文案同时修复为「第 N 页」。
 */
async function buildDocx({ file, pages = [], text = '' }) {
    const { renderDocumentIr } = require('../../document-rendering');
    const title = baseName(file?.original_name || file?.originalName || 'ocr-result');
    const sourcePages = pages.length ? pages : [{ page_number: 1, text }];
    const blocks = [{ type: 'heading', level: 1, text: title }];
    sourcePages.forEach((page, index) => {
        if (index > 0) blocks.push({ type: 'page_break' });
        const pageNumber = Number(page.page_number || page.pageNumber || index + 1);
        blocks.push({ type: 'heading', level: 2, text: `第 ${pageNumber} 页` });
        pageBody(page)
            .split(/\r?\n/)
            .forEach(paragraph => blocks.push({ type: 'paragraph', runs: [{ text: paragraph }] }));
    });
    const rendered = await renderDocumentIr({
        ir_version: '1',
        doc_type: 'report',
        meta: { title, issuer: 'Pivot 文字识别' },
        blocks,
        footer: { page_number: true, format: '第 {page} 页' }
    }, 'docx');
    return rendered.buffer;
}

async function createTextOutputs({ userId, file, job, text = '', pages = [], blocks = [], formats = [OUTPUT_TYPES.TEXT, OUTPUT_TYPES.MARKDOWN, OUTPUT_TYPES.JSON] }) {
    const omitted = safeParseJson(job.omitted_pages_json, job.omittedPages || []);
    const failures = pages.filter(page => page.processing_state === 'failed').map(page => page.page_number);
    const incomplete = omitted.length || failures.length || pages.some(p => !String(p.text || '').trim());
    const finalText = incomplete ? [
        omitted.length ? '未选页：' + omitted.join('、') : '',
        ...pages.map(p => '[第 ' + (p.page_number || p.pageNumber) + ' 页]\n' + pageBody(p))
    ].filter(Boolean).join('\n\n') : String(text || pagesToText(pages) || '').trim();
    const contentRevision = Math.max(Number(job?.content_revision || job?.contentRevision || 1), 1);
    const outputMeta = {
        pageCount: pages.length,
        quality: { contentRevision, omittedPages: omitted, failedPages: failures, alignment: pages.some(page => (page.alignment_status || page.alignmentStatus) === 'unaligned') ? 'partial' : 'aligned' },
        versionKey: job.exportKey || `ocr-r${contentRevision}`
    };
    const outputs = [];
    for (const format of formats) {
        if (format === OUTPUT_TYPES.MARKDOWN) {
            outputs.push(await writeOutputFile({ userId, fileId: file.id, jobId: job.id, originalName: file.original_name, outputType: format, content: buildMarkdown({ file, text: finalText, job, pages }), ...outputMeta }));
        } else if (format === OUTPUT_TYPES.JSON) {
            outputs.push(await writeOutputFile({ userId, fileId: file.id, jobId: job.id, originalName: file.original_name, outputType: format, content: buildJson({ file, job, pages, blocks }), ...outputMeta }));
        } else if (format === OUTPUT_TYPES.HTML) {
            outputs.push(await writeOutputFile({ userId, fileId: file.id, jobId: job.id, originalName: file.original_name, outputType: format, content: await buildHtml({ file, pages, blocks, text: finalText }), ...outputMeta }));
        } else if (format === OUTPUT_TYPES.DOCX) {
            outputs.push(await writeOutputFile({ userId, fileId: file.id, jobId: job.id, originalName: file.original_name, outputType: format, content: await buildDocx({ file, pages, text: finalText }), ...outputMeta }));
        } else if (format === OUTPUT_TYPES.XLSX) {
            outputs.push(await writeOutputFile({ userId, fileId: file.id, jobId: job.id, originalName: file.original_name, outputType: format, content: buildXlsx({ pages }), ...outputMeta }));
        } else {
            outputs.push(await writeOutputFile({ userId, fileId: file.id, jobId: job.id, originalName: file.original_name, outputType: OUTPUT_TYPES.TEXT, content: finalText + '\n', ...outputMeta }));
        }
    }
    return outputs.map(serializeOutput);
}

module.exports = {
    buildDocx,
    buildHtml,
    buildJson,
    buildMarkdown,
    createTextOutputs,
    createZip,
    escapeHtml,
    outputTypeMeta,
    pagesToText,
    registerOutput,
    serializeOutput,
    writeOutputFile
};
