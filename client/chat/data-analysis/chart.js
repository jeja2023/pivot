
(function () {
    const app = window.Pivot.legacy.PivotDataAnalysis;
    if (!app) throw new Error('数据分析上下文模块未加载');
    const { API, state, html, esc, activeDataset } = app;
    const fetchJson = (...args) => app.fetchJson(...args);
    const guardButton = (...args) => app.guardButton(...args);
    const toast = (...args) => app.toast(...args);

    function chartNumericFields(dataset = activeDataset()) {
        return (dataset?.profile || []).filter(item => item.type === 'number').map(item => item.key);
    }

    function selectHasOption(select, value) {
        return Array.from(select?.options || []).some(option => option.value === value);
    }

    function syncChartAggregationControls(source = 'auto', notify = false) {
        const yEl = document.getElementById('data-analysis-chart-y');
        const aggregationEl = document.getElementById('data-analysis-chart-aggregation');
        if (!yEl || !aggregationEl) return;
        const aggregation = aggregationEl.value || 'sum';
        if (yEl.value || aggregation === 'count') return;

        if (source === 'aggregation') {
            const fallback = chartNumericFields().find(key => selectHasOption(yEl, key));
            if (fallback) {
                yEl.value = fallback;
                return;
            }
        }

        aggregationEl.value = 'count';
        if (notify) toast('未选择数值字段，已自动切换为计数。', 'warning');
    }

    function syncChartTypeControls(source = 'auto') {
        const typeEl = document.getElementById('data-analysis-chart-type');
        const groupEl = document.getElementById('data-analysis-chart-group');
        const y2El = document.getElementById('data-analysis-chart-y2');
        const sortEl = document.getElementById('data-analysis-chart-sort');
        const groupControl = document.querySelector('[data-data-analysis-chart-control="group"]');
        const secondaryControl = document.querySelector('[data-data-analysis-chart-control="secondary"]');
        const chartType = typeEl?.value || 'bar';
        const hidesGroup = ['pie', 'funnel', 'scatter', 'boxplot', 'dual_axis'].includes(chartType);
        const needsSecondary = chartType === 'dual_axis';
        groupControl?.classList.toggle('hidden', hidesGroup);
        secondaryControl?.classList.toggle('hidden', !needsSecondary);
        if (hidesGroup && groupEl) groupEl.value = '';
        if (!needsSecondary && y2El) y2El.value = '';
        if (!sortEl || !['auto', 'type'].includes(source)) return;

        const isTrendChart = chartType === 'line' || chartType === 'area';
        if (isTrendChart && ['value_desc', 'value_asc'].includes(sortEl.value)) {
            sortEl.value = 'label_asc';
        } else if (!isTrendChart && ['label_asc', 'label_desc'].includes(sortEl.value)) {
            sortEl.value = 'value_desc';
        }
    }

    function chartConfig() {
        const value = key => document.getElementById(`data-analysis-chart-${key}`)?.value || '';
        const [sortBy, sortOrder] = (value('sort') || 'value_desc').split('_');
        const config = {
            xField: value('x'), yField: value('y'), y2Field: value('y2'), groupField: value('group'),
            chartType: value('type') || 'bar', aggregation: value('aggregation') || 'count',
            limit: Number(value('limit')) || 30, sortBy, sortOrder, colorPalette: value('palette') || 'teal'
        };
        if (!config.xField) throw new Error('请先在图表生成页选择分类字段。');
        if (config.chartType === 'dual_axis' && (!config.yField || !config.y2Field || config.aggregation === 'count')) {
            throw new Error('双轴图需要选择主、辅助数值字段及数值聚合方式，不支持计数。');
        }
        return config;
    }

    async function buildChart() {
        const dataset = activeDataset();
        if (!dataset) {
            toast('请选择分析数据集', 'warning');
            return;
        }
        const xField = document.getElementById('data-analysis-chart-x')?.value;
        if (!xField) {
            toast('请选择分类字段', 'warning');
            return;
        }
        await guardButton('data-analysis-build-chart', '生成中…', async () => {
            const current = app.captureRequest('chart');
            syncChartAggregationControls('build', true);
            syncChartTypeControls('build');
            const payload = chartConfig();
            const data = await fetchJson(`${API}/datasets/${encodeURIComponent(dataset.id)}/chart`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            if (!current()) return;
            state.chart = data.chart;
            renderChart();
        });
    }

    function renderChart() {
        const box = document.getElementById('data-analysis-chart-result');
        if (!box) return;
        window.Pivot.legacy.teardownPivotCharts?.(box);
        if (!state.chart) {
            const suggestions = state.summary?.suggestions || [];
            PivotSafeHtml.setHtml(box, suggestions.length ? `
                <div class="data-analysis-suggestions">
                    ${suggestions.map((item, index) => `
                        <button type="button" data-data-analysis-chart-suggestion="${index}">
                            <strong>${esc(item.title)}</strong>
                            <span>${esc(item.chartType)} / ${esc(item.aggregation)}</span>
                        </button>
                    `).join('')}
                </div>
            ` : '<div class="data-analysis-empty">选择字段后生成图表</div>');
            return;
        }
        const chartTitle = state.chart?.title || '图表分析';
        const xLabel = state.chart?.xAxis?.label || '';
        const yLabel = state.chart?.yAxis?.label || '';
        const metaParts = [];
        if (state.chart.source?.seriesTruncated) metaParts.push(`仅展示 ${Number(state.chart.source.seriesLimit)}/${Number(state.chart.source.totalSeries)} 个系列，未展示的系列不参与图表导出`);
        if (xLabel) metaParts.push(`分类: ${esc(xLabel)}`);
        if (yLabel) metaParts.push(`指标: ${esc(yLabel)}`);
        const metaHtml = metaParts.length ? `<div class="data-analysis-chart-meta-text">${metaParts.join(' | ')}</div>` : '';

        PivotSafeHtml.setHtml(box, `
            <div class="data-analysis-chart-header">
                <div class="data-analysis-chart-heading">
                    <h5 class="data-analysis-chart-title">${esc(chartTitle)}</h5>
                    ${metaHtml}
                </div>
                <div class="data-analysis-chart-actions">
                    <button id="data-analysis-chart-presentation" class="btn-primary" type="button"${!state.chart.artifactId || !state.chart.source?.sourceVersion || !['bar', 'line', 'area', 'pie'].includes(state.chart.chartType) ? ' disabled title="请重新生成柱形图、折线图、面积图或饼图后创建汇报"' : ''}>${state.chart.reportPresentationId ? '打开汇报 PPT' : '生成汇报 PPT'}</button>
                    <button id="data-analysis-chart-png" class="btn-secondary" type="button">保存为图片</button>
                    <button id="data-analysis-chart-data-csv" class="btn-secondary" type="button">导出图表数据 (CSV)</button>
                </div>
            </div>
            <div class="pivot-echart-block" data-pivot-echart="${html.escapeAttr(JSON.stringify(state.chart))}">
                <div class="pivot-echart-title">${esc(chartTitle)}</div>
                <div class="pivot-echart-canvas"></div>
                <canvas height="300"></canvas>
                <pre class="pivot-echart-error-text"></pre>
            </div>
        `);
        window.Pivot.legacy.renderPivotCharts?.(box);
    }

    async function createPresentationFromChart() {
        const chart = state.chart;
        if (!chart?.artifactId || !chart.source?.sourceVersion) throw new Error('请先重新生成图表，再创建汇报。');
        const availability = window.Pivot.moduleApi('apps.availability');
        if (availability?.isEnabled && !availability.isEnabled('presentations')) throw new Error('PPT 制作应用已关闭，请联系系统 admin 开启。');
        await guardButton('data-analysis-chart-presentation', '正在准备汇报…', async () => {
            const current = app.captureRequest('chart-report');
            chart.reportRequestKey ||= window.crypto.randomUUID();
            let result;
            try {
                result = await fetchJson('/api/apps/presentations/from-analysis', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ artifactId: chart.artifactId, requestKey: chart.reportRequestKey }) });
            } catch (error) {
                if (current() && state.chart === chart) throw error;
                return;
            }
            if (!current() || state.chart !== chart) return;
            chart.reportPresentationId = result.presentation.id;
            renderChart();
            toast('可编辑汇报已保存，包含图表、统计范围和数据明细。请核对后导出。', 'success');
            await window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'presentations', presentationId: result.presentation.id });
        });
    }

    // 把当前图表块导出为 PNG：优先用 ECharts 实例的 getDataURL，回退到 2D canvas 的 toDataURL。
    function downloadChartPng() {
        const box = document.getElementById('data-analysis-chart-result');
        const block = box?.querySelector('.pivot-echart-block');
        if (!block) return;
        let dataUrl = '';
        try {
            if (block._pivotEchart && typeof block._pivotEchart.getDataURL === 'function') {
                dataUrl = block._pivotEchart.getDataURL({ type: 'png', pixelRatio: 2, backgroundColor: '#fff' });
            } else {
                const canvas = block.querySelector('canvas');
                if (canvas && !canvas.hidden) dataUrl = canvas.toDataURL('image/png');
            }
        } catch (_e) { dataUrl = ''; }
        if (!dataUrl) {
            toast('图表尚未渲染完成，请稍后再试', 'warning');
            return;
        }
        const link = document.createElement('a');
        link.href = dataUrl;
        link.download = `${(state.chart?.title || 'chart').replace(/[<>:"/\\|?*]/g, '_').slice(0, 60)}.png`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
    }

    // 将 HTML 表格数据前端导出为 CSV (包含 UTF-8 BOM 防乱码)
    function exportTableToCsv(tableElement, filename) {
        if (!tableElement) return;
        const rows = Array.from(tableElement.querySelectorAll('tr'));
        const csvContent = rows.map(row => {
            const cells = Array.from(row.querySelectorAll('th, td'));
            return cells.map(cell => {
                let text = cell.dataset?.csvValue ?? cell.textContent ?? '';
                text = text.replace(/"/g, '""');
                return `"${text}"`;
            }).join(',');
        }).join('\n');

        const blob = new Blob(['\uFEFF' + csvContent], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.setAttribute('download', filename || 'export.csv');
        link.style.visibility = 'hidden';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
    }

    function chartExportRows(chart) {
        const x = chart.xAxis?.label || '分类字段';
        const y = chart.yAxis?.label || '数值';
        const labels = chart.labels || chart.xAxis?.data;
        const series = chart.series || [];
        const first = series[0];
        if (Array.isArray(chart.dataset?.source)) return chart.dataset.source;
        if (!Array.isArray(first?.data)) return [];
        if (chart.chartType === 'scatter') return [[x, y], ...first.data];
        if (chart.chartType === 'heatmap') {
            return [[x, chart.groupBy?.label || '分组', y],
                ...first.data.map(([i, j, value]) => [labels[i], first.rowLabels[j], value])];
        }
        if (chart.chartType === 'boxplot') {
            return [[x, '最小值', '下四分位数', '中位数', '上四分位数', '最大值'],
                ...first.data.map((values, i) => [labels[i], ...values])];
        }
        if (Array.isArray(labels) && series.every(item => item.data?.length === labels.length)) {
            return [[x, ...series.map(item => item.name || y)],
                ...labels.map((label, i) => [label, ...series.map(item => item.data[i]?.value ?? item.data[i])])];
        }
        if (first.data.every(item => item?.name !== undefined && item.value !== undefined)) {
            return [[x, y], ...first.data.map(item => [item.name, item.value])];
        }
        return [];
    }

    function exportChartDataToCsv() {
        const chart = state.chart;
        if (!chart) return;
        const rows = chartExportRows(chart);
        if (!rows.length) return toast('图表数据格式暂不支持导出', 'warning');
        const csvContent = '\uFEFF' + rows.map(row => row.map(cell =>
            `"${String(cell ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.setAttribute('download', `${(chart.title?.text || chart.title || '图表数据').replace(/[<>:"/\\|?*]/g, '_').slice(0, 60)}.csv`);
        link.style.visibility = 'hidden';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
    }

    Object.assign(app, {
        chartConfig,
        chartExportRows,
        chartNumericFields,
        selectHasOption,
        syncChartAggregationControls,
        syncChartTypeControls,
        buildChart,
        createPresentationFromChart,
        renderChart,
        downloadChartPng,
        exportTableToCsv,
        exportChartDataToCsv
    });
})();
