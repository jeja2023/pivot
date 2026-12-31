/* 系统监控的概览与路由指标；资源详情沿用现有监控组件。 */
(function installMonitorDashboard() {
    const api = window.Pivot;
    const unknown = '暂无数据';
    const number = value => value == null || !Number.isFinite(Number(value)) ? unknown : formatMetricNumber(value);
    const ms = value => value == null || !Number.isFinite(Number(value)) ? unknown : `${formatMetricNumber(value, 1)} ms`;
    const rows = items => items.map(([label, value, warning = false]) => `<div class="monitor-row${warning ? ' is-warning' : ''}"><span>${escapeHtml(label)}</span><strong>${escapeHtml(String(value))}</strong></div>`).join('');
    const set = (id, html) => {
        const element = document.getElementById(id);
        if (element) PivotSafeHtml.setHtml(element, html);
    };
    function render(data) {
        const http = data.http || {};
        const health = data.health || {};
        const concurrency = data.concurrency || {};
        const gpu = data.gpu || {};
        const aiActive = concurrency.active == null ? null : Number(concurrency.active);
        const aiMax = Number(concurrency.effectiveMax ?? concurrency.max ?? 0) || 0;
        const aiQueued = Number(concurrency.queued || 0);
        const aiWarning = gpu.status === 'error'
            ? 'critical'
            : (aiQueued > 0 || (aiActive != null && aiMax > 0 && aiActive >= aiMax) || Boolean(gpu.overloaded) || Boolean(gpu.throttled));
        const open = Array.isArray(data.observability?.openByType) ? data.observability.openByType : null;
        const alerts = open?.reduce((sum, item) => sum + Number(item.count || 0), 0);
        const statuses = { ok: '正常', degraded: '需关注', error: '异常' };
        const cards = [
            ['服务健康', statuses[health.status] || unknown, '查看下方全部检查项', health.status === 'error' ? 'critical' : health.status && health.status !== 'ok'],
            ['未恢复告警', number(alerts), '全局 · 当前未恢复事件', alerts > 0],
            ['HTTP 请求', number(http.requests), '本实例 · 启动以来'],
            ['HTTP 5xx 错误率', http.requests > 0 ? `${(Number(http.errorRate || 0) * 100).toFixed(2)}%` : unknown, '本实例 · 启动以来', Number(http.errorRate) > 0.05],
            ['HTTP P95', http.requests > 0 ? (http.p95LatencyMs == null ? unknown : http.p95LatencyMs > 0 ? ms(http.p95LatencyMs) : '> 10 s') : unknown, '本实例 · 启动以来 · 直方图估算'],
            ['AI 并发', concurrency.active == null ? unknown : `${number(concurrency.active)} / ${number(concurrency.effectiveMax ?? concurrency.max)}`, `本实例 · 排队 ${number(concurrency.queued)}`, aiWarning]
        ];
        set('monitor-summary-grid', cards.map(([label, value, hint, warning]) => `<div class="monitor-card${warning === 'critical' ? ' is-critical' : warning ? ' is-warning' : ''}"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong><small>${escapeHtml(hint)}</small></div>`).join(''));
        const runtime = data.runtime || {};
        const queue = runtime.taskQueue || {};
        set('monitor-task-queue', queue.available ? rows([
            ['运行中', number(queue.running)], ['排队任务', number(queue.queued), queue.queued > 0],
            ['最早排队时长', queue.oldestQueuedSeconds == null ? '无排队任务' : queue.oldestQueuedSeconds < 60 ? `${formatMetricNumber(queue.oldestQueuedSeconds, 0)} 秒` : formatDuration(queue.oldestQueuedSeconds)],
            ['待人工确认', number(queue.awaitingApproval)], ['失败或部分完成（24h）', number(queue.failures24h), queue.failures24h > 0]
        ]) : '<p class="monitor-empty">任务队列暂不可用，请稍后刷新。</p>');
        const pool = runtime.pgPool || {};
        const loop = runtime.eventLoop || {};
        const writes = runtime.writeQueue || {};
        const loopAvailable = loop.supported && loop.sampled;
        set('monitor-runtime-pressure', rows([
            ['在途 HTTP 请求', number(runtime.requests?.current)],
            ['平均响应（启动以来）', http.requests > 0 ? ms(http.avgLatencyMs) : unknown],
            ['事件循环 P99', loopAvailable ? ms(loop.p99Ms) : unknown, loopAvailable && loop.p99Ms >= runtime.thresholds?.loopDelayWarnMs],
            ['事件循环采样窗口', loopAvailable ? `${formatMetricNumber(loop.windowMs / 1000, 0)} 秒` : unknown],
            ['数据库连接（忙 / 上限）', pool.available ? `${number(pool.busy)} / ${number(pool.max)}` : unknown, pool.saturated],
            ['等待数据库连接', pool.available ? number(pool.waiting) : unknown, pool.waiting > 0],
            ['待写入记录', number(writes.pending)], ['写入异常队列', number(writes.failedQueues), writes.failedQueues > 0],
            ['丢弃写入（启动以来）', number(writes.dropped), writes.dropped > 0]
        ]));
        renderRouting(data);
    }
    function renderRouting(data) {
        const routingData = data.chatRouting || {};
        const routing = (Array.isArray(routingData.rows) ? routingData.rows : []).reduce((sum, row) => ({
            requests: sum.requests + Number(row.request_count || 0), errors: sum.errors + Number(row.error_count || 0),
            duration: sum.duration + Number(row.total_route_duration_ms || 0),
            knowledge: sum.knowledge + Number(row.total_rag_candidates || 0), tools: sum.tools + Number(row.total_tool_candidates || 0)
        }), { requests: 0, errors: 0, duration: 0, knowledge: 0, tools: 0 });
        const available = Array.isArray(routingData.rows) && !routingData.unavailable;
        set('monitor-routing-quality', rows([
            ['智能路由请求', available ? number(routing.requests) : unknown],
            ['路由错误', available ? number(routing.errors) : unknown, routing.errors > 0],
            ['路由平均耗时', available && routing.requests ? ms(routing.duration / routing.requests) : unknown],
            ['平均候选（知识 / 工具）', available && routing.requests ? `${formatMetricNumber(routing.knowledge / routing.requests, 1)} / ${formatMetricNumber(routing.tools / routing.requests, 1)}` : unknown]
        ]));
    }
    api.exposeModule('settings.monitorDashboard', { render });
}());
