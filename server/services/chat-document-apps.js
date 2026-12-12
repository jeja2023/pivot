'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { resolveUploadUrlPath, toProjectRelativePath } = require('../security');
const { getOwnedAttachmentByFilePath, attachmentFileTarget } = require('../repositories/attachments');
const { readTaskSource } = require('../repositories/chat-conversation-turns');
const jobs = require('../repositories/chat-document-jobs');
const { isImageExtension, isPdfExtension } = require('./document-processing/constants');
const { safeTaskText } = require('./chat-task-presentation');

const PDF_OPERATIONS = ['merge', 'split', 'rotate', 'extract_text', 'searchable_pdf'];
const invalid = message => Object.assign(new Error(message), { status: 422, code: 'CHAT_DOCUMENT_INPUT_INVALID', expose: true });
const sourceMessageId = { type: 'integer', minimum: 1, description: '省略则使用任务的原始消息。新附件仅可使用当前任务已确认的补充消息标识。' };

function definitions() {
    return [
        { name: 'chat_document.ocr', title: '提交附件文字识别', description: '将当前对话的一份已上传 PDF 或图片交给文字识别应用。可指定页范围；作业进度和输出随对话显示。',
            input_schema: { type: 'object', additionalProperties: false, properties: { pages: { type: 'string', maxLength: 120 }, sourceMessageId } } },
        { name: 'chat_document.pdf', title: '提交 PDF 处理', description: '使用当前对话附件合并、拆分、旋转、提取文字或生成可搜索 PDF。合并沿用上传顺序。提交后由工作台处理。',
            input_schema: { type: 'object', additionalProperties: false, required: ['operation'], properties: { operation: { type: 'string', enum: PDF_OPERATIONS },
                pages: { type: 'string', maxLength: 120 }, rotateDegrees: { type: 'integer', enum: [90, 180, 270] }, sourceMessageId } } }
    ].map(tool => ({ ...tool, capabilities: ['document.render'], idempotent: true, side_effect: true, concurrency: 'write' }));
}

async function resolveFiles(source, userId, sessionId) {
    const message = source.split(/\n---\s*\n【参考文档/)[0];
    const links = [...new Set([...message.matchAll(/!?\[(?:\\.|[^\]\\\r\n])*\]\((\/uploads\/[^\s)]+)\)/gu)].map(match => match[1]))];
    if (links.length > 40) throw invalid('当前附件过多，请分批提交。');
    const files = [];
    const seen = new Set();
    for (const link of links) {
        const logical = resolveUploadUrlPath(link);
        const stored = logical && await getOwnedAttachmentByFilePath(toProjectRelativePath(logical), userId, sessionId);
        const target = attachmentFileTarget(stored);
        if (!target || !stored
            || (stored.expires_at && !(new Date(stored.expires_at).getTime() > Date.now()))) throw invalid('附件已失效或不属于当前会话，请重新上传。');
        const id = String(stored.id);
        if (!seen.has(id)) files.push({ id, target, name: stored.file_name, type: stored.file_type, size: Number(stored.file_size) });
        seen.add(id);
    }
    return files.filter(file => !files.some(pdf => isPdfExtension(path.extname(pdf.name)) && file.name === `${pdf.name} 第 1 页`));
}

async function execute(name, input, user, context) {
    const run = context.run;
    const isOcr = name === 'chat_document.ocr';
    const application = isOcr ? 'ocr' : 'pdf-tools';
    const metadata = require('./agent-validators').parseJsonObject(run?.metadata);
    if (!run?.id || !run.session_id || metadata?.chatBridge?.application !== application) throw invalid('请通过对话里的对应应用提交附件处理。');
    await require('./chat-application-intent').assertChatApplicationEnabled(application);
    const source = await readTaskSource(run.id, user.id, input.sourceMessageId);
    if (!source || source.requestedMessageFallback) throw invalid('原始消息已不可访问或未授权，请重新上传附件。');
    const files = await resolveFiles(source.content, user.id, run.session_id);
    const operation = isOcr ? 'ocr' : input.operation;
    if (!isOcr && !PDF_OPERATIONS.includes(operation)) throw invalid('请选择受支持的 PDF 操作。');
    if (operation === 'rotate' && ![90, 180, 270].includes(input.rotateDegrees)) throw invalid('请确认旋转角度。');
    if (!files.length || files.length > 20) throw invalid('请上传要处理的附件，每项任务最多 20 份。');
    if (operation === 'merge' && files.length < 2) throw invalid('合并 PDF 至少需要两份 PDF 附件。');
    if (operation !== 'merge' && files.length !== 1) throw invalid('请为本次操作提供一份附件。');
    const allowImage = isOcr || operation === 'searchable_pdf';
    if (files.some(file => !isPdfExtension(path.extname(file.name)) && !(allowImage && isImageExtension(path.extname(file.name))))) throw invalid('当前操作不支持所选附件类型。');
    const pages = String(input.pages || '').trim();
    if (operation === 'merge' && pages) throw invalid('合并操作使用整份附件，请先拆分所需页面。');
    const selectedPages = pages ? parseChatPageSelection(pages) : [];
    const rotateDegrees = operation === 'rotate' ? input.rotateDegrees : undefined;
    const fileIds = files.map(file => file.id);
    // 每次上传都有独立附件标识，合并按原顺序计入同一份请求。
    const requestKey = createHash('sha256').update(JSON.stringify([operation, selectedPages, rotateDegrees, fileIds])).digest('hex');
    context.signal?.throwIfAborted();
    const job = await jobs.getOrCreate(user.id, run.id, requestKey, async () => {
        context.signal?.throwIfAborted();
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-chat-document-'));
        try {
            const copies = [];
            for (const [index, file] of files.entries()) {
                context.signal?.throwIfAborted();
                const staged = path.join(directory, String(index));
                await fs.copyFile(file.target, staged);
                copies.push({ path: staged, originalname: file.name, mimetype: file.type, size: file.size });
            }
            const service = require('./document-processing');
            const currentSource = await readTaskSource(run.id, user.id, source.id);
            if (!currentSource || currentSource.requestedMessageFallback || currentSource.content !== source.content) throw invalid('原始消息已变化，请重新提交附件。');
            const currentFiles = await resolveFiles(currentSource.content, user.id, run.session_id);
            if (JSON.stringify(currentFiles.map(file => file.id)) !== JSON.stringify(fileIds)) throw invalid('处理附件已变化，请重新提交。');
            const config = { pages, rotateDegrees };
            const jobOptions = { user, chatBinding: { runId: run.id, requestKey }, config, queueOnly: true };
            context.signal?.throwIfAborted();
            const result = isOcr ? await service.createJobFromUpload({ ...jobOptions, file: copies[0], jobType: 'ocr', sourceModule: 'ocr_app' })
                : await service.createPdfToolJobFromUploads({ ...jobOptions, files: copies, operation });
            return result.job;
        } finally { await fs.rm(directory, { force: true, recursive: true }); }
    });
    return { jobId: String(job.id), status: job.status, text: '处理作业已提交，对话会继续显示实际进度和可下载的结果。' };
}

function parseChatPageSelection(value) {
    const tokens = String(value || '').trim().split(/[，,;；\s]+/).filter(Boolean);
    if (!tokens.length) throw invalid('请填写页面范围。');
    const indexes = new Set();
    for (const token of tokens) {
        const match = /^(\d+)(?:-(\d+))?$/.exec(token);
        if (!match) throw invalid('页码范围格式无效，请使用如 1-3,5 的格式。');
        const start = Number.parseInt(match[1], 10);
        const end = match[2] ? Number.parseInt(match[2], 10) : start;
        if (start < 1 || end < start || end > 10000) throw invalid('页码范围超出有效区间。');
        for (let page = start; page <= end; page += 1) {
            indexes.add(page - 1);
            if (indexes.size > 300) throw invalid('单次最多选择 300 页，请分批处理。');
        }
    }
    return Array.from(indexes).sort((a, b) => a - b);
}

async function listChatDocumentJobs(runId, userId) {
    return (await jobs.list(userId, runId)).map(row => {
        const rawError = safeTaskText(row.error_message, 200);
        const error = rawError && /(?:密码|加密|password|encrypted)/i.test(rawError) && !rawError.includes('打开处理任务')
            ? `${rawError} 可点击“打开处理任务”在工作台中输入密码并重试。`
            : rawError;
        return {
            id: String(row.id), application: row.source_module === 'ocr_app' ? 'ocr' : 'pdf-tools',
            operation: row.operation || '', failedPages: Number(row.failed_page_count) || 0,
            omittedPages: require('./document-processing/files').parseJson(row.omitted_pages_json, []).length,
            title: safeTaskText(row.original_name, 120), status: row.status, progress: Math.max(0, Math.min(100, Number(row.progress) || 0)),
            sourcePages: Number(row.source_page_count) || 0, processedPages: Number(row.processed_page_count) || 0,
            error, files: row.files.map(file => ({ id: String(file.id), title: safeTaskText(file.file_name, 160) }))
        };
    });
}

module.exports = { definitions, execute, listChatDocumentJobs, parseChatPageSelection };
