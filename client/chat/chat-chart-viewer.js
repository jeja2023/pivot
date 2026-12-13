/* 对话图表放大后继续使用原图表规格及渲染器。 */
(function initializeChatChartViewer() {
    'use strict';

    let activeViewer = null;

    function close() {
        activeViewer?.close();
    }

    function open(block, trigger) {
        if (activeViewer || !block.isConnected) return;
        const dialog = document.createElement('dialog');
        dialog.className = 'workspace-modal chat-chart-viewer';
        dialog.setAttribute('aria-label', trigger.getAttribute('aria-label'));
        PivotSafeHtml.setHtml(dialog, `<div class="workspace-modal-header"><h3>图表预览</h3><button type="button" class="btn-secondary btn-danger-outline workspace-modal-close">关闭</button></div><div class="workspace-modal-body"></div>`);
        const body = dialog.querySelector('.workspace-modal-body');
        PivotSafeHtml.setHtml(body, window.Pivot.moduleApi('chat.markdown').chartMarkup(block.dataset.pivotEchart));
        dialog.querySelector('button').addEventListener('click', () => dialog.close());
        const workspaceObserver = new window.MutationObserver(() => {
            if (document.body.dataset.activeWorkspace !== 'chat') dialog.close();
        });
        dialog.addEventListener('close', () => {
            workspaceObserver.disconnect();
            window.Pivot.legacy.teardownPivotCharts(body);
            dialog.remove();
            if (activeViewer === dialog) activeViewer = null;
            if (trigger.isConnected) trigger.focus({ preventScroll: true });
        }, { once: true });
        document.body.appendChild(dialog);
        activeViewer = dialog;
        dialog.showModal();
        workspaceObserver.observe(document.body, { attributeFilter: ['data-active-workspace'] });
        window.Pivot.legacy.renderPivotCharts(body);
    }

    const CHART_ZOOM_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>';

    function addZoomButton(block, title) {
        if (!block.closest('#message-container') || block.querySelector('[data-chat-chart-expand]')) return;
        const toolbar = document.createElement('div');
        toolbar.className = 'chat-chart-toolbar';
        const label = String(title || '图表').trim().slice(0, 120) || '图表';
        const heading = document.createElement('span');
        heading.className = 'chat-chart-toolbar-title';
        heading.textContent = label;
        heading.title = label;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn-secondary chart-icon-btn';
        button.dataset.chatChartExpand = '';
        button.title = '放大查看图表';
        button.setAttribute('aria-label', `放大图表 ${label}`);
        button.setAttribute('aria-haspopup', 'dialog');
        PivotSafeHtml.setHtml(button, CHART_ZOOM_ICON);
        button.addEventListener('click', () => open(block, button));
        toolbar.append(heading, button);
        block.prepend(toolbar);
    }

    document.addEventListener('pivot:chat-session-changing', close);
    document.addEventListener('pivot:app-shown', close);
    window.addEventListener('pagehide', close);
    window.Pivot.exposeModule('chat.chartViewer', { addZoomButton });
})();
