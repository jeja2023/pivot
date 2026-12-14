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
const { startHttpServer } = require('./server');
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

async function init() {
    const warmup = pwaAssets.serviceWorker().catch(() => {
        logger.warn('离线资源预热失败，将在下次版本检查时重试。');
    });
    await initPostgresDatabase();
    await refreshAppSettingsCache();
    await require('./services/db-write-queue').recoverCriticalWrites();
    // A cluster rollout can opt into a hard startup gate. Without it, the
    // profile remains observable and degrades safely to single-node mode for
    // staged infrastructure migrations.
    assertDeploymentReady();
    await recoverDocumentProcessingJobs();
    const stopBackgroundServices = startBackgroundServices({ logger });
    if (embeddedSpeech.enabled()) embeddedSpeech.ensureReady().then(() => {
        logger.info({ code: 'VOICE_EMBEDDED_READY' }, '内置 CPU 中文语音模型已就绪');
    }).catch(() => {
        logger.warn({ code: 'VOICE_EMBEDDED_UNAVAILABLE' }, '内置中文语音未就绪，文本服务继续运行，请检查模型与语音依赖');
    });

    const scheduleMaintenanceTasks = createMaintenanceScheduler({
        delayMs: appConfig.maintenanceStartDelayMs,
        logger,
        startMaintenanceTasks
    });

    let closeVoice = () => {};
    let closeMindmaps = () => {};
    await warmup;
    const { server } = startHttpServer({
        app,
        port: appConfig.port,
        logger,
        version: appVersion,
        scheduleMaintenanceTasks,
        flushAllWrites,
        closePgPool,
        stopBackgroundServices,
        closeRealtimeClients: options => { closeRealtimeEventClients(options); closeVoice(); closeMindmaps(); },
        terminateSandboxProcesses: shutdownSandboxProcesses,
        terminateCapabilityWorkers: shutdownCapabilityWorkers,
        stopSpeechService: () => embeddedSpeech.stop()
    });

    closeVoice = voiceStreaming.attach(server);
    server.once('close', closeVoice);
    closeMindmaps = mindmapRealtime.attach(server);
    server.once('close', closeMindmaps);
    return { server };
}

const initPromise = init().catch(err => {
    logger.fatal({ err }, '服务器启动失败');
    require('./logger').flushDiagnosticLogs();
    process.exit(1);
});

module.exports = { app, initPromise };
