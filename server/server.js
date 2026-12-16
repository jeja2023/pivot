// 在加载应用模块前就接收信号。重复信号保留首次停止原因，不重置清理时限。
function registerShutdownSignals(processRef = process) {
    const controller = new AbortController();
    for (const name of ['SIGTERM', 'SIGINT']) {
        processRef.on(name, () => controller.abort(name));
    }
    return controller.signal;
}

function prepareHttpServer({
    app,
    port,
    logger,
    version,
    scheduleMaintenanceTasks,
    flushAllWrites,
    closePgPool,
    stopBackgroundServices,
    closeRealtimeClients,
    terminateSandboxProcesses,
    terminateCapabilityWorkers,
    stopSpeechService,
    processRef = process,
    shutdownSignal = registerShutdownSignals(processRef),
    waitForStartup,
    shutdownTimeoutMs = 15000,
    getPendingWrites = () => require('./services/db-write-queue').getQueueStatus()
}) {
    let shuttingDown = false;
    let exitStarted = false;
    let server;
    function listen() {
        if (shuttingDown) return;
        server = app.listen(port, () => {
            if (shuttingDown) return;
            logger.info({ port, url: 'http://localhost:' + port, version }, 'Pivot AI（智枢）服务已启动');
            if (typeof scheduleMaintenanceTasks === 'function') scheduleMaintenanceTasks();
        });
        return { server, gracefulShutdown };
    }

    const gracefulShutdown = (signal) => {
        if (shuttingDown) return;
        shuttingDown = true;
        logger.info({ signal }, server ? '进程退出，正在关闭 HTTP 服务' : '收到停止信号，正在取消服务启动');
        let finished = false;
        let shutdownFailed = false;
        let stage = '关闭连接';
        let forceCloseTimer;
        let backgroundTimeout;
        const finish = code => {
            if (finished) return;
            finished = true;
            clearTimeout(deadlineTimer);
            clearTimeout(forceCloseTimer);
            clearTimeout(backgroundTimeout);
            require('./logger').flushDiagnosticLogs?.();
            processRef.exit(code || (shutdownFailed ? 1 : 0));
        };
        // 总截止覆盖连接、后台任务、语音、写队列和连接池，不能在进入清理时撤销。
        const deadlineTimer = setTimeout(() => {
            let pendingWrites;
            try { pendingWrites = getPendingWrites(); } catch (_) { pendingWrites = null; }
            logger.warn({ stage, pendingWrites }, '服务停止超过总时限，未完成工作将由持久恢复处理');
            try { server?.closeAllConnections?.(); } finally { finish(1); }
        }, Math.max(1, shutdownTimeoutMs));
        // 两类停止动作独立执行并立即处理异常，避免一项失败阻断另一项。
        const backgroundStopped = Promise.all([
            Promise.resolve().then(() => scheduleMaintenanceTasks?.cancel?.()),
            Promise.resolve().then(() => stopBackgroundServices?.())
        ].map(task => task.catch(err => { shutdownFailed = true; logger.warn({ err }, '停止后台服务失败'); })));
        try { closeRealtimeClients?.({ reason: signal.toLowerCase(), retryAfterMs: 0 }); } catch (err) {
            logger.warn({ err }, '关闭服务时通知 SSE 客户端失败');
        }
        try { terminateSandboxProcesses?.(); } catch (err) {
            logger.warn({ err }, '关闭服务时终止沙箱进程失败');
        }
        try { terminateCapabilityWorkers?.(); } catch (err) {
            logger.warn({ err }, '关闭服务时终止能力工作进程失败');
        }
        const exitWithCode = async (code) => {
            if (exitStarted) return;
            exitStarted = true;
            if (forceCloseTimer) clearTimeout(forceCloseTimer);
            stage = '停止后台任务';
            await Promise.race([
                backgroundStopped,
                new Promise(resolve => { backgroundTimeout = setTimeout(() => {
                    logger.warn('后台服务停止超时，继续关闭');
                    shutdownFailed = true;
                    resolve();
                }, 5000); })
            ]);
            clearTimeout(backgroundTimeout);
            if (finished) return;
            if (!server && waitForStartup) {
                // 已开始的初始化事务先收尾，避免关闭连接池后又有启动任务发起写入。
                stage = '等待初始化结束';
                try {
                    await waitForStartup();
                } catch (err) {
                    logger.warn({ err }, '停止期间初始化失败，继续清理资源');
                    code = 1;
                }
                if (finished) return;
            }
            stage = '停止语音服务';
            try {
                if (typeof stopSpeechService === 'function') await stopSpeechService();
            } catch (err) {
                logger.warn({ err }, '关闭内置语音进程失败');
                code = 1;
            }
            if (finished) return;
            stage = '持久化待写记录';
            try {
                if (typeof flushAllWrites === 'function') await flushAllWrites();
            } catch (err) {
                logger.warn({ err }, '关闭服务时数据库写入队列刷新失败');
                code = 1;
            }
            if (finished) return;
            stage = '关闭数据库连接池';
            try {
                if (typeof closePgPool === 'function') await closePgPool();
            } catch (err) {
                logger.warn({ err }, '关闭服务时 PostgreSQL 连接池关闭失败');
                code = 1;
            }
            finish(code);
        };
        const finishShutdown = () => {
            exitWithCode(0).catch(err => {
                logger.warn({ err, stage }, '停止服务时清理失败');
                finish(1);
            });
        };
        if (!server) return finishShutdown();
        forceCloseTimer = setTimeout(() => {
            server.closeAllConnections?.();
            finishShutdown();
        }, 5000).unref();
        server.closeIdleConnections?.();
        server.close(finishShutdown);
    };

    const stop = () => gracefulShutdown(shutdownSignal.reason);
    if (shutdownSignal.aborted) stop();
    else shutdownSignal.addEventListener('abort', stop, { once: true });
    return { listen };
}

function startHttpServer(options) {
    return prepareHttpServer(options).listen();
}

module.exports = { registerShutdownSignals, prepareHttpServer, startHttpServer };
