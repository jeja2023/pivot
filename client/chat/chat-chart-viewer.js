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

    function addZoomButton(block, title) {
        if (!block.closest('#message-container') || block.querySelector('[data-chat-chart-expand]')) return;
        const toolbar = document.createElement('div');
        toolbar.className = 'chat-chart-toolbar';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn-secondary btn-xs';
        button.dataset.chatChartExpand = '';
        const label = String(title || '图表').trim().slice(0, 120) || '图表';
        button.setAttribute('aria-label', `放大图表 ${label}`);
        button.setAttribute('aria-haspopup', 'dialog');
        button.textContent = '放大图表';
        button.addEventListener('click', () => open(block, button));
        toolbar.appendChild(button);
        block.prepend(toolbar);
    }

    document.addEventListener('pivot:chat-session-changing', close);
    document.addEventListener('pivot:app-shown', close);
    window.addEventListener('pagehide', close);
    window.Pivot.exposeModule('chat.chartViewer', { addZoomButton });
})();
