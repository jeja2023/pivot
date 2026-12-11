(function () {
    'use strict';

    const app = window.Pivot.legacy.PivotDataAnalysis;

    function open(trigger, { query, renderFilters, truncated, ...options }) {
        const dialog = document.createElement('dialog');
        dialog.className = 'workspace-modal finance-graph-dialog';
        dialog.setAttribute('aria-labelledby', 'finance-graph-title');
        PivotSafeHtml.setHtml(dialog, `
            <div class="workspace-modal-header">
                <div class="finance-graph-heading">
                    <h3 id="finance-graph-title">资金关系图</h3>
                    <p data-finance-graph-scope>全局概览</p>
                </div>
                <button type="button" class="btn-secondary workspace-modal-close" data-finance-graph-close>关闭</button>
            </div>
            <div class="workspace-modal-body">
                <div class="finance-graph-toolbar">
                    ${renderFilters(query)}
                    <button type="button" class="btn-secondary" data-finance-graph-overview hidden>返回全局概览</button>
                </div>
                ${truncated ? '<p class="finance-flow-notice">来源数据集已截断，仅显示纳入本次分析的流水。</p>' : ''}
                <div class="finance-toolbar-row finance-graph-load" data-finance-graph-load>
                    <p class="finance-flow-status" role="status"></p>
                    <button type="button" class="btn-secondary" data-finance-graph-load-retry hidden>重试</button>
                </div>
                <section class="finance-graph" aria-label="资金关系图画布" hidden></section>
            </div>`);
        const form = dialog.querySelector('form');
        const closeButton = dialog.querySelector('[data-finance-graph-close]');
        const overview = dialog.querySelector('[data-finance-graph-overview]');
        const scope = dialog.querySelector('[data-finance-graph-scope]');
        const loading = dialog.querySelector('[data-finance-graph-load]');
        const status = loading.querySelector('[role="status"]');
        const retry = loading.querySelector('button');
        const host = dialog.querySelector('.finance-graph');
        let account = query.account;
        let filters = Object.fromEntries(new FormData(form));
        let disposeGraph;
        let pending;
        let disposed = false;
        const active = () => !disposed && dialog.open && options.isCurrent();

        function reportError(error) {
            disposeGraph?.();
            disposeGraph = null;
            host.replaceChildren();
            host.hidden = true;
            loading.hidden = false;
            status.textContent = error.message;
            retry.hidden = options.invalidSource(error);
            if (retry.hidden) options.invalidate(error);
        }

        async function load() {
            pending?.abort();
            disposeGraph?.();
            disposeGraph = null;
            const controller = new AbortController();
            pending = controller;
            scope.textContent = account ? '账户往来' : '全局概览';
            overview.hidden = !account;
            host.replaceChildren();
            host.hidden = true;
            loading.hidden = false;
            retry.hidden = true;
            status.textContent = '正在读取资金关系…';
            try {
                const data = await options.read({ ...filters, ...(account ? { account } : { overview: true }) }, controller.signal);
                if (!active() || pending !== controller) return;
                if (data.account) scope.textContent = options.accountName(data.account);
                host.hidden = false;
                loading.hidden = true;
                disposeGraph = app.mountTransactionGraph(host, {
                    ...options, data, query: filters, isCurrent: active, invalidate: reportError,
                    focusAccount: id => { account = id; overview.hidden = false; overview.focus(); void load(); }
                });
            } catch (error) {
                if (active() && pending === controller) reportError(error);
            } finally {
                if (pending === controller) pending = null;
            }
        }

        function dispose() {
            if (disposed) return;
            disposed = true;
            pending?.abort();
            disposeGraph?.();
            if (dialog.open) dialog.close();
            dialog.remove();
            if (trigger.isConnected && options.isCurrent()) trigger.focus({ preventScroll: true });
        }

        form.addEventListener('submit', event => {
            event.preventDefault();
            filters = Object.fromEntries(new FormData(form));
            void load();
        });
        overview.addEventListener('click', () => {
            account = undefined;
            closeButton.focus();
            void load();
        });
        retry.addEventListener('click', () => { closeButton.focus(); void load(); });
        closeButton.addEventListener('click', dispose);
        dialog.addEventListener('close', dispose, { once: true });
        document.body.appendChild(dialog);
        dialog.showModal();
        closeButton.focus();
        void load();
        return dispose;
    }

    app.openTransactionGraphDialog = open;
})();
