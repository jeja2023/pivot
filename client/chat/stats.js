/* 统计与日志模块 Stats & Logs */

function formatStatsPriceCurrency(value) {
    const raw = String(value || '').trim();
    if (!raw) return '人民币';
    return /[一-龥]/.test(raw) ? raw : '人民币';
}

function formatEstimatedCost(value, currency = '人民币') {
    const currencyLabel = formatStatsPriceCurrency(currency);
    const amount = Number(value || 0);
    if (amount <= 0) return `${currencyLabel} 0`;
    return `${currencyLabel} ${amount.toLocaleString(undefined, { maximumFractionDigits: 6 })}`;
}

const USAGE_ROLE_LABELS = {
    user: '提问',
    assistant: '回答',
    chat_provider: '对话 · 端点报告',
    chat_estimated: '对话 · 估算',
    chat_mixed: '对话 · 部分估算',
    chat_video_input: '视频输入 · 历史记录',
    system: '系统',
    tool: '工具',
    deleted_session: '已删会话',
    rag_embedding: '知识库向量',
    agent_planner: '智能体规划',
    agent_summary: '智能体总结',
    openai_api_key: 'OpenAI 兼容接口',
    openai_cookie: '网页登录接口',
    embedding_api_key: '向量接口',
    embedding_cookie: '网页登录向量',
    api: 'API 调用',
    unknown: '未知'
};

function formatUsageRoleLabel(role) {
    const key = String(role || 'unknown').trim() || 'unknown';
    if (USAGE_ROLE_LABELS[key]) return USAGE_ROLE_LABELS[key];
    if (key.startsWith('agent_')) return '智能体调用';
    if (key.includes('embedding')) return '向量调用';
    if (key.includes('api_key')) return 'API Key 调用';
    if (key.includes('cookie')) return '网页登录调用';
    return '其它调用';
}

function getDetailsFilterParams() {
    const user = document.getElementById('details-filter-user')?.value.trim() || '';
    const model = document.getElementById('details-filter-model')?.value.trim() || '';
    const role = document.getElementById('details-filter-role')?.value || '';
    const startDate = document.getElementById('details-filter-start')?.value || '';
    const endDate = document.getElementById('details-filter-end')?.value || '';
    return { user, model, role, startDate, endDate };
}

function resetDetailsFilters() {
    const userEl = document.getElementById('details-filter-user');
    const modelEl = document.getElementById('details-filter-model');
    const roleEl = document.getElementById('details-filter-role');
    const startEl = document.getElementById('details-filter-start');
    const endEl = document.getElementById('details-filter-end');
    if (userEl) userEl.value = '';
    if (modelEl) modelEl.value = '';
    if (roleEl) roleEl.value = '';
    if (startEl) startEl.value = '';
    if (endEl) endEl.value = '';
    window.Pivot.legacy.loadDetails(1);
}

window.Pivot.legacy.loadDetails = async function(page = 1) {
    const requestedPage = Math.max(parseInt(page, 10) || 1, 1);
    pageState.details = requestedPage;
    const titleEl = document.getElementById('details-title') || document.getElementById('usage-title');
    if (titleEl) titleEl.innerText = '用量明细';
    try {
        const { user, model, role, startDate, endDate } = getDetailsFilterParams();
        const limit = Math.max(parseInt(pageState.limit, 10) || 15, 1);
        const params = new URLSearchParams({ page: String(requestedPage), limit: String(limit) });
        if (user) params.set('user', user);
        if (model) params.set('model', model);
        if (role) params.set('role', role);
        if (startDate) params.set('startDate', startDate);
        if (endDate) params.set('endDate', endDate);

        const res = await apiFetch(`${API_BASE}/stats/details?${params.toString()}`, { headers: authHeaders() });
        const { data = [], total = 0 } = await res.json();
        const hasFilters = Boolean(user || model || role || startDate || endDate);
        const tbody = document.getElementById('details-list-body');
        if (!tbody) return;
        PivotSafeHtml.setHtml(tbody, data.length ? data.map((d, i) => {
            const roleLabel = formatUsageRoleLabel(d.role);
            const username = d.username || '-';
            const displayName = d.nickname || d.username || '-';
            return `
                <tr>
                    <td class="text-center">${(requestedPage - 1) * limit + i + 1}</td>
                    <td title="${escapeHtml(formatDateToCN(d.created_at))}">${escapeHtml(formatDateToCN(d.created_at))}</td>
                    <td title="${escapeHtml(username)}">${escapeHtml(username)}</td>
                    <td title="${escapeHtml(displayName)}">${escapeHtml(displayName)}</td>
                    <td title="${escapeHtml(d.model_name || '未知')}">${escapeHtml(d.model_name || '未知')}</td>
                    <td class="text-center" title="${escapeHtml(roleLabel)}">${escapeHtml(roleLabel)}</td>
                    <td class="text-center" title="${Number(d.input_tokens || 0).toLocaleString()}">${formatTokenCount(d.input_tokens)}</td>
                    <td class="text-center" title="${Number(d.output_tokens || 0).toLocaleString()}">${formatTokenCount(d.output_tokens)}</td>
                    <td class="text-center" title="${Number(d.token_count || 0).toLocaleString()}">${formatTokenCount(d.token_count)}</td>
                </tr>
            `;
        }).join('') : `<tr><td colspan="9" class="text-center">${hasFilters ? '未找到符合条件的明细数据' : '暂无明细数据'}</td></tr>`);
        renderPagination('details', total, requestedPage);
    } catch (e) {
        renderPagination('details', 0, 1);
        showToast('加载明细失败', 'error');
    }
};

function getStatsFilterParams() {
    const user = document.getElementById('stats-filter-user')?.value.trim() || '';
    const model = document.getElementById('stats-filter-model')?.value.trim() || '';
    const startDate = document.getElementById('stats-filter-start')?.value || '';
    const endDate = document.getElementById('stats-filter-end')?.value || '';
    return { user, model, startDate, endDate };
}

function resetStatsFilters() {
    const userEl = document.getElementById('stats-filter-user');
    const modelEl = document.getElementById('stats-filter-model');
    const startEl = document.getElementById('stats-filter-start');
    const endEl = document.getElementById('stats-filter-end');
    if (userEl) userEl.value = '';
    if (modelEl) modelEl.value = '';
    if (startEl) startEl.value = '';
    if (endEl) endEl.value = '';
    window.Pivot.legacy.loadStats(1);
}

window.Pivot.legacy.loadStats = async function(page = pageState.stats || 1) {
    const requestedPage = Math.max(parseInt(page, 10) || 1, 1);
    pageState.stats = requestedPage;
    const titleEl = document.getElementById('stats-title') || document.getElementById('usage-title');
    if (titleEl) titleEl.innerText = '用量统计';
    try {
        const { user, model, startDate, endDate } = getStatsFilterParams();
        const limit = Math.max(parseInt(pageState.limit, 10) || 15, 1);
        const params = new URLSearchParams({
            page: String(requestedPage),
            limit: String(limit)
        });
        if (user) params.set('user', user);
        if (model) params.set('model', model);
        if (startDate) params.set('startDate', startDate);
        if (endDate) params.set('endDate', endDate);

        const res = await apiFetch(`${API_BASE}/stats/usage?${params.toString()}`, { headers: authHeaders() });
        const payload = await res.json();
        const data = Array.isArray(payload) ? payload : (payload.data || []);
        const total = Array.isArray(payload) ? data.length : Number(payload.total || data.length || 0);
        const tbody = document.getElementById('stats-list-body');
        if (!tbody) return;
        const hasFilters = Boolean(user || model || startDate || endDate);
        PivotSafeHtml.setHtml(tbody, data.length ? data.map((s, idx) => `
            <tr>
                <td class="text-center">${(requestedPage - 1) * limit + idx + 1}</td>
                <td title="${escapeHtml(s.username)}">${escapeHtml(s.username)}</td>
                <td title="${escapeHtml(s.nickname || s.username)}">${escapeHtml(s.nickname || s.username)}</td>
                <td title="${escapeHtml(s.model_name || '未知模型')}">${escapeHtml(s.model_name || '未知模型')}</td>
                <td class="text-center">${s.msg_count}</td>
                <td class="text-center" title="${Number(s.input_tokens || 0).toLocaleString()}">${formatTokenCount(s.input_tokens)}</td>
                <td class="text-center" title="${Number(s.output_tokens || 0).toLocaleString()}">${formatTokenCount(s.output_tokens)}</td>
                <td class="text-center" title="${Number(s.total_tokens || 0).toLocaleString()}">${formatTokenCount(s.total_tokens)} / <small>${escapeHtml(formatEstimatedCost(s.estimated_cost, s.price_currency || '人民币'))}</small></td>
                <td>${s.last_active || '-'}</td>
            </tr>
        `).join('') : `<tr><td colspan="9" class="text-center">${hasFilters ? '未找到符合条件的统计数据' : '暂无统计数据'}</td></tr>`);
        renderPagination('stats', total, requestedPage);
    } catch (e) {
        renderPagination('stats', 0, 1);
        showToast('加载统计失败', 'error');
    }
};

const trendChartStates = new Map();
const TREND_CHART_MAX_LAYOUT_RETRIES = 120;

function buildTrendChartLabelIndexes(pointCount, chartWidth, minimumGap) {
    if (pointCount < 1) return new Set();
    if (pointCount === 1) return new Set([0]);
    const maxLabels = Math.max(2, Math.floor(Math.max(chartWidth, 1) / minimumGap));
    const labelCount = Math.min(pointCount, maxLabels);
    const indexes = new Set();
    for (let i = 0; i < labelCount; i += 1) {
        indexes.add(Math.round((pointCount - 1) * (i / (labelCount - 1))));
    }
    return indexes;
}

function getTrendChartState(canvasId) {
    let state = trendChartStates.get(canvasId);
    if (!state) {
        state = {
            data: [],
            drawFrame: 0,
            layoutRetries: 0,
            parent: null,
            resizeObserver: null,
            observedWidth: 0
        };
        trendChartStates.set(canvasId, state);
    }
    return state;
}

function queueTrendChartRender(canvasId) {
    const state = trendChartStates.get(canvasId);
    if (!state) return;
    if (state.drawFrame) window.cancelAnimationFrame(state.drawFrame);
    // 设置页会在切换标签后更新缩放画布。连续等待两个绘制帧，确保图表取到
    // CSS、画布宽度和 transform 都已稳定后的逻辑宽度，避免首帧按过窄容器绘制。
    state.drawFrame = window.requestAnimationFrame(() => {
        state.drawFrame = window.requestAnimationFrame(() => {
            state.drawFrame = 0;
            drawTrendChart(canvasId);
        });
    });
}

function observeTrendChartContainer(canvasId, canvas) {
    if (typeof window.ResizeObserver !== 'function') return;
    const state = getTrendChartState(canvasId);
    const parent = canvas.parentElement;
    if (!parent || state.parent === parent) return;
    state.resizeObserver?.disconnect();
    state.parent = parent;
    state.observedWidth = 0;
    state.resizeObserver = new window.ResizeObserver(entries => {
        const width = entries[0]?.contentRect?.width || parent.clientWidth || 0;
        if (Math.abs(width - state.observedWidth) < 1) return;
        state.observedWidth = width;
        queueTrendChartRender(canvasId);
    });
    state.resizeObserver.observe(parent);
}

function drawTrendChart(canvasId) {
    const state = trendChartStates.get(canvasId);
    const canvas = document.getElementById(canvasId);
    if (!state || !canvas) return;
    const parentWidth = Math.round(canvas.parentElement?.clientWidth || 0);
    // 容器在 hidden 状态、样式尚未应用或缩放画布尚未完成时会读到 0。
    // 数据保存在 state 中，待布局就绪后重试，而不是用错误的最小宽度落盘。
    if (parentWidth < 1) {
        state.layoutRetries += 1;
        if (state.layoutRetries <= TREND_CHART_MAX_LAYOUT_RETRIES) queueTrendChartRender(canvasId);
        return;
    }
    state.layoutRetries = 0;

    const ctx = canvas.getContext('2d');
    const width = parentWidth;
    const height = state.logicalHeight ??= Number(canvas.getAttribute('height')) || 150;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const chartData = state.data;
    const values = chartData.map(d => Number(d?.tokens) || 0);
    const labels = chartData.map(d => String(d?.day || '').slice(5));
    const max = Math.max(...values, 1);
    const showAxisMax = canvasId !== 'usage-trend-chart' && values.length > 0;
    const maxAxisText = showAxisMax ? formatTokenCount(max) : '';
    ctx.font = '11px sans-serif';
    const padLeft = showAxisMax ? Math.max(48, Math.ceil(ctx.measureText(maxAxisText).width) + 16) : 30;
    const padRight = 30;
    const padTop = height < 180 ? 22 : 28;
    const padBottom = height < 180 ? 24 : 42;
    const chartW = width - padLeft - padRight;
    const chartH = height - padTop - padBottom;

    const theme = window.getComputedStyle?.(canvas);
    const color = key => theme?.getPropertyValue(key).trim();
    ctx.strokeStyle = color('--border');
    ctx.lineWidth = 1;
    for (let i = 0; i <= 3; i++) {
        const y = padTop + chartH * (i / 3);
        ctx.beginPath();
        ctx.moveTo(padLeft, y);
        ctx.lineTo(width - padRight, y);
        ctx.stroke();
    }

    if (values.length === 0) {
        ctx.fillStyle = color('--text-muted');
        ctx.font = '13px sans-serif';
        ctx.fillText('暂无趋势数据', padLeft, height / 2);
        canvas.style.visibility = 'visible';
        return;
    }

    const points = values.map((v, i) => ({
        x: padLeft + (values.length === 1 ? chartW / 2 : chartW * i / (values.length - 1)),
        y: padTop + chartH - (v / max) * chartH,
        label: labels[i],
        value: v
    }));

    ctx.beginPath();
    points.forEach((p, i) => i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y));
    ctx.strokeStyle = color('--primary');
    ctx.lineWidth = 2;
    ctx.stroke();
    
    ctx.fillStyle = color('--primary');
    ctx.lineTo(points[points.length - 1].x, height - padBottom);
    ctx.lineTo(points[0].x, height - padBottom);
    ctx.closePath();
    ctx.globalAlpha = 0.12;
    ctx.fill();
    ctx.globalAlpha = 1;

    ctx.fillStyle = color('--primary');
    points.forEach(p => {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 3, 0, Math.PI * 2);
        ctx.fill();
    });
    // 30 个日期的数值在窄窗口中无法同时保持可读。只保留均匀抽样的浮层，
    // 其余点仍通过折线和标记完整呈现，避免数值标签相互堆叠。
    const valueLabelIndexes = buildTrendChartLabelIndexes(values.length, chartW, 76);
    ctx.font = '10px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    points.forEach((p, index) => {
        if (!valueLabelIndexes.has(index)) return;
        const text = formatTokenCount(p.value);
        const y = Math.max(14, p.y - 7);
        const textWidth = ctx.measureText(text).width;
        const labelX = Math.min(
            width - padRight - textWidth / 2,
            Math.max(padLeft + textWidth / 2, p.x)
        );
        ctx.fillStyle = color('--surface');
        ctx.fillRect(labelX - textWidth / 2 - 3, y - 12, textWidth + 6, 14);
        ctx.fillStyle = color('--text-main');
        ctx.fillText(text, labelX, y);
    });
    const labelIndexes = buildTrendChartLabelIndexes(values.length, chartW, 110);
    ctx.fillStyle = color('--text-muted');
    ctx.font = '11px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    labelIndexes.forEach(index => {
        const p = points[index];
        if (!p) return;
        ctx.fillText(p.label || '', p.x, height - padBottom + 8);
    });
    if (showAxisMax) {
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText(maxAxisText, padLeft - 8, padTop);
    }
    canvas.style.visibility = 'visible';
}

function renderTrendChart(canvasId, data) {
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    const state = getTrendChartState(canvasId);
    state.data = Array.isArray(data) ? data : [];
    // 尚未得到稳定尺寸前保持空白，不能让用户看到以错误宽度绘制的压缩图表。
    canvas.style.visibility = 'hidden';
    observeTrendChartContainer(canvasId, canvas);
    queueTrendChartRender(canvasId);
}

window.addEventListener('resize', () => {
    trendChartStates.forEach((_state, canvasId) => queueTrendChartRender(canvasId));
});

document.addEventListener('pivot:settings-workspace-scale-applied', () => {
    trendChartStates.forEach((_state, canvasId) => queueTrendChartRender(canvasId));
});

window.Pivot.legacy.exportDetails = () => {
    const { user, model, role, startDate, endDate } = getDetailsFilterParams();
    const params = new URLSearchParams();
    if (user) params.set('user', user);
    if (model) params.set('model', model);
    if (role) params.set('role', role);
    if (startDate) params.set('startDate', startDate);
    if (endDate) params.set('endDate', endDate);
    const qs = params.toString();
    downloadFileByFetch(`${API_BASE}/stats/details/export${qs ? `?${qs}` : ''}`, 'usage_details.csv', { streamCsv: true });
};
window.Pivot.legacy.exportModelCosts = () => downloadFileByFetch(`${API_BASE}/stats/model-costs/export`, 'model_costs.csv');
window.Pivot.legacy.exportCompliancePackage = () => window.Pivot.moduleApi('settings.audit').createPackage();

window.Pivot.legacy.openMonitorRoutesModal = () => {
    const routesCard = document.getElementById('monitor-routes-panel-card');
    if (routesCard) {
        const overviewTab = document.getElementById('monitor-overview-tab');
        if (overviewTab && !overviewTab.classList.contains('active')) {
            overviewTab.click();
        }
        routesCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        routesCard.classList.remove('is-highlighted');
        void routesCard.offsetWidth;
        routesCard.classList.add('is-highlighted');
        setTimeout(() => routesCard.classList.remove('is-highlighted'), 2000);
        return;
    }
    const modal = document.getElementById('monitor-routes-modal');
    modal?.classList.remove('hidden');
    modal?.setAttribute('aria-hidden', 'false');
};

window.Pivot.legacy.closeMonitorRoutesModal = () => {
    const modal = document.getElementById('monitor-routes-modal');
    modal?.classList.add('hidden');
    modal?.setAttribute('aria-hidden', 'true');
};

window.Pivot.legacy.exportStats = () => {
    const { user, model, startDate, endDate } = getStatsFilterParams();
    const params = new URLSearchParams();
    if (user) params.set('user', user);
    if (model) params.set('model', model);
    if (startDate) params.set('startDate', startDate);
    if (endDate) params.set('endDate', endDate);
    const qs = params.toString();
    downloadFileByFetch(`${API_BASE}/stats/usage/export${qs ? `?${qs}` : ''}`, 'usage_stats.csv');
};

window.Pivot.legacy.loadLogs = async function(page = 1, options) {
    pageState.logs = page;
    return window.Pivot.moduleApi('settings.audit').load(page, pageState.logsLimit || 15, options);
};
window.Pivot.legacy.resetLogFilters = () => window.Pivot.moduleApi('settings.audit').clear();
window.Pivot.legacy.exportLogs = () => window.Pivot.moduleApi('settings.audit').download();

window.Pivot.legacy.loadReport = async function() {
    window.Pivot.legacy.bindReportDateFilters?.();
    window.Pivot.legacy.syncReportDateFilters?.();
    const unit = document.getElementById('report-unit')?.value || '';
    const username = document.getElementById('report-username')?.value || '';
    const period = document.getElementById('report-days')?.value || '30';
    const start = document.getElementById('report-start')?.value || '';
    const end = document.getElementById('report-end')?.value || '';
    const params = new URLSearchParams({ unit, username });
    if (period === 'custom') {
        if (!start || !end) return showToast('请选择自定义开始和结束日期', 'error');
        if (start > end) return showToast('开始日期不能晚于结束日期', 'error');
        params.set('start', start);
        params.set('end', end);
    } else {
        params.set('days', period);
    }

    try {
        const res = await apiFetch(`${API_BASE}/stats/report?${params.toString()}`, { headers: authHeaders() });
        const data = await res.json();
        
        // 动态填充部门下拉框
        const unitSelect = document.getElementById('report-unit');
        if (unitSelect && unitSelect.options.length <= 1 && data.units) {
            data.units.forEach(u => {
                const opt = document.createElement('option');
                opt.value = u;
                opt.innerText = u;
                unitSelect.appendChild(opt);
            });
            unitSelect.value = unit;
        }

        renderReportSummary(data);
        renderTrendChart('report-trend-chart', data.trend);
        renderBarChart('report-user-chart', data.byUser, 'nickname', 'username', 'primary');
        renderBarChart('report-unit-chart', data.byUnit, 'unit', 'unit', 'blue');
        window.Pivot.legacy.scheduleSettingsWorkspaceScale?.();
        setTimeout(() => window.Pivot.legacy.scheduleSettingsWorkspaceScale?.(), 0);
    } catch (e) {
        showToast('加载报表失败', 'error');
    }
};

function exportReport() {
    window.Pivot.legacy.bindReportDateFilters?.();
    window.Pivot.legacy.syncReportDateFilters?.();
    const unit = document.getElementById('report-unit')?.value || '';
    const username = document.getElementById('report-username')?.value || '';
    const period = document.getElementById('report-days')?.value || '30';
    const start = document.getElementById('report-start')?.value || '';
    const end = document.getElementById('report-end')?.value || '';
    const params = new URLSearchParams({ unit, username });
    if (period === 'custom') {
        if (!start || !end) return showToast('请选择自定义开始和结束日期', 'error');
        if (start > end) return showToast('开始日期不能晚于结束日期', 'error');
        params.set('start', start);
        params.set('end', end);
    } else {
        params.set('days', period);
    }
    downloadFileByFetch(`${API_BASE}/stats/report/export?${params.toString()}`, 'audit_report.csv');
}

window.Pivot?.exposeModule?.('chat.stats', {
    exportReport
}, ['exportReport']);

window.Pivot.legacy.syncReportDateFilters = function() {
    const period = document.getElementById('report-days')?.value || '30';
    document.getElementById('report-custom-range')?.classList.toggle('hidden', period !== 'custom');
};

window.Pivot.legacy.bindReportDateFilters = function() {
    const periodSelect = document.getElementById('report-days');
    if (periodSelect && periodSelect.dataset.boundReportRange !== '1') {
        periodSelect.dataset.boundReportRange = '1';
        periodSelect.addEventListener('change', () => window.Pivot.legacy.syncReportDateFilters());
    }
    const resetBtn = document.getElementById('report-reset-btn');
    if (resetBtn && resetBtn.dataset.boundReportReset !== '1') {
        resetBtn.dataset.boundReportReset = '1';
        resetBtn.addEventListener('click', window.Pivot.legacy.resetReportFilters);
    }
    window.Pivot.legacy.syncReportDateFilters();
};

window.Pivot.legacy.resetReportFilters = function() {
    const unit = document.getElementById('report-unit');
    const username = document.getElementById('report-username');
    const period = document.getElementById('report-days');
    const start = document.getElementById('report-start');
    const end = document.getElementById('report-end');
    if (unit) unit.value = '';
    if (username) username.value = '';
    if (period) period.value = '30';
    if (start) start.value = '';
    if (end) end.value = '';
    window.Pivot.legacy.syncReportDateFilters?.();
    window.Pivot.legacy.loadReport?.();
};

function renderReportSummary(data = {}) {
    const trend = Array.isArray(data.trend) ? data.trend : [];
    const byUser = Array.isArray(data.byUser) ? data.byUser : [];
    const byUnit = Array.isArray(data.byUnit) ? data.byUnit : [];
    const setText = (id, text, title) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.textContent = text;
        if (title !== undefined) el.title = title;
    };

    const totalTokens = trend.reduce((sum, item) => sum + (Number(item?.tokens) || 0), 0);
    const activeDays = trend.filter(item => (Number(item?.tokens) || 0) > 0).length;
    const avgTokens = trend.length ? Math.round(totalTokens / trend.length) : 0;
    const peak = trend.reduce((best, item) => ((Number(item?.tokens) || 0) > (Number(best?.tokens) || 0) ? item : best), null);
    const peakTokens = Number(peak?.tokens) || 0;

    setText('report-sum-tokens', totalTokens ? formatTokenCount(totalTokens) : '0', Number(totalTokens).toLocaleString('zh-CN'));
    setText('report-sum-avg', trend.length ? `日均 ${formatTokenCount(avgTokens)} · 活跃 ${activeDays}/${trend.length} 天` : '暂无周期数据');
    setText('report-sum-peak', peakTokens ? formatTokenCount(peakTokens) : '—', peakTokens ? Number(peakTokens).toLocaleString('zh-CN') : '');
    setText('report-sum-peak-day', peakTokens && peak?.day ? `发生于 ${peak.day}` : '暂无峰值记录');

    const topUser = byUser[0];
    const topUserTokens = Number(topUser?.tokens) || 0;
    const topUserName = topUser ? String(topUser.nickname || topUser.username || '未知用户') : '—';
    const userRatio = totalTokens > 0 && topUserTokens > 0 ? (topUserTokens / totalTokens * 100) : 0;
    setText('report-sum-top-user', topUserName, topUserName);
    setText('report-sum-top-user-sub', topUserTokens ? `${formatTokenCount(topUserTokens)} · 占 ${userRatio < 0.1 ? '<0.1' : userRatio.toFixed(1)}%` : '暂无消耗记录');

    const topUnit = byUnit[0];
    const topUnitTokens = Number(topUnit?.tokens) || 0;
    const topUnitName = topUnit ? String(topUnit.unit || '未分配部门') : '—';
    const unitRatio = totalTokens > 0 && topUnitTokens > 0 ? (topUnitTokens / totalTokens * 100) : 0;
    setText('report-sum-top-unit', topUnitName, topUnitName);
    setText('report-sum-top-unit-sub', topUnitTokens ? `${formatTokenCount(topUnitTokens)} · 占 ${unitRatio < 0.1 ? '<0.1' : unitRatio.toFixed(1)}%` : '暂无消耗记录');

    setText('report-trend-meta', trend.length ? `共 ${trend.length} 天 · 合计 ${formatTokenCount(totalTokens)}` : '按日统计');
    setText('report-user-meta', byUser.length ? `上榜 ${byUser.length} 位用户` : '暂无排行数据');
    setText('report-unit-meta', byUnit.length ? `上榜 ${byUnit.length} 个部门` : '暂无对比数据');
}

function drawRoundedBar(ctx, x, y, width, height, radius) {
    if (width <= 0 || height <= 0) return;
    const r = Math.min(radius, width / 2, height / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + width - r, y);
    ctx.quadraticCurveTo(x + width, y, x + width, y + r);
    ctx.lineTo(x + width, y + height - r);
    ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
    ctx.lineTo(x + r, y + height);
    ctx.quadraticCurveTo(x, y + height, x, y + height - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
    ctx.fill();
}

function renderBarChart(canvasId, data, labelField, fallbackField, tone = 'primary') {
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const rect = canvas.getBoundingClientRect();
    const parentWidth = canvas.parentElement?.clientWidth || 0;
    const width = Math.max(rect.width || parentWidth || 400, 300);
    const height = Number(canvas.getAttribute('height')) || 224;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = width * ratio;
    canvas.height = height * ratio;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    ctx.scale(ratio, ratio);
    ctx.clearRect(0, 0, width, height);

    const styles = window.getComputedStyle(document.body);
    const readThemeColor = (name, fallback) => styles.getPropertyValue(name).trim() || fallback;
    const textMain = readThemeColor('--text-main', styles.color);
    const textMuted = readThemeColor('--text-muted', textMain);
    const borderCol = readThemeColor('--border', textMuted);
    const accentCol = tone === 'blue'
        ? readThemeColor('--chart-blue', readThemeColor('--primary', textMain))
        : readThemeColor('--primary', textMain);

    const chartData = Array.isArray(data) ? data : [];
    const values = chartData.map(d => Number(d?.tokens) || 0);
    const labels = chartData.map(d => String(d?.[labelField] || d?.[fallbackField] || '未知'));
    const total = values.reduce((sum, v) => sum + v, 0);
    const max = Math.max(...values, 1);

    if (values.length === 0) {
        ctx.fillStyle = textMuted;
        ctx.font = '13px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('当前筛选条件暂无消耗数据', width / 2, height / 2);
        return;
    }

    ctx.font = '12px sans-serif';
    const longestLabelWidth = labels.reduce((longest, label) => Math.max(longest, ctx.measureText(label).width), 0);
    const labelColumnWidth = Math.min(
        Math.max(Math.ceil(longestLabelWidth + 24), 116),
        Math.max(150, Math.floor(width * 0.36))
    );
    const valueColumnWidth = 86;
    const padX = labelColumnWidth;
    const padY = 8;
    const chartW = Math.max(60, width - padX - valueColumnWidth);
    const chartH = height - padY * 2;
    const rows = Math.max(values.length, 6);
    const spacing = chartH / rows;
    const barHeight = Math.min(16, Math.max(9, spacing * 0.56));

    ctx.textBaseline = 'middle';
    values.forEach((v, i) => {
        const y = padY + spacing * i + spacing / 2;
        const barY = y - barHeight / 2;

        // 左侧排名标签
        ctx.fillStyle = i === 0 ? textMain : textMuted;
        ctx.font = i === 0 ? '600 12px sans-serif' : '12px sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText(labels[i], padX - 10, y, padX - 16);

        // 柔和底槽轨道
        ctx.save();
        ctx.globalAlpha = 0.28;
        ctx.fillStyle = borderCol;
        drawRoundedBar(ctx, padX, barY, chartW, barHeight, 4);
        ctx.restore();

        // 实际数据条
        const barWidth = Math.max(v > 0 ? 4 : 0, (v / max) * chartW);
        ctx.save();
        ctx.globalAlpha = i === 0 ? 1 : (i < 3 ? 0.84 : 0.68);
        ctx.fillStyle = accentCol;
        drawRoundedBar(ctx, padX, barY, barWidth, barHeight, 4);
        ctx.restore();

        // 右侧数值与占比
        const pct = total > 0 ? (v / total * 100) : 0;
        const pctText = pct < 0.1 && v > 0 ? '<0.1%' : `${pct.toFixed(0)}%`;
        ctx.textAlign = 'left';
        ctx.fillStyle = textMain;
        ctx.font = '600 11px sans-serif';
        ctx.fillText(`${formatTokenCount(v)} (${pctText})`, padX + chartW + 8, y, valueColumnWidth - 10);
    });
}

document.addEventListener('click', (event) => {
    const statsQueryBtn = event.target.closest('#stats-query-btn');
    if (statsQueryBtn) {
        event.preventDefault();
        window.Pivot.legacy.loadStats?.(1);
        return;
    }
    const statsResetBtn = event.target.closest('#stats-reset-btn');
    if (statsResetBtn) {
        event.preventDefault();
        resetStatsFilters();
        return;
    }
    const detailsQueryBtn = event.target.closest('#details-query-btn');
    if (detailsQueryBtn) {
        event.preventDefault();
        window.Pivot.legacy.loadDetails?.(1);
        return;
    }
    const detailsResetBtn = event.target.closest('#details-reset-btn');
    if (detailsResetBtn) {
        event.preventDefault();
        resetDetailsFilters();
        return;
    }
});
