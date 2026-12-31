/* global DocsAPI, apiFetch, authHeaders, PivotSafeHtml */
/* 附件预览 */
const ATTACHMENT_TEXT_LIMIT = 12000;
const HTML_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
const HTML_PREVIEW_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
const HTML_PREVIEW_BASE_STYLE = ':where(html){color-scheme:light;background:Canvas;color:CanvasText;}:where(html,body){box-sizing:border-box;}:where(body){margin:0;padding:24px 28px;line-height:1.7;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;overflow-wrap:anywhere;}:where(img,svg,table){max-width:100%;}:where(img,svg){height:auto;}:where(pre){overflow-x:auto;}:where(table){border-collapse:collapse;}';
const SAFE_HTML_PREVIEW_IMAGE_URI_RE = /^data:image\/(?:png|jpe?g|gif|webp|bmp);base64,[a-z0-9+/=\s]+$/i;
const HTML_PREVIEW_FORBID_TAGS = ['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'form', 'input', 'button', 'select', 'textarea', 'base', 'link', 'meta', 'audio', 'video', 'source', 'track', 'noscript'];
const HTML_PREVIEW_FORBID_ATTR = ['srcset', 'xlink:href', 'action', 'formaction', 'target', 'ping', 'autofocus', 'tabindex', 'poster', 'data', 'background'];
let activeAttachmentOfficeEditor = null;
let activeAttachmentDrawer = null;
let attachmentPreviewSeq = 0;
let attachmentPreviewAbortController = null;

const ATTACHMENT_DRAWER_ICONS = Object.freeze({
    pdf: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><rect x="7.5" y="12" width="9" height="5.5" rx="1"/><line x1="10" y1="14.75" x2="14" y2="14.75"/></svg>',
    word: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="14" y2="17"/><line x1="8" y1="9" x2="10" y2="9"/></svg>',
    excel: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="3" y1="10" x2="21" y2="10"/><line x1="3" y1="15" x2="21" y2="15"/><line x1="9" y1="4" x2="9" y2="20"/><line x1="15" y1="10" x2="15" y2="20"/></svg>',
    slide: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="13" rx="2"/><line x1="12" y1="17" x2="12" y2="21"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="6" y1="9" x2="13" y2="9"/><line x1="6" y1="13" x2="10" y2="13"/></svg>',
    html: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><polyline points="9 15 7 13 9 11"/><polyline points="15 11 17 13 15 15"/><line x1="13" y1="10.5" x2="11" y2="15.5"/></svg>',
    image: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="9" r="1.5"/><path d="M21 16l-5-5-4 4-2-2-5 5"/></svg>',
    video: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="5" width="15" height="14" rx="2"/><polygon points="22 7 17 12 22 17 22 7"/></svg>',
    other: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>'
});

const escapePreviewHtml = (value) => window.Pivot.legacy.PivotSafeHtml
    ? window.Pivot.legacy.PivotSafeHtml.escapeHtml(value)
    : String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

let currentAttachmentUrl = '';
let currentAttachmentName = '';

function guessAttachmentKind(url = '', mimeType = '', filename = '') {
    const lowerUrl = String(url || '').toLowerCase().split('?')[0];
    const lowerMime = String(mimeType || '').toLowerCase();
    const baseMime = lowerMime.split(';')[0].trim();
    const lowerName = String(filename || '').toLowerCase().split('?')[0];
    const target = lowerName || lowerUrl;

    if (lowerMime.startsWith('video/') || /\.(mp4|mkv|webm|mov|m4v|avi)$/i.test(target) || /\.(mp4|mkv|webm|mov|m4v|avi)$/i.test(lowerUrl)) return 'video';
    if (lowerMime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(target) || /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(lowerUrl)) return 'image';
    if (baseMime === 'application/pdf' || lowerMime.includes('pdf') || /\.pdf$/i.test(target) || /\.pdf$/i.test(lowerUrl)) return 'pdf';
    if (/\.(docx?|rtf)$/i.test(target) || /\.docx?$/i.test(lowerUrl) || lowerMime.includes('word') || baseMime === 'application/msword' || lowerMime.includes('officedocument.wordprocessingml')) return 'word';
    if (/\.(xlsx?|ods)$/i.test(target) || /\.xlsx?$/i.test(lowerUrl) || lowerMime.includes('excel') || lowerMime.includes('spreadsheet') || lowerMime.includes('officedocument.spreadsheetml')) return 'excel';
    if (/\.(pptx?|odp)$/i.test(target) || /\.pptx?$/i.test(lowerUrl) || lowerMime.includes('powerpoint') || lowerMime.includes('presentation')) return 'slide';
    if (baseMime === 'text/html' || baseMime === 'application/xhtml+xml' || /\.html?$/i.test(target) || /\.html?$/i.test(lowerUrl)) return 'html';
    if (lowerMime.startsWith('text/') || /\.(txt|md|csv|json|log|xml|yaml|yml)$/i.test(target) || /\.(txt|md|csv|json|log|xml|yaml|yml)$/i.test(lowerUrl)) return 'text';
    return 'other';
}

function isPreviewHandoffAppEnabled(appId) {
    const menuApi = window.Pivot?.moduleApi?.('chat.inputMenu');
    if (typeof menuApi?.isStandaloneApplicationEnabled === 'function') return menuApi.isStandaloneApplicationEnabled(appId) !== false;
    return menuApi?.isChatApplicationEnabled?.(appId) !== false;
}

function setAttachmentPreviewMeta(modal, title, url, kind, mimeType) {
    const cleanTitle = window.Pivot?.moduleApi?.('chat.text')?.extractAttachmentBasename?.(title) || String(title || '').trim();
    currentAttachmentUrl = url || '';
    currentAttachmentName = cleanTitle || '';
    const titleEl = modal.querySelector('#attachment-preview-title');
    const metaEl = modal.querySelector('#attachment-preview-meta');
    const downloadBtn = modal.querySelector('#attachment-preview-download') || modal.querySelector('#attachment-preview-open');
    const ocrBtn = modal.querySelector('#attachment-preview-handoff-ocr');
    const pdfBtn = modal.querySelector('#attachment-preview-handoff-pdf');
    const workflowBtn = modal.querySelector('#attachment-preview-workflow');
    workflowBtn?.classList.toggle('hidden', !(/^\/uploads\//.test(url) && /\.(csv|xlsx?)$/i.test(cleanTitle)));
    if (titleEl) {
        titleEl.textContent = cleanTitle || '附件预览';
        titleEl.title = String(title || cleanTitle || '附件预览');
    }
    if (metaEl) {
        const kindLabel = kind === 'image' ? '图片'
            : kind === 'video' ? '视频'
            : kind === 'pdf' ? 'PDF'
            : kind === 'word' ? 'Word 文档'
            : kind === 'excel' ? 'Excel 电子表格'
            : kind === 'slide' ? 'PPT 幻灯片'
            : kind === 'html' ? 'HTML 网页'
            : kind === 'text' ? '文本'
            : '文件';
        metaEl.textContent = [kindLabel, mimeType || ''].filter(Boolean).join(' / ');
    }
    if (downloadBtn) {
        downloadBtn.title = `下载附件：${title || '文件'}`;
        downloadBtn.classList.toggle('hidden', !url);
    }
    const canHandoff = (kind === 'image' || kind === 'pdf') && /^\/uploads\//.test(String(url || '').trim());
    const syncHandoffBtn = (btn, appId) => {
        if (!btn) return;
        const visible = canHandoff && isPreviewHandoffAppEnabled(appId);
        btn.classList.toggle('hidden', !visible);
        if (visible) {
            btn.dataset.handoffUrl = String(url || '').trim();
            btn.dataset.handoffName = title || '附件';
            btn.dataset.handoffType = kind === 'image' ? 'image' : (mimeType || '');
        } else {
            delete btn.dataset.handoffUrl;
            delete btn.dataset.handoffName;
            delete btn.dataset.handoffType;
        }
    };
    syncHandoffBtn(ocrBtn, 'ocr');
    syncHandoffBtn(pdfBtn, 'pdf-tools');
}

async function downloadCurrentAttachment() {
    if (!currentAttachmentUrl) return;
    const filename = currentAttachmentName || 'attachment';
    try {
        const response = await apiFetch(currentAttachmentUrl, {
            headers: typeof authHeaders === 'function' ? authHeaders() : {}
        });
        if (!response.ok) throw new Error(`下载失败 (${response.status})`);
        const blob = await response.blob();
        const blobUrl = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => window.URL.revokeObjectURL(blobUrl), 1500);
    } catch (_) {
        const a = document.createElement('a');
        a.href = currentAttachmentUrl;
        a.download = filename;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        document.body.appendChild(a);
        a.click();
        a.remove();
    }
}

function renderAttachmentPreviewLoading(content, label = '正在加载预览...') {
    PivotSafeHtml.setHtml(content, `<div class="attachment-preview-empty">${escapePreviewHtml(label)}</div>`);
}

function resolveDocsApi() {
    return typeof DocsAPI !== 'undefined' ? DocsAPI : null;
}

async function renderAttachmentOfficePreview(content, config) {
    if (!/^\/[A-Za-z0-9_-]+\/web-apps\/apps\/api\/documents\/api\.js$/.test(String(config.scriptUrl || ''))) {
        throw new Error('文档服务地址无效。');
    }
    let docsApi = resolveDocsApi();
    if (!docsApi?.DocEditor) {
        await new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = config.scriptUrl;
            script.onload = resolve;
            script.onerror = () => { script.remove(); reject(new Error('文档服务无法连接，请检查文档预览配置。')); };
            document.head.appendChild(script);
        });
        docsApi = resolveDocsApi();
    }
    if (!docsApi?.DocEditor) throw new Error('文档服务初始化失败。');
    const host = document.createElement('div');
    host.className = 'attachment-preview-office';
    host.id = 'attachment-office-preview-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    content.replaceChildren(host);
    const editor = new docsApi.DocEditor(host.id, config.editor);
    activeAttachmentOfficeEditor = editor;
}

async function renderOfficeOrDocPreview(content, url, { seq, signal } = {}) {
    renderAttachmentPreviewLoading(content, '正在准备文档预览…');
    const response = await apiFetch('/api/attachments/preview-config', {
        method: 'POST',
        headers: typeof authHeaders === 'function' ? authHeaders({ 'Content-Type': 'application/json' }) : { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
        signal
    });
    const data = await response.json().catch(() => ({}));
    if (seq !== attachmentPreviewSeq) return;
    if (!response.ok) throw new Error(data.error || '获取文档预览配置失败。');

    if (data.mode === 'onlyoffice' && data.onlyoffice) {
        await renderAttachmentOfficePreview(content, data.onlyoffice);
        if (seq !== attachmentPreviewSeq && activeAttachmentOfficeEditor) {
            try { activeAttachmentOfficeEditor.destroyEditor?.(); } catch (_) {}
            activeAttachmentOfficeEditor = null;
        }
        return;
    }
    if (data.mode === 'excel' && data.excel) {
        window.Pivot.moduleApi('chat.officeViewer').workbook(content, data.excel);
        return;
    }
    if ((data.mode === 'doc' || data.mode === 'html') && typeof data.html === 'string') {
        const frame = document.createElement('iframe');
        frame.className = 'attachment-preview-frame';
        frame.title = '文档预览';
        frame.setAttribute('sandbox', '');
        content.replaceChildren(frame);
        PivotSafeHtml.setSrcdoc(frame, data.html);
        return;
    }
    if (data.mode === 'text' && typeof data.text === 'string') {
        const hasNotice = data.notice && !/onlyoffice/i.test(data.notice);
        const isDocFormat = ['docx', 'doc', 'word'].includes(data.format);
        if (isDocFormat) {
            PivotSafeHtml.setHtml(content, `
                <div class="attachment-preview-doc-wrapper">
                    ${hasNotice ? `<div class="attachment-preview-notice">${escapePreviewHtml(data.notice)}</div>` : ''}
                    <div class="attachment-preview-doc-sheet">
                        <pre class="attachment-preview-doc-text">${escapePreviewHtml(data.text)}</pre>
                    </div>
                </div>
            `);
            return;
        }
        PivotSafeHtml.setHtml(content, `
            <div class="attachment-preview-text-wrapper">
                ${hasNotice ? `<div class="attachment-preview-notice">${escapePreviewHtml(data.notice)}</div>` : ''}
                <pre class="attachment-preview-text">${escapePreviewHtml(data.text)}</pre>
            </div>
        `);
        return;
    }

    PivotSafeHtml.setHtml(content, `
        <div class="attachment-preview-empty">
            <div>暂不支持在线预览该文件类型。</div>
            <div><a href="${escapePreviewHtml(url)}" target="_blank" rel="noopener noreferrer">在新标签页打开</a></div>
        </div>
    `);
}

function renderAttachmentPdfPreview(content, url, title = 'PDF 预览') {
    const frame = document.createElement('iframe');
    frame.className = 'attachment-preview-frame';
    frame.title = title || 'PDF 预览';
    frame.src = url;
    content.replaceChildren(frame);
}

async function renderAttachmentTextPreview(content, url, name = '', { seq, signal } = {}) {
    renderAttachmentPreviewLoading(content);
    const response = await apiFetch(url, {
        headers: typeof authHeaders === 'function' ? authHeaders() : {},
        signal
    });
    if (seq !== attachmentPreviewSeq) return;
    if (!response.ok) throw new Error(`预览失败 (${response.status})`);
    const fullText = await response.text();
    if (seq !== attachmentPreviewSeq) return;
    const isTruncated = fullText.length > ATTACHMENT_TEXT_LIMIT;
    const text = isTruncated ? fullText.slice(0, ATTACHMENT_TEXT_LIMIT) : fullText;
    const noticeHtml = isTruncated
        ? `<div class="attachment-preview-notice">内容较长，当前仅预览前 ${ATTACHMENT_TEXT_LIMIT} 字，请下载查看完整文件。</div>`
        : '';
    const isMarkdown = /\.(md|markdown)$/i.test(name || url);
    if (isMarkdown && (typeof window.Pivot?.legacy?.renderMarkdown === 'function' || typeof marked !== 'undefined')) {
        const rawHtml = typeof window.Pivot?.legacy?.renderMarkdown === 'function'
            ? window.Pivot.legacy.renderMarkdown(text)
            : marked.parse(text);
        PivotSafeHtml.setHtml(content, `
            <div class="attachment-preview-text-wrapper">
                ${noticeHtml}
                <div class="attachment-preview-text attachment-preview-markdown markdown-body">${rawHtml}</div>
            </div>
        `);
        return;
    }
    PivotSafeHtml.setHtml(content, `
        <div class="attachment-preview-text-wrapper">
            ${noticeHtml}
            <pre class="attachment-preview-text">${escapePreviewHtml(text)}</pre>
        </div>
    `);
}

function normalizeHtmlPreviewCharset(label) {
    const lower = String(label || '').trim().toLowerCase();
    if (!lower) return '';
    if (['utf-8', 'utf8', 'unicode-1-1-utf-8'].includes(lower)) return 'utf-8';
    if (['gbk', 'gb2312', 'gb_2312', 'gb_2312-80', 'x-gbk', 'gb18030', 'csgb2312', 'chinese'].includes(lower)) return 'gb18030';
    if (['big5', 'big5-hkscs', 'csbig5', 'x-x-big5'].includes(lower)) return 'big5';
    if (['utf-16', 'utf-16le', 'utf16le'].includes(lower)) return 'utf-16le';
    if (['utf-16be', 'utf16be'].includes(lower)) return 'utf-16be';
    return '';
}

function tryDecodeHtmlBytes(bytes, encoding, fatal = false) {
    if (typeof TextDecoder !== 'function') return null;
    try {
        return new TextDecoder(encoding, { fatal }).decode(bytes);
    } catch (_) {
        return null;
    }
}

function decodeHtmlPreviewBytes(bytes) {
    if (!bytes || !bytes.length) return '';
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        return tryDecodeHtmlBytes(bytes.subarray(3), 'utf-8') ?? '';
    }
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        return tryDecodeHtmlBytes(bytes.subarray(2), 'utf-16le') ?? tryDecodeHtmlBytes(bytes, 'utf-8') ?? '';
    }
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        return tryDecodeHtmlBytes(bytes.subarray(2), 'utf-16be') ?? tryDecodeHtmlBytes(bytes, 'utf-8') ?? '';
    }

    const headLen = Math.min(bytes.length, 4096);
    let headAscii = '';
    for (let i = 0; i < headLen; i += 1) headAscii += String.fromCharCode(bytes[i]);
    const direct = headAscii.match(/<meta\b[^>]*\bcharset\s*=\s*["']?\s*([a-z0-9._-]+)/i);
    const httpEquiv = direct ? null : headAscii.match(/<meta\b[^>]*\bcontent\s*=\s*["'][^"']*charset\s*=\s*([a-z0-9._-]+)/i);
    const declared = normalizeHtmlPreviewCharset(direct?.[1] || httpEquiv?.[1] || '');
    if (declared && declared !== 'utf-8') {
        const decoded = tryDecodeHtmlBytes(bytes, declared, false);
        if (decoded !== null) return decoded;
    }

    const strictUtf8 = tryDecodeHtmlBytes(bytes, 'utf-8', true);
    if (strictUtf8 !== null) return strictUtf8;
    const gbDecoded = tryDecodeHtmlBytes(bytes, 'gb18030', false);
    if (gbDecoded !== null) return gbDecoded;
    return tryDecodeHtmlBytes(bytes, 'utf-8', false) ?? '';
}

async function readBoundedHtmlResponse(response, maxBytes = HTML_PREVIEW_MAX_BYTES) {
    if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;
        let exceeded = false;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value || !value.byteLength) continue;
                const remaining = (maxBytes + 1) - total;
                if (value.byteLength >= remaining) {
                    chunks.push(value.subarray(0, remaining));
                    total += remaining;
                    if (total > maxBytes) {
                        exceeded = true;
                        await reader.cancel().catch(() => {});
                        break;
                    }
                } else {
                    chunks.push(value);
                    total += value.byteLength;
                }
            }
        } finally {
            reader.releaseLock?.();
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return { text: decodeHtmlPreviewBytes(merged), byteLength: total, exceeded };
    }
    if (typeof response.arrayBuffer === 'function') {
        const raw = new Uint8Array(await response.arrayBuffer());
        const exceeded = raw.byteLength > maxBytes;
        const slice = exceeded ? raw.subarray(0, maxBytes) : raw;
        return { text: decodeHtmlPreviewBytes(slice), byteLength: raw.byteLength, exceeded };
    }
    const text = await response.text();
    const byteLength = typeof Blob === 'function' ? new Blob([text]).size : text.length;
    return { text, byteLength, exceeded: byteLength > maxBytes };
}

// 净化预览样式中的外部资源引用，仅保留安全的光栅 data:image 内嵌图，杜绝外联请求与内网探测。
function stripExternalHtmlPreviewCss(cssText) {
    return String(cssText || '')
        .replace(/<\/style/gi, '')
        .replace(/@import\b[^;{}]*(?:;|\{[^}]*\})/gi, '')
        .replace(/@font-face\s*\{[^}]*\}/gi, '')
        .replace(/image-set\s*\([^)]*\)/gi, 'none')
        .replace(/url\s*\(\s*(['"]?)([^)]*?)\1\s*\)/gi, (_match, _quote, uri) => {
            const compact = String(uri || '').replace(/\s+/g, '');
            return SAFE_HTML_PREVIEW_IMAGE_URI_RE.test(compact) ? `url("${compact}")` : 'none';
        });
}

function buildSafeAttachmentHtmlDocument(rawHtml, { exceeded = false } = {}) {
    const source = String(rawHtml ?? '');
    if (exceeded || (typeof Blob === 'function' && new Blob([source]).size > HTML_PREVIEW_MAX_BYTES)) {
        return {
            supported: false,
            reason: 'HTML 文件体积超过 2 MB 安全预览上限，已自动切换为源码预览，请下载查看完整文件。'
        };
    }
    if (!window.DOMPurify || typeof PivotSafeHtml?.sanitizeHtml !== 'function') {
        return {
            supported: false,
            reason: '安全预览组件未就绪，已切换为源码预览，请刷新页面后重试。'
        };
    }

    const hasScript = /<script\b/i.test(source);
    const hasDomParser = typeof DOMParser === 'function';
    const sanitized = PivotSafeHtml.sanitizeHtml(source, {
        WHOLE_DOCUMENT: true,
        USE_PROFILES: { html: true, svg: true },
        FORBID_TAGS: HTML_PREVIEW_FORBID_TAGS,
        FORBID_ATTR: hasDomParser ? HTML_PREVIEW_FORBID_ATTR : [...HTML_PREVIEW_FORBID_ATTR, 'href', 'src']
    });

    if (!hasDomParser) {
        const safeFallback = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}"><style>${HTML_PREVIEW_BASE_STYLE}</style>${sanitized}`;
        return { supported: true, html: safeFallback, hasScript, hasVisibleContent: Boolean(sanitized.trim()) };
    }

    const parsed = new DOMParser().parseFromString(sanitized, 'text/html');
    for (const styleNode of parsed.querySelectorAll('style')) {
        styleNode.textContent = stripExternalHtmlPreviewCss(styleNode.textContent || '');
    }
    for (const element of parsed.querySelectorAll('*')) {
        const tagName = String(element.tagName || '').toLowerCase();
        if (element.hasAttribute('style')) {
            element.setAttribute('style', stripExternalHtmlPreviewCss(element.getAttribute('style') || ''));
        }
        if (element.hasAttribute('href')) {
            const href = String(element.getAttribute('href') || '').trim();
            if (!(tagName === 'a' && href.startsWith('#'))) {
                element.removeAttribute('href');
                if (tagName === 'a' && href && !element.getAttribute('title')) {
                    element.setAttribute('title', '已禁用外部链接，请下载原文件访问');
                }
            }
        }
        if (element.hasAttribute('src')) {
            const src = String(element.getAttribute('src') || '').trim();
            if (!(tagName === 'img' && SAFE_HTML_PREVIEW_IMAGE_URI_RE.test(src))) {
                element.removeAttribute('src');
            }
        }
        for (const attr of Array.from(element.attributes || [])) {
            const attrName = String(attr.name || '').toLowerCase();
            if (attrName.endsWith(':href') || HTML_PREVIEW_FORBID_ATTR.includes(attrName)) {
                element.removeAttribute(attr.name);
            }
        }
    }

    const head = parsed.head || parsed.documentElement?.firstElementChild;
    if (head) {
        const charsetMeta = parsed.createElement('meta');
        charsetMeta.setAttribute('charset', 'utf-8');
        const viewportMeta = parsed.createElement('meta');
        viewportMeta.setAttribute('name', 'viewport');
        viewportMeta.setAttribute('content', 'width=device-width, initial-scale=1');
        const cspMeta = parsed.createElement('meta');
        cspMeta.setAttribute('http-equiv', 'Content-Security-Policy');
        cspMeta.setAttribute('content', HTML_PREVIEW_CSP);
        const baseStyle = parsed.createElement('style');
        baseStyle.textContent = HTML_PREVIEW_BASE_STYLE;
        head.prepend(charsetMeta, viewportMeta, cspMeta, baseStyle);
    }

    const hasVisibleContent = Boolean(
        (parsed.body?.textContent || '').trim()
        || parsed.body?.querySelector?.('img, svg, table, hr')
    );
    const html = parsed.documentElement ? `<!doctype html>${parsed.documentElement.outerHTML}` : sanitized;
    return { supported: true, html, hasScript, hasVisibleContent };
}

async function renderAttachmentHtmlPreview(content, url, { seq, signal } = {}) {
    renderAttachmentPreviewLoading(content, '正在准备安全网页预览…');
    const response = await apiFetch(url, {
        headers: typeof authHeaders === 'function' ? authHeaders() : {},
        signal
    });
    if (seq !== attachmentPreviewSeq) return;
    if (!response.ok) throw new Error(`预览失败 (${response.status})`);
    const { text: fullText, exceeded } = await readBoundedHtmlResponse(response, HTML_PREVIEW_MAX_BYTES);
    if (seq !== attachmentPreviewSeq) return;

    const preview = buildSafeAttachmentHtmlDocument(fullText, { exceeded });
    const sourceTruncated = exceeded || fullText.length > ATTACHMENT_TEXT_LIMIT;
    const sourceText = fullText.length > ATTACHMENT_TEXT_LIMIT ? fullText.slice(0, ATTACHMENT_TEXT_LIMIT) : fullText;
    const defaultMode = preview.supported ? 'render' : 'source';

    PivotSafeHtml.setHtml(content, `
        <div class="attachment-preview-html-wrapper" data-html-preview-mode="${defaultMode}">
            <div class="attachment-preview-html-bar" role="toolbar" aria-label="HTML 预览模式">
                <div class="attachment-preview-html-modes">
                    <button type="button" class="btn-secondary attachment-preview-html-mode-btn${defaultMode === 'render' ? ' is-active' : ''}" data-html-preview-switch="render" aria-pressed="${defaultMode === 'render' ? 'true' : 'false'}"${preview.supported ? '' : ' disabled'}>安全阅读</button>
                    <button type="button" class="btn-secondary attachment-preview-html-mode-btn${defaultMode === 'source' ? ' is-active' : ''}" data-html-preview-switch="source" aria-pressed="${defaultMode === 'source' ? 'true' : 'false'}">查看源码</button>
                </div>
                <span class="attachment-preview-html-hint" role="status">静态安全预览（已禁用脚本与外部资源）</span>
            </div>
            <div class="attachment-preview-notice hidden" data-html-preview-notice role="status"></div>
            <div class="attachment-preview-html-panel${defaultMode === 'render' ? '' : ' hidden'}" data-html-preview-panel="render"></div>
            <div class="attachment-preview-html-panel attachment-preview-text-wrapper${defaultMode === 'source' ? '' : ' hidden'}" data-html-preview-panel="source">
                <pre class="attachment-preview-text">${escapePreviewHtml(sourceText)}</pre>
            </div>
        </div>
    `);

    const wrapper = content.querySelector('.attachment-preview-html-wrapper');
    const noticeEl = wrapper?.querySelector('[data-html-preview-notice]');
    const renderPanel = wrapper?.querySelector('[data-html-preview-panel="render"]');
    const sourcePanel = wrapper?.querySelector('[data-html-preview-panel="source"]');

    if (preview.supported && renderPanel) {
        const frame = document.createElement('iframe');
        frame.className = 'attachment-preview-frame attachment-preview-html-frame';
        frame.title = 'HTML 安全阅读预览';
        frame.setAttribute('sandbox', '');
        frame.setAttribute('referrerpolicy', 'no-referrer');
        renderPanel.replaceChildren(frame);
        PivotSafeHtml.setSrcdoc(frame, preview.html);
    }

    const syncHtmlPreviewMode = (mode) => {
        const resolvedMode = mode === 'render' && preview.supported ? 'render' : 'source';
        if (wrapper) wrapper.dataset.htmlPreviewMode = resolvedMode;
        renderPanel?.classList.toggle('hidden', resolvedMode !== 'render');
        sourcePanel?.classList.toggle('hidden', resolvedMode !== 'source');
        wrapper?.querySelectorAll('[data-html-preview-switch]').forEach(btn => {
            const active = btn.dataset.htmlPreviewSwitch === resolvedMode;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
        if (!noticeEl) return;
        let noticeText = '';
        if (resolvedMode === 'render') {
            if (preview.hasScript && !preview.hasVisibleContent) {
                noticeText = '该 HTML 页面主要依赖脚本动态渲染，安全阅读模式已禁用脚本与外部资源；可切换「查看源码」或下载原文件查看。';
            } else if (preview.hasScript) {
                noticeText = '安全阅读模式已禁用页面脚本与外部资源，仅展示静态排版与内嵌图片；如需查看交互代码请切换「查看源码」。';
            }
        } else if (!preview.supported && preview.reason) {
            noticeText = preview.reason;
        } else if (sourceTruncated) {
            noticeText = `内容较长，当前源码仅预览前 ${ATTACHMENT_TEXT_LIMIT} 字，请下载查看完整文件。`;
        }
        noticeEl.textContent = noticeText;
        noticeEl.classList.toggle('hidden', !noticeText);
    };

    wrapper?.addEventListener('click', (event) => {
        const button = event.target.closest?.('[data-html-preview-switch]');
        if (!button || button.disabled) return;
        syncHtmlPreviewMode(button.dataset.htmlPreviewSwitch);
    });

    syncHtmlPreviewMode(defaultMode);
}

async function renderAttachmentPreview(content, url, kind, title = '', options = {}) {
    if (kind === 'video' && /^\/uploads\//.test(url)) {
        const player = document.createElement('video');
        player.className = 'attachment-preview-image';
        player.controls = true;
        player.preload = 'metadata';
        player.setAttribute('aria-label', title || '视频预览');
        player.addEventListener('error', () => {
            PivotSafeHtml.setHtml(content, `
                <div class="attachment-preview-empty">
                    <div>当前浏览器暂不支持直接播放该视频编码或容器格式，可点击右上角「下载」查看原文件（不影响发送给模型分析）。</div>
                </div>
            `);
        }, { once: true });
        player.src = url;
        content.replaceChildren(player);
        return;
    }
    if (kind === 'image') {
        PivotSafeHtml.setHtml(content, `<img class="attachment-preview-image" src="${escapePreviewHtml(url)}" alt="Attachment preview">`);
        return;
    }
    if (kind === 'pdf') {
        renderAttachmentPdfPreview(content, url, title);
        return;
    }
    if (['word', 'excel', 'slide'].includes(kind)) {
        await renderOfficeOrDocPreview(content, url, options);
        return;
    }
    if (kind === 'html') {
        await renderAttachmentHtmlPreview(content, url, options);
        return;
    }
    if (kind === 'text') {
        await renderAttachmentTextPreview(content, url, title, options);
        return;
    }
    PivotSafeHtml.setHtml(content, `
        <div class="attachment-preview-empty">
            <div>暂不支持在线预览该文件类型。</div>
            <div><a href="${escapePreviewHtml(url)}" target="_blank" rel="noopener noreferrer">在新标签页打开</a></div>
        </div>
    `);
}

function describeAttachmentKind(kind) {
    if (kind === 'image') return { label: '图片', badge: '图片' };
    if (kind === 'video') return { label: '视频', badge: '视频' };
    if (kind === 'pdf') return { label: 'PDF', badge: 'PDF' };
    if (kind === 'word') return { label: 'Word 文档', badge: 'DOCX' };
    if (kind === 'excel') return { label: 'Excel 电子表格', badge: 'XLSX' };
    if (kind === 'slide') return { label: 'PPT 幻灯片', badge: 'PPTX' };
    if (kind === 'html') return { label: 'HTML 网页', badge: 'HTML' };
    if (kind === 'text') return { label: '文本', badge: '文本' };
    return { label: '文件', badge: '文件' };
}

function shouldUseAttachmentDrawer(trigger = null, options = {}) {
    if (options?.mode === 'modal') return false;
    const drawerApi = window.Pivot?.moduleApi?.('chat.previewDrawer');
    if (!drawerApi?.open) return false;
    if (options?.mode === 'drawer') return true;
    if (trigger?.closest?.('#message-container')) return true;
    if (!trigger && document.body?.dataset?.activeWorkspace === 'chat') return true;
    return false;
}

function cleanupAttachmentPreviewResources() {
    if (attachmentPreviewAbortController) {
        try { attachmentPreviewAbortController.abort(); } catch (_) {}
        attachmentPreviewAbortController = null;
    }
    if (activeAttachmentOfficeEditor) {
        try { activeAttachmentOfficeEditor.destroyEditor?.(); } catch (_) {}
        activeAttachmentOfficeEditor = null;
    }
}

function openAttachmentInDrawer({ url, title, mimeType, kind, trigger }) {
    const drawerApi = window.Pivot?.moduleApi?.('chat.previewDrawer');
    if (!drawerApi?.open) return null;
    const cleanTitle = window.Pivot?.moduleApi?.('chat.text')?.extractAttachmentBasename?.(title) || String(title || '').trim();
    const displayTitle = cleanTitle || '附件预览';
    currentAttachmentUrl = url || '';
    currentAttachmentName = cleanTitle || '';
    const info = describeAttachmentKind(kind);
    const activeCard = trigger?.closest?.('.doc-card-wrap') || trigger || null;
    const drawer = drawerApi.open({
        kind: 'attachment',
        title: displayTitle,
        badge: info.badge,
        iconHtml: ATTACHMENT_DRAWER_ICONS[kind] || ATTACHMENT_DRAWER_ICONS.other,
        trigger: trigger || null,
        activeCard,
        panelClass: 'chat-attachment-drawer',
        ariaLabel: `${displayTitle}预览`,
        onClose: () => {
            if (activeAttachmentDrawer === drawer) {
                activeAttachmentDrawer = null;
                attachmentPreviewSeq += 1;
                cleanupAttachmentPreviewResources();
                drawer.body.replaceChildren();
            }
        }
    });
    drawer.panel.dataset.attachmentDrawer = '1';
    drawer.panel.dataset.attachmentKind = kind;
    activeAttachmentDrawer = drawer;

    if (url) {
        const dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'btn-secondary chat-result-preview-download-btn';
        dlBtn.dataset.attachmentDrawerAction = 'download';
        dlBtn.title = `下载附件：${title || displayTitle}`;
        PivotSafeHtml.setHtml(dlBtn, '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg><span>下载</span>');
        dlBtn.addEventListener('click', () => void downloadCurrentAttachment());
        drawer.actions.insertBefore(dlBtn, drawer.closeBtn);
    }

    const canHandoff = (kind === 'image' || kind === 'pdf') && /^\/uploads\//.test(String(url || '').trim());
    const showOcr = canHandoff && isPreviewHandoffAppEnabled('ocr');
    const showPdfTools = canHandoff && isPreviewHandoffAppEnabled('pdf-tools');
    const showWorkflow = /^\/uploads\//.test(String(url || '').trim()) && /\.(csv|xlsx?)$/i.test(cleanTitle);
    const metaText = [info.label, mimeType || ''].filter(Boolean).join(' / ');

    if (metaText || showOcr || showPdfTools || showWorkflow) {
        const toolbar = document.createElement('div');
        toolbar.className = 'chat-attachment-drawer-toolbar';
        const metaEl = document.createElement('span');
        metaEl.className = 'chat-attachment-drawer-meta';
        metaEl.dataset.attachmentPreviewMeta = '1';
        metaEl.textContent = metaText;
        metaEl.title = metaText;
        toolbar.appendChild(metaEl);

        if (showOcr || showPdfTools || showWorkflow) {
            const handoffs = document.createElement('div');
            handoffs.className = 'chat-attachment-drawer-handoffs';
            const addHandoffButton = (appId, label, tooltip) => {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'btn-secondary';
                btn.textContent = label;
                btn.title = tooltip;
                btn.dataset.handoffApp = appId;
                btn.dataset.handoffUrl = String(url || '').trim();
                btn.dataset.handoffName = title || displayTitle;
                btn.dataset.handoffType = kind === 'image' ? 'image' : (mimeType || '');
                handoffs.appendChild(btn);
            };
            if (showOcr) addHandoffButton('ocr', '文字识别', '带入文字识别应用处理');
            if (showPdfTools) addHandoffButton('pdf-tools', 'PDF 工具', '带入文档工具应用处理');
            if (showWorkflow) {
                const wfBtn = document.createElement('button');
                wfBtn.type = 'button';
                wfBtn.className = 'btn-secondary';
                wfBtn.dataset.attachmentDrawerAction = 'workflow';
                wfBtn.textContent = '用于工作流';
                wfBtn.addEventListener('click', () => {
                    const source = { kind: 'attachment', url: currentAttachmentUrl, name: currentAttachmentName };
                    closeAttachmentPreview();
                    void window.Pivot.moduleApi('agent.workflowLauncher').open({ from: 'chat', source });
                });
                handoffs.appendChild(wfBtn);
            }
            toolbar.appendChild(handoffs);
        }
        drawer.body.appendChild(toolbar);
    }

    const content = document.createElement('div');
    content.className = 'chat-attachment-drawer-content';
    content.dataset.attachmentPreviewContent = '1';
    drawer.body.appendChild(content);
    return { drawer, content };
}

const openAttachmentPreview = async function(url, title = '', mimeType = '', options = {}) {
    if (!url) return;
    const trigger = options?.trigger || null;
    const useDrawer = shouldUseAttachmentDrawer(trigger, options);
    const modal = document.getElementById('attachment-preview-modal');
    const modalContent = document.getElementById('attachment-preview-content');
    if (!useDrawer && (!modal || !modalContent)) return;

    cleanupAttachmentPreviewResources();
    const kind = guessAttachmentKind(url, mimeType, title);

    let content = modalContent;
    if (useDrawer) {
        if (modal) modal.classList.add('hidden');
        if (modalContent) PivotSafeHtml.setHtml(modalContent, '');
        const opened = openAttachmentInDrawer({ url, title, mimeType, kind, trigger });
        if (!opened) return;
        content = opened.content;
    } else {
        if (activeAttachmentDrawer) {
            const prevDrawer = activeAttachmentDrawer;
            activeAttachmentDrawer = null;
            prevDrawer.close({ restoreFocus: false, reason: 'attachment-modal' });
        }
        window.Pivot?.moduleApi?.('chat.previewDrawer')?.close?.({ restoreFocus: false, reason: 'attachment-modal' });
        setAttachmentPreviewMeta(modal, title, url, kind, mimeType);
        modal.classList.remove('hidden');
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    attachmentPreviewAbortController = controller;
    const seq = ++attachmentPreviewSeq;

    renderAttachmentPreviewLoading(content);
    try {
        await renderAttachmentPreview(content, url, kind, title, { seq, signal: controller?.signal });
    } catch (e) {
        if (seq !== attachmentPreviewSeq || e?.name === 'AbortError') return;
        PivotSafeHtml.setHtml(content, `
            <div class="attachment-preview-empty">
                <div>预览失败：${escapePreviewHtml(e.message || '未知错误')}</div>
                <div><a href="${escapePreviewHtml(url)}" target="_blank" rel="noopener noreferrer">在新标签页打开</a></div>
            </div>
        `);
    } finally {
        if (attachmentPreviewAbortController === controller) attachmentPreviewAbortController = null;
    }
};

const closeAttachmentPreview = function() {
    attachmentPreviewSeq += 1;
    cleanupAttachmentPreviewResources();
    if (activeAttachmentDrawer) {
        const drawer = activeAttachmentDrawer;
        activeAttachmentDrawer = null;
        drawer.close({ restoreFocus: true, reason: 'attachment-close' });
    }
    const modal = document.getElementById('attachment-preview-modal');
    const content = document.getElementById('attachment-preview-content');
    if (modal) modal.classList.add('hidden');
    if (content) PivotSafeHtml.setHtml(content, '');
};

document.addEventListener('click', (event) => {
    const trigger = event.target.closest('[data-attachment-preview]');
    if (!trigger) return;
    const url = trigger.dataset.attachmentUrl || trigger.getAttribute('href') || '';
    if (!url) return;
    event.preventDefault();
    openAttachmentPreview(
        url,
        trigger.dataset.attachmentName || trigger.textContent || '',
        trigger.dataset.attachmentType || '',
        { trigger }
    );
});

function bindAttachmentPreviewEvents() {
    document.getElementById('attachment-preview-close')?.addEventListener('click', closeAttachmentPreview);
    document.getElementById('attachment-preview-download')?.addEventListener('click', downloadCurrentAttachment);
    document.getElementById('attachment-preview-workflow')?.addEventListener('click', () => {
        const source = { kind: 'attachment', url: currentAttachmentUrl, name: currentAttachmentName };
        closeAttachmentPreview();
        void window.Pivot.moduleApi('agent.workflowLauncher').open({ from: 'chat', source });
    });
    document.getElementById('attachment-preview-open')?.addEventListener('click', (event) => {
        event.preventDefault();
        downloadCurrentAttachment();
    });
    document.getElementById('attachment-preview-modal')?.addEventListener('click', (event) => {
        if (event.target.id === 'attachment-preview-modal') closeAttachmentPreview();
    });
    document.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        const modal = document.getElementById('attachment-preview-modal');
        if (modal && !modal.classList.contains('hidden')) closeAttachmentPreview();
    });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindAttachmentPreviewEvents);
} else {
    bindAttachmentPreviewEvents();
}

Pivot.exposeModule('attachmentPreview', {
    openAttachmentPreview,
    closeAttachmentPreview,
    downloadCurrentAttachment
}, ['openAttachmentPreview', 'closeAttachmentPreview', 'downloadCurrentAttachment']);
