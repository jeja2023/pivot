const {
    recoverStaleKnowledgeDocumentIndexes,
    startKnowledgeIngestionWorker,
    createKnowledgeEmbeddingRecoveryRunner,
    scheduleEmbeddingProfileMismatchedDocuments
} = require('./services/rag-documents');
const { recoverKnowledgeEvaluationRuns } = require('./services/knowledge-evaluations');
const { createKnowledgeSourceSyncScheduler, runKnowledgeSourceSync } = require('./services/knowledge-sources');
const { backfillKnowledgeProductProjections, refreshKnowledgeFreshness } = require('./services/knowledge-content');
const { recoverManualKnowledgeArticleEmbeddings } = require('./services/knowledge-manual-embeddings');
const { createKnowledgeWikiCompileWorker } = require('./services/knowledge-wiki');
const { createKnowledgeGraphMaintenanceRunner } = require('./services/knowledge-graph');
const { createKnowledgeSourceLifecycleWorker } = require('./services/knowledge-source-lifecycle');
const { createFullKnowledgeReindexWorker } = require('./services/knowledge-full-reindex');
const { createWorkspaceMemorySourceLifecycleWorker } = require('./services/workspace-memory-source-lifecycle');
const { startGpuMonitor } = require('./services/gpu-monitor');
const { startModelEndpointMonitor } = require('./services/model-runtime');
const {
    runs: { recoverAgentRuns, startAgentRecoveryRunner },
    schedules: { startAgentScheduleRunner }
} = require('./services/agent-runtime');
const { createAgentEventOutboxDispatcher } = require('./services/agent-event-outbox');
const { createSkillReleaseBreakerRunner } = require('./services/agent-skill-breaker');
const { createWorkflowReleaseBreakerRunner } = require('./services/agent-workflow-breaker');
const { startRuntimeDiagnostics } = require('./services/runtime-diagnostics');
const { startLongTermMemoryMaintenanceRunner } = require('./services/long-term-memory');
const { createMemoryOutcomeMetricsRunner } = require('./services/long-term-memory/memory-outcome-metrics');
const { startDecisionRetentionRunner } = require('./services/decision-maintenance');
const { startAnalysisRefreshRunner, startAsyncQueryRunner } = require('./services/data-analysis');
const { startRegulationImportWorker, startRegulationIndexRecoveryRunner } = require('./services/regulations');
const { flushEmbeddingLatencyMetrics } = require('./services/rag-operations-observability');

const DEFAULT_STARTUP_STAGGER_MS = Object.freeze({
    backfillProjectionsMs: 12_000,
    manualArticleEmbeddingsMs: 20_000,
    graphMaintenanceMs: 35_000,
    embeddingRecoveryMs: 45_000
});

function registerProcessErrorHandlers({ logger, flushAllWrites, processRef = process, setTimeoutFn = setTimeout }) {
    let fatalExitScheduled = false;

    const fatalExit = (reason, err) => {
        if (fatalExitScheduled) return;
        fatalExitScheduled = true;
        logger.fatal({ err }, reason);
        const flushResult = typeof flushAllWrites === 'function' ? flushAllWrites() : null;
        const flushPromise = flushResult && typeof flushResult.then === 'function' ? flushResult : Promise.resolve();
        Promise.race([
            flushPromise.catch(flushErr => logger.warn({ err: flushErr }, '致命退出时刷新写队列失败')),
            new Promise(resolve => {
                const timer = setTimeoutFn(resolve, 5000);
                timer?.unref?.();
            })
        ]).finally(() => { require('./logger').flushDiagnosticLogs?.(); processRef.exit(1); });
    };

    processRef.on('uncaughtException', (err) => fatalExit('未捕获的全局异常', err));
    processRef.on('unhandledRejection', (reason) => {
        const err = reason instanceof Error ? reason : new Error(String(reason));
        logger.error({ err }, '未处理的 Promise 拒绝');
    });

    return { fatalExit };
}

function createMaintenanceScheduler({ delayMs, logger, startMaintenanceTasks, setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout }) {
    let timer = null;
    let cancelled = false;
    let stopMaintenance = null;
    function scheduleMaintenanceTasks() {
        if (cancelled || timer) return;
        const start = () => {
            timer = null;
            if (cancelled) return;
            try {
                stopMaintenance = startMaintenanceTasks();
            } catch (err) {
                logger.error({ err }, '后台维护服务启动失败');
            }
        };
        if (delayMs <= 0) {
            start();
            return;
        }
        logger.info({ delayMs }, '后台维护服务将在服务就绪后启动');
        timer = setTimeoutFn(start, delayMs);
        timer?.unref?.();
    }
    scheduleMaintenanceTasks.cancel = () => {
        cancelled = true;
        if (timer) clearTimeoutFn(timer);
        timer = null;
        return typeof stopMaintenance === 'function' ? stopMaintenance() : undefined;
    };
    return scheduleMaintenanceTasks;
}

function runBackgroundTask(task, logger, failureMessage) {
    if (typeof task !== 'function') return;
    return Promise.resolve()
        .then(() => task())
        .catch(err => {
            logger.warn({ err: err && err.message ? err.message : err }, failureMessage);
        });
}

async function startManagedRunner(factory) {
    const runner = factory();
    if (!runner || typeof runner.start !== 'function') return null;
    try { await runner.start(); }
    catch (error) {
        try { await runner.stop?.(); } catch (_) {}
        throw error;
    }
    return runner;
}

function startBackgroundServices({
    logger,
    setImmediateFn = setImmediate,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    startupStaggerMs = DEFAULT_STARTUP_STAGGER_MS,
    agentEventDispatcher = createAgentEventOutboxDispatcher({ logger }),
    dependencies = {
        startGpuMonitor,
        startModelEndpointMonitor,
        recoverStaleKnowledgeDocumentIndexes,
        startKnowledgeIngestionWorker,
        shutdownKnowledgeIngestionWorker: () => require('./services/rag-documents').shutdownKnowledgeIngestionWorker(),
        startRegulationImportWorker,
        startRegulationIndexRecoveryRunner,
        shutdownRegulationWorkers: async () => {
            const regulations = require('./services/regulations');
            const results = await Promise.allSettled([regulations.shutdownRegulationImportWorker(), regulations.shutdownRegulationIndexRecoveryRunner()]);
            const failures = results.filter(result => result.status === 'rejected');
            if (failures.length) throw new AggregateError(failures.map(result => result.reason), '法规后台执行器停止失败');
        },
        recoverKnowledgeEvaluationRuns,
        backfillKnowledgeProductProjections,
        recoverManualKnowledgeArticleEmbeddings,
        startKnowledgeWikiCompileWorker: () => startManagedRunner(() => createKnowledgeWikiCompileWorker({ logger })),
        startKnowledgeSourceLifecycleWorker: () => startManagedRunner(() => createKnowledgeSourceLifecycleWorker({ logger })),
        startFullKnowledgeReindexWorker: () => startManagedRunner(() => createFullKnowledgeReindexWorker({ logger })),
        startWorkspaceMemorySourceLifecycleWorker: () => startManagedRunner(() => createWorkspaceMemorySourceLifecycleWorker({ logger })),
        startKnowledgeGraphMaintenanceRunner: () => startManagedRunner(() => createKnowledgeGraphMaintenanceRunner({
            logger,
            initialDelayMs: DEFAULT_STARTUP_STAGGER_MS.graphMaintenanceMs
        })),
        startKnowledgeEmbeddingRecoveryRunner: () => startManagedRunner(() => createKnowledgeEmbeddingRecoveryRunner({
            logger,
            initialDelayMs: DEFAULT_STARTUP_STAGGER_MS.embeddingRecoveryMs,
            recover: async () => {
                const [lexical, mismatched, manual] = await Promise.all([
                    require('./services/rag-documents').scheduleLexicalReadyKnowledgeDocuments(),
                    scheduleEmbeddingProfileMismatchedDocuments(),
                    recoverManualKnowledgeArticleEmbeddings(),
                    refreshKnowledgeFreshness()
                ]);
                return { scheduled: Number(lexical.scheduled || 0) + Number(mismatched.scheduled || 0) + Number(manual.ready || 0), lexical, mismatched, manual };
            }
        })),
        startKnowledgeSourceSyncScheduler: () => startManagedRunner(() => createKnowledgeSourceSyncScheduler({ run: runKnowledgeSourceSync, logger })),
        recoverAgentRuns,
        startAgentRecoveryRunner,
        startAgentScheduleRunner,
        startAgentEventOutboxDispatcher: () => agentEventDispatcher.start(),
        startSkillReleaseBreakerRunner: () => startManagedRunner(() => createSkillReleaseBreakerRunner()),
        startWorkflowReleaseBreakerRunner: () => startManagedRunner(() => createWorkflowReleaseBreakerRunner()),
        startLongTermMemoryMaintenanceRunner,
        startMemoryOutcomeMetricsRunner: () => startManagedRunner(() => createMemoryOutcomeMetricsRunner({ logger })),
        startDecisionRetentionRunner,
        startAnalysisRefreshRunner,
        startAsyncQueryRunner,
        startLegacyStreamingRunner: () => require('./services/agent-runtime/streaming-service').startHeartbeat(),
        stopLegacyStreamingRunner: () => require('./services/agent-runtime/streaming-service').cleanup(),
        startMindmapExportRunner: () => require('./services/mindmaps/exports').start(),
        startTransactionRunner: () => require('./services/data-analysis/transactions').start(),
        startRuntimeDiagnostics,
        flushEmbeddingLatencyMetrics
    }
}) {
    let stopping = false;
    const managedRunners = new Set();
    const managedStarts = new Set();
    const deferredTimers = new Set();
    const stagger = {
        ...DEFAULT_STARTUP_STAGGER_MS,
        ...(startupStaggerMs && typeof startupStaggerMs === 'object' ? startupStaggerMs : {})
    };
    const runWhileRunning = (task, taskLogger, message) => runBackgroundTask(() => {
        if (!stopping && typeof task === 'function') return task();
    }, taskLogger, message);
    const scheduleStaggeredTask = (delayMs, task, message) => {
        if (typeof task !== 'function' || stopping) return;
        const safeDelay = Math.max(0, Number.parseInt(delayMs, 10) || 0);
        if (safeDelay <= 0) {
            runWhileRunning(task, logger, message);
            return;
        }
        const timer = setTimeoutFn(() => {
            deferredTimers.delete(timer);
            runWhileRunning(task, logger, message);
        }, safeDelay);
        timer?.unref?.();
        deferredTimers.add(timer);
    };
    const startManaged = (task, message) => {
        if (typeof task !== 'function') return;
        const starting = runBackgroundTask(async () => {
            if (stopping) return;
            const runner = await task();
            if (typeof runner?.stop !== 'function') return;
            if (stopping) await runner.stop();
            else managedRunners.add(runner);
        }, logger, message);
        managedStarts.add(starting);
        void starting.finally(() => managedStarts.delete(starting));
    };
    // 运行时压力采样必须最先起来：故障往往在数小时后才发作，届时需要有历史序列可查。
    if (typeof dependencies.startRuntimeDiagnostics === 'function') {
        try { dependencies.startRuntimeDiagnostics(); } catch (err) {
            logger.warn({ err: err && err.message ? err.message : err }, '运行时压力采样启动失败');
        }
    }
    startManaged(dependencies.startGpuMonitor, 'GPU 监控服务启动失败');
    runWhileRunning(dependencies.startLegacyStreamingRunner, logger, '流式交互服务启动失败');
    startManaged(dependencies.startMindmapExportRunner, '思维导图导出服务启动失败');
    startManaged(dependencies.startTransactionRunner, '资金交易分析服务启动失败');
    startManaged(dependencies.startModelEndpointMonitor, '模型端点监控服务启动失败');
    setImmediateFn(() => {
        runWhileRunning(dependencies.startKnowledgeIngestionWorker, logger, '知识库持久化索引 Worker 启动失败');
        runWhileRunning(dependencies.startRegulationImportWorker, logger, '法规导入任务 Worker 启动失败');
        runWhileRunning(dependencies.startRegulationIndexRecoveryRunner, logger, '法规向量索引恢复巡检器启动失败');
        runWhileRunning(dependencies.recoverStaleKnowledgeDocumentIndexes, logger, '知识库索引恢复执行失败');
        startManaged(dependencies.recoverKnowledgeEvaluationRuns, '知识库评测运行恢复失败');
        scheduleStaggeredTask(stagger.backfillProjectionsMs, dependencies.backfillKnowledgeProductProjections, '知识库历史产品投影回填失败');
        scheduleStaggeredTask(stagger.manualArticleEmbeddingsMs, dependencies.recoverManualKnowledgeArticleEmbeddings, '人工知识文章向量补齐失败');
        if (typeof dependencies.startKnowledgeWikiCompileWorker === 'function') {
            startManaged(dependencies.startKnowledgeWikiCompileWorker, '知识 Wiki 编译 Worker 启动失败');
        }
        if (typeof dependencies.startKnowledgeSourceLifecycleWorker === 'function') {
            startManaged(dependencies.startKnowledgeSourceLifecycleWorker, '知识来源生命周期 Worker 启动失败');
        }
        if (typeof dependencies.startFullKnowledgeReindexWorker === 'function') {
            startManaged(dependencies.startFullKnowledgeReindexWorker, '知识库全库重建调度器启动失败');
        }
        if (typeof dependencies.startWorkspaceMemorySourceLifecycleWorker === 'function') {
            startManaged(dependencies.startWorkspaceMemorySourceLifecycleWorker, '代码工作区记忆来源 Worker 启动失败');
        }
        if (typeof dependencies.startKnowledgeGraphMaintenanceRunner === 'function') {
            startManaged(dependencies.startKnowledgeGraphMaintenanceRunner, '知识图谱自动维护任务启动失败');
        }
        startManaged(dependencies.startKnowledgeEmbeddingRecoveryRunner, '知识库向量补齐巡检器启动失败');
        startManaged(dependencies.startKnowledgeSourceSyncScheduler, '知识库局域网来源同步调度器启动失败');
        runWhileRunning(dependencies.recoverAgentRuns, logger, '智能体任务恢复执行失败');
        if (typeof dependencies.startAgentRecoveryRunner === 'function') {
            startManaged(dependencies.startAgentRecoveryRunner, '智能体周期性恢复服务启动失败');
        }
        startManaged(dependencies.startAgentScheduleRunner, '智能体计划调度器启动失败');
        if (!stopping && typeof dependencies.startAgentEventOutboxDispatcher === 'function') {
            runWhileRunning(() => { if (!stopping) return dependencies.startAgentEventOutboxDispatcher(); }, logger, 'Agent 事件 outbox 投递器启动失败');
        }
        // 技能发布熔断巡检：达到冻结阈值即自动回滚或暂停，避免坏版本长时间留在灰度里。
        if (typeof dependencies.startSkillReleaseBreakerRunner === 'function') {
            startManaged(dependencies.startSkillReleaseBreakerRunner, '技能发布熔断巡检器启动失败');
        }
        if (typeof dependencies.startWorkflowReleaseBreakerRunner === 'function') {
            startManaged(dependencies.startWorkflowReleaseBreakerRunner, '工作流发布熔断巡检器启动失败');
        }
        startManaged(dependencies.startLongTermMemoryMaintenanceRunner, '长期记忆生命周期巡检器启动失败');
        if (typeof dependencies.startMemoryOutcomeMetricsRunner === 'function') {
            startManaged(dependencies.startMemoryOutcomeMetricsRunner, '长期记忆效用周期指标刷新失败');
        }
        startManaged(dependencies.startDecisionRetentionRunner, '决策记录维护服务启动失败');
        startManaged(dependencies.startAnalysisRefreshRunner, '数据分析刷新与告警调度器启动失败');
        startManaged(dependencies.startAsyncQueryRunner, '数据分析异步查询 Worker 启动失败');
    });
    return async () => {
        stopping = true;
        for (const timer of deferredTimers) clearTimeoutFn(timer);
        deferredTimers.clear();
        await Promise.allSettled([...managedStarts]);
        const runners = [...managedRunners];
        managedRunners.clear();
        const results = await Promise.allSettled([
            Promise.resolve().then(() => agentEventDispatcher.stop()),
            Promise.resolve().then(() => dependencies.stopLegacyStreamingRunner?.()),
            Promise.resolve().then(() => dependencies.shutdownKnowledgeIngestionWorker?.()),
            Promise.resolve().then(() => dependencies.shutdownRegulationWorkers?.()),
            Promise.resolve().then(() => dependencies.flushEmbeddingLatencyMetrics?.()),
            ...runners.map(runner => Promise.resolve().then(() => runner.stop()))
        ]);
        results.filter(result => result.status === 'rejected').forEach(result => logger.warn({ err: result.reason }, '停止后台执行器失败'));
    };
}

module.exports = {
    registerProcessErrorHandlers,
    createMaintenanceScheduler,
    startBackgroundServices,
    startManagedRunner
};
