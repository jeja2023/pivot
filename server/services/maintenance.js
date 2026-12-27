/* Automated maintenance service */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { dataDir } = require('../db');
const { logger } = require('../logger');
const { getBeijingTimestamp } = require('../time');
const { parsePositiveInt } = require('../number');
const { cleanupSoftDeletedStorage, reconcileUploadStorage } = require('./storage-gc');
const { cleanupAnalysisWorkspace, processSemanticAnalysisJobs } = require('./data-analysis');
const { cleanupExpiredDocumentProcessingFiles } = require('./document-processing/cleanup');
const { recoverDocumentProcessingJobs } = require('./document-processing/jobs');
const { cleanupRateLimitCounters } = require('./rate-limit-store');
const { createAgentResidencyStore } = require('./agent-residency');
const { createAnalyzeProgress, runAnalyzeTables } = require('./analyze-maintenance');
const { readTypedEnv } = require('../config/env-registry');
const { createMaintenanceTaskController } = require('./maintenance-task-controller');
const { withPgAdvisoryJobLock } = require('../db/advisory-lock');

const DAY_MS = 24 * 60 * 60 * 1000;
const SEMANTIC_WORKER_INTERVAL_MS = Math.max(5000, Number.parseInt(process.env.DATA_ANALYSIS_SEMANTIC_WORKER_INTERVAL_MS || '10000', 10) || 10000);
const AGENT_RESIDENCY_SWEEP_INTERVAL_MS = Math.max(60000, Number.parseInt(process.env.AGENT_RESIDENCY_SWEEP_INTERVAL_MS || String(5 * 60 * 1000), 10) || (5 * 60 * 1000));
const DOCUMENT_JOB_RECOVERY_INTERVAL_MS = Math.max(30000, Number.parseInt(process.env.DOCUMENT_PROCESSING_RECOVERY_INTERVAL_MS || '60000', 10) || 60000);
const agentResidencyStore = createAgentResidencyStore();

const maintenanceState = {
    startedAt: null,
    retentionDays: getAuditLogRetentionDays(),
    auditCleanup: {
        lastRunAt: null,
        lastSuccessAt: null,
        lastError: '',
        lastChanges: 0,
        totalChanges: 0,
        retentionDays: getAuditLogRetentionDays(),
        paused: readTypedEnv('AUDIT_LOG_CLEANUP_PAUSED'),
        lastSkippedAt: null
    },
    apiCallLogCleanup: {
        lastRunAt: null,
        lastSuccessAt: null,
        lastError: '',
        lastChanges: 0,
        totalChanges: 0,
        retentionDays: 30
    },
    refreshTokenCleanup: {
        lastRunAt: null,
        lastSuccessAt: null,
        lastError: '',
        lastChanges: 0,
        totalChanges: 0
    },
    storageGc: {
        lastRunAt: null,
        lastSuccessAt: null,
        lastError: '',
        lastAttachmentRows: 0,
        lastKnowledgeDocRows: 0,
        lastMessageRows: 0,
        lastDagNodeRows: 0,
        lastExpiredDagOutputObjects: 0,
        totalAttachmentRows: 0,
        totalKnowledgeDocRows: 0,
        totalMessageRows: 0,
        totalDagNodeRows: 0,
        totalExpiredDagOutputObjects: 0,
        retentionDays: 30
    },
    optimize: {
        lastRunAt: null,
        lastSuccessAt: null,
        lastError: '',
        operation: 'ANALYZE',
        ...createAnalyzeProgress()
    },
    backup: {
        lastRunAt: null,
        lastSuccessAt: null,
        lastError: '',
        lastPath: '',
        lastSizeBytes: 0,
        lastDeletedFiles: 0,
        totalDeletedFiles: 0,
        retentionDays: 7,
        maxVersions: 7,
        backupDir: '',
        running: false
    }
};

function normalizeAuditLogRetentionDays(value, fallback = 365) {
    const raw = String(value ?? '').trim();
    return parsePositiveInt(/^\d+$/.test(raw) ? raw : '', fallback, 36500);
}

function getAuditLogRetentionDays() {
    return normalizeAuditLogRetentionDays(process.env.AUDIT_LOG_RETENTION_DAYS);
}

function getApiCallLogRetentionDays() {
    return parsePositiveInt(process.env.API_CALL_LOG_RETENTION_DAYS || '30', 30);
}

function getStorageGcRetentionDays() {
    return parsePositiveInt(process.env.STORAGE_GC_RETENTION_DAYS || '30', 30);
}

function getBackupRetentionDays() {
    return parsePositiveInt(process.env.DB_BACKUP_RETENTION_DAYS || '7', 7);
}

function getBackupMaxVersions() {
    return parsePositiveInt(process.env.DB_BACKUP_MAX_VERSIONS || '7', 7);
}

function getBackupDir() {
    return process.env.DB_BACKUP_DIR
        ? path.resolve(process.env.DB_BACKUP_DIR)
        : path.join(dataDir, 'backups');
}

function getPgDumpBin() {
    const configured = String(process.env.PG_DUMP_BIN || '').trim();
    if (configured && configured !== 'pg_dump') {
        return configured;
    }
    if (process.platform === 'win32') {
        const commonWinPaths = [
            'C:\\Program Files\\PostgreSQL\\18\\bin\\pg_dump.exe',
            'C:\\Program Files\\PostgreSQL\\17\\bin\\pg_dump.exe',
            'C:\\Program Files\\PostgreSQL\\16\\bin\\pg_dump.exe',
            'C:\\Program Files\\PostgreSQL\\15\\bin\\pg_dump.exe',
            'C:\\Program Files\\PostgreSQL\\14\\bin\\pg_dump.exe',
            'C:\\Program Files (x86)\\PostgreSQL\\18\\bin\\pg_dump.exe',
            'C:\\Program Files (x86)\\PostgreSQL\\17\\bin\\pg_dump.exe',
            'C:\\Program Files (x86)\\PostgreSQL\\16\\bin\\pg_dump.exe'
        ];
        for (const binPath of commonWinPaths) {
            try {
                if (fs.existsSync(binPath)) return binPath;
            } catch (e) {
                // ignore
            }
        }
    }
    return configured || 'pg_dump';
}

function getPgDumpTimeoutMs() {
    return parsePositiveInt(process.env.PG_DUMP_TIMEOUT_MS || '900000', 900000);
}

function toBackupTimestamp(date = new Date()) {
    const base = getBeijingTimestamp(date).replace(' ', '_').replace(/:/g, '-');
    return `${base}-${String(date.getMilliseconds()).padStart(3, '0')}`;
}

function _buildBackupPath(backupDir) {
    const timestamp = toBackupTimestamp();
    let backupPath = path.join(backupDir, `pivot_backup_${timestamp}.dump`);
    let suffix = 1;
    while (fs.existsSync(backupPath)) {
        backupPath = path.join(backupDir, `pivot_backup_${timestamp}_${suffix}.dump`);
        suffix += 1;
    }
    return backupPath;
}

function listManagedBackupFiles(backupDir = getBackupDir()) {
    if (!fs.existsSync(backupDir)) return [];
    return fs.readdirSync(backupDir, { withFileTypes: true })
        .filter(item => item.isFile() && /^(?:pivot_backup_.+\.dump|chat_backup_.+\.db)$/.test(item.name))
        .map(item => {
            const fullPath = path.join(backupDir, item.name);
            const stat = fs.statSync(fullPath);
            return {
                name: item.name,
                path: fullPath,
                mtimeMs: stat.mtimeMs,
                size: stat.size
            };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function cleanupOldBackups(options = {}) {
    const backupDir = options.backupDir || getBackupDir();
    const retentionDays = options.retentionDays || getBackupRetentionDays();
    const maxVersions = options.maxVersions || getBackupMaxVersions();
    const nowMs = options.nowMs || Date.now();
    const cutoffMs = nowMs - retentionDays * DAY_MS;
    const files = listManagedBackupFiles(backupDir);
    const deleteSet = new Set();

    files.forEach((file, index) => {
        if (file.mtimeMs < cutoffMs || index >= maxVersions) {
            deleteSet.add(file.path);
        }
    });

    let deletedFiles = 0;
    deleteSet.forEach(filePath => {
        try {
            fs.unlinkSync(filePath);
            deletedFiles += 1;
        } catch (e) {
            logger.warn({ err: e.message, filePath }, '旧数据库备份清理已跳过文件');
        }
    });

    return {
        backupDir,
        retentionDays,
        maxVersions,
        totalFiles: files.length,
        deletedFiles,
        remainingFiles: listManagedBackupFiles(backupDir).length
    };
}

const { execute, transaction } = require('../db/client');
const { getPgSchemaName, getPgSchemaTableNames } = require('../db/schema/pg');

const ANALYZE_TIMEOUT_MS = readTypedEnv('PG_ANALYZE_TIMEOUT_MS');
const ANALYZE_TOTAL_TIMEOUT_MS = Math.max(
    ANALYZE_TIMEOUT_MS,
    readTypedEnv('PG_ANALYZE_TOTAL_TIMEOUT_MS')
);

function quotePgIdentifier(value) {
    return `"${String(value || '').replace(/"/g, '""')}"`;
}

function listAnalyzableTables() {
    const schemaname = getPgSchemaName();
    return getPgSchemaTableNames().map(tablename => ({ schemaname, tablename }));
}

async function analyzeOneTable(table, remainingBudgetMs = ANALYZE_TIMEOUT_MS) {
    const schema = quotePgIdentifier(table.schemaname);
    const name = quotePgIdentifier(table.tablename);
    const statementTimeoutMs = Math.max(1_000, Math.min(ANALYZE_TIMEOUT_MS, Number(remainingBudgetMs) || ANALYZE_TIMEOUT_MS));
    await transaction(async trx => {
        // 每张表使用独立事务，避免一次性 ANALYZE 84 张表超过
        // PostgreSQL max_locks_per_transaction 并触发 shared memory exhausted。
        await trx.execute(`SET LOCAL statement_timeout = ${statementTimeoutMs}; ANALYZE ${schema}.${name}`);
    });
}

async function cleanupOldLogs(days = getAuditLogRetentionDays()) {
    days = normalizeAuditLogRetentionDays(days, getAuditLogRetentionDays());
    maintenanceState.auditCleanup.lastRunAt = getBeijingTimestamp();
    maintenanceState.retentionDays = days;
    maintenanceState.auditCleanup.retentionDays = days;
    maintenanceState.auditCleanup.lastChanges = 0;
    maintenanceState.auditCleanup.paused = readTypedEnv('AUDIT_LOG_CLEANUP_PAUSED');
    // 保全开关放在删除入口，手动调用和启动清理同样不能绕过调查保护。
    if (maintenanceState.auditCleanup.paused) {
        maintenanceState.auditCleanup.lastSkippedAt = maintenanceState.auditCleanup.lastRunAt;
        logger.info('审计日志正在保全，已暂停到期清理');
        return 0;
    }
    try {
        const res = await execute("DELETE FROM audit_logs WHERE timestamp < (now() AT TIME ZONE 'Asia/Shanghai' - (? || ' days')::interval)", [String(days)]);
        const changes = Number(res || 0);
        maintenanceState.auditCleanup.lastSuccessAt = getBeijingTimestamp();
        maintenanceState.auditCleanup.lastError = '';
        maintenanceState.auditCleanup.lastChanges = changes;
        maintenanceState.auditCleanup.totalChanges += changes;
        if (changes > 0) {
            logger.info({ changes, days }, '旧审计日志已清理');
        }
        return changes;
    } catch (e) {
        maintenanceState.auditCleanup.lastError = e.message;
        logger.error({ err: e.message }, '审计日志清理失败');
        return 0;
    }
}

async function cleanupApiCallLogs(days = getApiCallLogRetentionDays()) {
    maintenanceState.apiCallLogCleanup.lastRunAt = getBeijingTimestamp();
    maintenanceState.apiCallLogCleanup.retentionDays = days;
    try {
        const res = await execute("DELETE FROM api_call_logs WHERE created_at < (now() AT TIME ZONE 'Asia/Shanghai' - (? || ' days')::interval)", [String(days)]);
        const changes = Number(res || 0);
        maintenanceState.apiCallLogCleanup.lastSuccessAt = getBeijingTimestamp();
        maintenanceState.apiCallLogCleanup.lastError = '';
        maintenanceState.apiCallLogCleanup.lastChanges = changes;
        maintenanceState.apiCallLogCleanup.totalChanges += changes;
        if (changes > 0) {
            logger.info({ changes, days }, '旧 API 调用日志已清理');
        }
        return changes;
    } catch (e) {
        maintenanceState.apiCallLogCleanup.lastError = e.message;
        logger.error({ err: e.message }, 'API 调用日志清理失败');
        return 0;
    }
}

async function cleanupExpiredRefreshTokens() {
    maintenanceState.refreshTokenCleanup.lastRunAt = getBeijingTimestamp();
    try {
    const res = await execute("DELETE FROM refresh_tokens WHERE expires_at < (now() AT TIME ZONE 'Asia/Shanghai') OR (consumed_at IS NOT NULL AND consumed_at < (now() AT TIME ZONE 'Asia/Shanghai' - INTERVAL '45 days'))");
        const changes = Number(res || 0);
        maintenanceState.refreshTokenCleanup.lastSuccessAt = getBeijingTimestamp();
        maintenanceState.refreshTokenCleanup.lastError = '';
        maintenanceState.refreshTokenCleanup.lastChanges = changes;
        maintenanceState.refreshTokenCleanup.totalChanges += changes;
        if (changes > 0) {
            logger.info({ changes }, '过期刷新令牌已清理');
        }
        return changes;
    } catch (e) {
        maintenanceState.refreshTokenCleanup.lastError = e.message;
        logger.error({ err: e.message }, '刷新令牌清理失败');
        return 0;
    }
}

async function cleanupSoftDeletedStorageJob(days = getStorageGcRetentionDays()) {
    maintenanceState.storageGc.lastRunAt = getBeijingTimestamp();
    maintenanceState.storageGc.retentionDays = days;
    try {
        const result = await cleanupSoftDeletedStorage({ retentionDays: days });
        maintenanceState.storageGc.lastSuccessAt = getBeijingTimestamp();
        maintenanceState.storageGc.lastError = '';
        maintenanceState.storageGc.lastAttachmentRows = result.attachmentRows;
        maintenanceState.storageGc.lastKnowledgeDocRows = result.knowledgeDocRows;
        maintenanceState.storageGc.lastMessageRows = result.messageRows;
        maintenanceState.storageGc.lastDagNodeRows = result.dagNodeRows || 0;
        maintenanceState.storageGc.lastExpiredDagOutputObjects = result.expiredDagOutputObjects || 0;
        maintenanceState.storageGc.totalAttachmentRows += result.attachmentRows;
        maintenanceState.storageGc.totalKnowledgeDocRows += result.knowledgeDocRows;
        maintenanceState.storageGc.totalMessageRows += result.messageRows;
        maintenanceState.storageGc.totalDagNodeRows += result.dagNodeRows || 0;
        maintenanceState.storageGc.totalExpiredDagOutputObjects += result.expiredDagOutputObjects || 0;
        return result;
    } catch (e) {
        maintenanceState.storageGc.lastError = e.message;
        logger.error({ err: e.message }, '软删除存储清理失败');
        return { retentionDays: days, attachmentRows: 0, knowledgeDocRows: 0, messageRows: 0, dagNodeRows: 0, expiredDagOutputObjects: 0 };
    }
}

async function optimizeDatabase() {
    if (maintenanceState.optimize.running) {
        logger.warn({ nextTable: maintenanceState.optimize.nextTable || '' }, '数据库统计信息维护正在执行，已跳过重复请求');
        return false;
    }
    maintenanceState.optimize.lastRunAt = getBeijingTimestamp();
    try {
        const tables = listAnalyzableTables();
        const result = await runAnalyzeTables(tables, {
            analyzeTable: analyzeOneTable,
            progress: maintenanceState.optimize,
            totalTimeoutMs: ANALYZE_TOTAL_TIMEOUT_MS
        });
        result.failures.forEach(failure => {
            logger.warn({ table: failure.table, err: failure.error }, '单表统计信息采集失败');
        });
        if (result.timedOut) {
            const message = `ANALYZE 本轮达到总时限（${ANALYZE_TOTAL_TIMEOUT_MS}ms），下次将从 ${maintenanceState.optimize.nextTable || '起始表'} 继续。`;
            maintenanceState.optimize.lastError = message;
            logger.warn({
                totalTables: maintenanceState.optimize.totalTables,
                completedTables: maintenanceState.optimize.completedTables,
                nextTable: maintenanceState.optimize.nextTable,
                elapsedMs: maintenanceState.optimize.elapsedMs,
                totalTimeoutMs: ANALYZE_TOTAL_TIMEOUT_MS
            }, message);
            return false;
        }
        if (!result.completed) {
            throw new Error(`ANALYZE 完成但有 ${result.failures.length}/${tables.length} 张表失败。`);
        }
        maintenanceState.optimize.lastSuccessAt = getBeijingTimestamp();
        maintenanceState.optimize.lastError = '';
        return true;
    } catch (e) {
        maintenanceState.optimize.lastError = e.message;
        logger.error({ err: e.message }, '数据库优化失败');
        return false;
    }
}

async function reconcileUploadStorageJob(days = getStorageGcRetentionDays()) {
    try {
        return await reconcileUploadStorage({ retentionDays: days });
    } catch (error) {
        logger.warn({ err: error.message }, '上传目录孤儿文件对账失败');
        return { deletedFiles: 0, deletedBytes: 0, error: error.message };
    }
}

function buildPgDumpEnvironment(databaseUrl) {
    let parsed;
    try {
        parsed = new URL(databaseUrl);
    } catch (_error) {
        throw new Error('DATABASE_URL 不是有效的 PostgreSQL 连接地址');
    }
    if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
        throw new Error('DATABASE_URL 必须使用 postgres:// 或 postgresql:// 协议');
    }

    const databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
    if (!parsed.hostname || !databaseName) {
        throw new Error('DATABASE_URL 必须包含 PostgreSQL 主机和数据库名');
    }

    const env = { ...process.env };
    delete env.DATABASE_URL;
    delete env.TEST_DATABASE_URL;
    env.PGHOST = parsed.hostname;
    env.PGPORT = parsed.port || '5432';
    env.PGDATABASE = databaseName;
    if (parsed.username) env.PGUSER = decodeURIComponent(parsed.username);
    if (parsed.password) env.PGPASSWORD = decodeURIComponent(parsed.password);

    const optionMap = {
        sslmode: 'PGSSLMODE',
        sslcert: 'PGSSLCERT',
        sslkey: 'PGSSLKEY',
        sslrootcert: 'PGSSLROOTCERT',
        sslcrl: 'PGSSLCRL',
        target_session_attrs: 'PGTARGETSESSIONATTRS'
    };
    Object.entries(optionMap).forEach(([parameter, envName]) => {
        const value = parsed.searchParams.get(parameter);
        if (value) env[envName] = value;
    });
    return env;
}

function runPgDump({ backupPath, databaseUrl, pgDumpBin = getPgDumpBin(), timeoutMs = getPgDumpTimeoutMs() }) {
    if (!databaseUrl) throw new Error('DATABASE_URL 未配置，无法执行 PostgreSQL 备份');
    const env = buildPgDumpEnvironment(databaseUrl);
    const schema = String(process.env.DB_BACKUP_SCHEMA || 'public').trim() || 'public';
    const args = [
        '--format=custom',
        '--no-owner',
        '--no-privileges',
        `--schema=${schema}`,
        `--file=${backupPath}`
    ];

    return new Promise((resolve, reject) => {
        const child = spawn(pgDumpBin, args, {
            env,
            windowsHide: true,
            stdio: ['ignore', 'ignore', 'pipe']
        });
        let stderr = '';
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill();
        }, timeoutMs);
        timer.unref?.();

        child.stderr.on('data', chunk => {
            if (stderr.length < 8192) stderr += chunk.toString('utf8');
        });
        child.once('error', error => {
            clearTimeout(timer);
            if (error.code === 'ENOENT') {
                const hint = process.platform === 'win32'
                    ? '未找到 pg_dump 可执行程序。请确保已安装 PostgreSQL 客户端工具，并在 .env 中配置 PG_DUMP_BIN 路径（例如 PG_DUMP_BIN="C:\\Program Files\\PostgreSQL\\18\\bin\\pg_dump.exe"）或将其加入系统 PATH 环境变量。'
                    : '未找到 pg_dump 可执行程序。请安装 postgresql-client 软件包或在 .env 中配置 PG_DUMP_BIN。';
                reject(new Error(`${hint}（原始错误: ${error.message}）`));
            } else {
                reject(error);
            }
        });
        child.once('close', code => {
            clearTimeout(timer);
            if (timedOut) {
                reject(new Error(`pg_dump 执行超时（${timeoutMs}ms）`));
            } else if (code !== 0) {
                reject(new Error(`pg_dump 执行失败（退出码 ${code}）：${stderr.trim() || '无错误输出'}`));
            } else {
                resolve();
            }
        });
    });
}

async function backupDatabase(options = {}) {
    if (maintenanceState.backup.running) return { skipped: true, reason: 'backup_running' };

    const backupDir = path.resolve(options.backupDir || getBackupDir());
    const retentionDays = options.retentionDays || getBackupRetentionDays();
    const maxVersions = options.maxVersions || getBackupMaxVersions();
    const backupPath = _buildBackupPath(backupDir);
    const dumpRunner = options.dumpRunner || runPgDump;

    maintenanceState.backup.running = true;
    maintenanceState.backup.lastRunAt = getBeijingTimestamp();
    maintenanceState.backup.retentionDays = retentionDays;
    maintenanceState.backup.maxVersions = maxVersions;
    maintenanceState.backup.backupDir = backupDir;

    try {
        fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
        try { fs.chmodSync(backupDir, 0o700); } catch (_) {}
        await dumpRunner({
            backupPath,
            databaseUrl: options.databaseUrl || process.env.DATABASE_URL,
            pgDumpBin: options.pgDumpBin || getPgDumpBin(),
            timeoutMs: options.timeoutMs || getPgDumpTimeoutMs()
        });
        const stat = fs.statSync(backupPath);
        if (!stat.isFile() || stat.size <= 0) throw new Error('pg_dump 未生成有效的备份文件');
        try { fs.chmodSync(backupPath, 0o600); } catch (_) {}

        const cleanup = cleanupOldBackups({ backupDir, retentionDays, maxVersions });
        maintenanceState.backup.lastSuccessAt = getBeijingTimestamp();
        maintenanceState.backup.lastError = '';
        maintenanceState.backup.lastPath = backupPath;
        maintenanceState.backup.lastSizeBytes = stat.size;
        maintenanceState.backup.lastDeletedFiles = cleanup.deletedFiles;
        maintenanceState.backup.totalDeletedFiles += cleanup.deletedFiles;
        logger.info({ backupPath, sizeBytes: stat.size, deletedFiles: cleanup.deletedFiles }, 'PostgreSQL 数据库备份完成');
        return {
            path: backupPath,
            sizeBytes: stat.size,
            deletedFiles: cleanup.deletedFiles,
            remainingFiles: cleanup.remainingFiles
        };
    } catch (error) {
        maintenanceState.backup.lastError = error.message;
        try {
            if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
        } catch (cleanupError) {
            logger.warn({ err: cleanupError.message, backupPath }, '失败的数据库备份文件清理失败');
        }
        logger.error({ err: error.message }, 'PostgreSQL 数据库备份失败');
        throw error;
    } finally {
        maintenanceState.backup.running = false;
    }
}

function getMaintenanceStatus() {
    return {
        ...maintenanceState,
        auditCleanup: {
            ...maintenanceState.auditCleanup,
            paused: readTypedEnv('AUDIT_LOG_CLEANUP_PAUSED')
        },
        running: Boolean(maintenanceState.startedAt)
    };
}

// 清理数据分析工作区的过期导出/临时文件；异常不影响其他维护任务。
async function runAnalysisWorkspaceCleanup() {
    try {
        await cleanupAnalysisWorkspace();
    } catch (err) {
        logger.warn({ err: err.message }, '数据分析工作区清理失败');
    }
}

async function runDocumentProcessingCleanup() {
    try {
        await cleanupExpiredDocumentProcessingFiles();
    } catch (err) {
        logger.warn({ err: err.message }, '文档处理输出清理失败');
    }
}

async function runPresentationNativeCleanup() {
    try { await require('./presentations/native/jobs').cleanup(); }
    catch (error) { logger.warn({ err: error.message }, '原稿离线任务临时文件清理失败'); }
}

async function sweepAgentResidency() {
    try {
        const changes = await agentResidencyStore.sweepResidents();
        if (changes > 0) logger.info({ changes }, '过期 Agent 常驻状态已淘汰');
        return changes;
    } catch (err) {
        logger.warn({ err: err.message }, 'Agent 常驻状态清理失败');
        return 0;
    }
}

function startMaintenanceTasks() {
    const tasks = createMaintenanceTaskController();
    const { createTranscriptionWorker, cleanupTranscriptions } = require('./transcription/worker');
    const transcriptionWorker = createTranscriptionWorker();
    const retentionDays = getAuditLogRetentionDays();
    const apiCallLogRetentionDays = getApiCallLogRetentionDays();
    const storageGcRetentionDays = getStorageGcRetentionDays();
    const backupRetentionDays = getBackupRetentionDays();
    const backupMaxVersions = getBackupMaxVersions();
    const backupDir = getBackupDir();
    maintenanceState.startedAt = getBeijingTimestamp();
    maintenanceState.retentionDays = retentionDays;
    maintenanceState.auditCleanup.retentionDays = retentionDays;
    maintenanceState.auditCleanup.paused = readTypedEnv('AUDIT_LOG_CLEANUP_PAUSED');
    maintenanceState.apiCallLogCleanup.retentionDays = apiCallLogRetentionDays;
    maintenanceState.storageGc.retentionDays = storageGcRetentionDays;
    maintenanceState.backup.retentionDays = backupRetentionDays;
    maintenanceState.backup.maxVersions = backupMaxVersions;
    maintenanceState.backup.backupDir = backupDir;

    const dailyJobs = [
        () => require('../repositories/audit-records').cleanupTools(readTypedEnv('MCP_LOG_RETENTION_DAYS')),
        () => cleanupOldLogs(retentionDays), () => cleanupApiCallLogs(apiCallLogRetentionDays),
        cleanupExpiredRefreshTokens, () => cleanupSoftDeletedStorageJob(storageGcRetentionDays),
        () => reconcileUploadStorageJob(storageGcRetentionDays), runAnalysisWorkspaceCleanup, runDocumentProcessingCleanup, runPresentationNativeCleanup,
        () => require('./agent-blob-store').cleanupExpiredAgentBlobs({ retentionDays: storageGcRetentionDays }),
        () => require('./knowledge-upload-storage').pruneExpiredSourceStageFiles(),
        cleanupTranscriptions, () => backupDatabase({ backupDir, retentionDays: backupRetentionDays, maxVersions: backupMaxVersions }), optimizeDatabase
    ];
    // 限流表高频写入，缩短过期清理周期为 15 分钟并用咨询锁隔离多实例。
    tasks.every(15 * 60 * 1000, async () => {
        await withPgAdvisoryJobLock('rate-limit-cleanup', () => cleanupRateLimitCounters({ olderThanMs: 60 * 60 * 1000 }), { reuseSession: true });
    }, err => logger.warn({ err: err.message }, '限流计数清理失败'));
    // 重型清理、备份与统计维护顺序执行且通过 PG 咨询锁保证多实例下同一时刻仅一个实例执行。
    const runDaily = async () => {
        try {
            const result = await withPgAdvisoryJobLock('daily-maintenance', () => tasks.series(dailyJobs,
                err => logger.warn({ err: err.message }, '每日维护步骤失败，将继续下一步骤')));
            if (result.skipped) logger.info({ job: 'daily-maintenance' }, '其他实例正在执行每日维护，本实例跳过');
        } catch (err) {
            logger.warn({ err: err.message }, '每日维护获取咨询锁失败');
        }
    };
    tasks.every(SEMANTIC_WORKER_INTERVAL_MS, () => processSemanticAnalysisJobs({ limit: 1 }),
        err => logger.warn({ err: err.message }, '全量语义分析任务轮询失败'),
        { immediate: true, initialOnError: err => logger.warn({ err: err.message }, '全量语义分析任务恢复失败') });
    tasks.every(AGENT_RESIDENCY_SWEEP_INTERVAL_MS, sweepAgentResidency, undefined, { immediate: true });
    tasks.every(DOCUMENT_JOB_RECOVERY_INTERVAL_MS, recoverDocumentProcessingJobs,
        err => logger.warn({ err: err.message }, '文档处理任务恢复轮询失败'),
        { immediate: true, initialOnError: err => logger.warn({ err: err.message }, '文档处理任务恢复失败') });
    tasks.every(60 * 1000, async () => {
        const { reconcileWorkItems } = require('../repositories/user-work-item-reconciliation');
        let changes = 0;
        let firstPass = false;
        for (let index = 0; index < 8; index++) {
            const batch = await reconcileWorkItems();
            if (!batch) break;
            changes += batch.changes;
            firstPass ||= batch.firstPass;
            if (batch.completed) break;
        }
        if (changes || firstPass) logger.info({ changes, firstPass }, '工作项投影对账已更新');
    }, error => logger.warn({ code: error.code }, '工作项投影对账失败'), { immediate: true });
    tasks.every(60 * 60 * 1000, () => require('../repositories/presentation-outline-jobs').cleanup(),
        error => logger.warn({ code: error.code }, '过期 PPT 大纲任务清理失败'), { immediate: true });
    tasks.every(5 * 60 * 1000, () => require('./data-analysis/bi/integrity').reconcileAnalysisObjects(),
        err => logger.warn({ err: err.message }, '数据建模完整性巡检失败'), { immediate: true });
    tasks.every(1000, () => require('./data-analysis/bi/runner').dispatchModelJobs(), undefined, { immediate: true });
    tasks.every(1000, () => require('./tool-library-jobs').processLibraryToolJob(), undefined, { immediate: true });
    tasks.every(1000, require('./data-analysis/bi/security-journal').createMaintenanceFlush(logger),
        err => logger.warn({ code: err.code }, '独立安全记录巡检异常'), { immediate: true });
    tasks.every(15000, () => require('./data-analysis/bi/operations').tick(), err => logger.warn({ err: err.message }, '数据建模合成监控与告警检查失败'), { immediate: true });
    tasks.every(60 * 60 * 1000, () => require('../repositories/audit-records').expireCapture(),
        err => logger.warn({ code: err.code }, '接口诊断正文清理失败'), { immediate: true });
    tasks.every(30000, () => require('./audit-center').processExports(),
        err => logger.warn({ code: err.code }, '合规包任务处理失败'), { immediate: true });
    tasks.every(60000, () => require('./audit-health').check(),
        err => logger.warn({ code: err.code }, '日志健康巡检异常'));
    tasks.every(DAY_MS, runDaily);
    tasks.every(2500, transcriptionWorker.tick, error => logger.warn({ code: error.code }, '音视频转写队列处理失败'), { immediate: true });

    logger.info({
        retentionDays,
        apiCallLogRetentionDays,
        storageGcRetentionDays,
        backupRetentionDays,
        backupMaxVersions,
        backupDir
    }, '后台维护服务已启动');
    return async () => { await Promise.all([transcriptionWorker.stop(), tasks.stop()]); };
}

module.exports = {
    startMaintenanceTasks,
    cleanupOldLogs,
    cleanupApiCallLogs,
    cleanupExpiredRefreshTokens,
    cleanupSoftDeletedStorageJob,
    backupDatabase,
    cleanupOldBackups,
    optimizeDatabase,
    getAuditLogRetentionDays,
    getApiCallLogRetentionDays,
    getStorageGcRetentionDays,
    getBackupRetentionDays,
    getBackupMaxVersions,
    getBackupDir,
    getPgDumpBin,
    getPgDumpTimeoutMs,
    buildPgDumpEnvironment,
    runPgDump,
    sweepAgentResidency,
    withPgAdvisoryJobLock,
    getMaintenanceStatus
};
