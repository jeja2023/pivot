/* 对话图表收起为紧凑卡片，点击后在右侧非模态预览抽屉中渲染交互图表并支持数据表切换与图片导出。 */
(function initializeChatChartViewer() {
    'use strict';

    const CHART_DRAWER_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/><line x1="3" y1="20" x2="21" y2="20"/></svg>';
    const CHART_ZOOM_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>';
    const CHART_TYPE_BADGES = Object.freeze({
        bar: '柱状图',
        line: '折线图',
        area: '面积图',
        pie: '饼图'
    });

    const knownCards = new Map();
    let active = null;
    let observer = null;

    const currentUser = () => String(window.Pivot?.legacy?.currentUser?.id || 'current-page');
    const currentSession = () => String(window.Pivot?.legacy?.currentSessionId || '');
    const previewDrawer = () => window.Pivot?.moduleApi?.('chat.previewDrawer') || null;

    function normalizeSpec(raw) {
        const fromModule = window.Pivot?.moduleApi?.('chat.charts')?.normalizeSpec;
        if (typeof fromModule === 'function') return fromModule(raw);
        if (typeof normalizePivotChartSpec === 'function') return normalizePivotChartSpec(raw);
        return null;
    }

    function formatCellValue(spec, seriesItem, index) {
        if (spec.numericContract === 'decimal_string') {
            const exact = seriesItem?.exactValues?.[index];
            return exact == null ? '无有效值' : String(exact);
        }
        const value = seriesItem?.data?.[index];
        return value == null ? '' : String(value);
    }

    function buildChartTableRows(spec) {
        const xAxisLabel = String(spec.xAxis?.label || spec.xAxis?.field || '分类').trim() || '分类';
        const headers = [xAxisLabel, ...(spec.series || []).map(item => String(item?.name || '系列').trim() || '系列')];
        const maxRows = Math.max(
            spec.labels?.length || 0,
            ...(spec.series || []).map(item => Math.max(item?.data?.length || 0, item?.exactValues?.length || 0))
        );
        const rows = [];
        for (let i = 0; i < maxRows; i += 1) {
            const label = spec.labels?.[i] != null && spec.labels[i] !== '' ? String(spec.labels[i]) : String(i + 1);
            const cells = [label, ...(spec.series || []).map(item => formatCellValue(spec, item, i))];
            rows.push(cells);
        }
        return { headers, rows };
    }

    function buildChartDataTable(spec) {
        const wrap = document.createElement('div');
        wrap.className = 'table-container chat-chart-drawer-table-wrap';
        const table = document.createElement('table');
        table.className = 'data-table compact-table';
        const { headers, rows } = buildChartTableRows(spec);

        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        headers.forEach(text => {
            const th = document.createElement('th');
            th.textContent = text;
            headRow.appendChild(th);
        });
        thead.appendChild(headRow);

        const tbody = document.createElement('tbody');
        rows.forEach(cells => {
            const tr = document.createElement('tr');
            cells.forEach(text => {
                const td = document.createElement('td');
                td.textContent = text;
                tr.appendChild(td);
            });
            tbody.appendChild(tr);
        });
        table.append(thead, tbody);
        wrap.appendChild(table);
        return wrap;
    }

    function buildTsvText(spec) {
        const { headers, rows } = buildChartTableRows(spec);
        const escapeCell = value => String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim();
        return [headers, ...rows].map(line => line.map(escapeCell).join('\t')).join('\n');
    }

    function sanitizeFilenameBase(title) {
        return String(title || '数据图表')
            .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
            .replace(/\s+/g, '_')
            .replace(/^_+|_+$/g, '')
            .slice(0, 48) || '数据图表';
    }

    function readStageBackground(stage) {
        if (typeof getComputedStyle !== 'function') return '';
        const style = getComputedStyle(stage || document.body || document.documentElement);
        return style.getPropertyValue('--surface').trim() || style.backgroundColor || '';
    }

    function exportChartPng(stage, title) {
        if (!stage || stage.classList.contains('hidden')) {
            window.Pivot?.legacy?.showToast?.('请先切回图表视图后再下载图片。', 'info');
            return false;
        }
        const mount = stage.querySelector('.pivot-echart-canvas');
        const chart = mount ? window.echarts?.getInstanceByDom?.(mount) : null;
        let dataUrl = '';
        try {
            if (chart && typeof chart.getDataURL === 'function') {
                dataUrl = chart.getDataURL({
                    type: 'png',
                    pixelRatio: 2,
                    backgroundColor: readStageBackground(stage) || undefined
                });
            } else {
                const fallbackCanvas = stage.querySelector('.pivot-echart-block > canvas');
                if (fallbackCanvas && typeof fallbackCanvas.toDataURL === 'function') {
                    dataUrl = fallbackCanvas.toDataURL('image/png');
                }
            }
        } catch (_) {
            dataUrl = '';
        }
        if (!dataUrl || !dataUrl.startsWith('data:image/png')) {
            window.Pivot?.legacy?.showToast?.('图表尚未完成渲染，暂时无法导出图片。', 'warning');
            return false;
        }
        const link = document.createElement('a');
        link.href = dataUrl;
        link.download = `${sanitizeFilenameBase(title)}.png`;
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.Pivot?.legacy?.showToast?.('图表图片已下载。', 'success');
        return true;
    }

    function copyChartData(spec) {
        const tsv = buildTsvText(spec);
        if (!navigator.clipboard?.writeText) {
            window.Pivot?.legacy?.showToast?.('当前环境不支持自动复制，请切到数据表手动复制。', 'warning');
            return Promise.resolve(false);
        }
        return navigator.clipboard.writeText(tsv).then(() => {
            window.Pivot?.legacy?.showToast?.('图表数据已复制，可直接粘贴到电子表格。', 'success');
            return true;
        }).catch(() => {
            window.Pivot?.legacy?.showToast?.('复制失败，请切到数据表手动选中复制。', 'warning');
            return false;
        });
    }

    function isDrawerCurrent(state) {
        if (!state || active !== state || state.disposed) return false;
        if (!state.drawer?.isCurrent?.()) return false;
        if (state.userId !== currentUser() || state.sessionId !== currentSession()) return false;
        if (state.card?.isConnected) {
            return String(state.card.dataset.pivotEchart || '') === state.raw;
        }
        return Boolean(
            state.virtualMessageKey
            && window.Pivot?.moduleApi?.('chat.messageVirtualizer')?.isActive?.()
            && currentSession() === state.sessionId
        );
    }

    function close() {
        if (!active) return;
        active.drawer.close({ restoreFocus: false, reason: 'external-close' });
    }

    function cleanup() {
        previewDrawer()?.checkOwner?.();
        if (active && !isDrawerCurrent(active)) {
            active.drawer.close({ restoreFocus: false, reason: 'invalidated' });
        }
        for (const [card, record] of knownCards) {
            if (!card.isConnected) {
                knownCards.delete(card);
            } else if (record.userId !== currentUser()) {
                knownCards.delete(card);
                card.textContent = '账号已切换，请重新打开当前回复。';
            }
        }
    }

    function ensureObserver() {
        if (observer || typeof window.MutationObserver !== 'function' || !document.body) return;
        observer = new window.MutationObserver(() => cleanup());
        observer.observe(document.body, { childList: true, subtree: true });
    }

    function render(root = document) {
        if (!root?.querySelectorAll) return;
        ensureObserver();
        const cards = [...root.querySelectorAll('.pivot-echart-block[data-chat-chart-card="1"]')];
        if (root.matches?.('.pivot-echart-block[data-chat-chart-card="1"]')) cards.unshift(root);
        cards.forEach(card => {
            knownCards.set(card, {
                userId: currentUser(),
                sessionId: currentSession(),
                raw: String(card.dataset.pivotEchart || '')
            });
        });
        cleanup();
    }

    function open(card, trigger = null) {
        if (!card || !card.isConnected) return false;
        cleanup();
        const existingRecord = knownCards.get(card);
        if (existingRecord && existingRecord.userId !== currentUser()) {
            cleanup();
            return false;
        }
        if (active?.card === card && isDrawerCurrent(active)) {
            active.drawer.closeBtn?.focus?.({ preventScroll: true });
            return true;
        }
        const raw = String(card.dataset.pivotEchart || '');
        const spec = normalizeSpec(raw);
        if (!spec) {
            window.Pivot?.legacy?.showToast?.('图表配置无效，无法打开预览。', 'warning');
            return false;
        }
        const drawerApi = previewDrawer();
        if (!drawerApi?.open) {
            window.Pivot?.legacy?.showToast?.('右侧预览抽屉模块尚未就绪，请刷新后重试。', 'warning');
            return false;
        }
        const chartMarkupFn = window.Pivot?.moduleApi?.('chat.markdown')?.chartMarkup;
        if (typeof chartMarkupFn !== 'function') {
            window.Pivot?.legacy?.showToast?.('图表渲染模块尚未就绪，请刷新后重试。', 'warning');
            return false;
        }

        const title = String(spec.title || '数据图表').trim().slice(0, 120) || '数据图表';
        const badge = CHART_TYPE_BADGES[spec.chartType] || '图表';
        const triggerBtn = trigger || card.querySelector('[data-chat-chart-open], [data-chat-chart-expand]');
        const drawer = drawerApi.open({
            kind: 'chart',
            title,
            badge,
            iconHtml: CHART_DRAWER_ICON,
            trigger: triggerBtn,
            activeCard: card,
            panelClass: 'chat-chart-drawer',
            ariaLabel: `${title}预览`
        });
        drawer.panel.dataset.chatChartDrawer = '1';

        const toolbar = document.createElement('div');
        toolbar.className = 'chat-chart-drawer-toolbar';

        const summary = document.createElement('span');
        summary.className = 'chat-chart-drawer-summary';
        summary.textContent = `${badge} · ${spec.series.length} 组系列 · ${spec.labels.length} 项数据`;

        const actions = document.createElement('div');
        actions.className = 'chat-chart-drawer-actions';

        const toggleDataBtn = document.createElement('button');
        toggleDataBtn.type = 'button';
        toggleDataBtn.className = 'btn-secondary btn-compact';
        toggleDataBtn.dataset.chatChartAction = 'toggle-data';
        toggleDataBtn.setAttribute('aria-pressed', 'false');
        toggleDataBtn.textContent = '查看数据';

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'btn-secondary btn-compact';
        copyBtn.dataset.chatChartAction = 'copy-data';
        copyBtn.textContent = '复制数据';

        const downloadBtn = document.createElement('button');
        downloadBtn.type = 'button';
        downloadBtn.className = 'btn-secondary btn-compact';
        downloadBtn.dataset.chatChartAction = 'download-png';
        downloadBtn.textContent = '下载图片';

        actions.append(toggleDataBtn, copyBtn, downloadBtn);
        toolbar.append(summary, actions);

        const stage = document.createElement('div');
        stage.className = 'chat-chart-drawer-stage';
        PivotSafeHtml.setHtml(stage, chartMarkupFn(raw));

        const dataPane = document.createElement('div');
        dataPane.className = 'chat-chart-drawer-data hidden';
        dataPane.appendChild(buildChartDataTable(spec));

        drawer.body.replaceChildren(toolbar, stage, dataPane);

        const state = {
            card,
            drawer,
            stage,
            dataPane,
            raw,
            spec,
            userId: currentUser(),
            sessionId: currentSession(),
            virtualMessageKey: drawer.virtualMessageKey,
            disposed: false
        };
        active = state;
        knownCards.set(card, { userId: state.userId, sessionId: state.sessionId, raw });
        ensureObserver();

        toggleDataBtn.addEventListener('click', () => {
            if (!isDrawerCurrent(state)) return;
            const showData = dataPane.classList.contains('hidden');
            stage.classList.toggle('hidden', showData);
            dataPane.classList.toggle('hidden', !showData);
            toggleDataBtn.setAttribute('aria-pressed', showData ? 'true' : 'false');
            toggleDataBtn.textContent = showData ? '返回图表' : '查看数据';
            if (!showData) {
                requestAnimationFrame(() => {
                    if (!isDrawerCurrent(state)) return;
                    const mount = stage.querySelector('.pivot-echart-canvas');
                    window.echarts?.getInstanceByDom?.(mount)?.resize?.();
                });
            }
        });
        copyBtn.addEventListener('click', () => {
            if (!isDrawerCurrent(state)) return;
            void copyChartData(spec);
        });
        downloadBtn.addEventListener('click', () => {
            if (!isDrawerCurrent(state)) return;
            exportChartPng(stage, title);
        });

        drawer.setOnClose(() => {
            if (state.disposed) return;
            state.disposed = true;
            if (active === state) active = null;
            window.Pivot.legacy.teardownPivotCharts?.(drawer.body);
        });

        window.Pivot.legacy.renderPivotCharts(stage);
        return true;
    }

    function addZoomButton(block, title) {
        if (!block || block.dataset.chatChartCard === '1' || block.closest('.chat-chart-drawer')) return;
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
        button.title = '在右侧抽屉查看图表';
        button.setAttribute('aria-label', `预览图表 ${label}`);
        PivotSafeHtml.setHtml(button, CHART_ZOOM_ICON);
        button.addEventListener('click', () => open(block, button));
        toolbar.append(heading, button);
        block.prepend(toolbar);
    }

    document.addEventListener('click', (event) => {
        const trigger = event.target?.closest?.('[data-chat-chart-open]');
        if (!trigger) return;
        const card = trigger.closest('.pivot-echart-block[data-chat-chart-card="1"]');
        if (!card) return;
        event.preventDefault();
        open(card, trigger);
    });

    document.addEventListener('pivot:chat-session-changing', close);
    document.addEventListener('pivot:app-shown', () => {
        if (document.body.dataset.activeWorkspace !== 'chat') close();
        else cleanup();
    });
    window.addEventListener('pagehide', close);

    window.Pivot.exposeModule('chat.chartViewer', {
        addZoomButton,
        open,
        close,
        render
    });
})();
