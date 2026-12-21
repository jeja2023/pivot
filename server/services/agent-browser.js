const fs = require('fs');
const os = require('os');
const path = require('path');
const { assertNetworkPolicyUrl, assertRedirectAllowed, normalizeNetworkPolicy } = require('./agent-network-policy');
const { startBrowserNetworkProxy } = require('./agent-browser-network-proxy');

const SENSITIVE_EVALUATION_RE = /(?:document\s*\.\s*cookie|localStorage|sessionStorage|password|authorization|token)/i;

function createIsolatedProfile(root = '', taskId = '') {
    const base = path.resolve(root || path.join(os.tmpdir(), 'pivot-agent-browser'));
    const safeId = String(taskId || 'session').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
    const profile = path.join(base, safeId);
    fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
    return profile;
}

function assertSafeBrowserEvaluation(expression) {
    if (SENSITIVE_EVALUATION_RE.test(String(expression || ''))) {
        const error = new Error('浏览器 Agent 禁止读取 Cookie、Storage 或凭证字段。');
        error.code = 'AGENT_BROWSER_CREDENTIAL_ACCESS_DENIED';
        error.category = 'policy';
        throw error;
    }
}

function buildBrowserContextOptions(options = {}) {
    const result = {
        userDataDir: options.userDataDir || createIsolatedProfile(options.profileRoot, options.taskId),
        headless: options.headless !== false,
        viewport: options.viewport || { width: 1440, height: 900 },
        acceptDownloads: options.acceptDownloads === true,
        javaScriptEnabled: true,
        serviceWorkers: 'block'
    };
    const engine = String(options.engine || 'chromium').toLowerCase();
    if (options.executablePath) result.executablePath = String(options.executablePath);
    if (engine === 'chromium' && process.env.PIVOT_CHROMIUM_PATH && !options.args) {
        // 容器默认 /dev/shm 较小；仅向 Chromium 传入该参数，避免影响 Firefox 启动。
        result.args = ['--disable-dev-shm-usage'];
    }
    if (Array.isArray(options.args)) result.args = options.args.map(String).filter(Boolean);
    return result;
}

function resolveChromiumExecutable(chromium, options = {}) {
    const candidates = [
        options.executablePath,
        process.env.PIVOT_CHROMIUM_PATH,
        process.resourcesPath && path.join(process.resourcesPath, 'agent-runtime', 'browser', 'chromium', process.platform === 'win32' ? 'chrome.exe' : 'chrome'),
        process.resourcesPath && path.join(process.resourcesPath, 'agent-runtime', 'browser', 'chromium', 'chrome'),
        typeof chromium?.executablePath === 'function' ? chromium.executablePath() : ''
    ].filter(Boolean).map(item => path.resolve(String(item)));
    return candidates.find(item => fs.existsSync(item)) || '';
}

function isAgentBrowserRuntimeAvailable() {
    try {
        const playwright = require('playwright');
        return Boolean(resolveChromiumExecutable(playwright.chromium));
    } catch (_) {
        return false;
    }
}

function loadPlaywrightBrowser(engine = 'chromium') {
    let playwright;
    try { playwright = require('playwright'); } catch (error) {
        const unavailable = new Error('Playwright 未安装，无法创建 Agent Browser Worker。');
        unavailable.code = 'AGENT_BROWSER_UNAVAILABLE';
        unavailable.cause = error;
        throw unavailable;
    }
    const browser = playwright[String(engine || 'chromium').toLowerCase()];
    if (!browser || typeof browser.launchPersistentContext !== 'function') {
        const unavailable = new Error('当前浏览器内核不受本机自动化支持。');
        unavailable.code = 'AGENT_BROWSER_ENGINE_UNSUPPORTED';
        throw unavailable;
    }
    return browser;
}

async function attachBrowserNetworkGuards(context, policy, options = {}) {
    // WebRTC 不经过 HTTP 代理或 Playwright 请求路由，受控会话不提供该出站通道。
    await context.addInitScript(() => {
        for (const key of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel']) {
            try { Object.defineProperty(globalThis, key, { value: undefined, writable: false, configurable: false }); } catch (_) {}
        }
    });
    // WebSocket 不经过普通 HTTP 路由；映射到同源 HTTP 策略后单独校验。
    if (typeof context.routeWebSocket !== 'function') {
        throw Object.assign(new Error('浏览器运行时不支持 WebSocket 网络防护。'), { code: 'AGENT_BROWSER_NETWORK_GUARD_UNAVAILABLE' });
    }
    await context.routeWebSocket(/.*/, async socket => {
        try {
            const target = new URL(socket.url());
            if (!['ws:', 'wss:'].includes(target.protocol) || target.username || target.password) throw new Error('WebSocket 地址无效');
            target.protocol = target.protocol === 'wss:' ? 'https:' : 'http:';
            await assertNetworkPolicyUrl(target.href, policy, { requireAllowlist: true });
            socket.connectToServer();
        } catch (_) {
            await socket.close({ code: 1008, reason: '网络策略拒绝连接' }).catch(() => {});
        }
    });
    await context.route('**/*', async route => {
        try {
            const request = route.request();
            let fromUrl = request.url();
            try { fromUrl = request.frame()?.url() || fromUrl; } catch (_) {}
            if (!['about:blank', 'about:srcdoc', 'null'].includes(String(fromUrl || '').toLowerCase())) {
                assertRedirectAllowed(fromUrl, request.url(), policy);
            }
            await assertNetworkPolicyUrl(request.url(), policy, {
                requireAllowlist: true,
                isRedirect: !['about:blank', 'about:srcdoc', 'null'].includes(String(fromUrl || '').toLowerCase())
            });
            await route.continue();
        } catch (_) {
            await route.abort('blockedbyclient');
        }
    });
    const attachPageGuard = page => {
        const requestBytes = new Map();
        let cdp = null;
        context.newCDPSession?.(page).then(async session => {
            cdp = session;
            await session.send('Network.enable');
            session.on('Network.dataReceived', event => {
                const total = (requestBytes.get(event.requestId) || 0)
                    + Number(event.dataLength || event.encodedDataLength || 0);
                requestBytes.set(event.requestId, total);
                if (total > policy.max_download_size_bytes) page.close({ runBeforeUnload: false }).catch(() => {});
            });
        }).catch(() => {});
        page.on('response', async response => {
            const length = Number(response.headers()['content-length'] || 0);
            if (length > 0 && length > policy.max_download_size_bytes) {
                try { await page.close({ runBeforeUnload: false }); } catch (_) {}
            }
        });
        page.on('download', download => {
            if (typeof options.isDownloadAllowed === 'function' && options.isDownloadAllowed(page) === true) return;
            download.cancel().catch(() => {});
        });
        page.on('close', () => {
            requestBytes.clear();
            try { cdp?.detach?.().catch?.(() => {}); } catch (_) {}
        });
    };
    context.pages().forEach(attachPageGuard);
    context.on('page', attachPageGuard);
}

async function createManagedBrowserContext(options = {}) {
    const engine = String(options.engine || 'chromium').toLowerCase();
    const browser = loadPlaywrightBrowser(engine);
    const policy = normalizeNetworkPolicy(options.networkPolicy || {});
    const executablePath = engine === 'chromium'
        ? resolveChromiumExecutable(browser, options)
        : String(options.executablePath || (typeof browser.executablePath === 'function' ? browser.executablePath() : '')).trim();
    if (!executablePath || !fs.existsSync(path.resolve(executablePath))) {
        const unavailable = new Error(`未找到可用的 ${engine === 'firefox' ? 'Firefox' : 'Chromium'} 浏览器可执行文件，无法创建浏览器自动化会话。`);
        unavailable.code = 'AGENT_BROWSER_UNAVAILABLE';
        throw unavailable;
    }
    const contextOptions = buildBrowserContextOptions({ ...options, executablePath });
    const profile = path.resolve(String(contextOptions.userDataDir));
    delete contextOptions.userDataDir;
    const proxy = await startBrowserNetworkProxy(policy);
    let context;
    try {
        contextOptions.proxy = { server: proxy.server };
        if (engine === 'chromium') {
            contextOptions.args = [...(contextOptions.args || []), '--proxy-bypass-list=<-loopback>', '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'];
        } else if (engine === 'firefox') {
            contextOptions.firefoxUserPrefs = { 'media.peerconnection.enabled': false, 'network.proxy.allow_hijacking_localhost': true };
        }
        context = await browser.launchPersistentContext(profile, contextOptions);
        const closeContext = context.close.bind(context);
        let closing;
        context.close = options => {
            if (!closing) {
                // 先关闭代理的长连接，避免持久浏览器等待未结束下载或隧道再释放配置目录。
                proxy.close();
                closing = closeContext(options).catch(error => { closing = null; throw error; });
            }
            return closing;
        };
        context.once('close', () => proxy.close());
        await attachBrowserNetworkGuards(context, policy, { isDownloadAllowed: options.isDownloadAllowed });
        return context;
    } catch (error) {
        if (context) await context.close().catch(() => {});
        proxy.close();
        throw error;
    }
}

async function createAgentBrowserContext(options = {}) {
    return await createManagedBrowserContext({ ...options, engine: 'chromium' });
}

function isHeadlessEnvironment() {
    return Boolean(
        process.env.CI ||
        process.env.HEADLESS === 'true' ||
        (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)
    );
}

async function createControlledLoginFlow(options = {}) {
    const policy = normalizeNetworkPolicy(options.networkPolicy || {});
    const loginUrl = String(options.loginUrl || '').trim();
    await assertNetworkPolicyUrl(loginUrl, policy, { requireAllowlist: true });
    const headless = typeof options.headless === 'boolean'
        ? options.headless
        : isHeadlessEnvironment();
    const context = await createAgentBrowserContext({ ...options, headless, networkPolicy: policy });
    const page = await context.newPage();
    await page.goto(loginUrl, { waitUntil: options.waitUntil || 'domcontentloaded' });
    return {
        context,
        page,
        async waitForUserReady({ readySelector = '', timeoutMs = 10 * 60 * 1000 } = {}) {
            if (readySelector) await page.locator(String(readySelector)).waitFor({ state: 'visible', timeout: timeoutMs });
            else await page.waitForTimeout(Math.min(Math.max(Number(timeoutMs) || 1000, 1000), 10 * 60 * 1000));
            await assertNetworkPolicyUrl(page.url(), policy, { requireAllowlist: true });
            return { url: page.url(), authenticated: true };
        },
        async close() { await closeAgentBrowserContext(context); }
    };
}

async function captureAgentScreenshot(page, options = {}) {
    if (options.loginPhase === true) {
        const error = new Error('登录阶段禁止截取页面，避免凭证进入 Agent 上下文。');
        error.code = 'AGENT_BROWSER_LOGIN_SCREENSHOT_DENIED';
        error.category = 'policy';
        throw error;
    }
    return page.screenshot({ type: 'png', fullPage: options.fullPage === true });
}

async function locateBrowserTarget(page, target = {}, options = {}) {
    const spec = typeof target === 'string' ? { selector: target } : (target || {});
    const candidates = [];
    if (spec.selector) candidates.push(page.locator(String(spec.selector)).first());
    if (spec.role && spec.name) candidates.push(page.getByRole(String(spec.role), { name: String(spec.name) }).first());
    if (spec.text) candidates.push(page.getByText(String(spec.text), { exact: spec.exact === true }).first());
    for (const locator of candidates) {
        try {
            if (await locator.count() && await locator.isVisible()) return { method: 'dom', locator };
        } catch (_) {}
    }
    if (typeof options.visionLocator === 'function') {
        const screenshot = await captureAgentScreenshot(page, options);
        const visual = await options.visionLocator({ screenshot, target: spec });
        if (visual && Number.isFinite(Number(visual.x)) && Number.isFinite(Number(visual.y))) return { method: 'vision', ...visual };
    }
    const error = new Error('浏览器页面未找到目标元素。');
    error.code = 'AGENT_BROWSER_TARGET_NOT_FOUND';
    error.category = 'schema';
    throw error;
}

async function clickBrowserTarget(page, target, options = {}) {
    const found = await locateBrowserTarget(page, target, options);
    if (found.method === 'dom') await found.locator.click();
    else await page.mouse.click(Number(found.x), Number(found.y));
    return { method: found.method };
}

async function requireDomBrowserTarget(page, target, options = {}) {
    const found = await locateBrowserTarget(page, target, { ...options, visionLocator: null });
    if (found.method !== 'dom') {
        const error = new Error('填写、选择和等待只能使用可验证的 DOM 目标，不能使用视觉坐标。');
        error.code = 'AGENT_BROWSER_DOM_TARGET_REQUIRED';
        error.category = 'policy';
        throw error;
    }
    return found.locator;
}

async function assertWritableBrowserField(locator) {
    const details = await locator.evaluate(element => ({
        tagName: String(element.tagName || '').toLowerCase(),
        type: String(element.getAttribute('type') || '').toLowerCase(),
        autocomplete: String(element.getAttribute('autocomplete') || '').toLowerCase(),
        sensitive: /password|passcode|captcha|验证码|口令|密码|一次性|动态码|安全码|(?:^|[^a-z])(?:otp|totp|mfa|2fa|cvv|cvc)(?:$|[^a-z])/i.test(
            [element.id, element.name, element.placeholder, element.getAttribute('aria-label'), element.labels?.[0]?.innerText].join(' ')),
        disabled: Boolean(element.disabled),
        readOnly: Boolean(element.readOnly)
    }));
    if (details.tagName !== 'input' && details.tagName !== 'textarea') {
        const error = new Error('当前目标不是可填写的输入框。');
        error.code = 'AGENT_BROWSER_FIELD_INVALID';
        error.category = 'schema';
        throw error;
    }
    if (details.sensitive || ['password', 'file', 'hidden'].includes(details.type) || /(?:password|one-time-code|cc-)/.test(details.autocomplete)) {
        const error = new Error('浏览器 Agent 不会读取或填写密码及凭证字段，请由用户接管登录。');
        error.code = 'AGENT_BROWSER_CREDENTIAL_ACCESS_DENIED';
        error.category = 'policy';
        throw error;
    }
    if (details.disabled || details.readOnly) {
        const error = new Error('当前输入框不可编辑。');
        error.code = 'AGENT_BROWSER_FIELD_READONLY';
        error.category = 'schema';
        throw error;
    }
    return details;
}

async function fillBrowserTarget(page, target, value, options = {}) {
    if (value === undefined || value === null) {
        const error = new Error('浏览器填写操作需要明确提供 value。');
        error.code = 'AGENT_BROWSER_FILL_VALUE_REQUIRED';
        error.category = 'schema';
        throw error;
    }
    const locator = await requireDomBrowserTarget(page, target, options);
    await assertWritableBrowserField(locator);
    const text = String(value ?? '');
    if (text.length > 16000) {
        const error = new Error('浏览器表单填写内容超过 16000 字符上限。');
        error.code = 'AGENT_BROWSER_FILL_TOO_LARGE';
        error.category = 'resource';
        throw error;
    }
    await locator.fill(text);
    return { method: 'dom', chars: text.length };
}

async function selectBrowserTarget(page, target, value, options = {}) {
    const locator = await requireDomBrowserTarget(page, target, options);
    const tagName = await locator.evaluate(element => String(element.tagName || '').toLowerCase());
    if (tagName !== 'select') {
        const error = new Error('当前目标不是选择框。');
        error.code = 'AGENT_BROWSER_SELECT_INVALID';
        error.category = 'schema';
        throw error;
    }
    const option = value && typeof value === 'object' && !Array.isArray(value)
        ? {
            ...(value.value !== undefined ? { value: String(value.value) } : {}),
            ...(value.label !== undefined ? { label: String(value.label) } : {}),
            ...(Number.isSafeInteger(Number(value.index)) ? { index: Number(value.index) } : {})
        }
        : { value: String(value ?? '') };
    if (!Object.keys(option).length || (!option.value && !option.label && option.index === undefined)) {
        const error = new Error('请选择有效的选项值、名称或序号。');
        error.code = 'AGENT_BROWSER_SELECT_VALUE_REQUIRED';
        error.category = 'schema';
        throw error;
    }
    const selected = await locator.selectOption(option);
    return { method: 'dom', selected: selected.slice(0, 20) };
}

async function waitForBrowserTarget(page, target, options = {}) {
    const timeoutMs = Math.min(Math.max(Number(options.timeoutMs) || 5000, 100), 30000);
    if (!target || typeof target !== 'object' || !Object.keys(target).length) {
        await page.waitForTimeout(timeoutMs);
        return { method: 'timer', timeoutMs };
    }
    const spec = target || {};
    let locator;
    if (spec.selector) locator = page.locator(String(spec.selector)).first();
    else if (spec.role && spec.name) locator = page.getByRole(String(spec.role), { name: String(spec.name) }).first();
    else if (spec.text) locator = page.getByText(String(spec.text), { exact: spec.exact === true }).first();
    else {
        const error = new Error('等待操作必须指定有效的页面元素。');
        error.code = 'AGENT_BROWSER_TARGET_REQUIRED';
        throw error;
    }
    await locator.waitFor({ state: options.state || 'visible', timeout: timeoutMs });
    return { method: 'dom', timeoutMs };
}

async function snapshotBrowserPage(page, { limit = 80 } = {}) {
    const controls = await page.locator('a, button, input, select, textarea, [role="button"], [role="link"]').evaluateAll((elements, max) => elements
        .slice(0, max)
        .map((element, index) => {
            const tag = String(element.tagName || '').toLowerCase();
            const text = String(element.innerText || element.getAttribute('aria-label') || element.getAttribute('name') || element.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 300);
            return {
                index,
                tag,
                role: String(element.getAttribute('role') || '').slice(0, 80),
                text,
                type: tag === 'input' ? String(element.getAttribute('type') || 'text').toLowerCase() : '',
                disabled: Boolean(element.disabled),
                readOnly: Boolean(element.readOnly)
            };
        })
        .filter(item => item.type !== 'password'), Math.max(1, Math.min(Number(limit) || 80, 160)));
    return {
        url: page.url(),
        title: await page.title(),
        controls
    };
}

async function evaluateSafe(page, expression, arg) {
    assertSafeBrowserEvaluation(expression);
    return page.evaluate(expression, arg);
}

const pendingContextClosures = new WeakMap();

async function closeAgentBrowserContext(context) {
    if (!context?.close) return;
    if (pendingContextClosures.has(context)) return pendingContextClosures.get(context);
    // Playwright 的持久上下文关闭包含浏览器退出；复用完整确认，不能二次调用提前返回。
    const closing = Promise.resolve().then(() => context.close());
    pendingContextClosures.set(context, closing);
    try { await closing; }
    catch (error) { pendingContextClosures.delete(context); throw error; }
}

module.exports = {
    assertWritableBrowserField,
    assertSafeBrowserEvaluation,
    buildBrowserContextOptions,
    captureAgentScreenshot,
    clickBrowserTarget,
    closeAgentBrowserContext,
    createManagedBrowserContext,
    createControlledLoginFlow,
    createAgentBrowserContext,
    createIsolatedProfile,
    fillBrowserTarget,
    attachBrowserNetworkGuards,
    evaluateSafe,
    isHeadlessEnvironment,
    locateBrowserTarget,
    resolveChromiumExecutable,
    selectBrowserTarget,
    snapshotBrowserPage,
    waitForBrowserTarget,
    isAgentBrowserRuntimeAvailable
};
