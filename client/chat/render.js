// --- UI 渲染模块 Render (完整功能版) ---
/* exported appendMessage, rememberThoughtStateBeforeRender, restoreThoughtStateAfterRender, setMessageModelName -- 供对话消息与流式渲染使用 */
const ICONS = {
    user: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="white" stroke-width="2.5"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>`,
    ai: `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/></svg>`,
    copy: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
    copyIcon: `<svg class="icon-copy" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
    checkIcon: `<svg class="icon-check" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`,
    codePreview: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z"/><circle cx="12" cy="12" r="3"/></svg>`,
    codeSource: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`,
    moreVertical: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="5" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="12" cy="19" r="1.4"/></svg>`,
    handoffApps: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><path d="M14 17.5h7M17.5 14v7"/></svg>`,
    edit: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>`,
    delete: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>`,
    fork: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="5" r="3"/><circle cx="5" cy="19" r="3"/><circle cx="19" cy="19" r="3"/><path d="M12 8v3m-7 5v-2a3 3 0 0 1 3-3h8a3 3 0 0 1 3 3v2"/></svg>`,
    regenerate: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="1 4 1 10 7 10"/><polyline points="23 20 23 14 17 14"/><path d="M20.49 9A9 9 0 0 0 5.64 5.64L1 10M23 14l-4.64 4.36A9 9 0 0 1 3.51 15"/></svg>`,
    replyVersions: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>`,
    time: `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`,
    model: `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2 3 7l9 5 9-5-9-5Z"/><path d="m3 12 9 5 9-5"/><path d="m3 17 9 5 9-5"/></svg>`,
    token: `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>`,
    speed: `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>`
};

const escapeCodeHtml = (value) => window.Pivot.legacy.PivotSafeHtml
    ? window.Pivot.legacy.PivotSafeHtml.escapeHtml(value)
    : String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttrValue = (value) => window.Pivot.legacy.PivotSafeHtml
    ? window.Pivot.legacy.PivotSafeHtml.escapeAttr(value)
    : escapeCodeHtml(value).replace(/"/g, '&quot;');

function getAttachmentFormatBadge(filename = '', mimeType = '') {
    const rawName = String(filename || '').split('?')[0].split('#')[0];
    const ext = rawName.includes('.') ? rawName.split('.').pop().toLowerCase() : '';
    const mime = String(mimeType || '').toLowerCase();

    if (/^(png|jpe?g|gif|webp|bmp|avif|svg)$/.test(ext) || mime.startsWith('image/')) {
        return { text: ext ? ext.toUpperCase() : 'IMG', type: 'image' };
    }
    if (/^(docx?|dotx?)$/.test(ext) || mime.includes('word') || mime === 'application/msword') {
        return { text: ext ? ext.toUpperCase() : 'DOC', type: 'doc' };
    }
    if (/^pdf$/.test(ext) || mime === 'application/pdf') {
        return { text: 'PDF', type: 'pdf' };
    }
    if (/^(xlsx?|xls|csv|xlsm|tsv)$/.test(ext) || mime.includes('excel') || mime.includes('spreadsheet')) {
        return { text: ext ? ext.toUpperCase() : 'XLS', type: 'excel' };
    }
    if (/^(pptx?|ppt|potx?)$/.test(ext) || mime.includes('powerpoint') || mime.includes('presentation')) {
        return { text: ext ? ext.toUpperCase() : 'PPT', type: 'ppt' };
    }
    if (/^(txt|text|log|ini|conf)$/.test(ext) || mime.startsWith('text/plain')) {
        return { text: ext ? ext.toUpperCase() : 'TXT', type: 'text' };
    }
    if (/^(md|markdown)$/.test(ext)) {
        return { text: 'MD', type: 'md' };
    }
    if (/^(zip|rar|7z|tar|gz|bz2|xz)$/.test(ext) || mime.includes('zip') || mime.includes('compressed') || mime.includes('archive')) {
        return { text: ext ? ext.toUpperCase() : 'ZIP', type: 'zip' };
    }
    if (/^(js|ts|jsx|tsx|py|java|c|cpp|cs|go|rs|php|rb|swift|kt|sh|bat|cmd|sql|html?|css|json|xml|yaml|yml)$/.test(ext)) {
        return { text: ext.toUpperCase().slice(0, 4), type: 'code' };
    }
    if (ext && ext.length <= 4) {
        return { text: ext.toUpperCase(), type: 'other' };
    }
    return { text: 'FILE', type: 'other' };
}
if (typeof window !== 'undefined' && window.Pivot?.legacy) {
    window.Pivot.legacy.getAttachmentFormatBadge = getAttachmentFormatBadge;
}
const PROSE_CODE_LANGUAGES = new Set([
    'markdown', 'md', 'mdown', 'gfm', 'commonmark',
    'text', 'txt', 'plain', 'plaintext', 'text/plain'
]);
const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const highlightCache = new Map();
const HIGHLIGHT_CACHE_LIMIT = 128;
const katexCache = new Map();
const KATEX_CACHE_LIMIT = 256;
const AUTO_HIGHLIGHT_LANGUAGES = ['javascript', 'python', 'json', 'sql', 'bash', 'typescript', 'java', 'go', 'xml', 'yaml', 'ini', 'markdown'];
const OPTIONAL_VENDOR_CODE_RE = /```|~~~/;
const OPTIONAL_VENDOR_MATH_RE = /\$\$|\\\[|\\\(|(?<!\\)\$(?!\s)[^$\n]+?(?<!\s)\$(?!\d)/;

function ensureKatexStylesheet() {
    const href = '/common/vendor/katex.min.css';
    const existing = Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
        .find(link => String(link.getAttribute('href') || '').includes('katex.min.css'));
    if (existing) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = href;
        link.onload = resolve;
        link.onerror = () => reject(new Error('KaTeX 样式加载失败。'));
        document.head.appendChild(link);
    });
}

function ensureOptionalMarkdownVendors(content) {
    const source = String(content || '');
    const loader = window.Pivot?.loadScriptOnce;
    if (typeof loader !== 'function') return Promise.resolve(false);
    const tasks = [];
    if (OPTIONAL_VENDOR_CODE_RE.test(source) && typeof globalThis.hljs === 'undefined') {
        tasks.push(loader('/common/vendor/highlight.min.js'));
    }
    if (OPTIONAL_VENDOR_MATH_RE.test(source)) {
        tasks.push(ensureKatexStylesheet());
        if (typeof globalThis.katex === 'undefined') tasks.push(loader('/common/vendor/katex.min.js'));
    }
    return tasks.length ? Promise.all(tasks).then(() => true).catch(() => false) : Promise.resolve(false);
}

window.Pivot?.exposeModule?.('chat.markdownVendors', { ensureOptionalMarkdownVendors });

function cachedCodeHighlight(language, code) {
    const normalized = String(language || '').toLowerCase();
    const key = `${normalized}\n${code}`;
    const cached = highlightCache.get(key);
    if (cached) {
        highlightCache.delete(key);
        highlightCache.set(key, cached);
        return cached;
    }
    let html = escapeCodeHtml(code);
    try {
        if (normalized && hljs.getLanguage(normalized)) html = hljs.highlight(code, { language: normalized }).value;
        else if (code.length <= 4000) html = hljs.highlightAuto(code, AUTO_HIGHLIGHT_LANGUAGES).value;
    } catch (_error) { /* 使用安全转义后的文本 */ }
    if (highlightCache.size >= HIGHLIGHT_CACHE_LIMIT) highlightCache.delete(highlightCache.keys().next().value);
    highlightCache.set(key, html);
    return html;
}

function cachedKatexRender(text, displayMode) {
    const key = `${displayMode ? '1' : '0'}\n${text}`;
    const cached = katexCache.get(key);
    if (cached !== undefined) {
        katexCache.delete(key);
        katexCache.set(key, cached);
        return cached;
    }
    const html = katex.renderToString(text, { displayMode: Boolean(displayMode), throwOnError: false });
    if (katexCache.size >= KATEX_CACHE_LIMIT) katexCache.delete(katexCache.keys().next().value);
    katexCache.set(key, html);
    return html;
}

function parseChatDateTime(value) {
    if (!value) return '';
    if (value instanceof Date) return value;

    const text = String(value).trim();
    if (!text) return '';

    let normalized = text.replace(' ', 'T');
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(normalized)) {
        normalized += '+08:00';
    }

    const date = new Date(normalized);
    return Number.isNaN(date.getTime()) ? '' : date;
}

function formatChatDateTime(value) {
    const parsed = parseChatDateTime(value);
    if (!parsed) return value ? String(value).trim() : '';

    return parsed.toLocaleString('zh-CN', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    });
}

function formatChatCompactDateTime(value) {
    const parsed = parseChatDateTime(value);
    if (!parsed) return value ? String(value).trim() : '';

    const now = new Date();
    const dayKey = (date) => new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(date);
    const timeText = parsed.toLocaleTimeString('zh-CN', {
        timeZone: 'Asia/Shanghai',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    });

    if (dayKey(parsed) === dayKey(now)) return `今天 ${timeText}`;

    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    if (dayKey(parsed) === dayKey(yesterday)) return `昨天 ${timeText}`;

    const parts = new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric'
    }).formatToParts(parsed).reduce((acc, part) => {
        acc[part.type] = part.value;
        return acc;
    }, {});
    const currentYear = new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric'
    }).format(now);

    return parts.year === currentYear
        ? `${parts.month}月${parts.day}日 ${timeText}`
        : `${parts.year}年${parts.month}月${parts.day}日 ${timeText}`;
}

function formatSessionListTime(value) {
    const parsed = parseChatDateTime(value);
    if (!parsed) return value ? String(value).trim() : '';

    const now = new Date();
    const diffMs = Math.max(0, now.getTime() - parsed.getTime());
    const minuteMs = 60 * 1000;
    const hourMs = 60 * minuteMs;
    if (diffMs < minuteMs) return '刚刚';
    if (diffMs < hourMs) return `${Math.floor(diffMs / minuteMs)} 分钟`;
    if (diffMs < 24 * hourMs) return `${Math.floor(diffMs / hourMs)} 小时`;

    const dayKey = (date) => new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(date);

    const todayStart = new Date(dayKey(now) + 'T00:00:00+08:00');
    const parsedStart = new Date(dayKey(parsed) + 'T00:00:00+08:00');
    const dayDiff = Math.max(1, Math.round((todayStart - parsedStart) / (24 * 60 * 60 * 1000)));
    if (dayDiff === 1) return '昨天';
    if (dayDiff <= 6) return `${dayDiff} 天`;
    if (dayDiff <= 27) return `${Math.floor(dayDiff / 7)} 周`;

    const parts = new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric'
    }).formatToParts(parsed).reduce((acc, part) => {
        acc[part.type] = part.value;
        return acc;
    }, {});
    const currentYear = new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric'
    }).format(now);
    return parts.year === currentYear ? `${parts.month}/${parts.day}` : `${parts.year}/${parts.month}/${parts.day}`;
}
function formatSessionGroupDate(value) {
    const parsed = parseChatDateTime(value);
    if (!parsed) return '更早';

    const now = new Date();
    const dayKey = (date) => new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(date);

    if (dayKey(parsed) === dayKey(now)) return '今天';

    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    if (dayKey(parsed) === dayKey(yesterday)) return '昨天';

    const parts = new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric'
    }).formatToParts(parsed).reduce((acc, part) => {
        acc[part.type] = part.value;
        return acc;
    }, {});
    const currentYear = new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric'
    }).format(now);

    return parts.year === currentYear
        ? `${parts.month}月${parts.day}日`
        : `${parts.year}年${parts.month}月${parts.day}日`;
}

window.Pivot.legacy.formatChatDateTime = formatChatDateTime;
window.Pivot.legacy.formatChatCompactDateTime = formatChatCompactDateTime;
window.Pivot.legacy.formatSessionListTime = formatSessionListTime;
window.Pivot.legacy.formatSessionGroupDate = formatSessionGroupDate;

let scrollMessagesToBottomTimer = null;
let scrollMessagesToBottomUntil = 0;
let scrollMessagesToBottomObserver = null;
let scrollMessagesToBottomObserved = null;
let scrollMessagesToBottomSeq = 0;
let scrollUserInterruptBoundContainer = null;
let scrollAutoFollowPaused = false;
let scrollPointerDragging = false;
let scrollLastKnownTop = 0;

function getMessageContainerDistanceFromBottom(container) {
    if (!container) return Infinity;
    return Math.max(0, container.scrollHeight - container.scrollTop - container.clientHeight);
}

function pauseScrollAutoFollow() {
    scrollAutoFollowPaused = true;
    cancelScrollMessagesToBottom();
    window.Pivot?.moduleApi?.('chat.uxLayout')?.syncScrollBottomButton?.();
}

function resetScrollAutoFollow() {
    scrollAutoFollowPaused = false;
    scrollPointerDragging = false;
}

function cancelScrollMessagesToBottom() {
    scrollMessagesToBottomSeq += 1;
    scrollMessagesToBottomUntil = 0;
    if (scrollMessagesToBottomTimer) {
        clearInterval(scrollMessagesToBottomTimer);
        scrollMessagesToBottomTimer = null;
    }
    disconnectScrollMessagesToBottomObserver();
}

function bindScrollUserInterrupt(container) {
    if (!container || scrollUserInterruptBoundContainer === container) return;
    scrollUserInterruptBoundContainer = container;
    scrollLastKnownTop = container.scrollTop;
    container.addEventListener('wheel', (event) => {
        if (event.deltaY < 0) pauseScrollAutoFollow();
    }, { passive: true });
    container.addEventListener('touchstart', () => {
        pauseScrollAutoFollow();
    }, { passive: true });
    container.addEventListener('pointerdown', (event) => {
        // 用户拖拽滚动条或按下滚轮时立即让出滚动控制权
        if (event.target === container) {
            scrollPointerDragging = true;
            pauseScrollAutoFollow();
        }
    }, { passive: true });
    window.addEventListener('pointerup', () => { scrollPointerDragging = false; }, { passive: true });
    window.addEventListener('pointercancel', () => { scrollPointerDragging = false; }, { passive: true });
    container.addEventListener('scroll', () => {
        const currentTop = container.scrollTop;
        const distanceFromBottom = getMessageContainerDistanceFromBottom(container);
        // HTML 源码切预览或长代码块折叠会导致 scrollHeight 骤减并触发 scrollTop 被动回落，
        // 此时 distanceFromBottom 仍为 0，不能误判为用户主动向上翻阅。
        if (currentTop < scrollLastKnownTop - 2 && distanceFromBottom > 24) {
            scrollAutoFollowPaused = true;
            cancelScrollMessagesToBottom();
        } else if (scrollAutoFollowPaused && !scrollPointerDragging && distanceFromBottom <= 24) {
            scrollAutoFollowPaused = false;
        }
        if (distanceFromBottom > 48) cancelScrollMessagesToBottom();
        scrollLastKnownTop = currentTop;
    }, { passive: true });
}

function isFollowingMessageBottom(threshold = 120) {
    const container = document.getElementById('message-container');
    if (!container) return false;
    bindScrollUserInterrupt(container);
    if (scrollAutoFollowPaused || scrollPointerDragging) return false;
    return getMessageContainerDistanceFromBottom(container) <= threshold;
}

function pinMessageBottomNow() {
    const container = document.getElementById('message-container');
    if (!container) return false;
    bindScrollUserInterrupt(container);
    if (scrollAutoFollowPaused || scrollPointerDragging) return false;
    container.scrollTop = container.scrollHeight;
    scrollLastKnownTop = container.scrollTop;
    return true;
}

function followMessageBottomIfPinned(threshold = 120) {
    const container = document.getElementById('message-container');
    if (!container) return false;
    bindScrollUserInterrupt(container);
    if (scrollAutoFollowPaused || scrollPointerDragging) return false;
    if (getMessageContainerDistanceFromBottom(container) > threshold) return false;
    container.scrollTop = container.scrollHeight;
    scrollLastKnownTop = container.scrollTop;
    return true;
}

function disconnectScrollMessagesToBottomObserver() {
    if (scrollMessagesToBottomObserver) scrollMessagesToBottomObserver.disconnect();
    scrollMessagesToBottomObserver = null;
    scrollMessagesToBottomObserved = null;
}

function observeScrollMessagesToBottom(container, seq) {
    if (!container || typeof ResizeObserver === 'undefined') return;
    if (scrollMessagesToBottomObserver && scrollMessagesToBottomObserved === container) return;
    disconnectScrollMessagesToBottomObserver();
    scrollMessagesToBottomObserved = container;
    scrollMessagesToBottomObserver = new ResizeObserver(() => {
        if (seq !== scrollMessagesToBottomSeq || Date.now() > scrollMessagesToBottomUntil || scrollAutoFollowPaused) return;
        const currentContainer = document.getElementById('message-container');
        if (currentContainer) {
            currentContainer.scrollTop = currentContainer.scrollHeight;
            scrollLastKnownTop = currentContainer.scrollTop;
        }
    });
    scrollMessagesToBottomObserver.observe(container);
    Array.from(container.children || []).forEach(child => scrollMessagesToBottomObserver.observe(child));
}

window.Pivot.legacy.scrollMessagesToBottom = function(options = {}) {
    const container = document.getElementById('message-container');
    if (!container) return;
    bindScrollUserInterrupt(container);
    bindComposerClearanceObserver();
    if (options.passive) {
        followMessageBottomIfPinned(Number.isFinite(Number(options.threshold)) ? Number(options.threshold) : 48);
        return;
    }
    resetScrollAutoFollow();
    const seq = ++scrollMessagesToBottomSeq;
    const apply = () => {
        if (seq !== scrollMessagesToBottomSeq || scrollAutoFollowPaused) return;
        const currentContainer = document.getElementById('message-container');
        if (currentContainer) {
            currentContainer.scrollTop = currentContainer.scrollHeight;
            scrollLastKnownTop = currentContainer.scrollTop;
        }
    };
    apply();
    requestAnimationFrame(apply);
    requestAnimationFrame(() => requestAnimationFrame(apply));
    setTimeout(apply, 80);
    setTimeout(apply, 240);

    const duration = Number.isFinite(Number(options.duration)) ? Math.max(0, Number(options.duration)) : 120;
    if (duration <= 0) return;
    scrollMessagesToBottomUntil = Math.max(scrollMessagesToBottomUntil, Date.now() + duration);
    observeScrollMessagesToBottom(container, seq);
    if (scrollMessagesToBottomTimer) {
        clearInterval(scrollMessagesToBottomTimer);
        scrollMessagesToBottomTimer = null;
    }
    scrollMessagesToBottomTimer = setInterval(() => {
        if (seq !== scrollMessagesToBottomSeq || Date.now() >= scrollMessagesToBottomUntil || scrollAutoFollowPaused) {
            clearInterval(scrollMessagesToBottomTimer);
            scrollMessagesToBottomTimer = null;
            disconnectScrollMessagesToBottomObserver();
            return;
        }
        apply();
    }, 80);
};

window.Pivot?.exposeModule?.('chat.scroll', {
    isFollowingBottom: isFollowingMessageBottom,
    followBottomIfPinned: followMessageBottomIfPinned,
    pinBottomNow: pinMessageBottomNow,
    pauseAutoFollow: pauseScrollAutoFollow,
    resetAutoFollow: resetScrollAutoFollow,
    isAutoFollowPaused: () => scrollAutoFollowPaused
});

let composerClearanceObserver = null;
function syncComposerClearance() {
    const container = document.getElementById('message-container');
    const inputArea = document.querySelector('.chat-workspace-view .input-area') || document.querySelector('.input-area');
    if (!container || !inputArea) return;
    const height = Math.ceil(inputArea.getBoundingClientRect?.().height || inputArea.offsetHeight || 0);
    if (height <= 0) return;
    const clearance = Math.max(180, height + 28);
    const nextValue = `${clearance}px`;
    if (container.style.getPropertyValue('--chat-composer-clearance') === nextValue) return;
    const wasFollowing = isFollowingMessageBottom(160);
    container.style.setProperty('--chat-composer-clearance', nextValue);
    if (wasFollowing) {
        container.scrollTop = container.scrollHeight;
        scrollLastKnownTop = container.scrollTop;
    }
}

function bindComposerClearanceObserver() {
    if (composerClearanceObserver || typeof ResizeObserver === 'undefined') return;
    const inputArea = document.querySelector('.chat-workspace-view .input-area') || document.querySelector('.input-area');
    if (!inputArea) return;
    composerClearanceObserver = new ResizeObserver(() => syncComposerClearance());
    composerClearanceObserver.observe(inputArea);
    syncComposerClearance();
}

if (typeof document !== 'undefined' && typeof document.getElementById === 'function') {
    if (document.readyState === 'loading') {
        document.addEventListener?.('DOMContentLoaded', () => {
            bindScrollUserInterrupt(document.getElementById('message-container'));
            bindComposerClearanceObserver();
        });
    } else {
        bindScrollUserInterrupt(document.getElementById('message-container'));
        bindComposerClearanceObserver();
    }
}
function pivotChartMarkup(raw) {
    return `<div class="pivot-echart-block" data-pivot-echart="${escapeAttrValue(raw)}"><div class="pivot-echart-title">图表</div><div class="pivot-echart-canvas"></div><canvas height="300"></canvas><pre class="pivot-echart-error-text"></pre></div>`;
}

const PIVOT_CHART_TYPE_LABELS = Object.freeze({
    bar: '柱状图',
    line: '折线图',
    area: '面积图',
    pie: '饼图'
});

function compactChartCardErrorText(raw) {
    const text = String(raw || '').trim();
    if (!text) return '图表配置为空';
    return text.length > 360 ? `${text.slice(0, 360)}\n...` : text;
}

function pivotChartCardMarkup(raw) {
    const spec = typeof normalizePivotChartSpec === 'function' ? normalizePivotChartSpec(raw) : null;
    const safeRaw = escapeAttrValue(raw);
    if (!spec) {
        return `<div class="pivot-echart-block is-error" data-pivot-echart="${safeRaw}"><div class="pivot-echart-title">图表渲染失败</div><pre class="pivot-echart-error-text">${escapeCodeHtml(compactChartCardErrorText(raw))}</pre></div>`;
    }
    const titleText = String(spec.title || '数据图表').trim().slice(0, 120) || '数据图表';
    const badgeText = PIVOT_CHART_TYPE_LABELS[spec.chartType] || '图表';
    const seriesCount = Array.isArray(spec.series) ? spec.series.length : 0;
    const labelCount = Array.isArray(spec.labels) ? spec.labels.length : 0;
    const descText = `${seriesCount} 组系列 · ${labelCount} 项数据 · 点击在右侧抽屉预览`;
    const safeTitle = escapeCodeHtml(titleText);
    const safeTitleAttr = escapeAttrValue(titleText);
    const safeDesc = escapeCodeHtml(descText);
    const safeBadge = escapeCodeHtml(badgeText);
    return `<section class="pivot-echart-block chat-preview-file-card" data-pivot-echart="${safeRaw}" data-chat-chart-card="1" data-preview-filename="${safeTitleAttr}" aria-label="${safeTitleAttr}">`
        + `<button type="button" class="btn-secondary chat-preview-file-trigger" data-chat-chart-open="1" aria-expanded="false" aria-label="预览图表 ${safeTitleAttr}">`
        + `<span class="chat-preview-file-icon" data-file-icon="chart" aria-hidden="true"></span>`
        + `<span class="chat-preview-file-meta">`
        + `<span class="chat-preview-file-name" title="${safeTitleAttr}">${safeTitle}</span>`
        + `<span class="chat-preview-file-desc">${safeDesc}</span>`
        + `</span>`
        + `<span class="chat-preview-file-badge">${safeBadge}</span>`
        + `<span class="chat-preview-file-action" aria-hidden="true">预览</span>`
        + `</button>`
        + `</section>`;
}

const customRenderer = new marked.Renderer();
let markdownIsStreaming = false;
let markdownHasDiagramFiles = false;
customRenderer.code = (code, infostring, _escaped) => {
    const raw = typeof code === 'object' && code !== null ? code.raw || '' : '';
    if (typeof code === 'object' && code !== null) {
        infostring = code.lang || code.info || '';
        code = code.text || code.raw || '';
    }
    const language = String(infostring || '').trim().split(/\s+/)[0];
    const normalizedLanguage = language.toLowerCase();
    const extension = window.Pivot?.moduleApi?.('chat.codeFormats')?.extensionForLanguage?.(normalizedLanguage);
    const pending = markdownIsStreaming && !/(?:^|\n)\s*(?:`{3,}|~{3,})\s*$/.test(raw.trimEnd());
    const formats = window.Pivot?.moduleApi?.('chat.officeData')?.formats;
    if (formats && Object.hasOwn(formats, normalizedLanguage) && window.Pivot.moduleApi('chat.office')?.render) {
        const fence = raw.trimStart().match(/^(`{3,}|~{3,})/)?.[1];
        const end = raw.trimEnd().split('\n').at(-1).trim();
        const incomplete = !fence || !end.startsWith(fence) || !/^(`+|~+)$/.test(end);
        const waiting = markdownIsStreaming && incomplete;
        const office = window.Pivot.moduleApi('chat.office');
        if (office?.cardMarkup) {
            return office.cardMarkup(code, { language: normalizedLanguage, incomplete, pending: waiting });
        }
        return `<div class="chat-office-block" data-chat-office="${normalizedLanguage}" data-incomplete="${incomplete}" data-code-pending="${waiting}"><p role="status">${waiting ? '正在接收文稿…' : '正在准备文稿…'}</p><pre hidden><code>${escapeCodeHtml(code)}</code></pre></div>`;
    }
    if (normalizedLanguage === 'pivot-ppt' && window.Pivot?.moduleApi?.('chat.presentations')?.render) {
        const presentations = window.Pivot.moduleApi('chat.presentations');
        if (presentations?.cardMarkup) {
            return presentations.cardMarkup(code, { pending });
        }
        return `<div class="chat-ppt-block" data-chat-ppt data-code-pending="${pending}"><p role="status">${pending ? '正在接收逐页内容…' : '正在准备文稿…'}</p><pre hidden><code>${escapeCodeHtml(code)}</code></pre></div>`;
    }
    if (['mermaid', 'mmd', 'svg'].includes(normalizedLanguage) || extension === 'svg') {
        const diagram = window.Pivot?.moduleApi?.('chat.mermaid');
        if (diagram?.markup) return diagram.markup(code, { language: extension === 'svg' ? 'svg' : normalizedLanguage, resultFiles: markdownHasDiagramFiles, pending });
    }
    const chartLanguages = new Set(['pivot-echart', 'pivot-chart', 'chart', 'charts']);
    const isRenderableChart = normalizedLanguage === 'pivot-echart' || (chartLanguages.has(normalizedLanguage) && normalizePivotChartSpec(code));
    if (isRenderableChart) {
        if (window.Pivot.legacy._deferPivotCharts) return '';
        return pivotChartCardMarkup(code);
    }
    const preview = extension === 'html' ? window.Pivot?.moduleApi?.('chat.codePreview') : null;
    if (preview?.cardMarkup) {
        return preview.cardMarkup(code, { language: normalizedLanguage || 'html', pending });
    }
    const languageLabel = language || '纯文本';
    let codeHtml;
    const wrapProseCode = PROSE_CODE_LANGUAGES.has(normalizedLanguage);
    // 流式尚未闭合的代码块跳过语法高亮与缓存写入，避免逐帧反复执行 highlightAuto 并冲刷已完成块的缓存
    if (wrapProseCode || pending) {
        codeHtml = escapeCodeHtml(code);
    } else if (typeof hljs !== 'undefined') {
        codeHtml = cachedCodeHighlight(language, code);
    } else { codeHtml = escapeCodeHtml(code); }

    return `
        <div class="code-block${wrapProseCode ? ' code-block-wrap' : ''}${preview?.markup ? ' code-preview-block' : ''}" data-code-language="${escapeAttrValue(normalizedLanguage || 'code')}"${preview?.markup ? ` data-code-preview data-code-pending="${pending}"` : ''}>
            <div class="code-toolbar">
                <span class="code-language">${escapeCodeHtml(languageLabel)}</span>
                <div class="code-toolbar-actions">
                    ${preview?.markup ? `<button type="button" class="btn-secondary code-icon-btn" data-code-view="preview" aria-pressed="true" title="预览" aria-label="预览">${ICONS.codePreview}</button><button type="button" class="btn-secondary code-icon-btn" data-code-view="source" aria-pressed="false" title="源码" aria-label="源码">${ICONS.codeSource}</button>` : ''}
                    <button type="button" class="btn-secondary code-icon-btn code-copy-btn" title="复制代码" aria-label="复制代码">
                        ${ICONS.copyIcon}${ICONS.checkIcon}
                    </button>
                    <button type="button" class="btn-secondary code-icon-btn code-more-btn" data-code-more="1" title="更多操作" aria-label="更多操作" aria-haspopup="menu" aria-expanded="false">
                        ${ICONS.moreVertical}
                    </button>
                </div>
            </div>
            <div class="code-more-menu" role="menu" aria-label="更多代码操作" hidden>
                <button type="button" class="btn-secondary code-more-item" role="menuitem" data-code-ux="wrap" aria-pressed="false"${preview?.markup ? ' hidden' : ''}><span>自动换行</span><small class="code-more-hint"></small></button>
                <button type="button" class="btn-secondary code-more-item code-download-btn" role="menuitem" title="下载源码文件"><span>${preview?.markup ? '下载源码' : '下载文件'}</span></button>
                ${preview?.markup ? '<button type="button" class="btn-secondary code-more-item code-download-offline-btn" role="menuitem" data-code-sandbox="download-offline" title="打包内置库并下载可离线运行的 HTML" hidden><span>下载离线版</span></button>' : ''}
            </div>
            ${preview?.markup ? preview.markup(pending) : ''}
            <pre${preview?.markup ? ' class="code-preview-source hidden"' : ''}><code class="hljs ${language ? `language-${escapeAttrValue(language)}` : ''}">${codeHtml}</code></pre>
        </div>
    `;
};

function extractAttachmentBasename(name) {
    const clean = String(name || '').replace(/\\([\\[\]])/g, '$1').trim();
    const parts = clean.split(/[\\/]+/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : clean;
}

function extractAttachmentNamesFromText(raw) {
    const text = String(raw || '').split(/\n---\s*\n【参考文档/)[0];
    const names = [];
    const seen = new Set();
    const pushName = value => {
        const base = extractAttachmentBasename(value);
        if (base && !seen.has(base)) {
            seen.add(base);
            names.push(base);
        }
    };
    for (const match of text.matchAll(/!\[([^\]]*)\]\((?:\/uploads\/|\/api\/attachments\/)[^)\s]*\)?/g)) {
        pushName(match[1] || '图片');
    }
    for (const match of text.matchAll(/\[(?:附件|文件)\s*[:：]\s*((?:\\.|[^\]])+)\]\((?:\/uploads\/|\/api\/attachments\/)[^)\s]*\)?/g)) {
        pushName(match[1]);
    }
    return names;
}

function sanitizeMessageSummaryText(raw, { stripAttachments = false } = {}) {
    let text = String(raw || '');
    if (!text) return '';
    text = text.split(/\n---\s*\n【参考文档/)[0];
    text = text.replace(/<(thought|think|thinking)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, ' ');
    text = text.replace(/!\[([^\]]*)\]\((?:\/uploads\/|\/api\/attachments\/)[^)\s]*\)?/g, (_, alt) => {
        if (stripAttachments) return ' ';
        const name = extractAttachmentBasename(alt);
        return name ? `图片：${name}` : '图片';
    });
    text = text.replace(/\[(?:附件|文件)\s*[:：]\s*((?:\\.|[^\]])+)\]\((?:\/uploads\/|\/api\/attachments\/)[^)\s]*\)?/g, (_, name) => {
        if (stripAttachments) return ' ';
        const base = extractAttachmentBasename(name);
        return base || '附件';
    });
    text = text.replace(/\[((?:\\.|[^\]])+)\]\((?:\/uploads\/|\/api\/attachments\/)[^)\s]*\)?/g, (_, label) => {
        if (stripAttachments) return ' ';
        return extractAttachmentBasename(label);
    });
    text = text.replace(/\[((?:\\.|[^\]])+)\]\(https?:\/\/[^)\s]+\)/g, '$1');
    text = text.replace(/(?:\/uploads\/|\/api\/attachments\/)[^\s)\]]+/g, '');
    return text.replace(/[`*_#>|~]/g, ' ').replace(/\s+/g, ' ').trim();
}

window.Pivot?.exposeModule?.('chat.text', {
    extractAttachmentBasename,
    extractAttachmentNamesFromText,
    sanitizeMessageSummaryText
});

customRenderer.link = function (href, title, text) {
    let labelHtml;
    if (typeof href === 'object' && href !== null) {
        labelHtml = this.parser.parseInline(href.tokens || []);
        text = href.text; title = href.title; href = href.href;
    }
    const safeText = text || ''; const safeHref = escapeAttrValue(href || '#'); const safeTitle = escapeAttrValue(title || '');
    const svgDownload = /^\/api\/agents\/renditions\/([1-9]\d{0,18})\/download$/u.exec(href || '');
    if (svgDownload && safeText === '下载 SVG') {
        return `<button type="button" class="btn-secondary btn-sm" data-chat-svg-download="${svgDownload[1]}">下载 SVG</button>`;
    }
    const isDoc = safeText.includes('附件:') || safeText.includes('文件:') || /\.(pdf|docx?|xlsx?|xls|csv|pptx?|ppt|txt|log|md|markdown|zip|rar|7z|tar|gz|json|ya?ml|py|js|ts|sh|sql|png|jpe?g|gif|webp|bmp|avif)$/i.test(safeText) || /\.(pdf|docx?|xlsx?|xls|csv|pptx?|ppt|txt|log|md|markdown|zip|rar|7z|tar|gz|json|ya?ml|py|js|ts|sh|sql|png|jpe?g|gif|webp|bmp|avif)$/i.test(safeHref);
    if (isDoc) {
        const rawDocName = safeText.replace(/^附件\s*[:：]\s*/i, '').replace(/^文件\s*[:：]\s*/i, '').trim();
        const displayDocName = extractAttachmentBasename(rawDocName) || rawDocName;
        const docName = escapeCodeHtml(displayDocName);
        const safeDocTitle = escapeAttrValue(rawDocName);
        const badge = getAttachmentFormatBadge(displayDocName);
        const isImage = badge.type === 'image';
        return `
            <a href="${safeHref}" target="_blank" rel="noopener noreferrer" class="doc-card-link" title="${safeDocTitle}" data-attachment-preview data-attachment-url="${safeHref}" data-attachment-name="${escapeAttrValue(displayDocName)}" data-attachment-type="${escapeAttrValue(badge.type === 'pdf' ? 'application/pdf' : (isImage ? 'image' : ''))}">
                <div class="doc-card">
                    <span class="doc-format-tag doc-format-${escapeAttrValue(badge.type)}">${escapeCodeHtml(badge.text)}</span>
                    <div class="doc-info"><div class="doc-name" title="${safeDocTitle}">${docName}</div></div>
                </div>
            </a>
        `;
    }
    return `<a href="${safeHref}" target="_blank" rel="noopener noreferrer" title="${safeTitle}">${labelHtml ?? escapeCodeHtml(safeText)}</a>`;
};

customRenderer.image = (href, title, text) => {
    if (typeof href === 'object' && href !== null) { text = href.text; title = href.title; href = href.href; }
    const safeHref = escapeAttrValue(href || '');
    const safeTitle = escapeAttrValue(title || '');
    const rawText = String(text || '').trim();
    const isAttachment = safeHref.includes('/api/attachments/') || safeHref.includes('/upload') || /\.(png|jpe?g|gif|webp|bmp|avif)(?:[?#].*)?$/i.test(safeHref);
    if (isAttachment) {
        const imageName = rawText || '图片附件';
        const displayImageName = extractAttachmentBasename(imageName) || '图片附件';
        const docName = escapeCodeHtml(displayImageName);
        const safeDocTitle = escapeAttrValue(imageName);
        const badge = getAttachmentFormatBadge(displayImageName, 'image');
        return `
            <a href="${safeHref}" target="_blank" rel="noopener noreferrer" class="doc-card-link" title="${safeDocTitle}" data-attachment-preview data-attachment-url="${safeHref}" data-attachment-name="${escapeAttrValue(displayImageName)}" data-attachment-type="image">
                <div class="doc-card">
                    <span class="doc-format-tag doc-format-${escapeAttrValue(badge.type)}">${escapeCodeHtml(badge.text)}</span>
                    <div class="doc-info"><div class="doc-name" title="${safeDocTitle}">${docName}</div></div>
                </div>
            </a>
        `;
    }
    const safeText = escapeAttrValue(rawText || '图片附件');
    const titleAttr = safeTitle ? ` title="${safeTitle}"` : '';
    return `<img class="message-image" src="${safeHref}" alt="${safeText}" loading="lazy"${titleAttr}>`;
};

// 移除 customRenderer.table，让 marked 默认处理表格生成

function stripInternalReferenceText(content) {
    if (!content) return '';
    let text = String(content);
    text = text.replace(/\n{0,2}---\n【参考文档:[^\n]*】[\s\S]*?(?=(?:\n{1,2}---\n【参考文档:|$))/g, '');
    text = text.replace(/\n{0,2}---\s*$/g, '');
    text = text.replace(/\*?本审计包由\s*Pivot\s*自动化控制面于[^*]*?受控于平台访问审计。\*?/g, '');
    return text.trim();
}

function getDisplayContent(role, content) {
    return role === 'user' ? stripInternalReferenceText(content) : content;
}

const OFFICIAL_SIGNOFF_DATE_PATTERN = /^(?:\d{4}年\d{1,2}月\d{1,2}日|\d{4}[./-]\d{1,2}[./-]\d{1,2}|[〇○一二三四五六七八九十零]{2,}年[〇○一二三四五六七八九十零]{1,3}月[〇○一二三四五六七八九十零]{1,3}日)$/;
const OFFICIAL_SIGNOFF_ORGANIZATION_PATTERN = /(?:委员会|人民政府|政府|办公室|办事处|集团|总公司|分公司|公司|中心|机关|党支部|工会|局|厅|部|司|处|所|院|校|学校|大学|银行|协会|商会|支队|总队|大队|中队|站|厂|社|村|镇|街道)$/;
const MARKDOWN_INDENTED_CODE_PATTERN = /^(?: {4,}| {0,3}\t)/;

function isOfficialSignoffOrganization(value) {
    const text = String(value || '').replace(/\s+/g, '');
    return text.length >= 2
        && text.length <= 80
        && /[\u4e00-\u9fff]/.test(text)
        && OFFICIAL_SIGNOFF_ORGANIZATION_PATTERN.test(text);
}

function normalizeIndentedOfficialSignoff(content) {
    const lines = String(content || '').split(/\r?\n/);
    let dateIndex = lines.length - 1;
    while (dateIndex >= 0 && !lines[dateIndex].trim()) dateIndex -= 1;
    if (dateIndex < 1) return String(content || '');

    const organizationIndex = dateIndex - 1;
    const organization = lines[organizationIndex].trim();
    const date = lines[dateIndex].trim();
    if (!OFFICIAL_SIGNOFF_DATE_PATTERN.test(date)
        || !isOfficialSignoffOrganization(organization)
        || !MARKDOWN_INDENTED_CODE_PATTERN.test(lines[organizationIndex])
        || !MARKDOWN_INDENTED_CODE_PATTERN.test(lines[dateIndex])) {
        return String(content || '');
    }

    // 公文落款常用空格右对齐；该缩进在 Markdown 中会被解析为代码块。
    // 仅转换消息末尾的“落款单位 + 成文日期”组合，避免影响真实代码。
    lines.splice(
        organizationIndex,
        2,
        `<div class="official-document-signoff">${escapeCodeHtml(organization)}<br>${escapeCodeHtml(date)}</div>`
    );
    return lines.join('\n');
}

function preventAccidentalSetextHeadings(content) {
    return String(content || '').replace(/([^\r\n]+)\r?\n[ \t]*([-=_*]{3,})[ \t]*(?=\r?\n|$)/g, (match, line, divider) => {
        const trimmed = line.trim();
        if (/[\u3000-\u303F\uFF00-\uFFEF。，、；：？！…—～“”‘’（）《》【】)\]}>.?!,;:]/.test(trimmed)
            || trimmed.length > 36
            || trimmed.startsWith('【')
            || trimmed.startsWith('#')
            || trimmed.includes('\t')) {
            return `${line}\n\n${divider}`;
        }
        return match;
    });
}

function normalizeMarkdown(content) {
    return String(content).split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/g).map((block) => {
        if (/^(```|~~~)/.test(block)) return block;
        return preventAccidentalSetextHeadings(normalizeIndentedOfficialSignoff(block));
    }).join('');
}

function unwrapSingleMarkdownFence(content) {
    const original = String(content || '');
    const text = original.trim();
    const opening = text.match(/^(`{3,}|~{3,})[ \t]*([^\r\n]*)\r?\n?/);
    if (!opening) return original;

    const language = String(opening[2] || '').trim().split(/\s+/)[0].toLowerCase();
    if (!PROSE_CODE_LANGUAGES.has(language)) return original;

    const marker = opening[1][0];
    const fenceLength = opening[1].length;
    const body = text.slice(opening[0].length);
    const closingFence = new RegExp(`\\r?\\n${escapeRegExp(marker)}{${fenceLength},}[ \\t]*$`);
    const closing = closingFence.exec(body);
    if (closing) return body.slice(0, closing.index).trim();

    const anyClosingFence = new RegExp(`(^|\\r?\\n)${escapeRegExp(marker)}{${fenceLength},}[ \\t]*(\\r?\\n|$)`);
    if (anyClosingFence.test(body)) return original;
    return body.trim();
}

// --- 数学公式与思考块扩展配置 (KaTeX + Marked) ---
if (typeof marked !== 'undefined') {
    // 1. 行内数学公式 $...$ 与 \(...\)（遵循 Pandoc 边界规则，避免 $100 到 $200 误触发公式）
    const inlineMath = {
        name: 'inlineMath',
        level: 'inline',
        start(src) {
            const dollarIndex = src.indexOf('$');
            const parenIndex = src.indexOf('\\(');
            if (dollarIndex === -1) return parenIndex;
            if (parenIndex === -1) return dollarIndex;
            return Math.min(dollarIndex, parenIndex);
        },
        tokenizer(src) {
            const parenMatch = /^\\\(([^\n]+?)\\\)/.exec(src);
            if (parenMatch) {
                const text = parenMatch[1].trim();
                if (text) return { type: 'inlineMath', raw: parenMatch[0], text };
            }
            const dollarMatch = /^\$(?!\$)(?!\s)((?:\\\$|[^$\n])+?)(?<!\s)\$(?!\d)/.exec(src);
            if (dollarMatch) {
                return { type: 'inlineMath', raw: dollarMatch[0], text: dollarMatch[1].replace(/\\(\$)/g, '$').trim() };
            }
        },
        renderer(token) {
            if (typeof katex === 'undefined') return token.raw;
            try {
                return cachedKatexRender(token.text, false);
            } catch (e) { return token.raw; }
        }
    };

    // 2. 块级数学公式 $$...$$ 与 \[...\]
    const blockMath = {
        name: 'blockMath',
        level: 'block',
        start(src) {
            const dollarIndex = src.indexOf('$$');
            const bracketIndex = src.indexOf('\\[');
            if (dollarIndex === -1) return bracketIndex;
            if (bracketIndex === -1) return dollarIndex;
            return Math.min(dollarIndex, bracketIndex);
        },
        tokenizer(src) {
            const dollarMatch = /^\$\$\s*([\s\S]+?)\s*\$\$/.exec(src);
            if (dollarMatch) {
                return { type: 'blockMath', raw: dollarMatch[0], text: dollarMatch[1].trim() };
            }
            const bracketMatch = /^\\\[\s*([\s\S]+?)\s*\\\]/.exec(src);
            if (bracketMatch) {
                return { type: 'blockMath', raw: bracketMatch[0], text: bracketMatch[1].trim() };
            }
        },
        renderer(token) {
            if (typeof katex === 'undefined') return token.raw;
            try {
                return `<div class="math-block">${cachedKatexRender(token.text, true)}</div>`;
            } catch (e) { return token.raw; }
        }
    };

    // 3. 思考块 <thought>...</thought>, <think>...</think>, <thinking>...</thinking>
    const thoughtBlock = {
        name: 'thought',
        level: 'block',
        start(src) {
            const match = src.match(/<(thought|think|thinking)>/i);
            return match ? match.index : -1;
        },
        tokenizer(src) {
            const rule = /^<(thought|think|thinking)>([\s\S]*?)(?:<\/\1>|$)/i;
            const match = rule.exec(src);
            if (match) {
                const tag = match[1];
                return {
                    type: 'thought',
                    raw: match[0],
                    text: match[2].trim(),
                    isClosed: new RegExp(`</${tag}>`, 'i').test(match[0])
                };
            }
        },
        renderer(token) {
            // 空的已闭合思考块不渲染，避免出现多余的空白折叠卡片
            if (token.isClosed && !token.text) return '';
            const isOpen = Boolean(window.Pivot.legacy._tempThoughtStates && window.Pivot.legacy._tempThoughtStates[window.Pivot.legacy._tempThoughtCounter++]);
            const isActivelyThinking = !token.isClosed && markdownIsStreaming;
            const thinkingClass = isActivelyThinking ? ' thinking' : '';
            const summary = token.isClosed
                ? '模型思考内容'
                : (isActivelyThinking ? '模型正在思考' : '模型思考内容（未完成）');
            const thoughtHtml = renderMarkdown(token.text, {
                streaming: Boolean(this.parser.options.pivotStreamingTail),
                recoverEmphasis: Boolean(this.parser.options.pivotRecoverEmphasis)
            });
            return `<div class="thought-block${thinkingClass}${isOpen ? ' is-open' : ''}"><div role="button" tabindex="0" aria-expanded="${isOpen ? 'true' : 'false'}" class="thought-summary">${summary}</div><div class="thought-content-wrapper"><div class="thought-content-inner"><div class="thought-content">${thoughtHtml}</div></div></div></div>`;
        }
    };

    marked.use({ extensions: [inlineMath, blockMath, thoughtBlock] });
}

function renderMarkdown(content, options = {}) {
    if (!content) return '';
    void ensureOptionalMarkdownVendors(content);
    const hasDeferOption = options && Object.prototype.hasOwnProperty.call(options, 'deferPivotCharts');
    const previousDefer = window.Pivot.legacy._deferPivotCharts;
    if (hasDeferOption) window.Pivot.legacy._deferPivotCharts = Boolean(options.deferPivotCharts);
    const safeContent = String(content || '')
        .replace(/PIVOT_(WORLD_STATE|MCP_TOOL_RESULT|AGENT_CONTROL)_BEGIN[\s\S]*?PIVOT_\1_END/gi, '\n')
        .replace(/PIVOT_(?:WORLD_STATE|MCP_TOOL_RESULT|AGENT_CONTROL)_BEGIN[\s\S]*$/gi, '')
        .replace(/^\s*PIVOT_(?:WORLD_STATE|MCP_TOOL_RESULT|AGENT_CONTROL)_(?:BEGIN|END)\s*$/gim, '');
    const normalizedContent = normalizeMarkdown(options.fragment ? safeContent : unwrapSingleMarkdownFence(safeContent));
    const previousStreaming = markdownIsStreaming;
    const previousDiagramFiles = markdownHasDiagramFiles;
    markdownIsStreaming = Boolean(options.streaming);
    markdownHasDiagramFiles = Boolean(options.diagramResultFiles);
    let rawHtml;
    try {
        rawHtml = marked.parse(normalizedContent, {
            renderer: customRenderer, breaks: true, gfm: true,
            pivotStreamingTail: options.streaming ? normalizedContent.trimEnd() : null,
            pivotRecoverEmphasis: Boolean(options.recoverEmphasis)
        });
    } finally { markdownIsStreaming = previousStreaming; markdownHasDiagramFiles = previousDiagramFiles; }

    // 为生成的表格统一包裹外部滚动容器，彻底规避 marked 渲染器 API 版本兼容性问题
    rawHtml = rawHtml.replace(/<table>/g, '<div class="table-wrapper"><table>').replace(/<\/table>/g, '</table></div>');
    // 为表格滚动容器补充悬停悬浮图标工具栏（TSV 复制可直接粘贴到 Excel）
    rawHtml = rawHtml.replace(/<div class="table-wrapper">/g, `<div class="table-wrapper"><div class="table-toolbar" role="toolbar" aria-label="表格操作"><button type="button" class="btn-secondary table-icon-btn table-copy-btn" title="复制表格" aria-label="复制表格">${ICONS.copyIcon}${ICONS.checkIcon}</button></div>`);

    // 所有调用方通过 PivotSafeHtml.setHtml/prependHtml 写入 DOM；在那里只消毒
    // 一次，且与 Markdown 的 MathML/详情白名单使用同一配置。
    if (hasDeferOption) window.Pivot.legacy._deferPivotCharts = previousDefer;
    return rawHtml;
}

if (window.Pivot && window.Pivot.legacy) {
    window.Pivot.legacy.renderMarkdown = renderMarkdown;
    window.Pivot.exposeModule?.('chat.markdown', {
        chartMarkup: pivotChartMarkup,
        chartCardMarkup: pivotChartCardMarkup
    });
}


