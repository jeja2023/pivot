const fs = require('fs');
const path = require('path');
const JSZip = require('jszip');

const { query, queryOne } = require('../../db/client');
const { createZip } = require('./exporters');
const { resolveStoredDocumentPath } = require('./paths');
const { canAccessDocumentJob } = require('./review-assignments');

const MAX_OUTPUT_ARCHIVE_BYTES = Math.min(Math.max(Number.parseInt(process.env.DOCUMENT_PROCESSING_MAX_ARCHIVE_BYTES || String(256 * 1024 * 1024), 10) || 256 * 1024 * 1024, 8 * 1024 * 1024), 1024 * 1024 * 1024);

function sanitizeArchiveFileName(value, fallback = 'output') {
    const clean = path.basename(String(value || fallback))
        .replace(/[\\/:*?"<>|\0\r\n\t]/g, '-')
        .replace(/\s+/g, ' ')
        .replace(/-+/g, '-')
        .trim()
        .slice(0, 120);
    return clean || fallback;
}

function uniqueArchiveFileName(value, seen, fallback) {
    const clean = sanitizeArchiveFileName(value, fallback);
    const ext = path.extname(clean);
    const base = path.basename(clean, ext) || fallback;
    let name = clean;
    let index = 2;
    while (seen.has(name.toLowerCase())) name = `${base}-${index++}${ext}`;
    seen.add(name.toLowerCase());
    return name;
}

async function getJobOutputsArchive({ userId, jobId, sourceModule = '' }) {
    const job = await queryOne('SELECT * FROM document_jobs WHERE id = ? AND user_id = ?', [Number.parseInt(jobId, 10), userId]);
    if (!job || (sourceModule && job.source_module !== sourceModule)) return null;
    const outputs = await query('SELECT * FROM document_outputs WHERE job_id = ? AND user_id = ? AND status = ? ORDER BY created_at DESC, id DESC', [job.id, userId, 'ready']);
    if (!outputs.length) return null;
    const seen = new Set();
    let totalBytes = 0;
    const entries = [];
    for (const output of outputs) {
        const filePath = resolveStoredDocumentPath(output.file_path);
        if (!filePath) {
            const error = new Error(`输出文件“${output.file_name || output.id}”路径无效，无法生成完整归档。`);
            error.status = 409;
            error.code = 'OUTPUT_INCOMPLETE';
            throw error;
        }
        let stat;
        try { stat = await fs.promises.stat(filePath); } catch (_) {
            const error = new Error(`输出文件“${output.file_name || output.id}”不存在或已被清理，无法生成完整归档。`);
            error.status = 409;
            error.code = 'OUTPUT_INCOMPLETE';
            throw error;
        }
        totalBytes += stat.size;
        if (totalBytes > MAX_OUTPUT_ARCHIVE_BYTES) {
            const error = new Error(`输出归档超过 ${Math.round(MAX_OUTPUT_ARCHIVE_BYTES / 1024 / 1024)}MB 限制，请分批下载。`);
            error.status = 413;
            error.code = 'DOCUMENT_OUTPUT_ARCHIVE_TOO_LARGE';
            throw error;
        }
        entries.push({
            name: uniqueArchiveFileName(output.file_name || `output-${output.id}`, seen, `output-${output.id}`),
            data: await fs.promises.readFile(filePath)
        });
    }
    if (!entries.length || entries.length !== outputs.length) {
        const error = new Error('输出归档不完整，请先重新处理缺失的文件。');
        error.status = 409;
        error.code = 'OUTPUT_INCOMPLETE';
        throw error;
    }
    const file = await queryOne('SELECT original_name FROM document_files WHERE id = ? AND user_id = ?', [job.file_id, userId]);
    const originalName = String(file?.original_name || `pdf-job-${job.id}`);
    const base = sanitizeArchiveFileName(path.basename(originalName, path.extname(originalName)), `pdf-job-${job.id}`);
    return { buffer: createZip(entries), fileName: `${base}-全部输出.zip`, mimeType: 'application/zip', count: entries.length };
}

async function getJobOutputsArchiveStream({ userId, jobId, sourceModule = '' }) {
    const job = await queryOne('SELECT * FROM document_jobs WHERE id = ? AND user_id = ?', [Number.parseInt(jobId, 10), userId]);
    if (!job || (sourceModule && job.source_module !== sourceModule)) return null;
    const outputs = await query('SELECT * FROM document_outputs WHERE job_id = ? AND user_id = ? AND status = ? ORDER BY created_at DESC, id DESC', [job.id, userId, 'ready']);
    if (!outputs.length) return null;
    const seen = new Set();
    let totalBytes = 0;
    const zip = new JSZip();
    for (const output of outputs) {
        const filePath = resolveStoredDocumentPath(output.file_path);
        if (!filePath) {
            const error = new Error(`输出文件“${output.file_name || output.id}”路径无效，无法生成完整归档。`);
            error.status = 409;
            error.code = 'OUTPUT_INCOMPLETE';
            throw error;
        }
        let stat;
        try { stat = await fs.promises.stat(filePath); } catch (_) {
            const error = new Error(`输出文件“${output.file_name || output.id}”不存在或已被清理，无法生成完整归档。`);
            error.status = 409;
            error.code = 'OUTPUT_INCOMPLETE';
            throw error;
        }
        totalBytes += stat.size;
        if (totalBytes > MAX_OUTPUT_ARCHIVE_BYTES) {
            const error = new Error(`输出归档超过 ${Math.round(MAX_OUTPUT_ARCHIVE_BYTES / 1024 / 1024)}MB 限制，请分批下载。`);
            error.status = 413;
            error.code = 'DOCUMENT_OUTPUT_ARCHIVE_TOO_LARGE';
            throw error;
        }
        zip.file(uniqueArchiveFileName(output.file_name || `output-${output.id}`, seen, `output-${output.id}`), fs.createReadStream(filePath));
    }
    const file = await queryOne('SELECT original_name FROM document_files WHERE id = ? AND user_id = ?', [job.file_id, userId]);
    const originalName = String(file?.original_name || `pdf-job-${job.id}`);
    const base = sanitizeArchiveFileName(path.basename(originalName, path.extname(originalName)), `pdf-job-${job.id}`);
    return {
        stream: zip.generateNodeStream({ type: 'nodebuffer', streamFiles: true, compression: 'DEFLATE', compressionOptions: { level: 6 } }),
        fileName: `${base}-全部输出.zip`,
        mimeType: 'application/zip',
        count: outputs.length,
        totalBytes
    };
}

async function getOutputDownload({ userId, outputId, sourceModule = '' }) {
    const output = await queryOne(`
        SELECT o.*
        FROM document_outputs o
        JOIN document_jobs j ON j.id = o.job_id AND j.user_id = o.user_id
        WHERE o.id = ? AND o.status = ? AND (o.expires_at IS NULL OR o.expires_at > NOW()) ${sourceModule ? 'AND j.source_module = ?' : ''}
    `, sourceModule
        ? [Number.parseInt(outputId, 10), 'ready', sourceModule]
        : [Number.parseInt(outputId, 10), 'ready']);
    if (!output || !await canAccessDocumentJob({ userId, jobId: output.job_id, sourceModule })) return null;
    const filePath = resolveStoredDocumentPath(output.file_path);
    if (!filePath || !await fs.promises.access(filePath, fs.constants.R_OK).then(() => true).catch(() => false)) return null;
    return { filePath, fileName: output.file_name || `document-output-${output.id}`, mimeType: output.mime_type || 'application/octet-stream' };
}

async function getPageImage({ userId, pageId, sourceModule = '' }) {
    const page = await queryOne(`
        SELECT p.*
        FROM document_pages p
        JOIN document_jobs j ON j.id = p.job_id AND j.user_id = p.user_id
        WHERE p.id = ? ${sourceModule ? 'AND j.source_module = ?' : ''}
    `, sourceModule
        ? [Number.parseInt(pageId, 10), sourceModule]
        : [Number.parseInt(pageId, 10)]);
    if (!page?.image_path || !await canAccessDocumentJob({ userId, jobId: page.job_id, sourceModule })) return null;
    const filePath = resolveStoredDocumentPath(page.image_path);
    if (!filePath || !await fs.promises.access(filePath, fs.constants.R_OK).then(() => true).catch(() => false)) return null;
    return { filePath, page };
}

module.exports = { getJobOutputsArchive, getJobOutputsArchiveStream, getOutputDownload, getPageImage };
