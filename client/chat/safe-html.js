/* 前端 HTML 安全辅助函数 */
let PivotSafeHtml;

(function () {
    // Markdown 渲染出的详情、数学 MathML 和受控 SVG 属性在所有安全插入点使用
    // 同一份白名单，避免“先消毒一次、插入前又用另一份规则消毒”的语义分叉。
    const MARKDOWN_SAFE_OPTIONS = Object.freeze({
        ADD_TAGS: [
            'details', 'summary', 'thought', 'math', 'annotation', 'semantics', 'mrow', 'mi', 'mn', 'mo',
            'msup', 'msub', 'mfrac', 'mover', 'munder', 'munderover', 'mtable', 'mtr', 'mtd', 'msqrt', 'mroot',
            'mspace', 'mtext', 'mstyle', 'merror'
        ],
        ADD_ATTR: ['class', 'open', 'type', 'title', 'aria-label', 'encoding', 'display', 'viewBox', 'd', 'xmlns', 'src', 'alt', 'href', 'target', 'rel']
    });

    // 仅允许显式传入 WHOLE_DOCUMENT（如隔离 iframe 静态预览）或 allowStyle（如隔离 SVG 图片文档）
    // 且仅限 sanitizeHtml() 返回字符串时保留 <style>；
    // 主文档内所有 Markdown/消息渲染（含 setHtml/prependHtml/appendHtml）必须剥离 <style>，防止模型输出污染全站样式。
    const sanitizeOptions = (options = {}, { allowIsolatedStyle = false } = {}) => {
        const { allowStyle, ...rest } = options || {};
        const merged = { ...MARKDOWN_SAFE_OPTIONS, ...rest };
        const keepStyle = allowIsolatedStyle && (Boolean(merged.WHOLE_DOCUMENT) || Boolean(allowStyle));
        if (!keepStyle) {
            const forbid = Array.isArray(merged.FORBID_TAGS) ? merged.FORBID_TAGS : [];
            if (!forbid.includes('style')) merged.FORBID_TAGS = [...forbid, 'style'];
        }
        return merged;
    };
    const escapeHtml = (value) => String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');

    const escapeAttr = (value) => escapeHtml(value).replace(/"/g, '&quot;');

    const sanitizeHtml = (html, options = {}) => {
        const raw = String(html ?? '');
        if (!window.DOMPurify) return escapeHtml(raw);
        return DOMPurify.sanitize(raw, sanitizeOptions(options, { allowIsolatedStyle: true }));
    };

    function createContextElement(element) {
        const tagName = String(element?.tagName || 'div').toLowerCase();
        if (element?.namespaceURI && element.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
            return document.createElementNS(element.namespaceURI, tagName);
        }
        return document.createElement(tagName || 'div');
    }

    function createPlainTextNodes(raw) {
        if (typeof document !== 'undefined' && typeof document.createTextNode === 'function') {
            return [document.createTextNode(raw)];
        }
        return [];
    }

    // DOMPurify 的 RETURN_DOM_FRAGMENT 默认在 body 上下文中解析片段；
    // HTML5 规范会丢弃直接出现在 body 内的 tr/td/th/thead/tbody/col 等表格子标签。
    // 对表格及 SVG/MathML 容器在消毒前动态包裹对应最小合法父上下文、消毒后再解包，
    // 既保持全程不向 DOM 写入未消毒 innerHTML（避免预加载与 mXSS），又完整保留表格结构与样式。
    const TABLE_CONTEXT_CHAINS = Object.freeze({
        table: ['table'],
        thead: ['table', 'thead'],
        tbody: ['table', 'tbody'],
        tfoot: ['table', 'tfoot'],
        tr: ['table', 'tbody', 'tr'],
        colgroup: ['table', 'colgroup']
    });

    function sanitizeWrappedContext(raw, safeOpts, chain, tagName) {
        const openTags = chain.map(tag => `<${tag}>`).join('');
        const closeTags = chain.slice().reverse().map(tag => `</${tag}>`).join('');
        const sanitized = window.DOMPurify.sanitize(`${openTags}${raw}${closeTags}`, { ...safeOpts, RETURN_DOM_FRAGMENT: true });
        if (sanitized && typeof sanitized === 'object' && sanitized.childNodes) {
            const outer = typeof sanitized.querySelector === 'function' ? sanitized.querySelector('table') : null;
            const selector = chain[chain.length - 1];
            const container = tagName === 'table'
                ? outer
                : (outer && typeof outer.querySelector === 'function' ? outer.querySelector(selector) : null);
            if (container && container.childNodes && container.childNodes.length > 0) {
                return { nodes: Array.from(container.childNodes), plainFallback: false };
            }
            // 若向 tbody/table 写入了纯文本或非表格错误提示（如段落提示文本），
            // HTML5 解析会将其 foster-parent 到外层 table 之外，此时返回其余已消毒节点。
            const fallbackNodes = Array.from(sanitized.childNodes).filter(node => node !== outer);
            if (fallbackNodes.length > 0) {
                return { nodes: fallbackNodes, plainFallback: false };
            }
            if (container && container.childNodes) {
                return { nodes: [], plainFallback: false };
            }
        }
        return null;
    }

    function sanitizeToNodes(element, html, options = {}) {
        const raw = String(html ?? '');
        if (!raw) return { nodes: [], plainFallback: false };
        if (!window.DOMPurify || typeof window.DOMPurify.sanitize !== 'function') {
            // DOMPurify 不可用时严格 fail-closed，绝不将未消毒 HTML 交给浏览器解析。
            return { nodes: createPlainTextNodes(raw), plainFallback: true, raw };
        }
        const safeOpts = sanitizeOptions(options);
        const tagName = String(element?.tagName || 'div').toLowerCase();
        const isNonHtmlNamespace = Boolean(
            element?.namespaceURI && element.namespaceURI !== 'http://www.w3.org/1999/xhtml'
        );
        if (!isNonHtmlNamespace) {
            const chain = TABLE_CONTEXT_CHAINS[tagName];
            if (chain) {
                const wrappedResult = sanitizeWrappedContext(raw, safeOpts, chain, tagName);
                if (wrappedResult) return wrappedResult;
            }
            const sanitized = window.DOMPurify.sanitize(raw, { ...safeOpts, RETURN_DOM_FRAGMENT: true });
            if (sanitized && typeof sanitized === 'object' && sanitized.childNodes) {
                return { nodes: Array.from(sanitized.childNodes), plainFallback: false };
            }
            const scratch = createContextElement(element);
            scratch.innerHTML = String(sanitized ?? '');
            return { nodes: Array.from(scratch.childNodes), plainFallback: false };
        }
        if (element.namespaceURI === 'http://www.w3.org/2000/svg' || element.namespaceURI === 'http://www.w3.org/1998/Math/MathML') {
            const rootTag = element.namespaceURI === 'http://www.w3.org/2000/svg' ? 'svg' : 'math';
            const wrapped = `<${rootTag} xmlns="${element.namespaceURI}">${raw}</${rootTag}>`;
            const sanitized = window.DOMPurify.sanitize(wrapped, { ...safeOpts, RETURN_DOM_FRAGMENT: true });
            const container = sanitized && typeof sanitized === 'object' ? sanitized.firstElementChild : null;
            if (container && container.childNodes) {
                return { nodes: Array.from(container.childNodes), plainFallback: false };
            }
        }
        const sanitizedMarkup = String(window.DOMPurify.sanitize(raw, safeOpts) ?? '');
        const scratch = createContextElement(element);
        scratch.innerHTML = sanitizedMarkup;
        return { nodes: Array.from(scratch.childNodes), plainFallback: false };
    }

    const setHtml = (element, html, options = {}) => {
        if (!element) return;
        const result = sanitizeToNodes(element, html, options);
        if (result.plainFallback && result.nodes.length === 0) {
            element.textContent = result.raw || '';
            return;
        }
        element.replaceChildren(...result.nodes);
    };

    const prependHtml = (element, html, options = {}) => {
        if (!element) return;
        const result = sanitizeToNodes(element, html, options);
        if (result.plainFallback && result.nodes.length === 0) {
            element.textContent = (result.raw || '') + String(element.textContent || '');
            return;
        }
        element.prepend(...result.nodes);
    };

    const appendHtml = (element, html, options = {}) => {
        if (!element) return;
        const result = sanitizeToNodes(element, html, options);
        if (result.plainFallback && result.nodes.length === 0) {
            element.textContent = String(element.textContent || '') + (result.raw || '');
            return;
        }
        if (typeof element.append === 'function') {
            element.append(...result.nodes);
        } else {
            result.nodes.forEach(node => element.appendChild(node));
        }
    };

    const setSrcdoc = (iframe, html) => {
        if (!iframe) return;
        if (typeof iframe.getAttribute === 'function' && typeof iframe.setAttribute === 'function') {
            const rawSandbox = iframe.getAttribute('sandbox');
            if (rawSandbox === null) {
                // 未声明 sandbox 时默认锁定为最严格空沙箱，避免同源脚本执行。
                iframe.setAttribute('sandbox', '');
            } else {
                const tokens = rawSandbox.trim().split(/\s+/).filter(Boolean);
                const lower = tokens.map(token => token.toLowerCase());
                if (lower.includes('allow-scripts') && lower.includes('allow-same-origin')) {
                    const safeTokens = tokens.filter(token => token.toLowerCase() !== 'allow-same-origin');
                    iframe.setAttribute('sandbox', safeTokens.join(' '));
                }
            }
        }
        iframe.setAttribute('srcdoc', String(html ?? ''));
    };

    if (typeof window !== 'undefined' && !window.DOMPurify && typeof document !== 'undefined') {
        const hasScript = Array.from(document.scripts || []).some(s => (s.src || '').includes('purify.min.js'));
        if (!hasScript && (document.head || document.documentElement)) {
            const script = document.createElement('script');
            script.src = '/common/vendor/purify.min.js';
            script.async = true;
            (document.head || document.documentElement).appendChild(script);
        }
    }

    const api = {
        escapeHtml,
        escapeAttr,
        sanitizeHtml,
        setHtml,
        prependHtml,
        appendHtml,
        setSrcdoc,
        markdownSafeOptions: MARKDOWN_SAFE_OPTIONS
    };

    PivotSafeHtml = api;
    if (typeof window !== 'undefined' && window.Pivot) {
        if (window.Pivot.legacy) window.Pivot.legacy.PivotSafeHtml = api;
        window.Pivot.html = api;
    }
})();
