/* HTML 源码只在无脚本、无网络、无同源权限的独立文档中预览。 */
(function () {
    'use strict';
    const cards = new Map();
    const MIN_PREVIEW_HEIGHT = 160;
    const DEFAULT_PREVIEW_HEIGHT = 480;
    const MAX_PREVIEW_HEIGHT = 2400;
    const MAX_SCALE_SOURCE_WIDTH = 1800;
    const MIN_FIT_SCALE = 0.45;
    const HEIGHT_SAFETY_BUFFER = 24;
    const PREVIEW_BASE_STYLE = '<style>:where(html,body){box-sizing:border-box;}:where(img,svg){max-width:100%;height:auto;}</style>';
    const user = () => String(window.Pivot.legacy?.currentUser?.id || 'current-page');
    const safeHtml = () => window.Pivot.legacy.PivotSafeHtml;
    function markup(pending) {
        return `<div class="code-preview-panel" aria-label="HTML 静态预览"><p class="code-preview-status" role="status">${pending ? '正在接收 HTML 源码，完整后显示预览。' : '正在准备 HTML 静态预览…'}</p><div class="code-preview-content"></div></div>`;
    }
    function current(card, state) {
        return card.isConnected && cards.get(card) === state && state.userId === user() && card.querySelector('code')?.textContent === state.source;
    }
    function dispose(card) {
        const prev = cards.get(card);
        if (prev?.resizeObserver) {
            try { prev.resizeObserver.disconnect(); } catch (_) { /* ignore */ }
        }
        if (prev?.resizeRaf) window.cancelAnimationFrame(prev.resizeRaf);
        card.querySelector('.code-preview-content')?.replaceChildren();
        cards.delete(card);
    }
    function cleanup() {
        for (const [card, state] of cards) {
            if (!card.isConnected) dispose(card);
            else if (state.userId !== user()) { dispose(card); card.textContent = '账号已切换，请重新打开当前回复。'; }
        }
    }
    // 净化静态预览 CSS 中的外部资源引用（@import / @font-face / 非 data: url），消除沙箱外联请求与控制台告警。
    function stripExternalCssText(cssText) {
        return String(cssText || '')
            .replace(/@import\b[^;{}]*(?:;|\{[^}]*\})/gi, '')
            .replace(/@font-face\s*\{[^}]*\}/gi, '')
            .replace(/image-set\s*\([^)]*\)/gi, 'none')
            .replace(/url\s*\(\s*(['"]?)(?!data:)[^)]*\1\s*\)/gi, 'none');
    }
    function sanitizePreviewCssResources(sanitizedHtml) {
        if (typeof DOMParser === 'undefined') return sanitizedHtml;
        try {
            const parsed = new DOMParser().parseFromString(sanitizedHtml, 'text/html');
            for (const styleNode of parsed.querySelectorAll('style')) {
                styleNode.textContent = stripExternalCssText(styleNode.textContent || '');
            }
            for (const styled of parsed.querySelectorAll('[style]')) {
                styled.setAttribute('style', stripExternalCssText(styled.getAttribute('style') || ''));
            }
            return parsed.documentElement ? parsed.documentElement.outerHTML : sanitizedHtml;
        } catch (_) {
            return sanitizedHtml;
        }
    }
    // 测量阶段彻底剥离外部/同源资源引用与视口高度撑高，确保零网络请求且不夸大空白高度。
    function stripUnsafeMeasureCss(cssText) {
        return String(cssText || '')
            .replace(/@import\b[^;{}]*(?:;|\{[^}]*\})/gi, '')
            .replace(/@font-face\s*\{[^}]*\}/gi, '')
            .replace(/(?:url|image-set)\s*\([^)]*\)/gi, 'none')
            .replace(/\b(min-height|height)\s*:\s*\d+(?:\.\d+)?(?:d|s|l)?vh\b/gi, '$1: auto')
            .replace(/(^|[\s,{>+~])html(?=$|[\s,{>+~.:[#])/gi, '$1.pivot-pm-html')
            .replace(/(^|[\s,{>+~])body(?=$|[\s,{>+~.:[#])/gi, '$1.pivot-pm-body')
            .replace(/:root\b/gi, '.pivot-pm-html');
    }
    function sanitizeMeasureInlineStyle(styleText) {
        return String(styleText || '')
            .replace(/(?:url|image-set)\s*\([^)]*\)/gi, 'none')
            .replace(/\b(min-height|height)\s*:\s*\d+(?:\.\d+)?(?:d|s|l)?vh\b/gi, '$1: auto');
    }
    // 在隔离的 closed ShadowRoot 中同步测量已净化静态 HTML 的自然宽高，避免放宽 iframe sandbox="" 安全边界。
    function measureSanitizedHtml(sanitizedHtml, availableWidth) {
        const width = Math.max(240, Math.floor(availableWidth || 0));
        if (typeof DOMParser === 'undefined' || !document.documentElement?.attachShadow && !document.createElement('div').attachShadow) {
            return { width, height: DEFAULT_PREVIEW_HEIGHT };
        }
        let host = null;
        try {
            const parsed = new DOMParser().parseFromString(sanitizedHtml, 'text/html');
            const cssParts = [];
            for (const styleNode of parsed.querySelectorAll('style')) {
                cssParts.push(stripUnsafeMeasureCss(styleNode.textContent || ''));
            }
            host = document.createElement('div');
            host.setAttribute('aria-hidden', 'true');
            host.style.cssText = `position:fixed;left:-100000px;top:0;width:${width}px;visibility:hidden;pointer-events:none;contain:layout style;z-index:-1;`;
            const shadow = host.attachShadow({ mode: 'closed' });
            const baseStyle = document.createElement('style');
            baseStyle.textContent = [
                ':host{all:initial;display:block;width:100%;}',
                '.pivot-pm-html{display:block;width:100%;box-sizing:border-box;font-family:system-ui,-apple-system,sans-serif;}',
                '.pivot-pm-body{display:flow-root;margin:8px;box-sizing:border-box;}',
                '.pivot-pm-body img,.pivot-pm-body svg{max-width:100%;height:auto;}'
            ].join('');
            shadow.appendChild(baseStyle);
            if (cssParts.length) {
                const userStyle = document.createElement('style');
                userStyle.textContent = cssParts.join('\n');
                shadow.appendChild(userStyle);
            }
            const htmlWrap = document.createElement('div');
            htmlWrap.className = 'pivot-pm-html';
            const bodyWrap = document.createElement('div');
            bodyWrap.className = 'pivot-pm-body';
            const bodyInlineStyle = parsed.body?.getAttribute?.('style');
            if (bodyInlineStyle) bodyWrap.setAttribute('style', sanitizeMeasureInlineStyle(bodyInlineStyle));
            if (parsed.body?.className) bodyWrap.className += ' ' + parsed.body.className;
            for (const node of [...(parsed.body?.childNodes || [])]) {
                if (node.nodeType === 1 && node.tagName.toLowerCase() === 'style') continue;
                const clone = document.importNode(node, true);
                if (clone.nodeType === 1) {
                    if (clone.hasAttribute?.('style')) clone.setAttribute('style', sanitizeMeasureInlineStyle(clone.getAttribute('style')));
                    clone.querySelectorAll?.('[style]').forEach(el => {
                        el.setAttribute('style', sanitizeMeasureInlineStyle(el.getAttribute('style')));
                    });
                }
                bodyWrap.appendChild(clone);
            }
            htmlWrap.appendChild(bodyWrap);
            shadow.appendChild(htmlWrap);
            document.documentElement.appendChild(host);

            const bodyStyle = getComputedStyle(bodyWrap);
            const marginX = (parseFloat(bodyStyle.marginLeft) || 0) + (parseFloat(bodyStyle.marginRight) || 0);
            const marginY = (parseFloat(bodyStyle.marginTop) || 0) + (parseFloat(bodyStyle.marginBottom) || 0);
            let naturalWidth = Math.max(width, Math.ceil(htmlWrap.scrollWidth), Math.ceil(bodyWrap.scrollWidth + marginX));
            if (naturalWidth > width + 4 && naturalWidth <= MAX_SCALE_SOURCE_WIDTH) {
                host.style.width = `${naturalWidth}px`;
            }
            const naturalHeight = Math.max(
                Math.ceil(htmlWrap.scrollHeight),
                Math.ceil(htmlWrap.getBoundingClientRect().height),
                Math.ceil(bodyWrap.scrollHeight + marginY),
                Math.ceil(bodyWrap.getBoundingClientRect().height + marginY)
            );
            return {
                width: naturalWidth,
                height: Number.isFinite(naturalHeight) && naturalHeight > 0 ? naturalHeight : DEFAULT_PREVIEW_HEIGHT
            };
        } catch (_) {
            return { width, height: DEFAULT_PREVIEW_HEIGHT };
        } finally {
            host?.remove();
        }
    }
    function applyPreviewLayout(card, state) {
        if (!current(card, state) || !state.frame || !state.stage || !state.sanitizedHtml) return;
        const container = card.querySelector('.code-preview-content');
        const availableWidth = Math.floor(container?.clientWidth || card.clientWidth || 0);
        if (availableWidth < 120) return;
        if (state.lastWidth && Math.abs(state.lastWidth - availableWidth) < 2) return;
        state.lastWidth = availableWidth;

        const measured = measureSanitizedHtml(state.sanitizedHtml, availableWidth);
        const rawHeight = measured.height + HEIGHT_SAFETY_BUFFER;
        const needsScale = measured.width > availableWidth + 4 && measured.width <= MAX_SCALE_SOURCE_WIDTH;
        const scale = needsScale ? availableWidth / measured.width : 1;

        if (needsScale && scale >= MIN_FIT_SCALE) {
            const frameHeight = Math.min(Math.round(MAX_PREVIEW_HEIGHT / scale), Math.max(MIN_PREVIEW_HEIGHT, rawHeight));
            const stageHeight = Math.min(MAX_PREVIEW_HEIGHT, Math.max(MIN_PREVIEW_HEIGHT, Math.ceil(frameHeight * scale)));
            state.stage.style.height = `${stageHeight}px`;
            state.frame.style.width = `${measured.width}px`;
            state.frame.style.height = `${frameHeight}px`;
            state.frame.style.transform = `scale(${scale.toFixed(4)})`;
            state.frame.style.transformOrigin = 'top left';
            return;
        }
        const targetHeight = Math.min(MAX_PREVIEW_HEIGHT, Math.max(MIN_PREVIEW_HEIGHT, rawHeight));
        state.stage.style.height = `${targetHeight}px`;
        state.frame.style.width = '100%';
        state.frame.style.height = `${targetHeight}px`;
        state.frame.style.transform = '';
        state.frame.style.transformOrigin = '';
    }
    function scheduleLayout(card, state, force = false) {
        if (force) state.lastWidth = 0;
        if (state.resizeRaf) window.cancelAnimationFrame(state.resizeRaf);
        state.resizeRaf = requestAnimationFrame(() => {
            state.resizeRaf = 0;
            applyPreviewLayout(card, state);
        });
    }
    function render(root = document) {
        cleanup();
        const elements = [...(root.querySelectorAll?.('[data-code-preview]') || [])];
        if (root.matches?.('[data-code-preview]')) elements.unshift(root);
        for (const card of elements) {
            const source = card.querySelector('code')?.textContent || '';
            const old = cards.get(card);
            if (old?.source === source && old.userId === user()) continue;
            dispose(card);
            const state = { source, userId: user(), sanitizedHtml: '', frame: null, stage: null, lastWidth: 0, resizeObserver: null, resizeRaf: 0 };
            cards.set(card, state);
            const status = card.querySelector('.code-preview-status');
            if (card.dataset.codePending === 'true') continue;
            try {
                if (new Blob([source]).size > 2 * 1024 * 1024) throw new Error('HTML 预览超过大小限制，请查看源码或下载文件。');
                if (!window.DOMPurify) throw new Error('安全预览组件未就绪，请刷新后重试。');
                const rawSanitized = safeHtml().sanitizeHtml(source, {
                    WHOLE_DOCUMENT: true, USE_PROFILES: { html: true, svg: true },
                    FORBID_TAGS: ['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'form', 'input', 'button', 'select', 'textarea', 'base', 'link', 'meta', 'audio', 'video', 'source', 'track'],
                    FORBID_ATTR: ['href', 'xlink:href', 'src', 'srcset', 'action', 'formaction', 'target', 'ping', 'autofocus', 'tabindex', 'poster', 'data', 'background']
                });
                const html = sanitizePreviewCssResources(rawSanitized);
                const stage = document.createElement('div');
                stage.className = 'code-preview-stage';
                const frame = document.createElement('iframe');
                frame.className = 'code-preview-frame'; frame.title = 'HTML 静态预览';
                frame.setAttribute('sandbox', ''); frame.setAttribute('referrerpolicy', 'no-referrer');
                frame.onload = () => {
                    if (!current(card, state)) return;
                    status.textContent = '静态预览：脚本和外部资源未加载；下载或保存的是原始源码。';
                    scheduleLayout(card, state, false);
                };
                const policy = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
                // 策略置于所有用户内容之前；页面 CSS 与 HTML 不进入聊天主文档。
                safeHtml().setSrcdoc(frame, `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">${PREVIEW_BASE_STYLE}${html}`);
                stage.appendChild(frame);
                const contentEl = card.querySelector('.code-preview-content');
                contentEl.replaceChildren(stage);
                state.sanitizedHtml = html;
                state.stage = stage;
                state.frame = frame;
                applyPreviewLayout(card, state);
                if (typeof window.ResizeObserver === 'function') {
                    state.resizeObserver = new window.ResizeObserver(() => scheduleLayout(card, state, false));
                    state.resizeObserver.observe(contentEl);
                }
            } catch (error) { status.textContent = `${error.message || 'HTML 预览失败。'} 可切换到源码查看。`; }
        }
    }
    document.addEventListener('click', event => {
        const trigger = event.target.closest?.('[data-code-view]');
        const card = trigger?.closest('[data-code-preview]');
        if (!card) return;
        cleanup();
        if (!card.querySelector('.code-preview-panel')) return;
        const source = trigger.dataset.codeView === 'source';
        card.querySelector('.code-preview-panel').classList.toggle('hidden', source);
        card.querySelector('.code-preview-source').classList.toggle('hidden', !source);
        card.querySelectorAll('[data-code-view]').forEach(button => button.setAttribute('aria-pressed', String(button === trigger)));
        if (!source) {
            const state = cards.get(card);
            if (state) scheduleLayout(card, state, true);
        }
    });
    let observer;
    let scheduled = false;
    function start() {
        observer = new window.MutationObserver(() => {
            if (scheduled) return;
            scheduled = true;
            requestAnimationFrame(() => { scheduled = false; render(); });
        });
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-theme'] });
        render();
    }
    if (document.body) start(); else document.addEventListener('DOMContentLoaded', start, { once: true });
    window.addEventListener('pagehide', () => { observer?.disconnect(); for (const card of cards.keys()) dispose(card); });
    window.Pivot.exposeModule('chat.codePreview', { markup, render });
})();
