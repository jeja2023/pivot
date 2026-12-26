/* global window, document */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pivotDesktop', {
    speakReply({ id, text, language } = {}) { return ipcRenderer.invoke('pivot-voice:speak-reply', { id, text, language }); },
    stopReplySpeech(id) { return ipcRenderer.invoke('pivot-voice:stop-reply', id); },
    getVoiceRecognitionStatus() { return ipcRenderer.invoke('pivot-voice:capabilities'); },
    startVoiceRecognition(options = {}) {
        return ipcRenderer.invoke('pivot-voice:start', { id: String(options.id || ''), language: String(options.language || '') });
    },
    stopVoiceRecognition(id) { return ipcRenderer.invoke('pivot-voice:stop', String(id || '')); },
    finishVoiceRecognition(id) { return ipcRenderer.invoke('pivot-voice:finish', String(id || '')); },
    onVoiceRecognitionEvent(callback) {
        if (typeof callback !== 'function') return () => {};
        const listener = (_event, payload) => callback(payload || {});
        ipcRenderer.on('pivot-voice:event', listener);
        return () => ipcRenderer.removeListener('pivot-voice:event', listener);
    },
    retry() {
        return ipcRenderer.invoke('pivot-desktop:retry');
    },
    getStatus() {
        return ipcRenderer.invoke('pivot-desktop:status');
    },
    getServerConfig() {
        return ipcRenderer.invoke('pivot-desktop:get-server-config');
    },
    openServerConfigDialog() {
        return ipcRenderer.invoke('pivot-desktop:open-server-config-dialog');
    },
    reload(options = {}) {
        return ipcRenderer.invoke('pivot-desktop:reload', {
            clearCache: options && options.clearCache === true
        });
    },
    quit() {
        return ipcRenderer.invoke('pivot-desktop:quit');
    },
    localToolsMenu: true,
    windowAction(action) {
        return ipcRenderer.invoke('pivot-desktop:window-action', action);
    },
    getWindowState() {
        return ipcRenderer.invoke('pivot-desktop:window-state');
    },
    disconnectLocalTasks() {
        return ipcRenderer.invoke('pivot-local-auth:disconnect');
    },
    getLocalAuthorizationStatus(options = {}) {
        return ipcRenderer.invoke('pivot-local-auth:status', options || {});
    },
    requestLocalAuthorization(type, options = {}) {
        return ipcRenderer.invoke('pivot-local-auth:grant', type, options || {});
    },
    revokeLocalAuthorization(type) {
        return ipcRenderer.invoke('pivot-local-auth:revoke', type);
    },
    async executeLocalMcpTool(task) {
        const response = await ipcRenderer.invoke('pivot-local-auth:execute-tool', task || {});
        if (response && response.success === false) {
            const error = new Error(response.error?.message || '本机执行失败。');
            error.status = Number(response.error?.status || 0) || 500;
            error.statusCode = error.status;
            error.code = response.error?.code || '';
            error.detail = response.error?.detail || '';
            throw error;
        }
        return response && response.success === true ? response.result : response;
    },
    getLocalMcpConnectorStatus() {
        return ipcRenderer.invoke('pivot-local-connector:status');
    },
    syncLocalMcpConnector() {
        return ipcRenderer.invoke('pivot-local-connector:sync');
    },
    requestAgentWorkerApproval(task = {}) {
        return ipcRenderer.invoke('pivot-agent:request-approval', task || {});
    },
    runAgentWorker(task = {}, approvalToken = '') {
        return ipcRenderer.invoke('pivot-agent:run-worker', task || {}, String(approvalToken || ''));
    },
    checkForUpdates() {
        return ipcRenderer.invoke('pivot-updater:check');
    },
    downloadUpdate() {
        return ipcRenderer.invoke('pivot-updater:download');
    },
    installUpdate() {
        return ipcRenderer.invoke('pivot-updater:install');
    },
    getUpdateStatus() {
        return ipcRenderer.invoke('pivot-updater:status');
    },
    onUpdateEvent(callback) {
        if (typeof callback !== 'function') return () => {};
        const listener = (_event, state) => callback(state);
        ipcRenderer.on('pivot-updater:event', listener);
        return () => ipcRenderer.removeListener('pivot-updater:event', listener);
    }
});

function ensureDesktopRuntimeClass() {
    try {
        if (document.documentElement && !document.documentElement.classList.contains('pivot-desktop-runtime')) {
            document.documentElement.classList.add('pivot-desktop-runtime');
        }
        if (document.body && !document.body.classList.contains('pivot-desktop-runtime')) {
            document.body.classList.add('pivot-desktop-runtime');
        }
    } catch (_) {}
}

function installSessionListScrollFallback() {
    ensureDesktopRuntimeClass();
    const styleId = 'pivot-desktop-session-list-scroll-fallback';
    if (!document.getElementById(styleId)) {
        const style = document.createElement('style');
        style.id = styleId;
        style.textContent = `
            :root {
                --pivot-desktop-titlebar-height: max(30px, env(titlebar-area-height, 30px));
            }
            html,
            body {
                height: 100% !important;
                min-height: 0 !important;
                overflow: hidden !important;
            }
            #app {
                height: calc(100vh - var(--pivot-desktop-titlebar-height, 30px)) !important;
                height: calc(100dvh - var(--pivot-desktop-titlebar-height, 30px)) !important;
                min-height: 0 !important;
                box-sizing: border-box !important;
            }
            body.is-main-workspace-full .sidebar {
                display: none !important;
            }
            body:not(.is-main-workspace-full) .sidebar {
                display: flex !important;
                flex-direction: column !important;
                height: 100% !important;
                min-height: 0 !important;
                align-self: stretch !important;
            }
            .sidebar.collapsed {
                margin-left: calc(var(--sidebar-width, 336px) * -1) !important;
            }
            #session-list {
                flex: 1 1 0 !important;
                min-height: 0 !important;
                max-height: 100% !important;
                overflow-x: hidden !important;
                overflow-y: scroll !important;
                overscroll-behavior-y: contain !important;
                touch-action: pan-y !important;
                scrollbar-gutter: stable !important;
                -ms-overflow-style: auto !important;
            }
            @supports not selector(::-webkit-scrollbar) {
                #session-list {
                    scrollbar-width: thin !important;
                    scrollbar-color: transparent transparent !important;
                }
                #session-list.scrollbar-visible {
                    scrollbar-color: var(--scrollbar-thumb, rgba(148, 163, 184, 0.45)) var(--scrollbar-track, transparent) !important;
                }
            }
            #session-list::-webkit-scrollbar {
                display: block !important;
                width: 5px !important;
                height: 5px !important;
            }
            #session-list::-webkit-scrollbar-track {
                display: block !important;
                background: var(--scrollbar-track, transparent) !important;
                border-radius: 999px !important;
            }
            #session-list::-webkit-scrollbar-thumb {
                display: block !important;
                min-height: 28px !important;
                border: none !important;
                border-radius: 999px !important;
                background: transparent !important;
                transition: background 0.18s ease !important;
            }
            #session-list.scrollbar-visible::-webkit-scrollbar-thumb {
                background: var(--scrollbar-thumb, rgba(148, 163, 184, 0.45)) !important;
            }
            #session-list.scrollbar-visible::-webkit-scrollbar-thumb:hover {
                background: var(--scrollbar-thumb-hover, rgba(100, 116, 139, 0.72)) !important;
            }
            #session-list.scrollbar-visible::-webkit-scrollbar-thumb:active {
                background: var(--scrollbar-thumb-active, rgba(51, 65, 85, 0.9)) !important;
            }
        `;
        if (document.head) document.head.appendChild(style);
    }

    const isVisibleModalTarget = target => {
        const modal = target && typeof target.closest === 'function'
            ? target.closest('.modal-overlay, [role="dialog"]')
            : null;
        if (!modal || modal.classList.contains('hidden')) return false;
        const style = window.getComputedStyle(modal);
        const opacity = Number.parseFloat(style.opacity);
        return style.display !== 'none'
            && style.visibility !== 'hidden'
            && style.pointerEvents !== 'none'
            && (!Number.isFinite(opacity) || opacity > 0.01);
    };

    const hasVisibleModal = () => [...document.querySelectorAll('.modal-overlay, [role="dialog"]')]
        .some(modal => isVisibleModalTarget(modal));

    const scrollSessionList = (list, rawDeltaY, deltaMode = 0) => {
        const targetList = list || document.getElementById('session-list');
        if (!targetList || targetList.scrollHeight <= targetList.clientHeight) return false;
        const raw = Number(rawDeltaY) || 0;
        if (!raw) return false;

        let deltaY = 0;
        if (deltaMode === 1) {
            deltaY = raw * 36;
        } else if (deltaMode === 2) {
            deltaY = raw * (targetList.clientHeight || 360);
        } else {
            const abs = Math.abs(raw);
            if (abs < 1) {
                deltaY = raw;
            } else if (abs < 30) {
                // 触控板/高精度滚轮微步放大平滑度，避免整数截断无响应
                deltaY = Math.sign(raw) * Math.max(32, abs * 2.2);
            } else {
                deltaY = raw;
            }
        }

        const maxScrollTop = Math.max(0, targetList.scrollHeight - targetList.clientHeight);
        const nextScrollTop = Math.min(maxScrollTop, Math.max(0, targetList.scrollTop + deltaY));
        if (nextScrollTop === targetList.scrollTop) return false;
        targetList.scrollTop = nextScrollTop;
        return true;
    };

    let viewportSyncScheduled = false;
    let pointerInsideSessionList = false;

    // 会话标题与列表本身组成唯一允许接管滚轮的区域。不要使用整个
    // .sidebar：右侧聊天区的原生滚轮有机会在合成层切换期间沿用之前的
    // pointerInside 状态，进而被主进程错误转发到会话列表。
    const getSessionListScrollRegion = list => {
        if (!list) return null;
        const listRect = list.getBoundingClientRect();
        if (listRect.width <= 0 || listRect.height <= 0) return null;

        const label = list.closest('.sidebar')?.querySelector('.sidebar-session-section-label');
        const labelRect = label?.getBoundingClientRect();
        if (!labelRect || labelRect.width <= 0 || labelRect.height <= 0) return listRect;

        return {
            left: Math.min(listRect.left, labelRect.left),
            top: Math.min(listRect.top, labelRect.top),
            right: Math.max(listRect.right, labelRect.right),
            bottom: Math.max(listRect.bottom, labelRect.bottom),
            width: Math.max(listRect.right, labelRect.right) - Math.min(listRect.left, labelRect.left),
            height: Math.max(listRect.bottom, labelRect.bottom) - Math.min(listRect.top, labelRect.top)
        };
    };

    const setSessionListPointerInside = inside => {
        const next = inside === true;
        if (pointerInsideSessionList === next) return;
        pointerInsideSessionList = next;
        publishSessionListViewport();
    };

    const publishSessionListViewport = () => {
        viewportSyncScheduled = false;
        const list = document.getElementById('session-list');
        const sidebar = list?.closest('.sidebar');
        const app = document.getElementById('app');
        const inactive = !list || !sidebar
            || sidebar.classList.contains('collapsed')
            || document.body?.classList.contains('auth-active')
            || app?.classList.contains('hidden')
            || hasVisibleModal();
        if (inactive) {
            pointerInsideSessionList = false;
            ipcRenderer.send('pivot-desktop:session-list-viewport', { active: false });
            return;
        }

        const rect = getSessionListScrollRegion(list);
        if (!rect) {
            pointerInsideSessionList = false;
            ipcRenderer.send('pivot-desktop:session-list-viewport', { active: false });
            return;
        }
        const active = rect.width > 0 && rect.height > 0;
        ipcRenderer.send('pivot-desktop:session-list-viewport', {
            active,
            scrollable: list.scrollHeight > list.clientHeight,
            modalOpen: false,
            pointerInside: pointerInsideSessionList,
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom
        });
    };

    const scheduleSessionListViewportSync = () => {
        if (viewportSyncScheduled) return;
        viewportSyncScheduled = true;
        window.requestAnimationFrame(publishSessionListViewport);
    };

    const isPointerInsideSessionList = event => {
        const currentList = document.getElementById('session-list');
        const currentSidebar = currentList?.closest('.sidebar');
        if (!currentList || !currentSidebar || currentSidebar.classList.contains('collapsed')) return false;
        if (document.body?.classList.contains('auth-active')) return false;
        const currentApp = document.getElementById('app');
        if (currentApp?.classList.contains('hidden')) return false;
        if (hasVisibleModal()) return false;

        const target = event?.target;
        if (isVisibleModalTarget(target)) return false;

        if (target && typeof target.closest === 'function'
            && target.closest('#session-list, .sidebar-session-section-label')) return true;

        const rect = getSessionListScrollRegion(currentList);
        if (!rect || rect.width <= 0 || rect.height <= 0) return false;
        const x = Number(event?.clientX);
        const y = Number(event?.clientY);
        if (Number.isFinite(x) && Number.isFinite(y)) {
            return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
        }
        return false;
    };

    const resolveWheelSessionList = event => {
        const list = document.getElementById('session-list');
        if (!list) return null;
        const sidebar = list.closest('.sidebar');
        if (!sidebar || sidebar.classList.contains('collapsed')) return null;
        const app = document.getElementById('app');
        if (document.body?.classList.contains('auth-active') || app?.classList.contains('hidden')) return null;
        if (hasVisibleModal()) return null;

        const target = event.target;
        if (isVisibleModalTarget(target)) return null;

        if (target && typeof target.closest === 'function') {
            if (target.closest('#session-list, .sidebar-session-section-label')) return list;
        }

        // Chromium/Electron 在无边框窗口、透明层或合成层切换后，偶尔会把
        // wheel.target 报为 BODY/HTML/覆盖层。此时按指针坐标识别会话滚动区域，避免
        // 因错误的命中目标丢掉滚轮；真正可见的弹窗仍保持独立滚动。
        const rect = getSessionListScrollRegion(list);
        if (!rect) return null;
        const x = Number(event.clientX);
        const y = Number(event.clientY);
        return Number.isFinite(x) && Number.isFinite(y)
            && x >= rect.left && x <= rect.right
            && y >= rect.top && y <= rect.bottom
            ? list
            : null;
    };

    // 远程服务可能尚未升级到与客户端匹配的 CSS。在滚轮事件命中侧栏
    // 且会话列表有溢出内容时兜底更新 scrollTop，确保任何鼠标与触控板均可顺畅浏览。
    document.addEventListener('wheel', event => {
        const list = resolveWheelSessionList(event);
        if (list) {
            setSessionListPointerInside(true);
            if (scrollSessionList(list, event.deltaY, event.deltaMode)) event.preventDefault();
        } else {
            setSessionListPointerInside(false);
        }
    }, { capture: true, passive: false });

    // 主进程在 DOM 事件分发前截获原生 mouseWheel。这里只接收已经完成
    // 可信来源和侧栏范围校验的输入，再以同一套边界规则更新列表位置。
    ipcRenderer.on('pivot-desktop:session-list-wheel', (_event, input) => {
        const list = document.getElementById('session-list');
        if (hasVisibleModal()) return;
        scrollSessionList(list, input?.deltaY, 0);
    });

    const list = document.getElementById('session-list');
    const sidebar = list?.closest('.sidebar');
    const sessionLabel = sidebar?.querySelector('.sidebar-session-section-label');
    const onEnter = () => setSessionListPointerInside(true);
    const onLeave = () => setSessionListPointerInside(false);
    list?.addEventListener('pointerenter', onEnter, { passive: true });
    list?.addEventListener('pointerleave', onLeave, { passive: true });
    sessionLabel?.addEventListener('pointerenter', onEnter, { passive: true });
    sessionLabel?.addEventListener('pointerleave', onLeave, { passive: true });
    document.addEventListener('pointermove', event => {
        setSessionListPointerInside(isPointerInsideSessionList(event));
    }, { passive: true });
    document.addEventListener('pointerdown', event => {
        setSessionListPointerInside(isPointerInsideSessionList(event));
    }, { passive: true });
    document.addEventListener('mouseleave', onLeave, { passive: true });
    window.addEventListener('blur', onLeave, { passive: true });
    if (typeof window.ResizeObserver === 'function') {
        const resizeObserver = new window.ResizeObserver(scheduleSessionListViewportSync);
        if (list) resizeObserver.observe(list);
        if (sidebar) resizeObserver.observe(sidebar);
    }
    const mutationObserver = new window.MutationObserver(scheduleSessionListViewportSync);
    mutationObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ['class', 'style'],
        childList: true,
        subtree: true
    });
    window.addEventListener('resize', scheduleSessionListViewportSync, { passive: true });
    scheduleSessionListViewportSync();

    // --- Scrollbar hover visibility for Electron ---
    // 桌面客户端也需要JS控制滚动条显示/隐藏
    if (list && sidebar) {
        let hoverTimer = null;
        const HIDE_DELAY = 800;

        const showScrollbar = () => {
            if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
            if (list.scrollHeight > list.clientHeight) {
                list.classList.add('scrollbar-visible');
            }
        };

        const hideScrollbar = () => {
            if (hoverTimer) clearTimeout(hoverTimer);
            hoverTimer = setTimeout(() => {
                list.classList.remove('scrollbar-visible');
                hoverTimer = null;
            }, HIDE_DELAY);
        };

        sidebar.addEventListener('pointerenter', showScrollbar, { passive: true });
        sidebar.addEventListener('pointerleave', hideScrollbar, { passive: true });
        window.addEventListener('blur', hideScrollbar, { passive: true });

        // 窗口 resize/maximize 时强制重排并重新评估
        let resizeRafId = null;
        const onResize = () => {
            if (resizeRafId) return;
            resizeRafId = window.requestAnimationFrame(() => {
                resizeRafId = null;
                void list.offsetHeight;
                if (sidebar.matches(':hover') && list.scrollHeight > list.clientHeight) {
                    list.classList.add('scrollbar-visible');
                }
            });
        };
        window.addEventListener('resize', onResize, { passive: true });

        // ResizeObserver 同步
        if (typeof window.ResizeObserver === 'function') {
            const scrollbarRo = new window.ResizeObserver(() => {
                if (sidebar.matches(':hover') && list.scrollHeight > list.clientHeight) {
                    list.classList.add('scrollbar-visible');
                }
            });
            scrollbarRo.observe(list);
        }
    }
}

function createWindowControlSvg(kind) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '10');
    svg.setAttribute('height', '10');
    svg.setAttribute('viewBox', '0 0 10 10');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    if (kind === 'minimize') {
        const line = document.createElementNS(ns, 'line');
        line.setAttribute('x1', '0');
        line.setAttribute('y1', '5');
        line.setAttribute('x2', '10');
        line.setAttribute('y2', '5');
        line.setAttribute('stroke', 'currentColor');
        line.setAttribute('stroke-width', '1.1');
        svg.appendChild(line);
    } else if (kind === 'maximize') {
        const rect = document.createElementNS(ns, 'rect');
        rect.setAttribute('x', '0.75');
        rect.setAttribute('y', '0.75');
        rect.setAttribute('width', '8.5');
        rect.setAttribute('height', '8.5');
        rect.setAttribute('rx', '1');
        rect.setAttribute('stroke', 'currentColor');
        rect.setAttribute('stroke-width', '1.1');
        svg.appendChild(rect);
    } else if (kind === 'restore') {
        const back = document.createElementNS(ns, 'path');
        back.setAttribute('d', 'M2.5 2.5V1.25C2.5 0.97 2.72 0.75 3 0.75H8.75C9.03 0.75 9.25 0.97 9.25 1.25V7C9.25 7.28 9.03 7.5 8.75 7.5H7.5');
        back.setAttribute('stroke', 'currentColor');
        back.setAttribute('stroke-width', '1.05');
        const front = document.createElementNS(ns, 'rect');
        front.setAttribute('x', '0.75');
        front.setAttribute('y', '2.75');
        front.setAttribute('width', '6.5');
        front.setAttribute('height', '6.5');
        front.setAttribute('rx', '0.8');
        front.setAttribute('stroke', 'currentColor');
        front.setAttribute('stroke-width', '1.05');
        svg.appendChild(back);
        svg.appendChild(front);
    } else if (kind === 'close') {
        const path = document.createElementNS(ns, 'path');
        path.setAttribute('d', 'M1 1L9 9M9 1L1 9');
        path.setAttribute('stroke', 'currentColor');
        path.setAttribute('stroke-width', '1.15');
        path.setAttribute('stroke-linecap', 'round');
        svg.appendChild(path);
    }
    return svg;
}

const hasCustomRoundedFrameArg = Array.isArray(process.argv) && process.argv.includes('--pivot-custom-frame=1');
let customFrameInstalled = false;
let customMaximizeButton = null;

function syncCustomFrameThemeClass() {
    if (!document.documentElement) return;
    const bodyDark = document.body?.classList?.contains('dark-mode') === true;
    const isErrorPage = window.location?.protocol === 'file:';
    const mediaDark = isErrorPage && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-color-scheme: dark)').matches;
    document.documentElement.classList.toggle('pivot-desktop-dark', bodyDark || mediaDark);
}

function applyCustomWindowState(state = {}) {
    if (state.customRounded === true) {
        installCustomRoundedFrame();
    }
    if (!customFrameInstalled || !document.documentElement) return;
    const isMaximized = state.isMaximized === true;
    const isFullScreen = state.isFullScreen === true;
    document.documentElement.classList.toggle('pivot-desktop-maximized', isMaximized);
    document.documentElement.classList.toggle('pivot-desktop-fullscreen', isFullScreen);
    if (customMaximizeButton) {
        const label = isMaximized || isFullScreen ? '还原' : '最大化';
        customMaximizeButton.setAttribute('title', label);
        customMaximizeButton.setAttribute('aria-label', label);
        customMaximizeButton.replaceChildren(createWindowControlSvg(isMaximized || isFullScreen ? 'restore' : 'maximize'));
    }
}

function installCustomRoundedFrame() {
    if (!document.documentElement) return;
    document.documentElement.classList.add('pivot-desktop-custom-frame');
    syncCustomFrameThemeClass();

    const styleId = 'pivot-desktop-custom-frame-style';
    if (!document.getElementById(styleId) && document.head) {
        const style = document.createElement('style');
        style.id = styleId;
        style.textContent = `
            html.pivot-desktop-custom-frame {
                background: transparent !important;
                clip-path: inset(0 round 12px);
                overflow: hidden !important;
            }
            html.pivot-desktop-custom-frame.pivot-desktop-maximized,
            html.pivot-desktop-custom-frame.pivot-desktop-fullscreen {
                clip-path: none !important;
            }
            html.pivot-desktop-custom-frame::after {
                content: "";
                position: fixed;
                inset: 0;
                border-radius: 12px;
                border: 1px solid rgba(15, 23, 42, 0.16);
                pointer-events: none;
                z-index: 2147483647;
                box-sizing: border-box;
            }
            html.pivot-desktop-custom-frame.pivot-desktop-dark::after {
                border-color: rgba(148, 163, 184, 0.24);
            }
            html.pivot-desktop-custom-frame.pivot-desktop-maximized::after,
            html.pivot-desktop-custom-frame.pivot-desktop-fullscreen::after {
                display: none !important;
            }
            #pivot-desktop-fallback-drag {
                position: fixed;
                top: 0;
                left: 0;
                right: 138px;
                height: var(--pivot-desktop-titlebar-height, 30px);
                -webkit-app-region: drag;
                z-index: 2590;
                pointer-events: auto;
            }
            body.pivot-desktop-runtime:not(.auth-active) #pivot-desktop-fallback-drag {
                display: none;
            }
            #pivot-desktop-window-controls {
                position: fixed;
                top: 0;
                right: 0;
                height: var(--pivot-desktop-titlebar-height, 30px);
                display: inline-flex;
                align-items: stretch;
                z-index: 2147483646;
                -webkit-app-region: no-drag;
                user-select: none;
            }
            #pivot-desktop-window-controls .pivot-win-ctrl-btn {
                width: 46px;
                height: 100%;
                margin: 0;
                padding: 0;
                border: 0;
                border-radius: 0;
                background: transparent;
                color: #334155;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                cursor: pointer;
                transition: background-color 0.12s ease, color 0.12s ease;
                -webkit-app-region: no-drag;
                outline: none;
            }
            html.pivot-desktop-custom-frame.pivot-desktop-dark #pivot-desktop-window-controls .pivot-win-ctrl-btn {
                color: #cbd5e1;
            }
            #pivot-desktop-window-controls .pivot-win-ctrl-btn:hover {
                background: rgba(15, 23, 42, 0.08);
                color: #0f172a;
            }
            html.pivot-desktop-custom-frame.pivot-desktop-dark #pivot-desktop-window-controls .pivot-win-ctrl-btn:hover {
                background: rgba(255, 255, 255, 0.1);
                color: #f8fafc;
            }
            #pivot-desktop-window-controls .pivot-win-ctrl-btn.is-close:hover {
                background: #e81123 !important;
                color: #ffffff !important;
            }
            html.pivot-desktop-custom-frame:not(.pivot-desktop-maximized):not(.pivot-desktop-fullscreen) #pivot-desktop-window-controls .pivot-win-ctrl-btn.is-close {
                border-top-right-radius: 12px;
            }
            html.pivot-desktop-custom-frame:not(.pivot-desktop-maximized):not(.pivot-desktop-fullscreen) body::before {
                display: none !important;
            }
        `;
        document.head.appendChild(style);
    }

    if (customFrameInstalled || !document.body) return;
    customFrameInstalled = true;

    if (!document.getElementById('pivot-desktop-fallback-drag')) {
        const dragStrip = document.createElement('div');
        dragStrip.id = 'pivot-desktop-fallback-drag';
        dragStrip.setAttribute('aria-hidden', 'true');
        document.body.appendChild(dragStrip);
    }

    if (!document.getElementById('pivot-desktop-window-controls')) {
        const controls = document.createElement('div');
        controls.id = 'pivot-desktop-window-controls';
        controls.setAttribute('role', 'group');
        controls.setAttribute('aria-label', '窗口控制');

        const makeBtn = (action, label, iconKind, extraClass = '') => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = extraClass ? `pivot-win-ctrl-btn ${extraClass}` : 'pivot-win-ctrl-btn';
            btn.setAttribute('title', label);
            btn.setAttribute('aria-label', label);
            btn.dataset.pivotWindowControl = action;
            btn.appendChild(createWindowControlSvg(iconKind));
            btn.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                void ipcRenderer.invoke('pivot-desktop:window-action', action);
            });
            return btn;
        };

        const minBtn = makeBtn('minimize', '最小化', 'minimize');
        const maxBtn = makeBtn('toggle-maximize', '最大化', 'maximize');
        const closeBtn = makeBtn('close', '关闭', 'close', 'is-close');
        customMaximizeButton = maxBtn;
        controls.append(minBtn, maxBtn, closeBtn);
        document.body.appendChild(controls);
    }

    document.addEventListener('dblclick', (event) => {
        const target = event.target;
        if (!target || typeof target.closest !== 'function') return;
        const onDragRegion = target.closest('.desktop-window-drag-region, #pivot-desktop-fallback-drag');
        if (!onDragRegion) return;
        if (target.closest('button, a, input, select, textarea, [role="menuitem"], #pivot-desktop-window-controls')) return;
        void ipcRenderer.invoke('pivot-desktop:window-action', 'toggle-maximize');
    });

    if (typeof window.MutationObserver === 'function') {
        const themeObserver = new window.MutationObserver(syncCustomFrameThemeClass);
        themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    }
    if (typeof window.matchMedia === 'function') {
        try {
            window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncCustomFrameThemeClass);
        } catch (_) {}
    }
}

ipcRenderer.on('pivot-desktop:window-state', (_event, state) => {
    applyCustomWindowState(state || {});
});

function bootstrapDesktopSessionScroll() {
    ensureDesktopRuntimeClass();
    if (hasCustomRoundedFrameArg) {
        installCustomRoundedFrame();
    }
    ipcRenderer.invoke('pivot-desktop:window-state').then(state => {
        if (state) applyCustomWindowState(state);
    }).catch(() => {});
    const style = document.createElement('style');
    style.textContent = `
        body::before {
            content: "";
            position: fixed;
            top: 0;
            left: 0;
            right: 0;
            height: 1px;
            background: rgba(0, 0, 0, 0.08);
            z-index: 999999;
            pointer-events: none;
        }
        @media (prefers-color-scheme: dark) {
            body::before {
                background: rgba(255, 255, 255, 0.12);
            }
        }
    `;
    if (document.head) document.head.appendChild(style);
    installSessionListScrollFallback();
}

ensureDesktopRuntimeClass();
if (hasCustomRoundedFrameArg && document.documentElement) {
    document.documentElement.classList.add('pivot-desktop-custom-frame');
}
if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', bootstrapDesktopSessionScroll, { once: true });
} else {
    bootstrapDesktopSessionScroll();
}
