/* global window, document, apiFetch, API_BASE */
(function () {
    'use strict';
    let inFlight = null;
    let previousFocus = null;
    const views = new Set();
    function node(tag, text, className) {
        const element = document.createElement(tag);
        if (text) element.textContent = text;
        if (className) element.className = className;
        return element;
    }
    const steps = [
        '下载并安装 Windows 本机助手，启动后保持运行。',
        '在“工具库 → 本机授权中心”生成配对码，复制到助手中。',
        '填写与浏览器相同的服务根地址，包括协议、主机和端口。远程 HTTP 须先在本机确认该地址。',
        '确认账号后，在助手中授权目标应用。每次操作仍需本机确认。',
        '升级前退出旧助手；安装新版后重新配对和授权。'
    ];
    function createIcon(helper) {
        const wrap = node('div', '', 'client-download-icon' + (helper ? '' : ' is-primary'));
        wrap.setAttribute('aria-hidden', 'true');
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('width', '20');
        svg.setAttribute('height', '20');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '1.9');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        const shapes = helper
            ? [
                ['rect', { x: '3', y: '4', width: '18', height: '12', rx: '2' }],
                ['path', { d: 'M8 20h8M12 16v4M9 10l2 2 4-4' }]
            ]
            : [
                ['rect', { x: '2', y: '3', width: '20', height: '14', rx: '2' }],
                ['path', { d: 'M8 21h8M12 17v4' }]
            ];
        for (const [tag, attrs] of shapes) {
            const shape = document.createElementNS('http://www.w3.org/2000/svg', tag);
            for (const [key, val] of Object.entries(attrs)) shape.setAttribute(key, val);
            svg.appendChild(shape);
        }
        wrap.appendChild(svg);
        return wrap;
    }
    function update(view, data) {
        const value = data?.[view.kind];
        const helper = view.kind === 'localHelper';
        const prefix = helper ? '/downloads/local-helper/' : '/downloads/';
        const ready = value?.available === true && typeof value.url === 'string' && value.url.startsWith(prefix)
            && !value.url.includes('..') && !/[\\?#]/.test(value.url);
        view.link.hidden = !ready;
        view.link.removeAttribute('href');
        if (ready) view.link.href = value.url;
        view.link.textContent = helper ? '下载助手' : '下载客户端';
        view.link.setAttribute('aria-label', helper ? '下载 Windows 本机助手' : '下载完整桌面客户端');
        view.badge.textContent = ready ? '已发布' : '暂未发布';
        view.badge.className = 'client-download-badge ' + (ready ? 'is-ready' : 'is-pending');
        view.state.textContent = ready ? helper
            ? `v${value.version} · ${value.platform || 'Windows x64'} · ${value.channel === 'development' ? '开发验证版（未签名）' : '正式版'}${value.size ? ` · ${(value.size / 1048576).toFixed(1)} MB` : ''}`
            : (value.version ? `v${value.version} · ` : '') + '安装后可使用完整桌面窗口与本机能力。'
            : '管理员发布安装包后即可在此下载。';
        view.state.hidden = false;
        view.state.setAttribute('role', 'status');
    }
    async function refresh() {
        const refreshBtn = document.getElementById('client-downloads-refresh');
        if (refreshBtn) refreshBtn.disabled = true;
        if (!inFlight) inFlight = (async () => {
            const response = await apiFetch(API_BASE + '/auth/config');
            if (!response.ok) throw new Error('读取下载信息失败');
            return (await response.json()).clientDownloads || {};
        })().finally(() => {
            inFlight = null;
            if (refreshBtn) refreshBtn.disabled = false;
        });
        try {
            const data = await inFlight;
            for (const view of views) {
                if (!view.root.isConnected) { views.delete(view); continue; }
                update(view, data);
            }
        } catch (_) {
            for (const view of views) {
                if (!view.root.isConnected) { views.delete(view); continue; }
                view.link.hidden = true;
                view.link.removeAttribute('href');
                view.badge.textContent = '不可用';
                view.badge.className = 'client-download-badge is-pending';
                view.state.textContent = '下载信息暂时不可用，请稍后重试。';
            }
        }
    }
    function mount(root, kind, options = {}) {
        for (const view of views) if (view.root === root || !view.root.isConnected) views.delete(view);
        const helper = kind === 'localHelper';
        const showInlineRefresh = options.inlineRefresh !== false;
        root.replaceChildren();
        root.classList.add('client-download-card');
        const main = node('div', '', 'client-download-row');
        const body = node('div', '', 'client-download-body');
        const titleRow = node('div', '', 'client-download-title-row');
        const title = node('h4', helper ? 'Windows 本机助手' : '完整桌面客户端');
        const badge = node('span', '读取中…', 'client-download-badge is-pending');
        titleRow.append(title, badge);
        const description = node('p', helper ? '在浏览器中操作当前电脑时使用，安装后继续在此配对。' : '使用独立桌面窗口访问 Pivot，推荐日常使用。');
        const state = node('p', '正在读取下载信息…', 'client-download-meta');
        body.append(titleRow, description, state);
        const actions = node('div', '', 'client-download-actions');
        const link = node('a', '', helper ? 'btn-secondary' : 'btn-primary'); link.hidden = true; link.setAttribute('download', '');
        actions.append(link);
        if (showInlineRefresh) {
            const retry = node('button', '刷新下载信息', 'btn-secondary'); retry.type = 'button'; retry.onclick = () => { void refresh(); };
            actions.append(retry);
        }
        main.append(createIcon(helper), body, actions);
        root.append(main);
        if (helper) {
            const details = node('details', '', 'client-download-details');
            details.append(node('summary', '安装说明'));
            const list = node('ol'); for (const step of steps) list.append(node('li', step));
            details.append(list); root.append(details);
        }
        views.add({ root, kind, state, badge, link });
        void refresh();
    }
    function mountHelper(root) { mount(root, 'localHelper', { inlineRefresh: true }); }
    function close() {
        const modal = document.getElementById('client-downloads-modal');
        modal?.classList.add('hidden'); modal?.setAttribute('aria-hidden', 'true');
        if (previousFocus?.isConnected) previousFocus.focus();
    }
    function open() {
        const modal = document.getElementById('client-downloads-modal');
        if (!modal) return;
        if (!modal.classList.contains('hidden')) { void refresh(); return; }
        previousFocus = document.activeElement;
        modal.classList.remove('hidden'); modal.setAttribute('aria-hidden', 'false');
        mount(document.getElementById('client-downloads-desktop'), 'desktop', { inlineRefresh: false });
        mount(document.getElementById('client-downloads-helper'), 'localHelper', { inlineRefresh: false });
        document.getElementById('client-downloads-close').focus();
    }
    const modal = document.getElementById('client-downloads-modal');
    document.getElementById('desktop-download-link')?.addEventListener('click', open);
    document.getElementById('client-downloads-refresh')?.addEventListener('click', () => { void refresh(); });
    document.getElementById('client-downloads-close')?.addEventListener('click', close);
    modal?.addEventListener('click', event => { if (event.target === modal) close(); });
    modal?.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
        if (event.key === 'Tab') {
            const focusable = [...modal.querySelectorAll('button,a[href],summary')].filter(element => !element.disabled && element.getClientRects().length);
            const first = focusable[0], last = focusable.at(-1);
            if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
            else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
        }
    });
    window.Pivot.exposeModule('client.downloads', { mountHelper, open });
})();
