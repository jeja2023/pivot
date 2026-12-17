const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { withDocumentJobLock } = require('../../repositories/document-job-lock');
const { runWithScopedSession } = require('../../db/scoped-session');
const { readRegulationSource } = require('../regulations/extraction');
const { query, queryOne, execute } = require('../../db/client');
const { getBeijingTimestamp } = require('../../time');
const knowledge = require('../rag-documents');
const { createRegulationDocumentFromUpload } = require('../regulations');
const { buildManagedPath, resolveStoredDocumentPath, tempRoot } = require('./paths');

function sanitizeShareFileName(value) {
    const base = path.basename(String(value || 'ocr-result'), path.extname(String(value || ''))).trim() || 'ocr-result';
    return base.replace(/[\\/:*?"<>|\0\r\n\t]/g, ' ').replace(/\s+/g, ' ').slice(0, 80) || 'ocr-result';
}

function buildJobShareText(detail) {
    const pages = Array.isArray(detail?.pages) ? detail.pages : [];
    return pages.map((page, index) => {
        const text = String(page.text || '').trim();
        if (!text) return '';
        const pageNumber = Number(page.pageNumber || page.page_number || index + 1);
        const confidence = page.confidence === null || page.confidence === undefined ? '-' : `${Math.round(Number(page.confidence || 0) * 100)}%`;
        return [`[第 ${pageNumber} 页 | 置信度 ${confidence}]`, text].join('\n');
    }).filter(Boolean).join('\n\n').trim();
}

function buildOcrSource(detail) {
    return {
        jobId: detail?.job?.id || null,
        contentRevision: Number(detail?.job?.contentRevision || 1),
        fileId: detail?.file?.id || null,
        missingPages: detail.missingPages || [],
        omittedPages: detail.job?.omittedPages || [],
        pages: (detail?.pages || []).map(page => ({
            pageId: page.id,
            pageNumber: Number(page.pageNumber || 0),
            alignmentStatus: page.alignmentStatus || 'aligned'
        }))
    };
}

function stableJson(value) {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value ?? null);
}

function parseJson(value, fallback = {}) {
    try { return value ? JSON.parse(value) : fallback; } catch (_error) { return fallback; }
}

async function cleanupTempUpload(upload) {
    if (!upload?.path) return;
    await fs.promises.rm(upload.path, { force: true, maxRetries: 3, retryDelay: 60 }).catch(() => {});
}

async function createTempTextUpload({ userId, originalName, text }) {
    const diskName = `${Date.now()}-${crypto.randomUUID()}.txt`;
    const targetPath = await buildManagedPath(tempRoot, userId, diskName);
    await fs.promises.writeFile(targetPath, String(text || ''), 'utf8');
    const stat = await fs.promises.stat(targetPath);
    return { path: targetPath, originalname: `${sanitizeShareFileName(originalName)}-ocr.txt`, mimetype: 'text/plain', size: stat.size };
}

async function createTempOutputUpload({ userId, output }) {
    const sourcePath = resolveStoredDocumentPath(output?.file_path);
    if (!sourcePath || !await fs.promises.access(sourcePath, fs.constants.R_OK).then(() => true).catch(() => false)) {
        const error = new Error('待分发的输出文件不存在或已过期。');
        error.status = 404;
        throw error;
    }
    const extension = path.extname(output.file_name || output.file_path || '') || '.bin';
    const targetPath = await buildManagedPath(tempRoot, userId, `${Date.now()}-${crypto.randomUUID()}${extension}`);
    await fs.promises.copyFile(sourcePath, targetPath);
    const stat = await fs.promises.stat(targetPath);
    return { path: targetPath, originalname: output.file_name || `PDF处理结果${extension}`, mimetype: output.mime_type || 'application/octet-stream', size: stat.size };
}

async function getJobOutputForDispatch({ userId, jobId, outputId = null, sourceModule = '' }) {
    const filters = ['o.user_id = ?', 'o.job_id = ?', "o.status = 'ready'"];
    const params = [userId, Number.parseInt(jobId, 10)];
    if (sourceModule) {
        filters.push('j.source_module = ?');
        params.push(sourceModule);
    }
    if (outputId) {
        filters.push('o.id = ?');
        params.push(Number.parseInt(outputId, 10));
    }
    const outputs = await query(`
        SELECT o.*
        FROM document_outputs o
        JOIN document_jobs j ON j.id = o.job_id AND j.user_id = o.user_id
        WHERE ${filters.join(' AND ')}
        ORDER BY o.created_at DESC, o.id DESC
        LIMIT 2
    `, params);
    if (!outputs.length) return null;
    if (!outputId && outputs.length > 1) {
        const error = new Error('该任务有多个输出文件，请先选择要分发的文件。');
        error.status = 400;
        error.code = 'OUTPUT_SELECTION_REQUIRED';
        throw error;
    }
    return outputs[0];
}

async function recordArtifactReference({ userId, outputId, target, referenceId }) {
    if (!outputId || !referenceId) return;
    await execute(`
        INSERT INTO document_artifact_refs (user_id, output_id, ref_type, ref_id, created_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (output_id, ref_type, ref_id) DO NOTHING
    `, [userId, outputId, String(target || '').slice(0, 40), String(referenceId).slice(0, 120), getBeijingTimestamp()]);
}

function createDocumentDistributionService({ getJobDetail, createKnowledgeDocumentFromUpload = knowledge.createKnowledgeDocumentFromUpload,
    scheduleKnowledgeDocumentIndexing = knowledge.scheduleKnowledgeDocumentIndexing }) {
    async function sendTextToTarget({ user, detail, target, options = {}, recordDelivery }) {
        const userId = user?.id;
        const text = [detail.missingPages?.length ? '本次缺失页：' + detail.missingPages.join('、') : '',
            detail.job.omittedPages?.length ? '原件未选页：' + detail.job.omittedPages.join('、') : '',
            buildJobShareText(detail)].filter(Boolean).join('\n\n');
        if (!text) {
            const error = new Error('暂无可分发的 OCR 文本。');
            error.status = 400;
            throw error;
        }
        const normalizedTarget = String(target || '').trim().toLowerCase().replace(/_/g, '-');
        const originalName = detail.file?.originalName || `ocr-job-${detail.job.id}`;
        const upload = await createTempTextUpload({ userId, originalName, text });
        if (normalizedTarget === 'knowledge' || normalizedTarget === 'knowledge-base' || normalizedTarget === 'rag') {
            let created;
            try {
                const tags = Array.isArray(options.tags) ? options.tags : String(options.tags || 'ocr').split(/[;,\s]+/);
                created = await createKnowledgeDocumentFromUpload({ userId, file: upload, collectionId: options.collectionId, tags: tags.filter(Boolean), recordDelivery });
            } finally {
                await cleanupTempUpload(upload);
            }
            const scheduled = await scheduleKnowledgeDocumentIndexing({ docId: created.docId, userId, user });
            return { target: 'knowledge', documentId: created.docId, collectionId: created.collectionId || null, scheduled: Boolean(scheduled.started), textLength: text.length, source: buildOcrSource(detail) };
        }
        if (normalizedTarget === 'regulations' || normalizedTarget === 'regulation') {
            let created;
            try {
                const sourceExtraction = await readRegulationSource(upload.path, upload.originalname, {
                    extractText: async (_file, _mime, _name, params) => {
                        params.onCoverage({ coverageComplete: true, sourcePageCount: detail.job.sourcePageCount || detail.pages.length,
                            pages: detail.pages.map(page => ({ pageNumber: page.pageNumber, text: page.text, source: 'ocr' })) });
                        return text;
                    }
                });
                created = await createRegulationDocumentFromUpload({
                    recordDelivery,
                    sourceExtraction,
                    userId,
                    file: upload,
                    metadata: {
                        title: String(options.title || `${sanitizeShareFileName(originalName)} OCR`).slice(0, 120),
                        category: options.category || 'OCR',
                        jurisdiction: options.jurisdiction || '',
                        summary: options.summary || `来自文字识别任务 ${detail.job.id}`
                    },
                    preloadedText: text
                });
            } finally {
                await cleanupTempUpload(upload);
            }
            return { target: 'regulations', documentId: created.document?.id || null, versionId: created.version?.id || null, articleCount: Array.isArray(created.articles) ? created.articles.length : 0, textLength: text.length, source: buildOcrSource(detail) };
        }
        await cleanupTempUpload(upload);
        return { target: normalizedTarget || 'text', textLength: text.length, source: buildOcrSource(detail) };
    }

    async function shareJobResult(input) {
        const jobId = Number(input.jobId);
        const result = await withDocumentJobLock(jobId, async () => ({ share: await dispatchLocked(input) }));
        if (!result) throw Object.assign(new Error('任务正在更新或分发，请稍后再试。'), { code: 'DISTRIBUTION_IN_PROGRESS', status: 409 });
        return result.share;
    }

    async function dispatchLocked({ user, jobId, target, options = {}, sourceModule = '' }) {
        const userId = user.id;
        const detail = await getJobDetail({ userId, jobId, sourceModule });
        if (!detail || !detail.job.isOwner) return null;
        const normalized = String(target || '').trim().toLowerCase().replace(/_/g, '-');
        const destination = ['knowledge', 'knowledge-base', 'rag'].includes(normalized) ? 'knowledge'
            : ['regulation', 'regulations'].includes(normalized) ? 'regulations' : normalized;
        if (!['knowledge', 'regulations', 'chat', 'text', 'official-writing'].includes(destination)) {
            throw Object.assign(new Error('请选择有效的分发目标。'), { status: 400 });
        }
        const { job } = detail;
        const revision = job.contentRevision;
        const reject = message => { throw Object.assign(new Error(message), { status: 409, code: 'DISTRIBUTION_NOT_READY' }); };
        if (options.expectedRevision != null && Number(options.expectedRevision) !== revision) reject('正文已更新，请重新打开任务核对。');
        if (!['succeeded', 'partial_success'].includes(job.status) || (job.reviewState === 'pending' && job.status !== 'partial_success')) reject('请等待任务结束并完成复核后再分发。');
        const planned = job.result?.coverage?.plannedPages || detail.pages.map(p => p.pageNumber);
        if (job.plannedPageCount && planned.length !== job.plannedPageCount) reject('计划页数不一致，请核对后重试。');
        const pages = detail.pages.filter(p => planned.includes(p.pageNumber) && ['succeeded', 'text_extracted'].includes(p.processingState) && p.text.trim());
        if (!pages.length || pages.some(p => p.ocrStatus === 'needs_review')) reject('请先核对待复核页面和空白内容。');
        const missingPages = planned.filter(n => !pages.some(p => p.pageNumber === n));
        if (job.sourceModule === 'ocr_app' && (missingPages.length || !job.coverageComplete || job.failedPageCount || job.status === 'partial_success')) {
            if (!missingPages.length || destination !== 'knowledge' || options.confirmPartial !== true) reject('计划页面尚未全部完成，请补齐后再分发。');
        }
        if (destination === 'regulations' && job.omittedPages?.length) reject('法规入库需要完整原件，请处理全部页面。');
        const selected = { ...detail, pages, missingPages };
        const { expectedRevision: _revision, confirmPartial: _partial, ...keyOptions } = options;
        const optionsHash = crypto.createHash('sha256').update(stableJson({ ...keyOptions, target: destination })).digest('hex');
        const params = [userId, job.id, destination, revision, optionsHash];
        const existing = await queryOne(`SELECT * FROM document_distributions WHERE user_id = ? AND job_id = ?
            AND target = ? AND content_revision = ? AND options_hash = ?`, params);
        const prior = parseJson(existing?.result_json);
        if (existing?.status === 'ready') return { ...prior, distributionId: existing.id, idempotent: true };
        const now = getBeijingTimestamp();
        const token = crypto.randomUUID();
        const claim = JSON.stringify({ token });
        const id = existing?.id || crypto.randomUUID();
        // 锁连接断开后由下一次请求接管。目标事务同时登记回执，防止重复创建。
        const acquired = await queryOne(`INSERT INTO document_distributions
            (id, user_id, job_id, target, content_revision, options_hash, status, result_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 'processing', ?, ?, ?)
            ON CONFLICT (user_id, job_id, target, content_revision, options_hash) DO UPDATE
            SET status = 'processing', error_message = '', updated_at = EXCLUDED.updated_at,
                result_json = EXCLUDED.result_json, completed_at = NULL
            WHERE document_distributions.status <> 'ready' AND document_distributions.result_json = ?
            RETURNING id`, [id, ...params, JSON.stringify(prior.documentId ? prior : { token }), now, now, existing?.result_json || '{}']);
        if (!acquired) reject('该版本已由另一请求处理，请刷新后核对。');
        const source = buildOcrSource(selected);
        const recordDelivery = async (trx, received) => {
            const changed = await trx.execute(`UPDATE document_distributions SET result_json = ?, updated_at = ?
                WHERE id = ? AND status = 'processing' AND result_json = ?`,
            [JSON.stringify({ target: destination, source, ...received }), getBeijingTimestamp(), id, claim]);
            if (changed !== 1) reject('分发状态发生变化，请重新核对。');
        };
        try {
            // 下游使用自己的事务连接，持锁连接只负责本次分发的状态。
            const result = await runWithScopedSession(null, async () => {
                if (!prior.documentId) return sendTextToTarget({ user, detail: selected, target: destination, options, recordDelivery });
                if (destination === 'knowledge') {
                    const scheduled = await scheduleKnowledgeDocumentIndexing({ docId: prior.documentId, userId, user });
                    prior.scheduled = Boolean(scheduled.started);
                }
                return prior;
            });
            const completed = getBeijingTimestamp();
            await execute(`UPDATE document_distributions SET status = 'ready', result_json = ?, error_message = '', updated_at = ?, completed_at = ?
                WHERE id = ? AND status = 'processing'`, [JSON.stringify(result), completed, completed, id]);
            return { ...result, distributionId: id, idempotent: Boolean(prior.documentId) };
        } catch (error) {
            await execute(`UPDATE document_distributions SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ? AND status = 'processing'`,
                [String(error.message || '分发失败').slice(0, 500), getBeijingTimestamp(), id]);
            throw error;
        }
    }

    async function dispatchPdfJobResult(input) {
        // 与删除共用作业锁，目标模块使用独立事务，引用登记完成后才允许删除。
        const result = await withDocumentJobLock(Number(input.jobId), async () => ({
            dispatch: await runWithScopedSession(null, () => dispatchPdfLocked(input))
        }));
        if (!result) throw Object.assign(new Error('任务正在处理或分发，请稍后再试。'), { code: 'DISTRIBUTION_IN_PROGRESS', status: 409 });
        return result.dispatch;
    }

    async function dispatchPdfLocked({ user, jobId, target, options = {} }) {
        const userId = user?.id;
        const detail = await getJobDetail({ userId, jobId, sourceModule: 'pdf_tools' });
        if (!detail) return null;
        const normalizedTarget = String(target || '').trim().toLowerCase().replace(/_/g, '-');
        const output = await getJobOutputForDispatch({ userId, jobId, outputId: options.outputId, sourceModule: 'pdf_tools' });
        if (!output) return null;
        if (!['knowledge', 'knowledge-base', 'rag', 'regulations', 'regulation'].includes(normalizedTarget)) {
            throw Object.assign(new Error('不支持的 PDF 结果分发目标。'), { status: 400 });
        }
        const upload = await createTempOutputUpload({ userId, output });
        if (normalizedTarget === 'knowledge' || normalizedTarget === 'knowledge-base' || normalizedTarget === 'rag') {
            let created;
            try {
                const tags = Array.isArray(options.tags) ? options.tags : String(options.tags || 'pdf').split(/[;,\s]+/);
                created = await createKnowledgeDocumentFromUpload({ userId, file: upload, collectionId: options.collectionId, tags: tags.filter(Boolean) });
            } finally {
                await cleanupTempUpload(upload);
            }
            const scheduled = await scheduleKnowledgeDocumentIndexing({ docId: created.docId, userId, user });
            await recordArtifactReference({ userId, outputId: output.id, target: 'knowledge', referenceId: created.docId });
            return { target: 'knowledge', outputId: output.id, documentId: created.docId, collectionId: created.collectionId || null, scheduled: Boolean(scheduled.started), source: { jobId: detail.job.id, outputId: output.id, pageCount: output.page_count || 0, sha256: output.sha256 || '' } };
        }
        if (normalizedTarget === 'regulations' || normalizedTarget === 'regulation') {
            let created;
            try {
                created = await createRegulationDocumentFromUpload({
                    userId,
                    file: upload,
                    metadata: {
                        title: String(options.title || sanitizeShareFileName(output.file_name) || 'PDF 导入').slice(0, 120),
                        category: options.category || '待审核 PDF',
                        jurisdiction: options.jurisdiction || '',
                        summary: options.summary || `来自 PDF 工具任务 ${detail.job.id} 的输出 ${output.id}，导入后需人工确认文本、来源和效力信息。`
                    }
                });
            } finally {
                await cleanupTempUpload(upload);
            }
            await recordArtifactReference({ userId, outputId: output.id, target: 'regulations', referenceId: created.document?.id });
            return { target: 'regulations', outputId: output.id, documentId: created.document?.id || null, versionId: created.version?.id || null, articleCount: Array.isArray(created.articles) ? created.articles.length : 0, source: { jobId: detail.job.id, outputId: output.id, pageCount: output.page_count || 0, sha256: output.sha256 || '' } };
        }
        const error = new Error('不支持的 PDF 结果分发目标。');
        error.status = 400;
        throw error;
    }

    return { dispatchPdfJobResult, shareJobResult };
}

module.exports = { createDocumentDistributionService };
