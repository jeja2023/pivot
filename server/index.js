const { registerShutdownSignals, prepareHttpServer } = require('./server');
const shutdownSignal = registerShutdownSignals();

// Windows 服务进程在装配应用前设置控制台编码。
if (process.platform === 'win32') {
    try { require('child_process').execSync('chcp 65001', { stdio: 'ignore' }); }
    catch (_) { /* 无控制台时沿用系统默认编码。 */ }
}

const { app, appConfig, appVersion, logger, flushAllWrites, pwaAssets } = require('./app');
const {
    registerProcessErrorHandlers,
    createMaintenanceScheduler,
    startBackgroundServices
} = require('./bootstrap');
const { startMaintenanceTasks } = require('./services/maintenance');
const { recoverDocumentProcessingJobs } = require('./services/document-processing/jobs');
const { assertDeploymentReady } = require('./services/deployment-profile');

const { initPostgresDatabase } = require('./db');
const { closePgPool } = require('./db/pg-connection');
const { closeRealtimeEventClients } = require('./services/realtime-events');
const { shutdownSandboxProcesses } = require('./services/agent-sandbox');
const { shutdownCapabilityWorkers } = require('./services/agent-capability-worker');
const { voiceStreaming } = require('./services/speech-recognition/streaming');
const { mindmapRealtime } = require('./services/mindmaps/realtime');
const { embeddedSpeech } = require('./services/speech-recognition/embedded');
const { refreshAppSettingsCache } = require('./services/app-settings');

registerProcessErrorHandlers({ logger, flushAllWrites });

let stopBackgroundServices;
let closeVoice;
let closeMindmaps;
const http = prepareHttpServer({
    app,
    port: appConfig.port,
    logger,
    version: appVersion,
    shutdownSignal,
    waitForStartup: () => initialization,
    scheduleMaintenanceTasks: createMaintenanceScheduler({
        delayMs: appConfig.maintenanceStartDelayMs,
        logger,
        startMaintenanceTasks
    }),
    flushAllWrites,
    closePgPool,
    stopBackgroundServices: () => stopBackgroundServices?.(),
    closeRealtimeClients: options => { closeRealtimeEventClients(options); closeVoice?.(); closeMindmaps?.(); },
    terminateSandboxProcesses: shutdownSandboxProcesses,
    terminateCapabilityWorkers: shutdownCapabilityWorkers,
    stopSpeechService: () => embeddedSpeech.stop()
});

async function initializeApplication() {
    shutdownSignal.throwIfAborted();
    await initPostgresDatabase({ signal: shutdownSignal });
    shutdownSignal.throwIfAborted();
    await refreshAppSettingsCache();
    shutdownSignal.throwIfAborted();
    await require('./services/db-write-queue').recoverCriticalWrites();
    shutdownSignal.throwIfAborted();
    assertDeploymentReady();
    await recoverDocumentProcessingJobs({ signal: shutdownSignal });
}

const initialization = initializeApplication().catch(err => {
    if (!shutdownSignal.aborted || err !== shutdownSignal.reason) throw err;
});

async function init() {
    if (shutdownSignal.aborted) return;
    const warmup = pwaAssets.serviceWorker().catch(() => {
        logger.warn('离线资源预热失败，将在下次版本检查时重试。');
    });
    await initialization;
    if (shutdownSignal.aborted) return;
    stopBackgroundServices = startBackgroundServices({ logger });
    if (embeddedSpeech.enabled()) embeddedSpeech.ensureReady().then(() => {
        logger.info({ code: 'VOICE_EMBEDDED_READY' }, '内置 CPU 中文语音模型已就绪');
    }).catch(() => {
        logger.warn({ code: 'VOICE_EMBEDDED_UNAVAILABLE' }, '内置中文语音未就绪，文本服务继续运行，请检查模型与语音依赖');
    });

    await warmup;
    if (shutdownSignal.aborted) return;
    const { server } = http.listen();

    closeVoice = voiceStreaming.attach(server);
    server.once('close', closeVoice);
    closeMindmaps = mindmapRealtime.attach(server);
    server.once('close', closeMindmaps);
    return { server };
}

const initPromise = init().catch(err => {
    if (shutdownSignal.aborted) return;
    logger.fatal({ err }, '服务器启动失败');
    require('./logger').flushDiagnosticLogs();
    process.exit(1);
});

module.exports = { app, initPromise };
