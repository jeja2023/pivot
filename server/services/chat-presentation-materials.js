'use strict';

const path = require('node:path');
const { createHash } = require('node:crypto');
const { extractDocumentText, extractPdfTextByPage, renderPdfPages, truncateExtractedText } = require('./document-processing/text-extraction');
const { getMaxImagesPerMessage } = require('../image-safety');
const { resolveUploadUrlPath, toProjectRelativePath } = require('../security');
const { getOwnedAttachmentByFilePath, attachmentFileTarget } = require('../repositories/attachments');
const { getAttachmentContextLimit } = require('./resource-limits');

const textDigest = value => createHash('sha256').update(value).digest('hex');

async function readChatPdfText(filePath, { password = '', maxChars = getAttachmentContextLimit() } = {}) {
    const pages = await extractPdfTextByPage(filePath, { password });
    const text = pages.map(page => page.text).filter(Boolean).join('\n\n');
    const missingPages = pages.filter(page => !page.text.trim()).map(page => page.pageNumber);
    const truncated = text.length > maxChars;
    return { text: truncateExtractedText(text, maxChars), coverage: {
        pageCount: pages.length, missingPages: missingPages.slice(0, 20), missingPageCount: missingPages.length,
        truncated, ...(!truncated && !missingPages.length && text ? { textLength: text.length, textDigest: textDigest(text) } : {})
    } };
}

async function readChatAttachmentText(filePath, { mimeType, fileName, password, maxChars = getAttachmentContextLimit() }) {
    if (path.extname(fileName).toLowerCase() === '.pdf') return readChatPdfText(filePath, { password, maxChars });
    const text = await extractDocumentText(filePath, mimeType, fileName, { password, maxChars });
    return { text: truncateExtractedText(text, maxChars), coverage: null };
}

async function renderScannedPdfAttachmentPages(filePath, { password = '', desiredWidth = 1400 } = {}) {
    const maxScannedPages = Math.max(1, Math.min(Number.parseInt(getMaxImagesPerMessage(), 10) || 4, 8));
    return renderPdfPages(filePath, { password, maxPages: maxScannedPages, desiredWidth });
}

function materialsError(message) {
    return Object.assign(new Error(message), { code: 'CHAT_PPT_INCOMPLETE_MATERIAL', status: 422 });
}

async function assertChatPresentationMaterials(content, userId, sessionId) {
    // 只检查本轮真实附件链接，附件正文中引用的链接不能扩展读取范围。
    const source = String(content || '');
    const message = source.split(/\r?\n---[ \t]*\r?\n【参考文档/)[0];
    const links = new Set([...message.matchAll(/\[附件\s*[:：]\s*(?:\\.|[^\]\\\r\n])*\]\((\/uploads\/[^\s)]+)\)/gu)].map(match => match[1]));
    for (const link of links) {
        const target = resolveUploadUrlPath(link);
        if (path.extname(target || link.split(/[?#]/)[0]).toLowerCase() !== '.pdf') continue;
        const relative = target && toProjectRelativePath(target);
        const attachment = relative && await getOwnedAttachmentByFilePath(relative, userId, sessionId);
        if (!attachment || (attachment.expires_at && !(new Date(attachment.expires_at).getTime() > Date.now()))) {
            throw materialsError('PDF 附件已失效或不属于当前会话，请重新上传后继续。');
        }
        const title = String(attachment.file_name || 'PDF 附件').slice(0, 100);
        let coverage = attachment.pdf_text_coverage;
        // 旧附件仍可使用，按当前授权原件补验原生页覆盖。
        if (!coverage) {
            try { coverage = (await readChatPdfText(attachmentFileTarget(attachment))).coverage; }
            catch (_) { throw materialsError(`无法核对「${title}」的完整页数，请重新上传，或先用 OCR 生成可搜索 PDF。`); }
        }
        if (coverage.truncated) throw materialsError(`「${title}」的文字超过对话材料上限，请拆分文件后重新提交。`);
        if (!coverage.pageCount || coverage.missingPageCount) {
            const pages = coverage.missingPages.length ? `第 ${coverage.missingPages.join('、')} 页${coverage.missingPageCount > coverage.missingPages.length ? '等' : ''}` : '部分页面';
            throw materialsError(`「${title}」${pages}缺少可用文字。请先用 OCR 生成可搜索 PDF，或上传完整文字稿后继续。`);
        }
        // 新上传的附件应以相同的全文进入任务，不能用一个文件名或截取片段充当已读的正文。
        if (attachment.pdf_text_coverage?.textDigest) {
            const titlePattern = String(attachment.file_name).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
            const marker = new RegExp(`\\r?\\n---\\r?\\n【参考文档: ${titlePattern}】\\r?\\n`, 'u');
            const fragments = source.split(marker).slice(1);
            if (!fragments.some(fragment => textDigest(fragment.slice(0, coverage.textLength)) === coverage.textDigest)) {
                throw materialsError(`「${title}」的完整正文未进入当前对话，请重新上传后继续。`);
            }
        }
    }
}

module.exports = { readChatPdfText, readChatAttachmentText, renderScannedPdfAttachmentPages, assertChatPresentationMaterials };
