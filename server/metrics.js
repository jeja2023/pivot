const crypto = require('crypto');
const os = require('os');
const { query, queryOne, transaction } = require('./db/client');
const { aiSemaphore } = require('./services/concurrency');
const { getGpuMonitorStatus } = require('./services/gpu-monitor');
const { getMaintenanceStatus } = require('./services/maintenance');
const { getSystemHealthSnapshot } = require('./services/system-health');
const { getBeijingTimestamp } = require('./time');
const {
    recordRagRetrieval,
    recordRagIngest,
    getRagMetricsSnapshot
} = require('./services/rag-metrics');
const { getAgentGovernanceMetricsSnapshot } = require('./services/agent-governance-metrics');
const { getRuntimeDiagnostics } = require('./services/runtime-diagnostics');
const { getQueueDiagnostics } = require('./services/db-write-queue');
const { getPresentationMetricsSnapshot } = require('./services/presentations/presentation-metrics');
const { readTokenMetrics, readSharedTokenMetrics } = require('./services/token-metrics');
const { getDeploymentProfile } = require('./services/deployment-profile');

function getBeijingDayBounds(date = new Date()) {
    const day = getBeijingTimestamp(date).slice(0, 10);
    const start = `${day} 00:00:00`;
    const next = new Date(`${day}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    const nextStart = `${next.toISOString().slice(0, 10)} 00:00:00`;
    return { start, nextStart };
}

const buckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const routeStats = new Map();
const startedAt = Date.now();
const TOKEN_METRICS_CACHE_TTL_MS = Math.max(Number.parseInt(process.env.METRICS_TOKEN_CACHE_TTL_MS || '15000', 10) || 15000, 1000);
let tokenMetricsCache = { expiresAt: 0, all: [], today: [], error: '', loading: null };
function normalizeRoute(req) {
    const routePath = req.route?.path;
    if (routePath) {
        const base = req.baseUrl || '';
        return `${base}${routePath}`.replace(/\/+/g, '/');
    }
    return 'unmatched';
}

function ensureRouteStats(method, route, status) {
    const key = `${method}|${route}|${status}`;
    if (!routeStats.has(key)) {
        routeStats.set(key, {
            method,
            route,
            status,
            count: 0,
            sum: 0,
            buckets: buckets.map(() => 0)
        });
    }
    return routeStats.get(key);
}

function recordHttpRequest(method, route, status, durationSeconds) {
    const stat = ensureRouteStats(method, route, status);
    stat.count += 1;
    stat.sum += durationSeconds;
    buckets.forEach((bucket, index) => {
        if (durationSeconds <= bucket) stat.buckets[index] += 1;
    });
}

function getHttpMetricsSnapshot() {
    const totals = {
        requests: 0,
        errors: 0,
        durationSum: 0,
        buckets: buckets.map(() => 0)
    };
    const routes = [];

    for (const stat of routeStats.values()) {
        const isError = Number(stat.status) >= 500;
        totals.requests += stat.count;
        totals.errors += isError ? stat.count : 0;
        totals.durationSum += stat.sum;
        stat.buckets.forEach((count, index) => {
            totals.buckets[index] += count;
        });
        routes.push({
            method: stat.method,
            route: stat.route,
            status: stat.status,
            requests: stat.count,
            avgLatencyMs: stat.count > 0 ? (stat.sum / stat.count) * 1000 : 0
        });
    }

    const p95Target = Math.ceil(totals.requests * 0.95);
    const p95Bucket = totals.requests > 0 ? totals.buckets.findIndex(count => count >= p95Target) : -1;
    const p95LatencyMs = p95Bucket >= 0 ? buckets[p95Bucket] * 1000 : 0;

    return {
        requests: totals.requests,
        errors: totals.errors,
        errorRate: totals.requests > 0 ? totals.errors / totals.requests : 0,
        avgLatencyMs: totals.requests > 0 ? (totals.durationSum / totals.requests) * 1000 : 0,
        p95LatencyMs,
        routes: routes
            .sort((a, b) => b.requests - a.requests)
            .slice(0, 10)
    };
}

function metricsMiddleware(req, res, next) {
    if ((req.originalUrl || req.url || '').startsWith('/api/metrics')) return next();
    const start = process.hrtime.bigint();
    require('./services/http-response-lifecycle').onResponseSettled(res, complete => {
        const durationSeconds = Number(process.hrtime.bigint() - start) / 1e9;
        recordHttpRequest(req.method, normalizeRoute(req), String(complete ? res.statusCode : 499), durationSeconds);
    });
    next();
}

const escapeLabel = (value) => String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const line = (name, labels, value) => {
    const labelText = labels && Object.keys(labels).length
        ? `{${Object.entries(labels).map(([key, val]) => `${key}="${escapeLabel(val)}"`).join(',')}}`
        : '';
    return `${name}${labelText} ${value}`;
};

async function getTokenMetricsSnapshot() {
    const now = Date.now();
    if (tokenMetricsCache.expiresAt > now) return tokenMetricsCache;
    if (tokenMetricsCache.loading) return tokenMetricsCache.loading;
    const { start, nextStart } = getBeijingDayBounds();
    const multiNode = getDeploymentProfile().requestedMode === 'multi_node';
    const loading = multiNode
        ? readSharedTokenMetrics({ queryOne, transaction, start, nextStart, ttlMs: TOKEN_METRICS_CACHE_TTL_MS })
        : readTokenMetrics(query, start, nextStart).then(result => ({ ...result, ageMs: 0 }));
    tokenMetricsCache.loading = loading.then(result => {
        tokenMetricsCache = {
            expiresAt: Date.now() + Math.max(0, TOKEN_METRICS_CACHE_TTL_MS - result.ageMs),
            all: result.all,
            today: result.today,
            error: '',
            loading: null
        };
        return tokenMetricsCache;
    }).catch(error => {
        tokenMetricsCache = { ...tokenMetricsCache, expiresAt: Date.now() + TOKEN_METRICS_CACHE_TTL_MS,
            error: error?.message || 'token aggregate failed', loading: null };
        return tokenMetricsCache;
    }).finally(() => {
        tokenMetricsCache.loading = null;
    });
    return tokenMetricsCache.loading;
}

/**
 * 技能治理、渲染与交付指标（落地方案 v1.2 §8.2 的必报指标）。
 * 计数器由 services/agent-governance-metrics.js 在热路径累积，此处只做文本渲染。
 */
function appendAgentGovernanceMetrics(lines) {
    const snapshot = getAgentGovernanceMetricsSnapshot();
    const counter = (name, help, values, labelName = 'reason') => {
        lines.push(`# HELP ${name} ${help}`);
        lines.push(`# TYPE ${name} counter`);
        const entries = Object.entries(values || {});
        if (!entries.length) {
            lines.push(line(name, { [labelName]: 'none' }, 0));
            return;
        }
        entries.forEach(([key, value]) => lines.push(line(name, { [labelName]: key }, value)));
    };
    counter('pivot_agent_pep_deny_total', 'Agent tool policy denials by reason code.', snapshot.pep.denyTotal);
    counter('pivot_agent_pep_shadow_deny_total', 'Denials that the default-deny rollout would add, shadow mode only.', snapshot.pep.shadowDenyTotal);
    lines.push('# HELP pivot_agent_pep_allow_total Agent tool policy allow decisions.');
    lines.push('# TYPE pivot_agent_pep_allow_total counter');
    lines.push(line('pivot_agent_pep_allow_total', {}, snapshot.pep.allowTotal));
    lines.push('# HELP pivot_agent_pep_legacy_unrestricted_hit_total Legacy unrestricted fallbacks, must converge to zero.');
    lines.push('# TYPE pivot_agent_pep_legacy_unrestricted_hit_total counter');
    lines.push(line('pivot_agent_pep_legacy_unrestricted_hit_total', {}, snapshot.pep.legacyUnrestrictedHitTotal));
    counter('pivot_agent_skill_release_resolve_miss_total', 'Skill release resolution misses by cause.', snapshot.skill.releaseResolveMissTotal, 'cause');
    counter('pivot_agent_render_total', 'Document renditions produced by format.', snapshot.render.total, 'format');
    counter('pivot_agent_render_fail_total', 'Document render failures by reason.', snapshot.render.failTotal);
    counter('pivot_agent_render_duration_ms_sum', 'Total document render duration by format.', snapshot.render.durationMsSum, 'format');
    counter('pivot_agent_render_duration_ms_max', 'Maximum document render duration by format.', snapshot.render.durationMsMax, 'format');
    lines.push('# HELP pivot_agent_render_font_selfcheck_failed_total CJK font self-check failures that take PDF rendering offline.');
    lines.push('# TYPE pivot_agent_render_font_selfcheck_failed_total counter');
    lines.push(line('pivot_agent_render_font_selfcheck_failed_total', {}, snapshot.render.fontSelfcheckFailed));
    counter('pivot_agent_delivery_intent_total', 'Delivery intents by channel and state.', snapshot.delivery.intentTotal, 'channel_state');
    lines.push('# HELP pivot_agent_delivery_digest_mismatch_total Delivery digest mismatches, never retried.');
    lines.push('# TYPE pivot_agent_delivery_digest_mismatch_total counter');
    lines.push(line('pivot_agent_delivery_digest_mismatch_total', {}, snapshot.delivery.digestMismatchTotal));
    lines.push('# HELP pivot_agent_delivery_overwrite_total Explicitly approved overwrite deliveries.');
    lines.push('# TYPE pivot_agent_delivery_overwrite_total counter');
    lines.push(line('pivot_agent_delivery_overwrite_total', {}, snapshot.delivery.overwriteTotal));
    counter('pivot_agent_sandbox_limit_hit_total', 'Sandbox resource limit hits by kind.', snapshot.sandbox.limitHitTotal, 'kind');
    counter('pivot_workflow_dag_node_total', 'Workflow DAG node terminal outcomes by tool and status.', snapshot.workflow.dagNodeTotal, 'tool_status');
    counter('pivot_workflow_dag_cache_total', 'Workflow DAG cache outcomes.', snapshot.workflow.cacheTotal, 'result');
    counter('pivot_workflow_invocation_total', 'Nested workflow invocation terminal outcomes.', snapshot.workflow.invocationTotal, 'status');
    counter('pivot_workflow_iteration_item_total', 'Iteration item terminal outcomes.', snapshot.workflow.iterationItemTotal, 'status');
}

function appendPresentationMetrics(lines) {
    const snapshot = getPresentationMetricsSnapshot();
    lines.push('# HELP pivot_presentation_operations_total Presentation operations by outcome and format.');
    lines.push('# TYPE pivot_presentation_operations_total counter');
    snapshot.counters.forEach(item => lines.push(line(item.name, item.labels, item.value)));
    lines.push('# HELP pivot_presentation_operation_duration_ms Presentation operation duration histogram in milliseconds.');
    lines.push('# TYPE pivot_presentation_operation_duration_ms histogram');
    snapshot.histograms.forEach(item => {
        item.buckets.forEach(bucket => lines.push(line(item.name + '_bucket', { ...item.labels, le: bucket.limit }, bucket.count)));
        lines.push(line(item.name + '_bucket', { ...item.labels, le: '+Inf' }, item.count));
        lines.push(line(item.name + '_sum', item.labels, item.sumMs));
        lines.push(line(item.name + '_count', item.labels, item.count));
    });
}

async function renderPrometheusMetrics() {
    const lines = [];
    lines.push('# HELP pivot_http_request_duration_seconds HTTP request latency histogram.');
    lines.push('# TYPE pivot_http_request_duration_seconds histogram');
    for (const stat of routeStats.values()) {
        stat.buckets.forEach((count, index) => {
            lines.push(line('pivot_http_request_duration_seconds_bucket', {
                method: stat.method,
                route: stat.route,
                status: stat.status,
                le: buckets[index]
            }, count));
        });
        lines.push(line('pivot_http_request_duration_seconds_bucket', {
            method: stat.method,
            route: stat.route,
            status: stat.status,
            le: '+Inf'
        }, stat.count));
        lines.push(line('pivot_http_request_duration_seconds_sum', {
            method: stat.method,
            route: stat.route,
            status: stat.status
        }, stat.sum.toFixed(6)));
        lines.push(line('pivot_http_request_duration_seconds_count', {
            method: stat.method,
            route: stat.route,
            status: stat.status
        }, stat.count));
    }

    lines.push('# HELP pivot_tokens_total Total persisted token usage by model and role.');
    lines.push('# TYPE pivot_tokens_total counter');
    const tokenSnapshot = await getTokenMetricsSnapshot();
    const tokenRows = tokenSnapshot.all || [];
    tokenRows.forEach(row => {
        lines.push(line('pivot_tokens_total', {
            model_id: row.model_id,
            model: row.model_name,
            role: row.role
        }, row.tokens));
    });

    lines.push('# HELP pivot_tokens_today Total persisted token usage for current Beijing day.');
    lines.push('# TYPE pivot_tokens_today gauge');
    const todayTokenRows = tokenSnapshot.today || [];
    todayTokenRows.forEach(row => {
        lines.push(line('pivot_tokens_today', {
            model_id: row.model_id,
            model: row.model_name,
            role: row.role
        }, row.tokens));
    });
    lines.push('# HELP pivot_metrics_collection_error Whether a metrics subcollector failed during the latest refresh.');
    lines.push('# TYPE pivot_metrics_collection_error gauge');
    lines.push(line('pivot_metrics_collection_error', { collector: 'token_usage' }, tokenSnapshot.error ? 1 : 0));

    const rag = getRagMetricsSnapshot();
    appendAgentGovernanceMetrics(lines);
    appendPresentationMetrics(lines);
    lines.push('# HELP pivot_rag_retrievals_total Total RAG retrieval attempts.');
    lines.push('# TYPE pivot_rag_retrievals_total counter');
    lines.push(line('pivot_rag_retrievals_total', {}, rag.retrievals));
    lines.push('# HELP pivot_rag_retrieval_errors_total Total failed RAG retrieval attempts.');
    lines.push('# TYPE pivot_rag_retrieval_errors_total counter');
    lines.push(line('pivot_rag_retrieval_errors_total', {}, rag.retrievalErrors));
    lines.push('# HELP pivot_rag_hits_total Total RAG retrievals with usable matches.');
    lines.push('# TYPE pivot_rag_hits_total counter');
    lines.push(line('pivot_rag_hits_total', {}, rag.hits));
    lines.push('# HELP pivot_rag_hit_ratio RAG retrieval usable match ratio.');
    lines.push('# TYPE pivot_rag_hit_ratio gauge');
    lines.push(line('pivot_rag_hit_ratio', {}, rag.hitRate.toFixed(6)));
    lines.push('# HELP pivot_rag_cache_hits_total Total RAG retrieval cache hits.');
    lines.push('# TYPE pivot_rag_cache_hits_total counter');
    lines.push(line('pivot_rag_cache_hits_total', {}, rag.cacheHits));
    lines.push('# HELP pivot_rag_cache_hit_ratio RAG retrieval cache hit ratio.');
    lines.push('# TYPE pivot_rag_cache_hit_ratio gauge');
    lines.push(line('pivot_rag_cache_hit_ratio', {}, rag.cacheHitRate.toFixed(6)));
    lines.push('# HELP pivot_rag_empty_results_total Total RAG retrievals without usable matches.');
    lines.push('# TYPE pivot_rag_empty_results_total counter');
    lines.push(line('pivot_rag_empty_results_total', {}, rag.emptyResults));
    lines.push('# HELP pivot_rag_retrieval_latency_ms Average RAG retrieval latency in milliseconds.');
    lines.push('# TYPE pivot_rag_retrieval_latency_ms gauge');
    lines.push(line('pivot_rag_retrieval_latency_ms', { stat: 'avg' }, rag.avgRetrievalMs.toFixed(3)));
    lines.push('# HELP pivot_rag_candidates Average candidate chunks considered per RAG retrieval.');
    lines.push('# TYPE pivot_rag_candidates gauge');
    lines.push(line('pivot_rag_candidates', { stat: 'avg' }, rag.avgCandidates.toFixed(3)));
    lines.push('# HELP pivot_rag_matches Average selected RAG chunks per retrieval.');
    lines.push('# TYPE pivot_rag_matches gauge');
    lines.push(line('pivot_rag_matches', { stat: 'avg' }, rag.avgMatches.toFixed(3)));
    lines.push('# HELP pivot_rag_top_score Average top RAG similarity score.');
    lines.push('# TYPE pivot_rag_top_score gauge');
    lines.push(line('pivot_rag_top_score', { stat: 'avg' }, rag.avgTopScore.toFixed(6)));
    lines.push('# HELP pivot_rag_ingests_total Total RAG document indexing attempts.');
    lines.push('# TYPE pivot_rag_ingests_total counter');
    lines.push(line('pivot_rag_ingests_total', {}, rag.ingests));
    lines.push('# HELP pivot_rag_ingest_errors_total Total failed RAG document indexing attempts.');
    lines.push('# TYPE pivot_rag_ingest_errors_total counter');
    lines.push(line('pivot_rag_ingest_errors_total', {}, rag.ingestErrors));
    lines.push('# HELP pivot_rag_chunks_indexed_total Total RAG chunks indexed during this process lifetime.');
    lines.push('# TYPE pivot_rag_chunks_indexed_total counter');
    lines.push(line('pivot_rag_chunks_indexed_total', {}, rag.chunksIndexed));
    lines.push('# HELP pivot_rag_ingest_latency_ms Average RAG document indexing latency in milliseconds.');
    lines.push('# TYPE pivot_rag_ingest_latency_ms gauge');
    lines.push(line('pivot_rag_ingest_latency_ms', { stat: 'avg' }, rag.avgIngestMs.toFixed(3)));

    const memory = process.memoryUsage();
    const cpuUsage = process.cpuUsage();
    lines.push('# HELP pivot_process_uptime_seconds Process uptime in seconds.');
    lines.push('# TYPE pivot_process_uptime_seconds gauge');
    lines.push(line('pivot_process_uptime_seconds', {}, Math.floor((Date.now() - startedAt) / 1000)));
    lines.push('# HELP pivot_process_memory_bytes Process memory usage in bytes.');
    lines.push('# TYPE pivot_process_memory_bytes gauge');
    Object.entries(memory).forEach(([type, value]) => lines.push(line('pivot_process_memory_bytes', { type }, value)));
    lines.push('# HELP pivot_process_cpu_seconds_total Process CPU usage in seconds.');
    lines.push('# TYPE pivot_process_cpu_seconds_total counter');
    lines.push(line('pivot_process_cpu_seconds_total', { type: 'user' }, (cpuUsage.user / 1e6).toFixed(6)));
    lines.push(line('pivot_process_cpu_seconds_total', { type: 'system' }, (cpuUsage.system / 1e6).toFixed(6)));
    lines.push('# HELP pivot_system_load_average System load average.');
    lines.push('# TYPE pivot_system_load_average gauge');
    os.loadavg().forEach((value, index) => lines.push(line('pivot_system_load_average', { window: ['1m', '5m', '15m'][index] }, value)));
    lines.push('# HELP pivot_system_memory_bytes System memory in bytes.');
    lines.push('# TYPE pivot_system_memory_bytes gauge');
    lines.push(line('pivot_system_memory_bytes', { type: 'total' }, os.totalmem()));
    lines.push(line('pivot_system_memory_bytes', { type: 'free' }, os.freemem()));

    const concurrency = aiSemaphore.getStatus();
    lines.push('# HELP pivot_ai_concurrency Active, queued and configured AI request concurrency.');
    lines.push('# TYPE pivot_ai_concurrency gauge');
    lines.push(line('pivot_ai_concurrency', { state: 'active' }, concurrency.active));
    lines.push(line('pivot_ai_concurrency', { state: 'queued' }, concurrency.queued));
    lines.push(line('pivot_ai_concurrency', { state: 'max' }, concurrency.max));
    lines.push(line('pivot_ai_concurrency', { state: 'max_queue' }, concurrency.maxQueue));
    lines.push('# HELP pivot_ai_queue_oldest_seconds Age of the oldest queued AI request.');
    lines.push('# TYPE pivot_ai_queue_oldest_seconds gauge');
    lines.push(line('pivot_ai_queue_oldest_seconds', {}, (concurrency.oldestQueuedMs / 1000).toFixed(3)));
    lines.push('# HELP pivot_ai_overloaded Whether AI request protection is rejecting new requests.');
    lines.push('# TYPE pivot_ai_overloaded gauge');
    lines.push(line('pivot_ai_overloaded', {}, concurrency.rejectingNewRequests ? 1 : 0));

    const runtime = getRuntimeDiagnostics();
    lines.push('# HELP pivot_event_loop_delay_milliseconds Event loop delay measured by the runtime sampler.');
    lines.push('# TYPE pivot_event_loop_delay_milliseconds gauge');
    lines.push(line('pivot_event_loop_delay_milliseconds', { quantile: 'mean' }, runtime.eventLoop.meanMs));
    lines.push(line('pivot_event_loop_delay_milliseconds', { quantile: 'p99' }, runtime.eventLoop.p99Ms));
    lines.push(line('pivot_event_loop_delay_milliseconds', { quantile: 'max' }, runtime.eventLoop.maxMs));
    lines.push('# HELP pivot_pg_pool_connections PostgreSQL pool occupancy and waiters.');
    lines.push('# TYPE pivot_pg_pool_connections gauge');
    ['max', 'total', 'idle', 'busy', 'waiting'].forEach(state => lines.push(line('pivot_pg_pool_connections', { state }, runtime.pgPool[state] || 0)));
    lines.push('# HELP pivot_pg_pool_saturated Whether PostgreSQL has waiters while no connection is idle.');
    lines.push('# TYPE pivot_pg_pool_saturated gauge');
    lines.push(line('pivot_pg_pool_saturated', {}, runtime.pgPool.saturated ? 1 : 0));
    const writeQueues = getQueueDiagnostics();
    lines.push('# HELP pivot_db_write_queue_pending Pending database write queue entries.');
    lines.push('# TYPE pivot_db_write_queue_pending gauge');
    lines.push('# HELP pivot_db_write_queue_dropped_total Database write queue entries dropped under pressure.');
    lines.push('# TYPE pivot_db_write_queue_dropped_total counter');
    const logFile = require('./logger').getLogFileStatus();
    lines.push(line('pivot_log_file_ready', {}, logFile.ready && !logFile.lastError ? 1 : 0));
    lines.push(line('pivot_log_file_dropped_total', {}, logFile.dropped));
    Object.entries(writeQueues).forEach(([queue, status]) => {
        lines.push(line('pivot_db_write_queue_oldest_seconds', { queue }, (status.oldestMs / 1000).toFixed(3)));
        lines.push(line('pivot_db_write_queue_recovery_pending', { queue }, status.recoveryPending ? 1 : 0));
        lines.push(line('pivot_db_write_queue_persistence_failed', { queue }, status.persistenceFailed ? 1 : 0));
        lines.push(line('pivot_db_write_queue_pending', { queue }, status.pending || 0));
        lines.push(line('pivot_db_write_queue_dropped_total', { queue }, status.dropped || 0));
    });

    const gpu = (() => {
        try { return getGpuMonitorStatus(); } catch (error) {
            return { available: false, overloaded: false, gpus: [], error: error.message };
        }
    })();
    lines.push('# HELP pivot_gpu_available Whether NVIDIA GPU metrics are available.');
    lines.push('# TYPE pivot_gpu_available gauge');
    lines.push(line('pivot_gpu_available', {}, gpu.available ? 1 : 0));
    lines.push('# HELP pivot_gpu_memory_bytes GPU memory usage.');
    lines.push('# TYPE pivot_gpu_memory_bytes gauge');
    gpu.gpus.forEach(item => {
        const labels = { index: item.index, name: item.name };
        lines.push(line('pivot_gpu_memory_bytes', { ...labels, type: 'used' }, item.usedBytes));
        lines.push(line('pivot_gpu_memory_bytes', { ...labels, type: 'total' }, item.totalBytes));
    });
    lines.push('# HELP pivot_gpu_memory_ratio GPU memory usage ratio.');
    lines.push('# TYPE pivot_gpu_memory_ratio gauge');
    gpu.gpus.forEach(item => lines.push(line('pivot_gpu_memory_ratio', { index: item.index, name: item.name }, item.ratio.toFixed(6))));
    lines.push('# HELP pivot_gpu_utilization_ratio GPU utilization ratio.');
    lines.push('# TYPE pivot_gpu_utilization_ratio gauge');
    gpu.gpus.forEach(item => lines.push(line('pivot_gpu_utilization_ratio', { index: item.index, name: item.name }, item.utilization.toFixed(6))));
    lines.push('# HELP pivot_gpu_overloaded Whether GPU monitor reports overload protection.');
    lines.push('# TYPE pivot_gpu_overloaded gauge');
    lines.push(line('pivot_gpu_overloaded', {}, gpu.overloaded ? 1 : 0));

    const health = await getSystemHealthSnapshot().catch(error => ({
        checks: [{ name: 'system_health_collector', status: 'error', message: error.message }]
    }));
    lines.push('# HELP pivot_system_health_status System health status by component (1 ok, 0 degraded/error).');
    lines.push('# TYPE pivot_system_health_status gauge');
    health.checks.forEach(item => {
        lines.push(line('pivot_system_health_status', {
            component: item.name,
            status: item.status
        }, item.status === 'ok' ? 1 : 0));
    });

    const maintenance = (() => {
        try { return getMaintenanceStatus(); } catch (error) {
            return { auditCleanup: {}, apiCallLogCleanup: {}, refreshTokenCleanup: {}, backup: { error: error.message }, optimize: {} };
        }
    })();
    lines.push('# HELP pivot_audit_log_cleanup_paused 审计日志是否正在保全并暂停自动删除。');
    lines.push('# TYPE pivot_audit_log_cleanup_paused gauge');
    lines.push(line('pivot_audit_log_cleanup_paused', {}, maintenance.auditCleanup?.paused ? 1 : 0));
    if (maintenance.auditCleanup?.retentionDays) {
        lines.push('# HELP pivot_audit_log_retention_days 审计日志保留天数。');
        lines.push('# TYPE pivot_audit_log_retention_days gauge');
        lines.push(line('pivot_audit_log_retention_days', {}, maintenance.auditCleanup.retentionDays));
    }
    lines.push('# HELP pivot_maintenance_last_success_timestamp_seconds Last successful maintenance task timestamp.');
    lines.push('# TYPE pivot_maintenance_last_success_timestamp_seconds gauge');
    [
        ['audit_cleanup', maintenance.auditCleanup?.lastSuccessAt],
        ['api_call_log_cleanup', maintenance.apiCallLogCleanup?.lastSuccessAt],
        ['refresh_token_cleanup', maintenance.refreshTokenCleanup?.lastSuccessAt],
        ['postgres_backup', maintenance.backup?.lastSuccessAt],
        ['postgres_analyze', maintenance.optimize?.lastSuccessAt]
    ].forEach(([task, timestamp]) => {
        lines.push(line('pivot_maintenance_last_success_timestamp_seconds', { task }, timestamp ? Math.floor(new Date(timestamp).getTime() / 1000) : 0));
    });
    lines.push('# HELP pivot_maintenance_deleted_rows_total Rows deleted by maintenance cleanup tasks.');
    lines.push('# TYPE pivot_maintenance_deleted_rows_total counter');
    lines.push(line('pivot_maintenance_deleted_rows_total', { task: 'audit_cleanup' }, maintenance.auditCleanup?.totalChanges || 0));
    lines.push(line('pivot_maintenance_deleted_rows_total', { task: 'api_call_log_cleanup' }, maintenance.apiCallLogCleanup?.totalChanges || 0));
    lines.push(line('pivot_maintenance_deleted_rows_total', { task: 'refresh_token_cleanup' }, maintenance.refreshTokenCleanup?.totalChanges || 0));
    lines.push('# HELP pivot_maintenance_backup_size_bytes Last successful PostgreSQL backup file size in bytes.');
    lines.push('# TYPE pivot_maintenance_backup_size_bytes gauge');
    lines.push(line('pivot_maintenance_backup_size_bytes', {}, maintenance.backup?.lastSizeBytes || 0));
    lines.push('# HELP pivot_maintenance_backup_deleted_files_total Backup files deleted by rolling cleanup.');
    lines.push('# TYPE pivot_maintenance_backup_deleted_files_total counter');
    lines.push(line('pivot_maintenance_backup_deleted_files_total', {}, maintenance.backup?.totalDeletedFiles || 0));

    return `${lines.join('\n')}\n`;
}

function metricsAuthMiddleware(req, res, next) {
    const token = process.env.METRICS_TOKEN;
    if (!token) {
        if (process.env.METRICS_ALLOW_UNAUTHENTICATED_LAN === 'true') return next();
        return res.status(503).type('text/plain').send('metrics token is not configured\n');
    }
    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const expected = Buffer.from(token);
    const actual = Buffer.from(bearer);
    if (expected.length === actual.length && crypto.timingSafeEqual(expected, actual)) return next();
    return res.status(401).type('text/plain').send('unauthorized\n');
}

module.exports = {
    appendAgentGovernanceMetrics,
    metricsMiddleware,
    metricsAuthMiddleware,
    renderPrometheusMetrics,
    recordHttpRequest,
    getHttpMetricsSnapshot,
    recordRagRetrieval,
    recordRagIngest,
    getRagMetricsSnapshot
};
