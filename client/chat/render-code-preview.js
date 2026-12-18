/* HTML 源码默认在无脚本、无网络、无同源权限的静态文档中预览；用户显式点击后可切入无同源、禁外联的离线交互沙箱。 */
(function () {
    'use strict';
    const cards = new Map();
    const MIN_PREVIEW_HEIGHT = 160;
    const DEFAULT_PREVIEW_HEIGHT = 480;
    const SANDBOX_MIN_HEIGHT = 360;
    const SANDBOX_CANVAS_MIN_HEIGHT = 520;
    const SANDBOX_CANVAS_MAX_HEIGHT = 760;
    const SANDBOX_CANVAS_STAGE_MAX_HEIGHT = 820;
    const SANDBOX_STAGE_MAX_HEIGHT = 1200;
    const MAX_PREVIEW_HEIGHT = 2400;
    const MAX_SCALE_SOURCE_WIDTH = 1800;
    const MAX_CANVAS_WIDTH = 4096;
    const MIN_FIT_SCALE = 0.45;
    const HEIGHT_SAFETY_BUFFER = 24;
    const PREVIEW_BASE_STYLE = '<style>:where(html,body){box-sizing:border-box;}:where(img,svg){max-width:100%;height:auto;}</style>';
    const STATIC_STATUS_TEXT = '静态预览，脚本和外部资源未加载。';

    const user = () => String(window.Pivot.legacy?.currentUser?.id || 'current-page');
    const safeHtml = () => window.Pivot.legacy.PivotSafeHtml;
    const sandboxOffline = () => window.Pivot?.moduleApi?.('chat.sandboxOffline') || null;

    function createToken() {
        try {
            if (typeof window.crypto?.randomUUID === 'function') return window.crypto.randomUUID();
        } catch (_) { /* ignore */ }
        return `sbx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    }

    function markup(pending) {
        return `<div class="code-preview-panel" aria-label="HTML 预览">`
            + `<div class="code-preview-header">`
            + `<p class="code-preview-status" role="status">${pending ? '正在接收 HTML 源码，完整后显示预览。' : '正在准备 HTML 静态预览…'}</p>`
            + `<div class="code-preview-actions"></div>`
            + `</div>`
            + `<div class="code-preview-banner hidden" role="status"></div>`
            + `<div class="code-preview-content"></div>`
            + `</div>`;
    }

    function current(card, state) {
        return card.isConnected && cards.get(card) === state && state.userId === user() && card.querySelector('code')?.textContent === state.source;
    }

    function exitPreviewFullscreen(card) {
        if (document.fullscreenElement && document.fullscreenElement === card.querySelector('.code-preview-panel')) {
            return document.exitFullscreen();
        }
    }

    async function togglePreviewFullscreen(card, state) {
        const panel = card.querySelector('.code-preview-panel');
        if (!panel) return;
        try {
            if (document.fullscreenElement === panel) {
                await exitPreviewFullscreen(card);
            } else {
                await panel.requestFullscreen();
                if (!current(card, state) || state.mode !== 'sandbox') await exitPreviewFullscreen(card);
            }
        } catch (_) {
            window.Pivot.legacy?.showToast?.('当前环境无法切换全屏，请重试或检查浏览器的全屏权限。', 'warning');
        }
    }

    function dispose(card) {
        const prev = cards.get(card);
        if (prev?.resizeObserver) {
            try { prev.resizeObserver.disconnect(); } catch (_) { /* ignore */ }
        }
        if (prev?.resizeRaf) window.cancelAnimationFrame(prev.resizeRaf);
        exitPreviewFullscreen(card)?.catch(() => {});
        card.querySelector('.code-preview-content')?.replaceChildren();
        card.querySelector('.code-preview-actions')?.replaceChildren();
        const banner = card.querySelector('.code-preview-banner');
        if (banner) {
            banner.replaceChildren();
            banner.classList.add('hidden');
            banner.classList.remove('is-error', 'is-warning');
        }
        cards.delete(card);
    }

    function cleanup() {
        for (const [card, state] of cards) {
            if (!card.isConnected) dispose(card);
            else if (state.userId !== user()) {
                dispose(card);
                card.textContent = '账号已切换，请重新打开当前回复。';
            }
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
        if (typeof DOMParser === 'undefined' || (!document.documentElement?.attachShadow && !document.createElement('div').attachShadow)) {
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
            const naturalWidth = Math.max(width, Math.ceil(htmlWrap.scrollWidth), Math.ceil(bodyWrap.scrollWidth + marginX));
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
        if (!current(card, state) || !state.frame || !state.stage) return;
        const container = card.querySelector('.code-preview-content');
        const availableWidth = Math.floor(container?.clientWidth || card.clientWidth || 0);
        if (availableWidth < 120) return;

        if (state.mode === 'sandbox') {
            if (state.fullscreen) {
                state.stage.style.height = '';
                state.frame.style.width = '100%';
                state.frame.style.height = '100%';
                state.frame.style.transform = '';
                return;
            }
            const preferredCanvasHeight = Math.max(
                SANDBOX_CANVAS_MIN_HEIGHT,
                Math.min(SANDBOX_CANVAS_MAX_HEIGHT, Math.round(availableWidth * 0.6))
            );
            if (state.sandboxContainerWidth !== availableWidth) {
                state.sandboxContainerWidth = availableWidth;
                state.sandboxMeasuredWidth = 0;
            }
            const width = Math.max(availableWidth, state.sandboxMeasuredWidth || 0);
            const scale = availableWidth / width;
            const canvas = state.analysis?.hasCanvasOrWebgl;
            const viewportCap = Math.max(
                SANDBOX_CANVAS_MAX_HEIGHT,
                Math.min(SANDBOX_CANVAS_STAGE_MAX_HEIGHT, Math.round((window.innerHeight || 900) * 0.78))
            );
            const maxStageHeight = canvas ? viewportCap : SANDBOX_STAGE_MAX_HEIGHT;
            const naturalHeight = state.sandboxMeasuredHeight || (canvas ? preferredCanvasHeight : DEFAULT_PREVIEW_HEIGHT);
            const height = Math.min(Math.floor(maxStageHeight / scale),
                Math.max(canvas ? MIN_PREVIEW_HEIGHT : SANDBOX_MIN_HEIGHT, naturalHeight));
            state.stage.style.height = `${Math.ceil(height * availableWidth / width)}px`;
            state.frame.style.width = `${width}px`;
            state.frame.style.height = `${height}px`;
            state.frame.style.transform = scale < 1 ? `scale(${scale})` : '';
            state.frame.style.transformOrigin = 'top left';
            return;
        }

        if (!state.sanitizedHtml) return;
        if (state.lastWidth && Math.abs(state.lastWidth - availableWidth) < 2) return;
        state.lastWidth = availableWidth;

        if (state.analysis?.isScriptDrivenEmpty) {
            const compactHeight = 240;
            state.stage.style.height = `${compactHeight}px`;
            state.frame.style.width = '100%';
            state.frame.style.height = `${compactHeight}px`;
            state.frame.style.transform = '';
            state.frame.style.transformOrigin = '';
            return;
        }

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
            const scrollApi = window.Pivot?.moduleApi?.('chat.scroll');
            const shouldKeepBottom = Boolean(
                !state.fullscreen
                && card.closest?.('#message-container')
                && scrollApi?.isFollowingBottom?.(120)
            );
            applyPreviewLayout(card, state);
            if (shouldKeepBottom) scrollApi.pinBottomNow?.();
        });
    }

    const SANDBOX_ACTION_ICONS = Object.freeze({
        run: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>',
        static: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"></rect></svg>',
        rerun: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>',
        fullscreen: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>',
        exitFullscreen: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 14 10 14 10 20"></polyline><polyline points="20 10 14 10 14 4"></polyline><line x1="14" y1="10" x2="21" y2="3"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>'
    });

    function createActionButton(action, label, extraClass = '') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `btn-primary code-preview-btn${extraClass ? ` ${extraClass}` : ''}`;
        btn.dataset.codeSandbox = action;
        btn.textContent = label;
        return btn;
    }

    function createIconActionButton(action, label, iconKey = action, extraClass = '') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `btn-secondary code-preview-icon-btn${extraClass ? ` ${extraClass}` : ''}`;
        btn.dataset.codeSandbox = action;
        btn.title = label;
        btn.setAttribute('aria-label', label);
        safeHtml()?.setHtml?.(btn, SANDBOX_ACTION_ICONS[iconKey] || '');
        return btn;
    }

    function updateBanner(card, state) {
        const banner = card.querySelector('.code-preview-banner');
        if (!banner) return;
        banner.replaceChildren();
        banner.classList.remove('is-error', 'is-warning');

        if (state.mode !== 'sandbox') {
            banner.classList.add('hidden');
            return;
        }

        const parts = [];
        if (state.sandboxError) {
            banner.classList.add('is-error');
            const errEl = document.createElement('div');
            errEl.className = 'code-preview-banner-line';
            errEl.textContent = `沙箱运行异常：${state.sandboxError}`;
            parts.push(errEl);
        }
        if (state.mappedLibraries?.length) {
            const names = [...new Set(state.mappedLibraries.map(item => item.name))];
            const mappedEl = document.createElement('div');
            mappedEl.className = 'code-preview-banner-line';
            mappedEl.textContent = `已使用内置库：${names.join('、')}`;
            parts.push(mappedEl);
        }
        if (state.unmappedExternalUrls?.length) {
            if (!state.sandboxError) banner.classList.add('is-warning');
            const previewUrls = state.unmappedExternalUrls.slice(0, 3).join('、');
            const extra = state.unmappedExternalUrls.length > 3 ? ` 等 ${state.unmappedExternalUrls.length} 项` : '';
            const warnEl = document.createElement('div');
            warnEl.className = 'code-preview-banner-line';
            warnEl.textContent = `预览未加载以下外部资源：${previewUrls}${extra}（建议改用原生实现或 Pivot 内置离线库）`;
            parts.push(warnEl);
        }

        if (!parts.length) {
            banner.classList.add('hidden');
            return;
        }
        for (const node of parts) banner.appendChild(node);
        banner.classList.remove('hidden');
    }

    function updateActionBar(card, state) {
        const actions = card.querySelector('.code-preview-actions');
        const runtime = sandboxOffline();
        const hasOfflineLibs = Boolean(runtime && state.analysis?.hasScript && (
            state.mode === 'static'
                ? state.analysis.detectedLibraries?.length
                : (state.mappedLibraries?.length || state.analysis.detectedLibraries?.length)
        ));
        card.dataset.codeOfflineReady = hasOfflineLibs ? '1' : '0';
        const offlineBtn = card.querySelector('.code-download-offline-btn');
        if (offlineBtn) offlineBtn.hidden = !hasOfflineLibs;

        if (!actions) return;
        actions.replaceChildren();

        if (!runtime || !state.analysis?.hasScript) return;

        if (state.mode === 'static') {
            if (!state.analysis.isScriptDrivenEmpty) {
                actions.appendChild(createIconActionButton('run', '离线沙箱运行', 'run', 'code-preview-icon-btn-primary'));
            }
            return;
        }

        actions.appendChild(createIconActionButton('static', '切回静态', 'static'));
        actions.appendChild(createIconActionButton('rerun', '重新运行', 'rerun'));
        actions.appendChild(createIconActionButton(
            'fullscreen',
            state.fullscreen ? '退出全屏' : '全屏',
            state.fullscreen ? 'exitFullscreen' : 'fullscreen'
        ));
    }

    function buildScriptOverlay(analysis) {
        const overlay = document.createElement('div');
        overlay.className = 'code-preview-script-notice';

        const title = document.createElement('div');
        title.className = 'code-preview-script-notice-title';
        title.textContent = analysis.hasCanvasOrWebgl
            ? '该页面由脚本动态绘制画面'
            : '该页面依赖脚本渲染内容';

        const desc = document.createElement('p');
        desc.className = 'code-preview-script-notice-desc';
        const libs = analysis.detectedLibraries?.length
            ? `已识别内置库：${analysis.detectedLibraries.join('、')}。`
            : '';
        desc.textContent = `${libs}点击“离线沙箱运行”查看交互效果。`;

        const actionRow = document.createElement('div');
        actionRow.className = 'code-preview-script-notice-actions';
        actionRow.appendChild(createActionButton('run', '离线沙箱运行', 'code-preview-btn-primary'));

        overlay.appendChild(title);
        overlay.appendChild(desc);
        overlay.appendChild(actionRow);
        return overlay;
    }

    function renderStaticMode(card, state) {
        const status = card.querySelector('.code-preview-status');
        const contentEl = card.querySelector('.code-preview-content');
        if (!contentEl) return;

        state.mode = 'static';
        state.sandboxToken = '';
        state.sandboxError = '';
        state.sandboxMeasuredHeight = 0;
        state.sandboxMeasuredWidth = 0;
        state.mappedLibraries = [];
        state.unmappedExternalUrls = [];
        exitPreviewFullscreen(card)?.catch(() => {});

        const stage = document.createElement('div');
        stage.className = 'code-preview-stage';
        const frame = document.createElement('iframe');
        frame.className = 'code-preview-frame';
        frame.title = 'HTML 静态预览';
        frame.setAttribute('sandbox', '');
        frame.setAttribute('referrerpolicy', 'no-referrer');
        frame.onload = () => {
            if (!current(card, state) || state.mode !== 'static') return;
            if (status) status.textContent = STATIC_STATUS_TEXT;
            scheduleLayout(card, state, false);
        };
        const policy = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
        // 策略置于所有用户内容之前；页面 CSS 与 HTML 不进入聊天主文档。
        safeHtml().setSrcdoc(frame, `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">${PREVIEW_BASE_STYLE}${state.sanitizedHtml}`);
        stage.appendChild(frame);

        if (state.analysis?.isScriptDrivenEmpty && sandboxOffline()) {
            stage.appendChild(buildScriptOverlay(state.analysis));
        }

        contentEl.replaceChildren(stage);
        state.stage = stage;
        state.frame = frame;
        state.lastWidth = 0;
        updateActionBar(card, state);
        updateBanner(card, state);
        applyPreviewLayout(card, state);
    }

    function startInteractiveSandbox(card, state) {
        const runtime = sandboxOffline();
        const status = card.querySelector('.code-preview-status');
        const contentEl = card.querySelector('.code-preview-content');
        if (!runtime || !contentEl) return;

        const token = createToken();
        const built = runtime.buildOfflineSandboxDocument(state.source, {
            origin: window.location.origin,
            token
        });

        state.mode = 'sandbox';
        state.sandboxToken = token;
        state.sandboxHtml = built.html;
        state.sandboxHeightDelta = 0;
        state.sandboxDelivered = false;
        state.sandboxError = '';
        state.sandboxMeasuredHeight = 0;
        state.sandboxMeasuredWidth = 0;
        state.sandboxGrowthCount = 0;
        state.sandboxLastExpandFrom = 0;
        state.sandboxLastExpandHadMeasured = false;
        state.sandboxHeightLocked = false;
        state.sandboxStableHeight = 0;
        state.mappedLibraries = built.mappedLibraries || [];
        state.unmappedExternalUrls = built.unmappedExternalUrls || [];

        const stage = document.createElement('div');
        stage.className = 'code-preview-stage code-preview-stage-interactive';
        const frame = document.createElement('iframe');
        frame.className = 'code-preview-frame code-preview-frame-interactive';
        frame.title = 'HTML 离线交互沙箱';
        // 仅开放 allow-scripts，严禁加 allow-same-origin，隔绝主页面 DOM、Cookie、登录态与接口访问；
        // 通过独立沙箱宿主页获得隔离 CSP，避免受主聊天页严格 nonce CSP 拦截或放宽主页面策略。
        frame.setAttribute('sandbox', 'allow-scripts');
        window.Pivot.moduleApi('chat.sandboxDelivery').bindFrame(frame, token, () =>
            current(card, state) && state.mode === 'sandbox' && state.frame === frame && state.sandboxToken === token);
        frame.setAttribute('referrerpolicy', 'no-referrer');
        frame.src = `/common/sandbox-runner.html#${encodeURIComponent(token)}`;

        stage.appendChild(frame);
        contentEl.replaceChildren(stage);

        state.stage = stage;
        state.frame = frame;
        state.lastWidth = 0;
        if (status) status.textContent = '正在启动交互预览…';
        updateActionBar(card, state);
        updateBanner(card, state);
        applyPreviewLayout(card, state);
    }

    async function downloadStandaloneOfflineFile(card, state, button) {
        const runtime = sandboxOffline();
        if (!runtime || !button || button.disabled) return;
        const labelEl = button.querySelector('span') || button;
        const originalText = labelEl.textContent;
        button.disabled = true;
        labelEl.textContent = '正在打包…';
        try {
            const packaged = await runtime.buildStandaloneOfflineHtml(state.source, async (assetUrl) => {
                const res = await window.fetch(assetUrl);
                if (!res.ok) throw new Error(`读取本地离线库失败：${assetUrl}`);
                return res.text();
            });
            if (!current(card, state)) return;
            const blob = new Blob([packaged.html], { type: 'text/html;charset=utf-8' });
            const url = window.URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = '离线页面.html';
            document.body.appendChild(link);
            link.click();
            link.remove();
            window.setTimeout(() => window.URL.revokeObjectURL(url), 1000);
            const toast = window.Pivot?.legacy?.showToast;
            if (typeof toast === 'function') {
                const libText = packaged.inlinedLibraries.length
                    ? `（已内联 ${packaged.inlinedLibraries.join('、')}）`
                    : '';
                if (packaged.unmappedExternalUrls?.length) {
                    toast(`已下载 HTML 文件，仍有 ${packaged.unmappedExternalUrls.length} 个外部引用未内联，请检查源码。`, 'warning');
                } else {
                    toast(`已生成离线 HTML 文件${libText}。`, 'success');
                }
            }
        } catch (error) {
            const toast = window.Pivot?.legacy?.showToast;
            if (typeof toast === 'function') toast(error?.message || '离线打包失败，请稍后重试。', 'error');
        } finally {
            if (button.isConnected) {
                button.disabled = false;
                labelEl.textContent = originalText;
            }
        }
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
            const state = {
                source,
                userId: user(),
                mode: 'static',
                fullscreen: false,
                sanitizedHtml: '',
                analysis: null,
                frame: null,
                stage: null,
                lastWidth: 0,
                resizeObserver: null,
                resizeRaf: 0,
                sandboxToken: '',
                sandboxError: '',
                sandboxMeasuredHeight: 0,
                sandboxMeasuredWidth: 0,
                mappedLibraries: [],
                unmappedExternalUrls: []
            };
            cards.set(card, state);
            const status = card.querySelector('.code-preview-status');
            if (card.dataset.codePending === 'true') continue;
            try {
                if (new Blob([source]).size > 2 * 1024 * 1024) throw new Error('HTML 预览超过大小限制，请查看源码或下载文件。');
                if (!window.DOMPurify) throw new Error('安全预览组件未就绪，请刷新后重试。');
                const rawSanitized = safeHtml().sanitizeHtml(source, {
                    WHOLE_DOCUMENT: true,
                    USE_PROFILES: { html: true, svg: true },
                    FORBID_TAGS: ['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'form', 'input', 'button', 'select', 'textarea', 'base', 'link', 'meta', 'audio', 'video', 'source', 'track'],
                    FORBID_ATTR: ['href', 'xlink:href', 'src', 'srcset', 'action', 'formaction', 'target', 'ping', 'autofocus', 'tabindex', 'poster', 'data', 'background']
                });
                state.sanitizedHtml = sanitizePreviewCssResources(rawSanitized);
                state.analysis = sandboxOffline()?.analyzeHtmlForPreview?.(source) || {
                    hasScript: /<script\b/i.test(source),
                    hasCanvasOrWebgl: false,
                    isScriptDrivenEmpty: false,
                    detectedLibraries: [],
                    unmappedExternalUrls: []
                };
                renderStaticMode(card, state);
                const contentEl = card.querySelector('.code-preview-content');
                if (typeof window.ResizeObserver === 'function' && contentEl) {
                    state.resizeObserver = new window.ResizeObserver(() => scheduleLayout(card, state, false));
                    state.resizeObserver.observe(contentEl);
                }
            } catch (error) {
                if (status) status.textContent = `${error.message || 'HTML 预览失败。'} 可切换到源码查看。`;
            }
        }
    }

    document.addEventListener('click', event => {
        const sandboxTrigger = event.target.closest?.('[data-code-sandbox]');
        if (sandboxTrigger) {
            const card = sandboxTrigger.closest('[data-code-preview]') || sandboxTrigger.closest('.code-more-menu')?._codeBlock;
            if (!card) return;
            cleanup();
            const state = cards.get(card);
            if (!state || !current(card, state)) return;
            const action = sandboxTrigger.dataset.codeSandbox;
            if (action === 'run' || action === 'rerun') {
                startInteractiveSandbox(card, state);
            } else if (action === 'static') {
                renderStaticMode(card, state);
            } else if (action === 'fullscreen') {
                void togglePreviewFullscreen(card, state);
            } else if (action === 'download-offline') {
                downloadStandaloneOfflineFile(card, state, sandboxTrigger);
            }
            return;
        }

        const trigger = event.target.closest?.('[data-code-view]');
        const card = trigger?.closest('[data-code-preview]');
        if (!card) return;
        cleanup();
        const panel = card.querySelector('.code-preview-panel');
        if (!panel) return;
        const showSource = trigger.dataset.codeView === 'source';
        const state = cards.get(card);
        if (showSource) {
            exitPreviewFullscreen(card)?.catch(() => {});
        }
        panel.classList.toggle('hidden', showSource);
        card.querySelector('.code-preview-source').classList.toggle('hidden', !showSource);
        card.querySelectorAll('[data-code-view]').forEach(button => button.setAttribute('aria-pressed', String(button === trigger)));
        if (!showSource && state) scheduleLayout(card, state, true);
    });

    document.addEventListener('fullscreenchange', () => {
        for (const [card, state] of cards) {
            const fullscreen = Boolean(document.fullscreenElement && document.fullscreenElement === card.querySelector('.code-preview-panel'));
            if (state.fullscreen === fullscreen) continue;
            state.fullscreen = fullscreen;
            updateActionBar(card, state);
            scheduleLayout(card, state, true);
        }
    });

    function closeFullscreenPreviews() {
        for (const card of cards.keys()) exitPreviewFullscreen(card)?.catch(() => {});
    }
    document.addEventListener('pivot:chat-session-changing', closeFullscreenPreviews);
    document.addEventListener('pivot:app-shown', closeFullscreenPreviews);

    window.addEventListener('message', event => {
        const data = event.data;
        if (!data || !data.token) return;
        if (data.type === 'pivot-sandbox-ready') {
            for (const [card, state] of cards) {
                if (state.mode !== 'sandbox' || state.sandboxToken !== data.token || state.sandboxDelivered) continue;
                if (!state.frame || event.source !== state.frame.contentWindow) continue;
                if (!current(card, state)) continue;
                state.sandboxDelivered = true;
                state.frame.contentWindow.postMessage({
                    type: 'pivot-sandbox-load',
                    token: state.sandboxToken,
                    html: state.sandboxHtml || ''
                }, '*');
                const status = card.querySelector('.code-preview-status');
                if (status) status.textContent = '交互预览运行中';
                scheduleLayout(card, state, true);
                break;
            }
            return;
        }
        if (data.type !== 'pivot-sandbox-event') return;
        for (const [card, state] of cards) {
            if (state.mode !== 'sandbox' || state.sandboxToken !== data.token) continue;
            if (!state.frame || event.source !== state.frame.contentWindow) continue;
            if (!current(card, state)) continue;
            if (data.kind === 'error') {
                const rawMessage = String(data.message || '脚本执行失败');
                const syntaxError = data.syntaxError === true || /^Uncaught SyntaxError:/.test(rawMessage);
                const detail = rawMessage
                    .replace(/^Uncaught SyntaxError:\s*/, '')
                    .replace(/^Failed to execute 'write' on 'Document':\s*/, '')
                    .slice(0, 240);
                const msg = syntaxError ? `HTML 脚本语法错误（${detail}）。请查看源码。` : detail;
                if (state.sandboxError !== msg) {
                    state.sandboxError = msg;
                    updateBanner(card, state);
                }
            } else if (data.kind === 'resize') {
                if (state.fullscreen || data.viewportWidth !== state.frame.clientWidth || data.viewportHeight !== state.frame.clientHeight) break;
                const { width, height } = data;
                if (!Number.isFinite(width) || !Number.isFinite(height) || height <= 0) break;
                // 每个容器宽度只扩展一次，避免 100vw 加固定边距导致无限放大。
                const maxWidth = state.analysis?.hasCanvasOrWebgl ? MAX_CANVAS_WIDTH : MAX_SCALE_SOURCE_WIDTH;
                const expand = !state.sandboxMeasuredWidth && width > data.viewportWidth && width <= maxWidth;
                if (expand) state.sandboxMeasuredWidth = Math.ceil(width);
                if (data.viewportLocked) {
                    if (expand) scheduleLayout(card, state, true);
                    break;
                }
                const nextHeight = Math.ceil(height);
                const prevViewport = data.viewportHeight;
                const isGrowing = nextHeight > prevViewport + 2;
                // 视口联动检测：若上次撑高后新视口下页面仍继续溢高（如 100vh/innerHeight 舞台叠字幕或控制栏），
                // 立即锁定高度增长并回退至撑高前稳定高度，避免播放交互期间将预览区不断拉高。
                if (!expand && isGrowing) {
                    if (state.sandboxHeightLocked) break;
                    const bouncedAfterGrow = state.sandboxLastExpandFrom > 0 && prevViewport > state.sandboxLastExpandFrom + 2;
                    if (bouncedAfterGrow) {
                        state.sandboxHeightLocked = true;
                        state.sandboxMeasuredHeight = state.sandboxLastExpandHadMeasured
                            ? (state.sandboxStableHeight || state.sandboxLastExpandFrom)
                            : 0;
                        state.sandboxLastExpandFrom = 0;
                        scheduleLayout(card, state, true);
                        break;
                    }
                    if (state.sandboxGrowthCount >= 2) {
                        state.sandboxHeightLocked = true;
                        break;
                    }
                    if (!state.sandboxStableHeight) state.sandboxStableHeight = prevViewport;
                    state.sandboxLastExpandFrom = prevViewport;
                    state.sandboxLastExpandHadMeasured = state.sandboxMeasuredHeight > 0;
                    state.sandboxGrowthCount += 1;
                } else if (!isGrowing) {
                    state.sandboxLastExpandFrom = 0;
                    if (nextHeight <= prevViewport) state.sandboxStableHeight = nextHeight;
                }
                if (expand || nextHeight !== state.sandboxMeasuredHeight) {
                    state.sandboxMeasuredHeight = nextHeight;
                    scheduleLayout(card, state, true);
                }
            }
            break;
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
