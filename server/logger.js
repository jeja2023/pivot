const pino = require('pino');
const pinoHttp = require('pino-http');
const path = require('path');
const fs = require('fs');
const { getRequestContext } = require('./services/request-context');
const { readTypedEnv } = require('./config/env-registry');

const os = require('os');
const isProduction = readTypedEnv('NODE_ENV') === 'production';
const LOG_TIME_ZONE = 'Asia/Shanghai';
const BEIJING_TIMESTAMP_FORMATTER = new Intl.DateTimeFormat('en-CA', {
    timeZone: LOG_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
    hourCycle: 'h23'
});

function formatBeijingLogTimestamp(date = new Date()) {
    const parts = BEIJING_TIMESTAMP_FORMATTER.formatToParts(date).reduce((result, part) => {
        result[part.type] = part.value;
        return result;
    }, {});
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}.${parts.fractionalSecond || '000'}+08:00`;
}

function resolveSafeLogDir() {
    if (process.env.LOG_DIR) return path.resolve(process.env.LOG_DIR);
    const candidate = path.resolve(__dirname, '../logs');
    if (candidate.includes('.asar')) {
        return path.join(os.tmpdir(), 'pivot-logs');
    }
    return candidate;
}
const logDir = resolveSafeLogDir();
try {
    if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
} catch (_err) {
    // 忽略只读或虚拟文件系统路径下的创建失败
}
const logFilePath = path.join(logDir, 'pivot.log');
const logFileMaxBytes = readTypedEnv('LOG_FILE_MAX_BYTES');
const logFileMaxArchives = readTypedEnv('LOG_FILE_MAX_ARCHIVES');

// 敏感字段脱敏配置
const redactFields = [
    'password', 'password_hash', 'api_key', 'key', 'key_hash',
    '*.password', '*.api_key', 'headers.authorization', 'headers.cookie',
    'req.headers', 'req.body', 'requestMessages', 'responseText', 'inputPreview', 'outputPreview', 'batchSample',
    'body.code', 'body.binding', 'body.signature', 'body.token', 'body.privateKey'
];

// 敏感查询参数：附件访问令牌、api_key 等不应随 URL 落入访问日志
const SENSITIVE_QUERY_KEYS = /^(token|access_token|refresh_token|api_key|apikey|key|signature|sig|secret|password)$/i;

function safeDecodeQueryKey(value) {
    try {
        return decodeURIComponent(value);
    } catch (e) {
        return value;
    }
}

// 脱敏 URL 中的敏感查询参数，保留路径与其余参数便于排查
function scrubUrl(rawUrl) {
    const url = String(rawUrl || '');
    const qIndex = url.indexOf('?');
    if (qIndex === -1) return url;
    const pathPart = url.slice(0, qIndex);
    const queryPart = url.slice(qIndex + 1);
    const scrubbed = queryPart.split('&').map(pair => {
        const eq = pair.indexOf('=');
        const name = eq === -1 ? pair : pair.slice(0, eq);
        if (SENSITIVE_QUERY_KEYS.test(safeDecodeQueryKey(name).trim())) {
            return `${name}=[REDACTED]`;
        }
        return pair;
    }).join('&');
    return `${pathPart}?${scrubbed}`;
}

// 构建输出流
const streams = [];
const consolePretty = process.env.CONSOLE_LOG_PRETTY === 'true' || 
                      process.env.NODE_ENV !== 'production' ||
                      (process.stdout.isTTY && process.env.LOG_FORMAT !== 'json');

if (consolePretty) {
    // 控制台终端：使用 pino-pretty 进行可读化单行输出
    streams.push({
        stream: require('pino-pretty')({
            colorize: true,
            // 显式 SYS: 按进程所在的东八区格式化；缺少 SYS: 前缀时
            // pino-pretty 会按 UTC 转换，导致控制台少 8 小时。
            translateTime: 'SYS:yyyy-mm-dd HH:MM:ss.l',
            ignore: 'pid,hostname,version,req,res,responseTime,reqId',
            singleLine: true,
            messageFormat: (log, messageKey) => {
                const msg = log[messageKey] || '';
                if (log.req) {
                    const user = log.requestUserId ?? '未关联';
                    const status = log.res?.statusCode ? ` [状态: ${log.res.statusCode}]` : '';
                    const duration = log.responseTime !== undefined ? ` [耗时: ${log.responseTime}ms]` : '';
                    const isDefaultReqMsg = !msg || msg.endsWith(' - 完成') || msg.startsWith('request completed') || msg.startsWith('request errored');
                    const extraMsg = isDefaultReqMsg ? '' : ` - ${msg}`;
                    return `${log.req.method} ${log.req.url}${status}${duration} (用户: ${user})${extraMsg}`;
                }
                return msg;
            }
        })
    });
} else {
    // 容器/生产标准无终端环境：控制台输出原始 JSON (便于 ELK / 收集系统解析)
    streams.push({ stream: process.stdout });
}

// 普通诊断采用有界异步缓冲。关键操作由独立加密待写记录持久化。
let fileLogDestination = null;
const fileStatus = { ready: false, dropped: 0, lastError: null, lastRotation: null };
const sampleRate = readTypedEnv('LOG_HTTP_SAMPLE_PERCENT') / 100;
const slowMs = readTypedEnv('LOG_HTTP_SLOW_MS');
const archiveDays = readTypedEnv('LOG_ARCHIVE_RETENTION_DAYS');
function fileError(error) {
    if (!fileStatus.lastError) console.error('文件日志暂时不可用，请检查磁盘和写入权限。');
    fileStatus.lastError = { code: error.code || 'LOG_WRITE_FAILED', at: new Date().toISOString() };
}
try {
    fileLogDestination = pino.destination({
        dest: logFilePath, sync: false, minLength: 4096, maxLength: 4 * 1024 * 1024,
        periodicFlush: 1000, mode: 0o600, mkdir: true
    });
    fileLogDestination.on('ready', () => { fileStatus.ready = true; fileStatus.lastError = null; });
    fileLogDestination.on('drop', () => { fileStatus.dropped++; });
    fileLogDestination.on('error', err => { fileStatus.ready = false; fileError(err); });
    streams.push({ level: 'info', stream: fileLogDestination });
} catch (error) { fileError(error); }

let rotating = false;
async function rotateLogFileIfNeeded() {
    if (!fileLogDestination || rotating) return;
    rotating = true;
    try {
        if (!fileStatus.ready) { fileLogDestination.reopen(logFilePath); return; }
        const stat = await fs.promises.stat(logFilePath);
        const rotate = stat.size >= logFileMaxBytes;
        for (let index = logFileMaxArchives; index >= 1; index--) {
            const archive = logFilePath + '.' + index;
            const info = await fs.promises.stat(archive).catch(error => {
                if (error.code !== 'ENOENT') throw error;
            });
            if (!info) continue;
            if (Date.now() - info.mtimeMs >= archiveDays * 86400000 || (rotate && index === logFileMaxArchives)) {
                await fs.promises.unlink(archive);
            } else if (rotate) await fs.promises.rename(archive, logFilePath + '.' + (index + 1));
        }
        if (rotate) {
            await fs.promises.rename(logFilePath, logFilePath + '.1');
            fileLogDestination.reopen(logFilePath);
            fileStatus.lastRotation = new Date().toISOString();
        }
        fileStatus.lastError = null;
    } catch (error) { fileError(error); }
    finally { rotating = false; }
}
const logRotationTimer = setInterval(rotateLogFileIfNeeded, 60 * 1000);
logRotationTimer.unref?.();

function flushDiagnosticLogs() {
    if (fileStatus.ready) {
        try { fileLogDestination.flushSync(); } catch (error) { fileError(error); }
    }
}

function checkLogDisk() {
    return require('./services/system-health').checkDiskUsage(logDir);
}

function getLogFileStatus() {
    return { ...fileStatus, maxBytes: logFileMaxBytes, maxArchives: logFileMaxArchives, archiveDays };
}

const logger = pino({
    level: process.env.LOG_LEVEL ? readTypedEnv('LOG_LEVEL') : (isProduction ? 'info' : 'debug'),
    redact: {
        paths: redactFields,
        censor: '[REDACTED]'
    },
    timestamp: () => `,"time":"${formatBeijingLogTimestamp()}"`,
    formatters: {
        level: (label) => ({ level: label.toUpperCase() })
    },
    mixin: () => {
        const context = getRequestContext();
        return context.requestId ? { requestId: context.requestId, requestUserId: context.userId, operationId: context.operationId, runId: context.runId } : {};
    }
}, pino.multistream(streams));

const backgroundRequests = new Set(require('./audit-routes').backgroundCodes);
const HIGH_FREQUENCY_BACKGROUND_URLS = new Set([
    '/api/health',
    '/favicon.ico',
    '/favicon.png',
    '/common/logo.png'
]);

// HTTP 请求日志中间件
const httpLogger = pinoHttp({
    logger,
    autoLogging: {
        ignore: req => {
            req.logStartedAt = Date.now();
            const url = (req.url || '').split(/[?#]/)[0];
            return !url.startsWith('/api/') && !url.startsWith('/v1/') &&
                (/\.(css|js|png|jpg|jpeg|gif|ico|svg|woff2?|map)$/i.test(url) || url.includes('com.chrome.devtools.json'));
        }
    },
    customLogLevel: (req, res, err) => {
        if (err || res.statusCode >= 500) return 'error';
        if (res.statusCode >= 400) return 'warn';
        if (Date.now() - req.logStartedAt >= slowMs && !String(res.getHeader('content-type')).includes('text/event-stream')) return 'warn';
        const url = (req.originalUrl || req.url || '').split(/[?#]/)[0];
        if (req.operationAudit?.grantsChanged) return 'info';
        const template = req.route?.path;
        if (!req.operationAudit?.failed && (req.operationAudit?.idlePoll
            || backgroundRequests.has(req.method + ' ' + url)
            || (typeof template === 'string' && backgroundRequests.has(req.method + ' /api' + template)))) return 'trace';
        if (HIGH_FREQUENCY_BACKGROUND_URLS.has(url) || url === '/api/models/test') return 'trace';
        if (req.method === 'GET' || req.method === 'OPTIONS') return Math.random() < sampleRate ? 'info' : 'trace';
        return 'info';
    },
    genReqId: (req, res) => {
        const incoming = String(req.headers['x-request-id'] || '');
        const id = /^[a-zA-Z0-9_.:-]{1,128}$/.test(incoming) ? incoming : require('uuid').v4();
        res.setHeader('X-Request-Id', id);
        return id;
    },
    customSuccessMessage: (req, res) => `${req.method} ${req.route?.path || '请求'} ${res.statusCode} - 完成`,
    customErrorMessage: (req, res) => `${req.method} ${req.route?.path || '请求'} ${res.statusCode} - 失败`,
    // 序列化配置
    serializers: {
        req: (req) => {
            return { id: req.id, method: req.method, url: req.raw?.route?.path || '请求' };
        },
        res: (res) => ({
            statusCode: res.statusCode
        })
    }
});

// 导出
module.exports = { checkLogDisk, flushDiagnosticLogs, getLogFileStatus, BEIJING_TIMESTAMP_FORMATTER, formatBeijingLogTimestamp, logger, httpLogger, scrubUrl };
