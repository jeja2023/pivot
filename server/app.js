process.env.DOTENV_CONFIG_QUIET = 'true';
require('dotenv').config();

// 自动处理 Windows 控制台中文乱码
if (process.platform === 'win32') {
    try {
        require('child_process').execSync('chcp 65001', { stdio: 'ignore' });
    } catch (e) {
        // 忽略切换失败的情况
    }
}

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const cors = require('cors');
const helmet = require('helmet');
const { getWorkflowEmbedAllowedOrigins } = require('./services/workflow-embed-policy');
const { logger, httpLogger, scrubUrl } = require('./logger');
const {
    metricsMiddleware,
    metricsAuthMiddleware,
    renderPrometheusMetrics
} = require('./metrics');
const { 
    asyncHandler,
    getClientIp,
    isApiRequestPath,
    normalizePage,
    normalizeLimit
} = require('./http');
const { validateConfig } = require('./config');
const { applyAppVersionTemplate, getAppVersion } = require('./version');
const { loadChatHtmlTemplate, loadChatWorkspaceTemplate } = require('./chat-template');
const { MANUAL_PATH, renderManualHtml } = require('./manual-page');
const {
    configureDirSizeCache,
    getCachedDirSize
} = require('./services/dir-size-cache');
const {
    enqueueAuditLog,
    flushAllWrites
} = require('./services/db-write-queue');
const appConfig = validateConfig();
const appVersion = getAppVersion();
const chatHtmlTemplate = loadChatHtmlTemplate();
const chatWorkspaceTemplates = new Map();
configureDirSizeCache({
    ttlMs: appConfig.directorySizeCacheMs,
    max: 64,
    depth: 32
});

const { authMiddleware, csrfMiddleware } = require('./auth');
const { isAdmin } = require('./permissions');
const { redactAuditDetails } = require('./security');
const { runWithRequestContext } = require('./services/request-context');
const {
    escapeCsvCell
} = require('./security');
const { getBeijingTimestamp } = require('./time');
const { normalizeAuditAction } = require('./audit-actions');
const { createSafeUpload, createUploadMiddleware, uploadSecurityMiddleware } = require('./upload');
const { createAuthRouter } = require('./routes/auth');
const { createAttachmentsRouter } = require('./routes/attachments');
const { createChatRouter } = require('./routes/chat');
const { createModelsRouter } = require('./routes/models');
const { createPromptsRouter } = require('./routes/prompts');
const { createSessionsRouter } = require('./routes/sessions');
const { createAdminUsersRouter } = require('./routes/admin-users');
const { createAdminStatsRouter } = require('./routes/admin-stats');
const { createSettingsRouter } = require('./routes/settings');
const { createOpenAIRouter } = require('./routes/openai');
const { createAppsRouter } = require('./routes/apps');
const { createAgentsRouter } = require('./routes/agents');
const { createTriggersRouter } = require('./routes/triggers');
const { createMcpRouter } = require('./routes/mcp');
const { createToolLibraryRouter } = require('./routes/tool-library');
const { createEventsRouter } = require('./routes/events');
const { createAnnouncementsRouter } = require('./routes/announcements');
const { createMemoriesRouter } = require('./routes/memories');
const { createWorkflowTemplatesRouter } = require('./routes/agent/workflowTemplates');
const { createKnowledgeRouter } = require('./routes/knowledge');
const { createAppServerRouter } = require('./routes/app-server');
const { createAppServerProtocol } = require('./services/app-server-protocol');
const { createAgentResidencyStore } = require('./services/agent-residency');
const { ragRouter, retrieveContext } = require('./routes/rag');
const {
    migrateModelSecrets
} = require('./services/models');
const { getPublicRegistrationSetting } = require('./services/registration-settings');
const { getSystemHealthSnapshot } = require('./services/system-health');
const {
    apiRequestWatchdog,
    getRuntimeDiagnostics,
    inFlightRequestMiddleware
} = require('./services/runtime-diagnostics');
const { getChatAgentRuntimeConfig } = require('./services/runtime-settings');
const { stealthAccessGuard } = require('./middleware/stealth-guard');
const { createExperimentalApiGuard } = require('./middleware/experimental-api-guard');

// 移除冗余的 getClientIp 定义，已由 http.js 提供

const logAction = (req, action, details) => {
    const userId = req.user ? req.user.id : null;
    const ip = getClientIp(req);
    const serializedDetails = redactAuditDetails(details);
    require('./services/critical-write-response').trackCriticalWrite(req, enqueueAuditLog({
        userId,
        action: normalizeAuditAction(action),
        details: serializedDetails,
        ipAddress: ip,
        timestamp: getBeijingTimestamp()
    }));
};

// 移除冗余的分页格式化函数，已由 http.js 提供
const isPublicRegistrationEnabled = () => getPublicRegistrationSetting();
const app = express();
app.locals.appVersion = appVersion;
app.use(stealthAccessGuard); // 客户端独占隐身模式门禁：拦截未授权连接并静默掐断 TCP Socket
app.use((req, res, next) => {
    res.locals.cspNonce = crypto.randomBytes(16).toString('base64');
    next();
});
app.use(httpLogger); // 注入请求日志和请求 ID
app.use((req, _res, next) => runWithRequestContext({ requestId: req.id }, next));
app.use(metricsMiddleware);
app.use(inFlightRequestMiddleware); // 统计在途请求，供 /api/health/details 定位「请求只进不出」
app.use(apiRequestWatchdog);        // 接口悬挂兜底：超时返回 503 并留下现场，避免前端等满 30 秒
const rateLimit = require('express-rate-limit');
const { createRateLimitStore } = require('./services/rate-limit-store');

const limiterStore = name => createRateLimitStore(`http:${name}`);

migrateModelSecrets();

const loginLimiter = rateLimit({
    store: limiterStore('login'),
    windowMs: 15 * 60 * 1000,
    max: Math.max(10, Number.parseInt(process.env.PIVOT_LOGIN_RATE_LIMIT_MAX || '10', 10) || 10),
    keyGenerator: (req) => getClientIp(req), // 统一使用 getClientIp
    message: { error: '登录请求过于频繁，请15分钟后再试' }
});

const loginAccountLimiter = rateLimit({
    store: limiterStore('login-account'),
    windowMs: 15 * 60 * 1000,
    max: Math.max(5, Number.parseInt(process.env.PIVOT_LOGIN_ACCOUNT_RATE_LIMIT_MAX || '10', 10) || 10),
    // IP 限制挡单源爆破，账号维度限制挡分布式撞库；只记录失败登录，正常用户不会被消耗额度。
    keyGenerator: req => `account:${String(req.body?.username || '').trim().toLowerCase().slice(0, 128) || 'anonymous'}`,
    skipSuccessfulRequests: true,
    message: { error: '该账号登录失败次数过多，请15分钟后再试' }
});

const registerLimiter = rateLimit({
    store: limiterStore('register'),
    windowMs: 15 * 60 * 1000,
    max: 5,
    keyGenerator: (req) => getClientIp(req),
    message: { error: '注册请求过于频繁，请15分钟后再试' }
});

const healthLimiter = rateLimit({
    store: limiterStore('health'),
    windowMs: 60 * 1000,
    max: 60,
    keyGenerator: (req) => getClientIp(req),
    message: { error: '健康检查请求过于频繁，请稍后再试' }
});

// 存活探针使用进程内限流，避免频繁写入 PostgreSQL；详情接口仍使用共享限流。
const healthProbeLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    keyGenerator: req => getClientIp(req),
    message: { error: '健康检查请求过于频繁，请稍后再试' }
});

// 开启 Helmet 安全防护 (精细化安全配置)
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            ...helmet.contentSecurityPolicy.getDefaultDirectives(),
            "script-src": ["'self'", (req, res) => `'nonce-${res.locals.cspNonce}'`, "blob:"],
            "script-src-elem": ["'self'", (req, res) => `'nonce-${res.locals.cspNonce}'`, "blob:"],
            "script-src-attr": ["'none'"],
            "img-src": ["'self'", "data:", "blob:", ...getWorkflowEmbedAllowedOrigins()],
            "media-src": ["'self'", ...getWorkflowEmbedAllowedOrigins()],
            "frame-src": ["'self'", "blob:", ...getWorkflowEmbedAllowedOrigins()],
            "style-src": ["'self'", "'unsafe-inline'"],
            "connect-src": ["'self'"],
            "upgrade-insecure-requests": null
        }
    },
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: false,
    originAgentCluster: false,
    hsts: false
}));

const chatLimiter = rateLimit({
    store: limiterStore('chat'),
    windowMs: 60 * 1000,
    max: 30,
    keyGenerator: (req) => {
        // 优先使用用户 ID 进行限流，防止多设备/代理下的误伤，同时也防止单一用户刷接口
        return req.user ? `user_${req.user.id}` : getClientIp(req);
    },
    message: { error: '您的提问速度过快，请稍作休息' }
});

const automationLimiter = rateLimit({
    store: limiterStore('automation'),
    windowMs: 60 * 1000,
    max: 30,
    keyGenerator: (req) => req.user ? `user_${req.user.id}` : getClientIp(req),
    message: { error: '自动化操作过于频繁，请稍后再试' }
});

const deviceChallengeLimiter = rateLimit({
    store: limiterStore('device_challenge'),
    windowMs: 60 * 1000,
    max: 180,
    keyGenerator: (req) => {
        if (req.body?.deviceId) return `device_${req.body.deviceId}`;
        return req.user ? `user_${req.user.id}` : getClientIp(req);
    },
    message: { error: '设备挑战过于频繁，请稍后再试' }
});

const probeLimiter = rateLimit({
    store: limiterStore('probe'),
    windowMs: 60 * 1000,
    max: 20,
    keyGenerator: (req) => {
        if (req.isApiKey && req.apiKeyId) return `api_key_${req.apiKeyId}`;
        return req.user ? `user_${req.user.id}` : getClientIp(req);
    },
    message: { error: '接口探测请求过于频繁，请稍后再试' }
});

const embeddingLimiter = rateLimit({
    store: limiterStore('embedding'),
    windowMs: 60 * 1000,
    max: 60,
    keyGenerator: (req) => {
        if (req.isApiKey && req.apiKeyId) return `api_key_${req.apiKeyId}`;
        return req.user ? `user_${req.user.id}` : getClientIp(req);
    },
    message: { error: '向量模型调用过于频繁，请稍后再试' }
});

// 入站触发按来源 IP 限流：未登录场景下只能依据来源地址识别调用方
const triggerLimiter = rateLimit({
    store: limiterStore('trigger'),
    windowMs: 60 * 1000,
    max: 60,
    keyGenerator: (req) => getClientIp(req),
    message: { error: '触发请求过于频繁，请稍后再试' }
});

app.locals.loginLimiter = loginLimiter;
app.locals.loginAccountLimiter = loginAccountLimiter;
app.locals.registerLimiter = registerLimiter;
app.locals.chatLimiter = chatLimiter;
app.locals.probeLimiter = probeLimiter;
app.locals.embeddingLimiter = embeddingLimiter;
app.locals.automationLimiter = automationLimiter;
app.locals.deviceChallengeLimiter = deviceChallengeLimiter;
app.locals.triggerLimiter = triggerLimiter;

const corsOrigins = (process.env.CORS_ORIGIN || '').split(',').map(v => v.trim()).filter(Boolean);
if (corsOrigins.length > 0) {
    app.use(cors({ origin: corsOrigins, credentials: true }));
}
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

if (appConfig.compressionEnabled) {
    try {
        const compression = require('compression');
        app.use(compression({
            filter: (req, res) => {
                // 显式跳过对话接口和流式内容，防止压缩导致缓冲（Buffering）
                if (req.originalUrl && req.originalUrl.includes('/api/chat')) return false;
                const contentType = res.getHeader('Content-Type');
                if (contentType && contentType.includes('text/event-stream')) return false;
                return compression.filter(req, res);
            }
        }));
    } catch (e) {
        logger.warn('性能提醒: compression 依赖未安装，已跳过响应压缩');
    }
}

app.use('/api', csrfMiddleware);
app.use('/v1', csrfMiddleware);
app.use(require('./services/critical-write-response').criticalWriteResponse);

app.get('/api/health', healthProbeLimiter, asyncHandler(async (req, res) => {
    const health = await getSystemHealthSnapshot({ public: true });
    const database = health.checks.find(check => check.name === 'database') || { status: 'error', message: '数据库健康探针未返回结果' };
    health.checks = health.checks.map(check => check.name === 'database' ? { name: 'database', ...database } : check);
    health.status = health.checks.some(check => check.status === 'error')
        ? 'error'
        : health.checks.some(check => check.status === 'degraded') ? 'degraded' : 'ok';
    return res.status(health.status === 'error' ? 503 : 200).json({
        service: 'pivot-ai',
        timestamp: getBeijingTimestamp(),
        ...health
    });
}));

app.get('/api/health/details', healthLimiter, authMiddleware, asyncHandler(async (req, res) => {
    if (!isAdmin(req.user)) return res.status(403).json({ error: '权限不足' });
    const health = await getSystemHealthSnapshot();
    // runtime 探针是排查「全站一起卡住」的关键现场：事件循环延迟、连接池水位、
    // 在途请求与堆占用，四项同时给出才能区分「PG 慢」「线程池饿死」「GC 抖动」。
    const runtime = getRuntimeDiagnostics();
    const checks = [...health.checks, { name: 'runtime', ...runtime }];
    const status = checks.some(item => item.status === 'error')
        ? 'error'
        : (checks.some(item => item.status === 'degraded') ? 'degraded' : 'ok');
    return res.status(status === 'error' ? 503 : 200).json({
        service: 'pivot-ai',
        timestamp: getBeijingTimestamp(),
        ...health,
        status,
        checks
    });
}));

app.get('/api/metrics', metricsAuthMiddleware, asyncHandler(async (req, res) => {
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(await renderPrometheusMetrics());
}));

// --- 模型接口 ---
app.use('/api', createModelsRouter({ authMiddleware, logAction, normalizePage, normalizeLimit, probeLimiter }));

// 禁止缓存的响应头
const noCacheHeaders = (res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
};
const revalidateStaticHeaders = (res) => {
    res.setHeader('Cache-Control', 'no-cache, max-age=0, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
};

// 需要禁止缓存的路径前缀（业务代码，频繁更新）
const noCachePrefixes = ['/chat/', '/common/styles/'];
const noCacheExact = new Set(['/manifest.json', '/sw.js', '/version.json', '/pwa-manager.js']);
const VENDOR_ROOT = path.join(__dirname, '../client/common/vendor');
const SW_TEMPLATE_PATH = path.join(__dirname, '../client/sw.js');

function walkFiles(root, files = []) {
    if (!fs.existsSync(root)) return files;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const target = path.join(root, entry.name);
        if (entry.isDirectory()) walkFiles(target, files);
        else if (entry.isFile()) files.push(target);
    }
    return files;
}

let cachedVendorRevision = null;
let cachedRenderedServiceWorker = null;

function getVendorRevision() {
    if (cachedVendorRevision) return cachedVendorRevision;
    const digest = crypto.createHash('sha256');
    for (const file of walkFiles(VENDOR_ROOT).sort()) {
        digest.update(path.relative(VENDOR_ROOT, file));
        digest.update(fs.readFileSync(file));
    }
    cachedVendorRevision = `vendor-${digest.digest('hex').slice(0, 16)}`;
    return cachedVendorRevision;
}

function renderServiceWorker() {
    if (process.env.NODE_ENV === 'production' && cachedRenderedServiceWorker) {
        return cachedRenderedServiceWorker;
    }
    const revision = getVendorRevision();
    const source = fs.readFileSync(SW_TEMPLATE_PATH, 'utf8');
    const rendered = { revision, source: source.replace('__PIVOT_VENDOR_REVISION__', revision) };
    if (process.env.NODE_ENV === 'production') {
        cachedRenderedServiceWorker = rendered;
    }
    return rendered;
}
const renderPwaResetHtml = (nonce = '') => `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Pivot PWA 缓存清理</title>
    <style nonce="${nonce}">
        body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f8fafc; color: #1e293b; }
        main { width: min(520px, calc(100vw - 32px)); padding: 28px; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; box-shadow: 0 18px 45px rgba(15, 23, 42, 0.12); }
        h1 { margin: 0 0 12px; font-size: 22px; }
        p { margin: 8px 0; color: #64748b; line-height: 1.6; }
        button, a { display: inline-flex; align-items: center; justify-content: center; height: 36px; padding: 0 14px; border-radius: 8px; border: 1px solid #dbe3ef; background: #fff; color: #334155; text-decoration: none; cursor: pointer; font-size: 14px; }
        button.primary { border-color: #10a37f; background: #10a37f; color: #fff; }
        .actions { display: flex; gap: 10px; margin-top: 18px; }
        #status { margin-top: 14px; font-size: 13px; color: #0f766e; }
    </style>
</head>
<body>
    <main>
        <h1>Pivot PWA 缓存清理</h1>
        <p>该页面会注销当前站点的 Service Worker，并删除 Pivot 相关缓存。</p>
        <p>清理完成后请返回系统页面。</p>
        <div class="actions">
            <button id="reset-btn" class="primary">立即清理</button>
            <a href="/chat">返回系统</a>
        </div>
        <div id="status">等待操作</div>
    </main>
    <script nonce="${nonce}">
        async function clearPivotPwa() {
            var status = document.getElementById('status');
            try {
                status.textContent = '正在注销 Service Worker...';
                if ('serviceWorker' in navigator) {
                    var regs = await navigator.serviceWorker.getRegistrations();
                    await Promise.all(regs.map(function (reg) { return reg.unregister(); }));
                }
                status.textContent = '正在删除 CacheStorage...';
                if (window.caches) {
                    var keys = await caches.keys();
                    await Promise.all(keys.filter(function (key) { return key.startsWith('pivot-'); }).map(function (key) { return caches.delete(key); }));
                }
                localStorage.removeItem('pivot-current-build');
                status.textContent = '清理完成，正在返回系统...';
                setTimeout(function () { location.href = '/chat'; }, 800);
            } catch (err) {
                status.textContent = '清理失败：' + (err && err.message ? err.message : err);
            }
        }
        document.getElementById('reset-btn').addEventListener('click', clearPivotPwa);
        window.addEventListener('load', clearPivotPwa);
    </script>
</body>
</html>`;

// 第三方库 vendor 目录长期缓存（内容几乎不变）
require('./routes/document-preview-assets').registerDocumentPreviewAssets(app);
require('./routes/mermaid-preview-assets').registerMermaidPreviewAssets(app);
require('./routes/sandbox-preview-assets').registerSandboxPreviewAssets(app);
app.use('/common/vendor', express.static(path.join(__dirname, '../client/common/vendor'), {
    maxAge: appConfig.vendorMaxAge,
    immutable: true
}));

// 客户端下载目录（如果文件存在则提供下载）
app.use('/downloads', express.static(path.join(__dirname, '../downloads'), {
    maxAge: 0,
    setHeaders: (res) => {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
}));

const sendChatPage = (req, res) => {
    noCacheHeaders(res);
    const template = process.env.NODE_ENV === 'production' ? chatHtmlTemplate : loadChatHtmlTemplate();
    res.type('html').send(applyAppVersionTemplate(template, appVersion));
};

app.get('/chat', sendChatPage);
require('./routes/artifact-share-page').registerArtifactSharePage(app, appVersion);
app.get('/chat/', (req, res) => {
    noCacheHeaders(res);
    res.redirect(302, '/chat');
});
app.get('/chat/chat.html', (req, res) => {
    noCacheHeaders(res);
    res.redirect(302, '/chat');
});

// 遗留页面依赖缺失的构建资源且包含不安全渲染；现统一进入工作台模板界面。
app.get(['/agent/templates.html', '/agent/template-detail.html'], (req, res) => {
    noCacheHeaders(res);
    res.redirect(302, '/chat');
});

// 大型工作区按需返回：名称由 chat-template 白名单约束，内容仍是项目内的
// 静态模板片段。首屏不再为每个用户下发自动化/工作流的完整 DOM。
app.get('/chat/workspaces/:name', (req, res) => {
    try {
        noCacheHeaders(res);
        const name = req.params.name;
        let template = process.env.NODE_ENV === 'production' ? chatWorkspaceTemplates.get(name) : null;
        if (!template) {
            template = loadChatWorkspaceTemplate(name);
            if (process.env.NODE_ENV === 'production') chatWorkspaceTemplates.set(name, template);
        }
        res.type('html').send(applyAppVersionTemplate(template, appVersion));
    } catch (error) {
        if (error?.code === 'CHAT_WORKSPACE_TEMPLATE_NOT_FOUND') {
            return res.status(404).type('text/plain').send('未找到工作区模板。');
        }
        throw error;
    }
});

// sw.js 必须禁止缓存，否则浏览器无法检测到新版本
app.get('/sw.js', (req, res) => {
    noCacheHeaders(res);
    res.type('application/javascript');
    res.send(renderServiceWorker().source);
});

// manifest.json 禁止缓存
app.get('/manifest.json', (req, res) => {
    noCacheHeaders(res);
    res.sendFile(path.join(__dirname, '../client/manifest.json'));
});

app.get('/version.json', (req, res) => {
    noCacheHeaders(res);
    const revision = getVendorRevision();
    res.json({
        version: appVersion,
        build: `${appVersion}-${revision}`,
        vendorRevision: revision,
        swPolicy: 'vendor-only',
        generatedAt: getBeijingTimestamp()
    });
});

app.get('/pwa-reset', (req, res) => {
    noCacheHeaders(res);
    res.type('html').send(renderPwaResetHtml(res.locals.cspNonce));
});

app.get(['/manual', '/manual/'], async (req, res) => {
    noCacheHeaders(res);
    try {
        const markdown = await fs.promises.readFile(MANUAL_PATH, 'utf8');
        res.type('html').send(renderManualHtml(markdown, {
            nonce: res.locals.cspNonce,
            embedded: req.query.embed === '1'
        }));
    } catch (err) {
        logger.error({ err, manualPath: MANUAL_PATH }, '使用帮助读取失败');
        res.status(500).type('text/plain; charset=utf-8').send('使用帮助暂时无法打开，请联系管理员检查部署文件。');
    }
});

// 静态文件服务：通过 setHeaders 动态控制缓存策略
// 注意：express.static 会在发送文件时覆盖已设置的 Cache-Control 头，
// 因此必须在 setHeaders 回调中设置，而不是在前置中间件中设置
const clientStaticMiddleware = express.static(path.join(__dirname, '../client'), {
    maxAge: appConfig.staticMaxAge,
    setHeaders: (res, filePath) => {
        const urlPath = '/' + path.relative(path.join(__dirname, '../client'), filePath).replace(/\\/g, '/');
        // 入口 HTML 必须始终新鲜；版本化或可条件校验的 JS/CSS 允许 304，
        // 避免每次刷新重复传输并重新压缩完整资源。
        if (noCacheExact.has(urlPath)) {
            noCacheHeaders(res);
        } else if (noCachePrefixes.some(p => urlPath.startsWith(p)) || /\/common\/styles\//.test(urlPath)) {
            revalidateStaticHeaders(res);
        }
    }
});
// 接口请求必须跳过静态文件探测。express.static 挂在 '/' 上会对每个 GET 请求做
// fs.stat（send/index.js:716，无扩展名时还会尝试多个候选路径），而这些 fs 调用与
// DNS 解析共用同一个 libuv 线程池（默认 4 线程）。文档解析、目录扫描或出站 DNS
// 一旦把线程池占满，连 GET /api/settings 这种纯内存接口都会一起悬停——表现为
// 「所有页面都打不开」。按前缀短路后，接口链路不再依赖文件系统。
app.use((req, res, next) => {
    if (isApiRequestPath(req.path)) return next();
    return clientStaticMiddleware(req, res, next);
});
const upload = createUploadMiddleware();
const skillUpload = createSafeUpload({
    root: path.join(process.env.DATA_DIR || path.join(__dirname, '../data'), 'skill-package-uploads'),
    extensions: new Set(['.zip']),
    fileSize: () => Math.min(Number(process.env.AGENT_SKILL_PACKAGE_MAX_BYTES) || 100 * 1024 * 1024, 100 * 1024 * 1024),
    maxFields: 4,
    errorMessage: '仅支持 .skill.zip 技能包'
});
const secureUpload = {
    single: (field) => [upload.single(field), uploadSecurityMiddleware],
    array: (field, maxCount) => [upload.array(field, maxCount), uploadSecurityMiddleware]
};
const uploadLimiter = rateLimit({
    store: limiterStore('upload'),
    windowMs: 60 * 1000,
    max: 12,
    keyGenerator: (req) => req.user ? `user_${req.user.id}` : getClientIp(req),
    message: { error: '上传请求过于频繁，请稍后再试' }
});
app.use(createAttachmentsRouter({
    authMiddleware,
    uploadLimiter,
    upload: secureUpload,
    normalizePage,
    normalizeLimit,
    logAction
}));

// 根路径跳转至对话页面
app.get('/', (req, res) => {
    noCacheHeaders(res);
    res.redirect(302, '/chat');
});

app.use('/api', createAuthRouter({
    authMiddleware,
    loginLimiter: app.locals.loginLimiter,
    loginAccountLimiter: app.locals.loginAccountLimiter,
    registerLimiter: app.locals.registerLimiter,
    isPublicRegistrationEnabled,
    logAction,
    publicUrl: appConfig.publicUrl
}));

// --- 管理员权限中间件 ---
const adminMiddleware = (req, res, next) => {
    if (!isAdmin(req.user)) {
        logAction(req, '权限拒绝', `访问管理员接口: ${req.method} ${req.originalUrl}`);
        return res.status(403).json({ error: '权限不足' });
    }
    next();
};

app.use('/api/stats', createAdminStatsRouter({
    authMiddleware,
    adminMiddleware,
    logAction,
    escapeCsvCell,
    getCachedDirSize,
    publicUrl: appConfig.publicUrl
}));

app.use('/api', createAdminUsersRouter({
    authMiddleware,
    adminMiddleware,
    upload: secureUpload,
    logAction
}));

app.use('/api', createSettingsRouter({
    authMiddleware,
    adminMiddleware,
    logAction
}));

app.use('/api', createAnnouncementsRouter({
    authMiddleware,
    adminMiddleware,
    normalizePage,
    normalizeLimit,
    logAction
}));

app.use('/api', createMcpRouter({
    authMiddleware,
    adminMiddleware,
    logAction
}));

app.use('/api/rag', ragRouter);

app.use('/api', createKnowledgeRouter({
    authMiddleware,
    logAction
}));

app.use('/api', createToolLibraryRouter({
    authMiddleware,
    logAction
}));

// --- 对话接口 ---
app.use('/api', createSessionsRouter({
    authMiddleware,
    normalizePage,
    normalizeLimit,
    logAction
}));

app.use('/api', createPromptsRouter({
    authMiddleware,
    logAction
}));

app.use('/api', createMemoriesRouter({
    authMiddleware,
    logAction
}));

app.use('/api', createAgentsRouter({
    authMiddleware,
    logAction,
    automationLimiter: app.locals.automationLimiter,
    deviceChallengeLimiter: app.locals.deviceChallengeLimiter,
    uploadLimiter,
    skillUpload: {
        single(field) { return [skillUpload.single(field), uploadSecurityMiddleware]; }
    }
}));

// 工作流模板路由
app.use('/api', createWorkflowTemplatesRouter({
    authMiddleware,
    logAction
}));

// 评测系统路由
const evaluationRouter = require('./routes/api/evaluation');
app.use('/api/evaluation', createExperimentalApiGuard(authMiddleware), evaluationRouter);

// 流式交互路由
const streamingRouter = require('./routes/api/streaming');
app.use('/api/streaming', createExperimentalApiGuard(authMiddleware), streamingRouter);

// 工具推荐路由
const toolRecommendationRouter = require('./routes/api/tool-recommendation');
app.use('/api/tools', createExperimentalApiGuard(authMiddleware, { block: [
    { method: 'POST', path: '/recommend' },
    { method: 'POST', path: '/feedback' },
    { method: 'GET', path: '/stats' },
    { method: 'GET', path: '/trending' },
    { method: 'GET', path: '/recommendation-effectiveness' },
    { method: 'POST', path: '/reinitialize' }
] }), toolRecommendationRouter);

// 自主规划路由
const planningRouter = require('./routes/api/planning');
app.use('/api/planning', createExperimentalApiGuard(authMiddleware), planningRouter);

// Artifacts 交互空间路由
const artifactsRouter = require('./routes/api/artifacts');
app.use('/api/artifacts', artifactsRouter);

// 编排语言路由
const orchestrationRouter = require('./routes/api/orchestration');
app.use('/api/orchestration', createExperimentalApiGuard(authMiddleware, { allow: [
    { method: 'POST', path: '/parse' },
    { method: 'POST', path: '/validate' },
    { method: 'GET', path: '/example' }
] }), orchestrationRouter);

// 入站触发挂在 /hooks 下：令牌即凭证，不参与浏览器会话鉴权和 CSRF 校验
app.use('/hooks', createTriggersRouter({
    triggerLimiter: app.locals.triggerLimiter,
    logAction
}));

app.use('/api', createEventsRouter({
    authMiddleware
}));

// App Server JSON-RPC 控制面：复用现有 Agent Runtime、事件回放和控制信箱。
app.use('/api', createAppServerRouter({
    authMiddleware,
    protocol: createAppServerProtocol({
        services: { residency: createAgentResidencyStore() }
    })
}));

app.use('/api', createChatRouter({
    authMiddleware,
    chatLimiter: app.locals.chatLimiter,
    logAction,
    retrieveContext,
    isRagEnabled: () => true,
    publicUrl: appConfig.publicUrl,
    agentExecutionEnabled: () => getChatAgentRuntimeConfig().agentExecutionEnabled,
    autoExecutionEnabled: () => getChatAgentRuntimeConfig().autoExecutionEnabled
}));

app.use('/v1', createOpenAIRouter({
    authMiddleware,
    logAction,
    embeddingLimiter: app.locals.embeddingLimiter
}));

// --- 应用中心接口（公文写作 AI 等） ---
app.use('/api', createAppsRouter({
    authMiddleware,
    logAction,
    uploadLimiter,
    upload: secureUpload
}));

// --- API 404 处理器 (确保 API 请求永远返回 JSON) ---
app.use(['/api', '/v1'], (req, res) => {
    res.status(404).json({ error: `接口不存在: ${req.method} ${req.originalUrl}` });
});

// --- 全局错误处理中间件 ---
app.use((err, req, res, _next) => {
    const status = err.status || err.statusCode || 500;
    const isClientError = status >= 400 && status < 500;

    // 记录到日志系统
    const logMethod = status >= 500 ? 'error' : 'warn';
    (req.log || logger)[logMethod]({
        status,
        message: err.message,
        url: scrubUrl(req.originalUrl || req.url),
        method: req.method,
        user: req.user ? req.user.username : 'anonymous',
        stack: status >= 500 ? err.stack : undefined
    }, isClientError ? '客户端错误 (Client Error)' : '系统错误 (System Error)');

    // 如果是服务器内部错误 (500+)，记录到数据库审计日志
    if (status >= 500 && !res.headersSent && err?.code !== 'ERR_HTTP_HEADERS_SENT') {
        try {
            logAction(req, '系统错误', JSON.stringify({
                errorId: req.id || req.headers?.['x-request-id'] || '',
                code: err.code || `HTTP_${status}`,
                message: err.message,
                url: scrubUrl(req.originalUrl || req.url),
                method: req.method
            }));
        } catch (logErr) {
            logger.error({ err: logErr }, '日志入库失败');
        }
    }

    // 错误响应：4xx 客户端错误的提示对用户有意义，原样返回；
    // 5xx 服务端错误默认返回通用消息，避免泄漏 SQL 错误、内部路径或堆栈，
    // 不依赖 NODE_ENV（运维若漏设环境变量也不会泄漏）。503 保留原始提示以传递可重试信息。
    // 个别需要透出的 5xx 可在抛出时显式标记 err.expose = true。
    // 响应头已发出时（SSE / 流式 / 已被超时兜底回过 503）不能再写状态行，
    // 否则会抛 ERR_HTTP_HEADERS_SENT 并把连接留在半开状态。
    if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
    }
    const exposeMessage = isClientError || status === 503 || err.expose === true;
    res.status(status).json({
        error: exposeMessage ? err.message : '服务器内部错误，请联系管理员',
        ...(err.securityConfirmationPending === true ? { code: 'ANALYSIS_SECURITY_COMMITTED_PENDING', applied: true, securityConfirmationPending: true } : {}),
        ...(isClientError && err.code ? { code: err.code } : {})
    });
});

module.exports = { app, appConfig, appVersion, logger, flushAllWrites };

