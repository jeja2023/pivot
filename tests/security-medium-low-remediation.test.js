'use strict';

require('dotenv').config();
process.env.JWT_SECRET = process.env.JWT_SECRET || 'a-secure-test-jwt-secret-with-at-least-32-chars-long-1234567890';
process.env.DATA_ENCRYPTION_KEY = process.env.DATA_ENCRYPTION_KEY || 'a-secure-test-data-encryption-key-with-at-least-32-chars-0123456789';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { once } = require('node:events');
const jwt = require('jsonwebtoken');
const { WebSocket } = require('ws');

const { queryOne, execute } = require('../server/db/client');
const { createMcpRouter } = require('../server/routes/mcp');
const { createAuthRouter } = require('../server/routes/auth');
const { createSettingsRouter } = require('../server/routes/settings');
const { createModelsRouter } = require('../server/routes/models');
const { ragRouter } = require('../server/routes/rag');
const { registerPresentationNativeRoutes } = require('../server/routes/apps/presentation-native');
const { registerPresentationRemoteRoutes } = require('../server/routes/apps/presentation-remote');
const { refreshAppSettingsCache, setAppSettingAsync, deleteAppSettingAsync } = require('../server/services/app-settings');
const { createVoiceStreaming } = require('../server/services/speech-recognition/streaming');
const { createMindmapRealtime } = require('../server/services/mindmaps/realtime');
const { readTypedEnv } = require('../server/config/env-registry');
const { buildSandboxRunnerCsp } = require('../server/services/sandbox-preview-assets');
const { runExpressHandlers } = require('./security-helpers');
const { loadDesktopSecrets, readDesktopSecrets } = require('../desktop/secret-store');
const { createIpcSenderGuard } = require('../desktop/ipc-sender-guard');
const {
    CSRF_COOKIE_NAME,
    csrfMiddleware,
    generateRefreshToken,
    hashRefreshToken,
    refreshTokens,
    resolveAuthenticatedUserAsync,
    rotateRefreshToken
} = require('../server/auth');
const security = require('../server/security');
const { getBeijingTimestamp } = require('../server/time');

function createMockRes() {
    return {
        statusCode: 200,
        headers: {},
        body: null,
        setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; return this; },
        getHeader(name) { return this.headers[String(name).toLowerCase()]; },
        set(nameOrMap, value) {
            if (typeof nameOrMap === 'object' && nameOrMap) {
                for (const [k, v] of Object.entries(nameOrMap)) this.setHeader(k, v);
            } else {
                this.setHeader(nameOrMap, value);
            }
            return this;
        },
        status(code) { this.statusCode = code; return this; },
        type(contentType) { this.setHeader('content-type', contentType); return this; },
        json(data) { this.body = data; return this; },
        send(data) { this.body = data; return this; }
    };
}

async function createTempUser(prefix, role = 'user') {
    const suffix = `${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const row = await queryOne(
        "INSERT INTO users (username, password_hash, nickname, unit, role, status, created_at) VALUES (?, ?, ?, 'QA', ?, 'active', NOW()) RETURNING id, username, role, unit",
        [`${prefix}_${suffix}`, '$2a$12$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234', `${prefix}_${suffix}`, role]
    );
    return { id: Number(row.id), username: row.username, role: row.role, unit: row.unit };
}

async function getSuperAdmin() {
    const row = await queryOne("SELECT id, username, role, unit FROM users WHERE username = 'admin' AND deleted_at IS NULL");
    assert.ok(row, '应存在系统管理员 admin');
    return { id: Number(row.id), username: row.username, role: row.role, unit: row.unit || 'QA' };
}

test('M1: 全局 MCP 服务的 /refresh 与 /diagnose 拒绝普通用户与普通管理员，仅放行系统管理员', async () => {
    const superAdmin = await getSuperAdmin();
    const manager = await createTempUser('m1_mgr', 'admin');
    const regular = await createTempUser('m1_usr', 'user');
    const serverRow = await queryOne(
        "INSERT INTO mcp_servers (user_id, name, base_url, description, config, status, created_at, updated_at) VALUES (NULL, 'M1 Global MCP', 'https://example.invalid/mcp', '', '{}', 'active', ?, ?) RETURNING id",
        [getBeijingTimestamp(), getBeijingTimestamp()]
    );
    const serverId = Number(serverRow.id);
    const router = createMcpRouter({
        authMiddleware: (_req, _res, next) => next(),
        adminMiddleware: (_req, _res, next) => next(),
        logAction: () => {}
    });
    const refreshRoute = router.stack.find(layer => layer.route?.path === '/mcp/servers/:id/refresh' && layer.route?.methods?.post);
    const diagnoseRoute = router.stack.find(layer => layer.route?.path === '/mcp/servers/:id/diagnose' && layer.route?.methods?.post);
    try {
        for (const actor of [regular, manager]) {
            const refreshRes = createMockRes();
            await runExpressHandlers(refreshRoute.route.stack.map(l => l.handle), { params: { id: String(serverId) }, user: actor, body: {} }, refreshRes);
            assert.equal(refreshRes.statusCode, 403, `${actor.username} 刷新全局 MCP 必须被 403 拒绝`);

            const diagnoseRes = createMockRes();
            await runExpressHandlers(diagnoseRoute.route.stack.map(l => l.handle), { params: { id: String(serverId) }, user: actor, body: {} }, diagnoseRes);
            assert.equal(diagnoseRes.statusCode, 403, `${actor.username} 诊断全局 MCP 必须被 403 拒绝`);
        }

        // 未配置 healthCheckUrl 时系统管理员诊断全局外部 MCP 应返回 200 not_configured
        const adminDiagnoseRes = createMockRes();
        await runExpressHandlers(diagnoseRoute.route.stack.map(l => l.handle), { params: { id: String(serverId) }, user: superAdmin, body: {} }, adminDiagnoseRes);
        assert.equal(adminDiagnoseRes.statusCode, 200);
        assert.equal(adminDiagnoseRes.body?.status, 'not_configured');
    } finally {
        await execute('DELETE FROM mcp_servers WHERE id = ?', [serverId]);
        await execute('DELETE FROM users WHERE id = ANY(?::int[])', [[manager.id, regular.id]]);
    }
});

test('M2: 限流键修复与缺失限流补齐（复合登录键、防 deviceId 绕过、密码验证与远控路由）', () => {
    const appSource = fs.readFileSync(path.resolve(__dirname, '../server/app.js'), 'utf8');
    // 1. loginAccountLimiter 使用 IP + username 复合键
    assert.match(appSource, /return `account:\$\{ip\}:\$\{username\}`/);
    // 2. deviceChallengeLimiter 不再使用客户端可控 req.body.deviceId
    assert.doesNotMatch(appSource, /device_\$\{req\.body\.deviceId\}/);

    // 3. models/:id/key 与 settings/password 挂载了限流中间件（stack 长度 > 2：auth + limiter + handler）
    const modelsRouter = createModelsRouter({
        authMiddleware: (_req, _res, next) => next(),
        logAction: () => {},
        normalizePage: p => Number(p || 1),
        normalizeLimit: l => Number(l || 20)
    });
    const modelKeyRoute = modelsRouter.stack.find(l => l.route?.path === '/models/:id/key' && l.route?.methods?.post);
    assert.ok(modelKeyRoute && modelKeyRoute.route.stack.length >= 3, '/models/:id/key 必须挂载限流器');

    const settingsRouter = createSettingsRouter({
        authMiddleware: (_req, _res, next) => next(),
        adminMiddleware: (_req, _res, next) => next(),
        logAction: () => {}
    });
    const passwordRoute = settingsRouter.stack.find(l => l.route?.path === '/settings/password' && l.route?.methods?.post);
    assert.ok(passwordRoute && passwordRoute.route.stack.length >= 3, '/settings/password 必须挂载限流器');
    const ocrTestRoute = settingsRouter.stack.find(l => l.route?.path === '/settings/ocr-test' && l.route?.methods?.post);
    assert.ok(ocrTestRoute && ocrTestRoute.route.stack.length >= 3, '/settings/ocr-test 必须挂载限流器');

    // 4. 原生 PPT 远控路由挂载限流器；普通 PPT 远控资产响应包含 nosniff 且使用 getClientIp
    const nativeRoutes = new Map();
    registerPresentationNativeRoutes({
        get(p, ...h) { nativeRoutes.set(p, h); },
        post() {}, put() {}, delete() {}
    }, { authMiddleware: (_req, _res, next) => next(), asyncHandler: fn => fn, writeLog: () => {} });
    assert.ok((nativeRoutes.get('/apps/presentations/native/remote/:token/state') || []).length >= 2);
    assert.ok((nativeRoutes.get('/apps/presentations/native/remote/:token/slides/:slideIndex') || []).length >= 2);

    const remoteSource = fs.readFileSync(path.resolve(__dirname, '../server/routes/apps/presentation-remote.js'), 'utf8');
    assert.match(remoteSource, /keyGenerator:\s*req\s*=>\s*getClientIp\(req\)/);
    assert.match(remoteSource, /X-Content-Type-Options.*nosniff/);
    void registerPresentationRemoteRoutes;
});

test('M3: 非超管设置页内部服务 URL 全量脱敏、OCR 测试限超管、Rerank 跨源测试不复用已存密钥', async () => {
    const superAdmin = await getSuperAdmin();
    const manager = await createTempUser('m3_mgr', 'admin');
    const regular = await createTempUser('m3_usr', 'user');

    const keysToRestore = [
        'rag_embedding_api_url',
        'rag_rerank_api_url',
        'rag_rerank_api_key',
        'document_processing_ocr_service_url',
        'document_processing_ocr_vl_service_url'
    ];
    const originalSettings = new Map();
    for (const key of keysToRestore) {
        const row = await queryOne('SELECT value FROM app_settings WHERE key = ?', [key]);
        originalSettings.set(key, row ? row.value : null);
    }

    const axios = require('axios');
    const originalAxiosPost = axios.post;
    const receivedAuthHeaders = [];
    axios.post = async (_url, _data, options = {}) => {
        receivedAuthHeaders.push(options?.headers?.Authorization || '');
        return { status: 200, data: [{ index: 0, score: 0.9 }, { index: 1, score: 0.2 }] };
    };

    const settingsRouter = createSettingsRouter({
        authMiddleware: (_req, _res, next) => next(),
        adminMiddleware: (_req, _res, next) => next(),
        logAction: () => {}
    });
    const settingsGetRoute = settingsRouter.stack.find(l => l.route?.path === '/settings' && l.route?.methods?.get);
    const ocrTestRoute = settingsRouter.stack.find(l => l.route?.path === '/settings/ocr-test' && l.route?.methods?.post);
    const rerankTestRoute = ragRouter.stack.find(l => l.route?.path === '/settings/test-rerank' && l.route?.methods?.post);
    const routeHandler = r => r.route.stack.slice(-1).map(l => l.handle);

    try {
        await setAppSettingAsync('rag_embedding_api_url', 'http://10.10.10.1:8001/v1', { updatedBy: superAdmin.id });
        await setAppSettingAsync('rag_rerank_api_url', 'https://192.0.2.10:8002', { updatedBy: superAdmin.id });
        await setAppSettingAsync('rag_rerank_api_key', security.encryptSecret('super-secret-rerank-key', 'app_settings.rag_rerank_api_key'), { updatedBy: superAdmin.id });
        await setAppSettingAsync('document_processing_ocr_service_url', 'http://10.10.10.3:9100', { updatedBy: superAdmin.id });
        await setAppSettingAsync('document_processing_ocr_vl_service_url', 'http://10.10.10.4:9101', { updatedBy: superAdmin.id });
        await refreshAppSettingsCache();

        for (const actor of [regular, manager]) {
            const res = createMockRes();
            await runExpressHandlers(routeHandler(settingsGetRoute), { headers: {}, user: actor }, res);
            assert.equal(res.statusCode, 200);
            for (const urlKey of ['rag_embedding_api_url', 'rag_rerank_api_url', 'document_processing_ocr_service_url', 'document_processing_ocr_vl_service_url']) {
                assert.equal(res.body.settings[urlKey]?.value, '********', `${actor.username} 不应看到 ${urlKey} 明文`);
                assert.equal(res.body.settings[urlKey]?.redacted, true);
            }
            const ocrRes = createMockRes();
            await runExpressHandlers(routeHandler(ocrTestRoute), { headers: {}, body: { serviceUrl: '********' }, user: actor }, ocrRes);
            assert.equal(ocrRes.statusCode, 403, `${actor.username} 调用 ocr-test 必须返回 403`);
        }

        // 超管修改 Rerank apiUrl 到不同源且传入占位符 '********' 时，不得把已存 Rerank Key 发往新主机
        const rerankRes = createMockRes();
        await runExpressHandlers(routeHandler(rerankTestRoute), {
            headers: {},
            body: { apiUrl: 'https://192.0.2.99:8443', apiKey: '********', protocol: 'tei' },
            user: superAdmin
        }, rerankRes);
        assert.equal(rerankRes.statusCode, 200);
        assert.equal(receivedAuthHeaders.length, 1);
        assert.equal(receivedAuthHeaders[0], '', '跨源 Rerank 测试不得携带已保存的 Rerank API Key');
    } finally {
        axios.post = originalAxiosPost;
        for (const [key, val] of originalSettings) {
            if (val === null) await deleteAppSettingAsync(key);
            else await setAppSettingAsync(key, val);
        }
        await refreshAppSettingsCache();
        await execute('DELETE FROM users WHERE id = ANY(?::int[])', [[manager.id, regular.id]]);
    }
});

test('M4: WebSocket 升级前置隐身守卫，语音 WS 强制校验 Origin 并隔离未鉴权连接池', async () => {
    const oldStealthMode = process.env.PIVOT_STEALTH_MODE;
    const oldStealthSecret = process.env.PIVOT_STEALTH_SECRET;
    const env = {
        PIVOT_SERVER_VOICE_ENABLED: 'true',
        PIVOT_VOICE_PROVIDER: 'gateway',
        PIVOT_VOICE_ENDPOINT: 'http://127.0.0.1:65530/transcribe',
        PIVOT_VOICE_STREAM_ENDPOINT: 'ws://127.0.0.1:65530/stream',
        PIVOT_VOICE_API_KEY: 'test-key'
    };
    const voice = createVoiceStreaming({
        read: name => readTypedEnv(name, env),
        checkEndpoint: async () => ({ internal: true }),
        authenticate: async () => ({ id: 99 })
    });
    const mindmap = createMindmapRealtime({
        authenticate: async () => ({ id: 99 }),
        get: async () => ({ id: 'm1', collaboration: true })
    });
    const server = http.createServer();
    const stopVoice = voice.attach(server);
    const stopMindmap = mindmap.attach(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const opened = [];

    try {
        // 1. 隐身模式开启时，未带隐身签名的 WS 握手直接掐断底层 Socket（无 HTTP 状态码）
        process.env.PIVOT_STEALTH_MODE = 'true';
        process.env.PIVOT_STEALTH_SECRET = 'm4-stealth-test-secret-0123456789';
        for (const wsPath of ['/api/chat/voice-stream', '/api/apps/mindmaps-stream']) {
            await new Promise((resolve, reject) => {
                const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`, { origin: `http://127.0.0.1:${port}` });
                opened.push(ws);
                ws.once('unexpected-response', (_req, res) => {
                    reject(new Error(`隐身模式不应返回 HTTP ${res.statusCode}`));
                });
                ws.once('open', () => reject(new Error('隐身模式未授权连接不应建立')));
                ws.once('error', () => resolve());
            });
        }

        // 2. 隐身模式关闭时，语音 WS 拒绝跨源和缺失 Origin 的握手（403）
        process.env.PIVOT_STEALTH_MODE = 'false';
        for (const badOrigin of [undefined, 'https://evil.invalid']) {
            const ws = new WebSocket(`ws://127.0.0.1:${port}/api/chat/voice-stream`, badOrigin ? { origin: badOrigin } : undefined);
            opened.push(ws);
            ws.on('error', () => {});
            const [, res] = await once(ws, 'unexpected-response');
            assert.equal(res.statusCode, 403, `非法 Origin (${badOrigin || 'empty'}) 必须返回 403`);
            ws.terminate();
        }

        // 3. 单 IP 未鉴权待认证连接上限为 4 个，第 5 个被 503 拒绝（防止占满 64 鉴权槽位）
        const pendingSockets = [];
        for (let i = 0; i < 4; i += 1) {
            const ws = new WebSocket(`ws://127.0.0.1:${port}/api/chat/voice-stream`, { origin: `http://127.0.0.1:${port}` });
            pendingSockets.push(ws);
            opened.push(ws);
            await once(ws, 'open');
        }
        const fifth = new WebSocket(`ws://127.0.0.1:${port}/api/chat/voice-stream`, { origin: `http://127.0.0.1:${port}` });
        opened.push(fifth);
        fifth.on('error', () => {});
        const [, fifthRes] = await once(fifth, 'unexpected-response');
        assert.equal(fifthRes.statusCode, 503, '单 IP 未鉴权连接超过上限时应返回 503');
        fifth.terminate();
        for (const ws of pendingSockets) ws.terminate();
    } finally {
        for (const ws of opened) ws.terminate();
        stopVoice();
        stopMindmap();
        await new Promise(resolve => server.close(resolve));
        if (oldStealthMode === undefined) delete process.env.PIVOT_STEALTH_MODE; else process.env.PIVOT_STEALTH_MODE = oldStealthMode;
        if (oldStealthSecret === undefined) delete process.env.PIVOT_STEALTH_SECRET; else process.env.PIVOT_STEALTH_SECRET = oldStealthSecret;
    }
});

test('M5: 普通管理员（manager）不可越权删除系统管理员（super_admin）的 API Key', async () => {
    const superAdmin = await getSuperAdmin();
    const manager = await createTempUser('m5_mgr', 'admin');
    const keyRow = await queryOne(
        "INSERT INTO api_keys (user_id, name, key_hash, key_preview, status, created_at) VALUES (?, 'SuperAdminKey', ?, 'sk-m5****', 'active', NOW()) RETURNING id",
        [superAdmin.id, crypto.randomBytes(32).toString('hex')]
    );
    const keyId = Number(keyRow.id);
    const router = createAuthRouter({
        authMiddleware: (_req, _res, next) => next(),
        loginLimiter: (_req, _res, next) => next(),
        isPublicRegistrationEnabled: () => false,
        logAction: () => {},
        publicUrl: 'http://localhost'
    });
    const deleteRoute = router.stack.find(l => l.route?.path === '/auth/keys/:id' && l.route?.methods?.delete);
    try {
        const mgrRes = createMockRes();
        await runExpressHandlers(deleteRoute.route.stack.map(l => l.handle), { params: { id: String(keyId) }, user: manager }, mgrRes);
        assert.equal(mgrRes.statusCode, 404, 'manager 尝试删除超管 API Key 应被拒绝（返回 404）');
        const stillExists = await queryOne('SELECT id FROM api_keys WHERE id = ?', [keyId]);
        assert.ok(stillExists, '超管的 API Key 不得被 manager 删除');

        const adminRes = createMockRes();
        await runExpressHandlers(deleteRoute.route.stack.map(l => l.handle), { params: { id: String(keyId) }, user: superAdmin }, adminRes);
        assert.equal(adminRes.statusCode, 200);
    } finally {
        await execute('DELETE FROM api_keys WHERE id = ?', [keyId]);
        await execute('DELETE FROM users WHERE id = ?', [manager.id]);
    }
});

test('M6: safe-html RETURN_DOM_FRAGMENT/setSrcdoc 守卫、沙箱 CSP、分享离线 CSP、postMessage 来源校验与打印页 fail-closed', () => {
    // 1. safe-html：存在 DOMPurify 时走 RETURN_DOM_FRAGMENT，绝不把未消毒 raw 赋给 innerHTML；setSrcdoc 强制安全 sandbox
    const safeHtmlSource = fs.readFileSync(path.resolve(__dirname, '../client/chat/safe-html.js'), 'utf8');
    let rawAssignedToInnerHtml = false;
    const purifyCalls = [];
    const mockPurify = {
        sanitize(input, opts) {
            purifyCalls.push({ input, opts });
            return { childNodes: [{ nodeType: 1, tagName: 'P', textContent: 'safe' }] };
        }
    };
    const sandbox = {
        window: { Pivot: { legacy: {} }, DOMPurify: mockPurify },
        DOMPurify: mockPurify,
        document: {
            createElement() {
                const el = { tagName: 'DIV', childNodes: [], replaceChildren(...n) { this.childNodes = n; } };
                Object.defineProperty(el, 'innerHTML', {
                    get() { return ''; },
                    set() { rawAssignedToInnerHtml = true; }
                });
                return el;
            },
            scripts: []
        }
    };
    vm.runInNewContext(safeHtmlSource, sandbox);
    const safeHtml = sandbox.window.Pivot.legacy.PivotSafeHtml;
    const target = { tagName: 'DIV', childNodes: [], replaceChildren(...n) { this.childNodes = n; } };
    safeHtml.setHtml(target, '<img src=x onerror=alert(1)><p>safe</p>');
    assert.equal(rawAssignedToInnerHtml, false, '有 DOMPurify 时绝不能把未消毒 HTML 写入 innerHTML');
    assert.equal(purifyCalls[0].opts.RETURN_DOM_FRAGMENT, true);

    // setSrcdoc 缺失 sandbox 时强制补 ""；同时含 allow-scripts 和 allow-same-origin 时剥离 allow-same-origin
    const attrs1 = new Map();
    const iframeNoSandbox = {
        getAttribute: k => (attrs1.has(k) ? attrs1.get(k) : null),
        setAttribute: (k, v) => attrs1.set(k, v)
    };
    safeHtml.setSrcdoc(iframeNoSandbox, '<p>hi</p>');
    assert.equal(attrs1.get('sandbox'), '');

    const attrs2 = new Map([['sandbox', 'allow-scripts allow-same-origin allow-forms']]);
    const iframeEscape = {
        getAttribute: k => (attrs2.has(k) ? attrs2.get(k) : null),
        setAttribute: (k, v) => attrs2.set(k, v)
    };
    safeHtml.setSrcdoc(iframeEscape, '<script>1</script>');
    assert.equal(attrs2.get('sandbox'), 'allow-scripts allow-forms');

    // 2. sandbox-runner CSP 含 sandbox allow-scripts（不含 allow-same-origin）和 frame-ancestors 'self'
    const runnerCsp = buildSandboxRunnerCsp('127.0.0.1:3000');
    assert.match(runnerCsp, /frame-ancestors 'self'/);
    assert.match(runnerCsp, /sandbox allow-scripts/);
    assert.doesNotMatch(runnerCsp, /allow-same-origin/);

    // 3. postMessage 来源校验与公开分享离线 CSP 注入
    const artifactRendererSrc = fs.readFileSync(path.resolve(__dirname, '../client/chat/artifact-renderer.js'), 'utf8');
    const codePreviewSrc = fs.readFileSync(path.resolve(__dirname, '../client/chat/render-code-preview.js'), 'utf8');
    const mermaidRuntimeSrc = fs.readFileSync(path.resolve(__dirname, '../client/chat/mermaid-runtime.js'), 'utf8');
    const sessionsSrc = fs.readFileSync(path.resolve(__dirname, '../server/routes/sessions.js'), 'utf8');
    const appSrc = fs.readFileSync(path.resolve(__dirname, '../server/app.js'), 'utf8');
    assert.match(artifactRendererSrc, /event\.origin !== 'null'/);
    assert.match(artifactRendererSrc, /connect-src 'none'/);
    assert.match(codePreviewSrc, /if \(event\.origin !== 'null'\) return;/);
    assert.match(mermaidRuntimeSrc, /event\.origin !== 'null'/);
    assert.match(sessionsSrc, /window\.DOMPurify && typeof window\.DOMPurify\.sanitize === 'function'/);
    assert.doesNotMatch(appSrc, /"script-src":\s*\[[^\]]*"blob:"/);
    assert.doesNotMatch(appSrc, /"script-src-elem":\s*\[[^\]]*"blob:"/);
    assert.match(appSrc, /"worker-src":\s*\["'self'",\s*"blob:"\]/);
});

test('M6 回归: safe-html 向表格容器与 SVG 写入片段时保留完整结构并继续拦截 XSS', async t => {
    const { chromium } = require('playwright');
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(
        '<!doctype html><html><body><table id="t"><colgroup id="cg"></colgroup><thead id="th"></thead><tbody id="tb"></tbody><tfoot id="tf"></tfoot></table><table id="t2"></table><svg id="svg" viewBox="0 0 24 24"></svg></body></html>'
    );
    await page.addScriptTag({ path: path.resolve(__dirname, '../client/common/vendor/purify.min.js') });
    await page.addScriptTag({ path: path.resolve(__dirname, '../client/chat/safe-html.js') });
    /* global document, window, PivotSafeHtml */
    const result = await page.evaluate(() => {
        const tb = document.getElementById('tb');
        PivotSafeHtml.setHtml(
            tb,
            '<tr class="row"><td class="cell" colspan="2" style="width:120px" data-id="7"><button class="btn" onclick="window.__xss=1">编辑</button></td><td>正文<script>window.__xss=2</script></td></tr>'
        );
        PivotSafeHtml.appendHtml(tb, '<tr class="row-2"><td>追加行</td><td>2</td><td>3</td></tr>');
        const tr0 = tb.querySelector('tr.row');
        const td0 = tr0?.querySelector('td.cell');
        const btn = td0?.querySelector('button.btn');

        const th = document.getElementById('th');
        PivotSafeHtml.setHtml(th, '<tr><th>列一</th><th>列二</th></tr>');

        const tf = document.getElementById('tf');
        PivotSafeHtml.setHtml(tf, '<tr><td>合计</td><td>100</td></tr>');

        const cg = document.getElementById('cg');
        PivotSafeHtml.setHtml(cg, '<col style="width:80px"><col style="width:160px">');

        const t2 = document.getElementById('t2');
        PivotSafeHtml.setHtml(t2, '<thead><tr><th>表头</th></tr></thead><tbody><tr><td>数据</td></tr></tbody>');

        const trTarget = t2.querySelector('tbody tr');
        PivotSafeHtml.setHtml(trTarget, '<td class="replaced">新单元</td><td>另一列</td>');

        const svg = document.getElementById('svg');
        PivotSafeHtml.setHtml(svg, '<path d="M2 2 L20 20" onload="window.__xss=3"></path><circle cx="12" cy="12" r="4"></circle>');

        // 验证向 tbody 写入非表格错误提示（foster-parent 场景）仍能保留已消毒提示节点
        const errHost = document.createElement('tbody');
        PivotSafeHtml.setHtml(errHost, '<p class="muted" onclick="window.__xss=4">加载失败</p>');

        return {
            tbodyRowCount: tb.querySelectorAll('tr').length,
            firstRowTdCount: tr0 ? tr0.querySelectorAll('td').length : 0,
            colspan: td0?.getAttribute('colspan'),
            dataId: td0?.getAttribute('data-id'),
            styleAttr: td0?.getAttribute('style'),
            btnOnclick: btn?.getAttribute('onclick'),
            scriptCount: tb.querySelectorAll('script').length,
            theadThCount: th.querySelectorAll('th').length,
            tfootTdCount: tf.querySelectorAll('td').length,
            colCount: cg.querySelectorAll('col').length,
            t2Sections: `${t2.querySelectorAll('thead').length}/${t2.querySelectorAll('tbody').length}`,
            trReplacedCells: trTarget ? trTarget.querySelectorAll('td').length : 0,
            svgPathCount: svg.querySelectorAll('path').length,
            svgCircleCount: svg.querySelectorAll('circle').length,
            svgOnload: svg.querySelector('path')?.getAttribute('onload'),
            fosterFallbackText: errHost.textContent,
            fosterFallbackOnclick: errHost.querySelector('p')?.getAttribute('onclick'),
            xssTriggered: Boolean(window.__xss)
        };
    });

    assert.equal(result.tbodyRowCount, 2);
    assert.equal(result.firstRowTdCount, 2);
    assert.equal(result.colspan, '2');
    assert.equal(result.dataId, '7');
    assert.equal(result.styleAttr, 'width:120px');
    assert.equal(result.btnOnclick, null);
    assert.equal(result.scriptCount, 0);
    assert.equal(result.theadThCount, 2);
    assert.equal(result.tfootTdCount, 2);
    assert.equal(result.colCount, 2);
    assert.equal(result.t2Sections, '1/1');
    assert.equal(result.trReplacedCells, 2);
    assert.equal(result.svgPathCount, 1);
    assert.equal(result.svgCircleCount, 1);
    assert.equal(result.svgOnload, null);
    assert.equal(result.fosterFallbackText, '加载失败');
    assert.equal(result.fosterFallbackOnclick, null);
    assert.equal(result.xssTriggered, false);
});

test('M7: 桌面端密钥使用 safeStorage 加密存储与自动迁移，IPC 守卫严格校验主窗口主帧', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-desktop-sec-'));
    const mockSafeStorage = {
        isEncryptionAvailable: () => true,
        encryptString: text => Buffer.from(`ENC:${Buffer.from(text, 'utf8').toString('base64')}`, 'utf8'),
        decryptString: buf => {
            const raw = Buffer.from(buf).toString('utf8');
            assert.ok(raw.startsWith('ENC:'));
            return Buffer.from(raw.slice(4), 'base64').toString('utf8');
        }
    };
    try {
        // 写入历史明文文件并验证自动迁移与销毁
        const legacyPath = path.join(tmpDir, 'desktop-secrets.json');
        const binPath = path.join(tmpDir, 'desktop-secrets.bin');
        fs.writeFileSync(legacyPath, JSON.stringify({
            jwtSecret: 'legacy-jwt',
            dataEncryptionKey: 'legacy-dek',
            stealthSecret: 'legacy-stealth'
        }));

        const migrated = loadDesktopSecrets(tmpDir, mockSafeStorage);
        assert.equal(migrated.jwtSecret, 'legacy-jwt');
        assert.equal(migrated.stealthSecret, 'legacy-stealth');
        assert.equal(fs.existsSync(binPath), true, '迁移后应生成加密密钥文件');
        assert.equal(fs.existsSync(legacyPath), false, '迁移完成后必须删除明文 desktop-secrets.json');
        assert.equal(fs.readFileSync(binPath, 'utf8').includes('legacy-jwt'), false, '加密文件不得含明文密钥');

        const reloaded = readDesktopSecrets(tmpDir, mockSafeStorage);
        assert.equal(reloaded.dataEncryptionKey, 'legacy-dek');

        // IPC 守卫严格校验主帧与窗口归属
        const mainFrame = { url: 'http://127.0.0.1:3000/chat' };
        const subFrame = { url: 'http://127.0.0.1:3000/chat' };
        const mainContents = { mainFrame, getURL: () => mainFrame.url };
        const mainWindow = { isDestroyed: () => false, webContents: mainContents };
        const cfgFrame = { url: 'file:///app/desktop/server-config.html' };
        const cfgContents = { mainFrame: cfgFrame, getURL: () => cfgFrame.url };

        const { assertTrustedIpcSender } = createIpcSenderGuard({
            getMainWindow: () => mainWindow,
            isServerConfigSender: sender => sender === cfgContents,
            isTrustedMainRendererUrl: url => url.startsWith('http://127.0.0.1:3000/'),
            isTrustedServerConfigUrl: url => url.endsWith('/server-config.html')
        });

        assert.equal(assertTrustedIpcSender({ sender: mainContents, senderFrame: mainFrame }), true);
        assert.throws(() => assertTrustedIpcSender({ sender: mainContents, senderFrame: subFrame }), err => err.code === 'PIVOT_UNTRUSTED_RENDERER');
        assert.throws(() => assertTrustedIpcSender({ sender: cfgContents, senderFrame: cfgFrame }), err => err.code === 'PIVOT_UNTRUSTED_RENDERER');
        assert.equal(assertTrustedIpcSender({ sender: cfgContents, senderFrame: cfgFrame }, { allowServerConfigWindow: true }), true);
        assert.throws(() => assertTrustedIpcSender({ sender: cfgContents, senderFrame: { url: cfgFrame.url } }, { allowServerConfigWindow: true }), err => err.code === 'PIVOT_UNTRUSTED_RENDERER');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('L1-L5: HS256 锁定、软删禁刷新、令牌轮换保设备/IP、CSRF 常量比对、目标 Webhook 校验、加密密钥对齐与模型作用域隔离', async () => {
    // L1.1 JWT 算法锁定 HS256：拒绝 HS384 与 alg=none
    const hs384Token = jwt.sign({ id: 1, username: 'admin', role: 'admin', tv: 0 }, process.env.JWT_SECRET, { algorithm: 'HS384', expiresIn: '5m' });
    const hs384Auth = await resolveAuthenticatedUserAsync({ headers: { authorization: `Bearer ${hs384Token}` } });
    assert.equal(hs384Auth.user, null, 'HS384 令牌必须被拒绝');

    // L1.2 软删除用户不可刷新令牌 + rotateRefreshToken 保留 device_id 与 login_ip
    const tempUser = await createTempUser('l1_usr', 'user');
    try {
        const deviceId = 'device_123456789012345678901234';
        const rawRefresh = await generateRefreshToken(tempUser.id, deviceId, '10.20.30.40');
        const rotated = await rotateRefreshToken(hashRefreshToken(rawRefresh), tempUser.id);
        const rotatedRow = await queryOne('SELECT device_id, login_ip FROM refresh_tokens WHERE token = ?', [hashRefreshToken(rotated)]);
        assert.equal(rotatedRow.device_id, deviceId, 'rotateRefreshToken 必须保留 device_id');
        assert.equal(rotatedRow.login_ip, '10.20.30.40', 'rotateRefreshToken 必须保留 login_ip');

        await execute('UPDATE users SET deleted_at = NOW() WHERE id = ?', [tempUser.id]);
        await assert.rejects(
            () => refreshTokens(rotated, { deviceId, clientIp: '10.20.30.40' }),
            /用户状态异常/
        );
    } finally {
        await execute('DELETE FROM refresh_tokens WHERE user_id = ?', [tempUser.id]);
        await execute('DELETE FROM users WHERE id = ?', [tempUser.id]);
    }

    // L1.3 CSRF 常量时间比对
    let csrfPassed = false;
    csrfMiddleware({
        method: 'POST',
        path: '/api/models',
        headers: { cookie: `${CSRF_COOKIE_NAME}=csrf-token-abc`, 'x-csrf-token': 'csrf-token-abc' }
    }, createMockRes(), () => { csrfPassed = true; });
    assert.equal(csrfPassed, true);
    const badCsrfRes = createMockRes();
    csrfMiddleware({
        method: 'POST',
        path: '/api/models',
        headers: { cookie: `${CSRF_COOKIE_NAME}=csrf-token-abc`, 'x-csrf-token': 'csrf-token-xyz' }
    }, badCsrfRes, () => { assert.fail('错误 CSRF 令牌不应放行'); });
    assert.equal(badCsrfRes.statusCode, 403);

    // L2: agent-goals Webhook 秒级时间戳兼容、requireSignature 必须带时间戳、窗口内防重放、sourceAllowlist 拒绝空 IP
    const goalUser = await createTempUser('l2_goal', 'user');
    const goalModelRow = await queryOne(
        "INSERT INTO models (user_id, name, model_name, url, api_key, status, tool_call_mode, created_at) VALUES (?, 'L2 Goal Model', 'l2-chat', 'https://192.0.2.50/v1', '', 'active', 'native', NOW()) RETURNING id",
        [goalUser.id]
    );
    const goalModelId = Number(goalModelRow.id);
    const goalToken = `agt_${crypto.randomBytes(20).toString('hex')}`;
    const goalId = `goal_l2_${crypto.randomBytes(6).toString('hex')}`;
    const agentGoals = require('../server/services/agent-goals');
    const goalSpec = {
        type: 'webhook',
        tokenHash: agentGoals.hashGoalToken(goalToken),
        requireSignature: true,
        replayWindowSeconds: 300,
        sourceAllowlist: ['10.88.1.2']
    };
    const fakeRuns = [];
    agentGoals.configureAgentGoals({
        createAgentRun: async () => {
            const id = `run_l2_${fakeRuns.length + 1}`;
            fakeRuns.push(id);
            return { id, status: 'queued' };
        }
    });
    try {
        await execute(
            `INSERT INTO agent_goals (id, user_id, title, goal, status, version, trigger_spec, authorization_spec, budget_spec, cooldown_seconds, max_failures, created_at, updated_at)
             VALUES (?, ?, 'L2 Goal', '测试目标', 'active', 1, ?::jsonb, ?::jsonb, '{}'::jsonb, 0, 5, NOW(), NOW())`,
            [goalId, goalUser.id, JSON.stringify(goalSpec), JSON.stringify({ modelId: goalModelId, modelRouter: 'fixed' })]
        );
        const payload = { event: 'ping' };
        const tsSec = String(Math.floor(Date.now() / 1000));
        const sig = crypto.createHmac('sha256', goalToken).update(`${tsSec}.${JSON.stringify(payload)}`).digest('hex');

        // 缺少 timestamp 必须拒绝
        const noTsSig = crypto.createHmac('sha256', goalToken).update(`.${JSON.stringify(payload)}`).digest('hex');
        assert.equal(await agentGoals.dispatchAgentGoalWebhook(goalToken, payload, { signature: noTsSig, sourceIp: '10.88.1.2' }), null);

        // 空 sourceIp 不得绕过 sourceAllowlist（且不得提前污染合法签名防重放缓存）
        assert.equal(await agentGoals.dispatchAgentGoalWebhook(goalToken, payload, { timestamp: tsSec, signature: sig, sourceIp: '' }), null);

        // 合法 10 位秒级时间戳 + 合法 IPv4-mapped IPv6 来源通过
        const ok = await agentGoals.dispatchAgentGoalWebhook(goalToken, payload, { timestamp: tsSec, signature: sig, sourceIp: '::ffff:10.88.1.2' });
        assert.ok(ok && ok.goalId === goalId, '合法 10 位秒级时间戳与签名应成功触发');

        // 相同签名在窗口内重放必须拒绝
        const replayed = await agentGoals.dispatchAgentGoalWebhook(goalToken, payload, { timestamp: tsSec, signature: sig, sourceIp: '10.88.1.2' });
        assert.equal(replayed, null, '窗口内相同签名重放必须被拦截');
    } finally {
        await execute('DELETE FROM agent_goals WHERE id = ?', [goalId]);
        await execute('DELETE FROM models WHERE id = ?', [goalModelId]);
        await execute('DELETE FROM users WHERE id = ?', [goalUser.id]);
    }

    // L3 & L5: hasSecretEncryptionKey 仅检查 DATA_ENCRYPTION_KEY；解密错误不再误导提及 JWT_SECRET
    const savedDek = process.env.DATA_ENCRYPTION_KEY;
    try {
        delete process.env.DATA_ENCRYPTION_KEY;
        assert.equal(security.hasSecretEncryptionKey(), false, '缺少 DATA_ENCRYPTION_KEY 时即使存在 JWT_SECRET 也应返回 false');
    } finally {
        process.env.DATA_ENCRYPTION_KEY = savedDek;
    }
    const envCipher = security.encryptSecret('l5-secret', 'models.api_key');
    assert.throws(
        () => security.decryptSecret(envCipher, 'mcp_servers.api_key'),
        err => /DATA_ENCRYPTION_KEY/.test(err.message) && !/JWT_SECRET/.test(err.message)
    );

    // L4: normalizeEndpointKey 隔离个人模型与全局模型
    const modelRuntime = require('../server/services/model-runtime');
    const globalKey = modelRuntime.normalizeEndpointKey({ id: 1, user_id: null, url: 'https://shared-llm.internal/v1' });
    const user1Key = modelRuntime.normalizeEndpointKey({ id: 2, user_id: 101, url: 'https://shared-llm.internal/v1' });
    const user2Key = modelRuntime.normalizeEndpointKey({ id: 3, user_id: 102, url: 'https://shared-llm.internal/v1' });
    assert.equal(globalKey, 'https://shared-llm.internal');
    assert.notEqual(user1Key, globalKey);
    assert.notEqual(user1Key, user2Key);
});

test.after(async () => {
    const { closePgPool } = require('../server/db/pg-connection');
    await closePgPool();
});
