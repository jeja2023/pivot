/**
 * 桌面连接器的本机浏览器执行面。
 * 仅使用授权的浏览器可执行文件与 Pivot 自己的隔离 Profile；绝不接管用户日常浏览器 Profile、Cookie 或密码库。
 */
const fs = require('fs');
const path = require('path');
const {
    closeAgentBrowserContext,
    createManagedBrowserContext
} = require('../server/services/agent-browser');
const {
    browserNetworkPolicy,
    isLocalBrowserConnectorTool,
    normalizeLocalBrowserGrant,
    normalizeLocalBrowserTask
} = require('../server/services/local-browser-connector-tools');

const { pageAction, MAX_SCREENSHOT_BYTES } = require('./browser-session-actions');
const activeProfiles = new Set();

function browserExecutionError(message, code = 'LOCAL_BROWSER_EXECUTION_FAILED', status = 400) {
    const error = new Error(message);
    error.code = code;
    error.status = status;
    error.statusCode = status;
    return error;
}

function resolveGrantedBrowser(grant = {}, browserId = '') {
    const source = Array.isArray(grant?.browsers) ? grant.browsers : [];
    const browser = source.find(item => String(item?.id || '') === String(browserId || ''));
    const executablePath = String(browser?.executablePath || '').trim();
    if (!browser || !executablePath) throw browserExecutionError('当前设备未找到所选浏览器的本机授权记录。', 'LOCAL_BROWSER_NOT_AUTHORIZED', 403);
    const resolved = path.resolve(executablePath);
    let stat;
    try { stat = fs.statSync(resolved); } catch (_) {
        throw browserExecutionError('授权的浏览器已移动、卸载或当前不可访问，请重新授权。', 'LOCAL_BROWSER_EXECUTABLE_MISSING', 404);
    }
    if (!stat.isFile()) throw browserExecutionError('授权的浏览器路径不是可执行文件。', 'LOCAL_BROWSER_EXECUTABLE_INVALID');
    return { id: browser.id, label: browser.label, engine: browser.engine, executablePath: resolved };
}

function profileDirectory(root, browserId) {
    const base = path.resolve(root);
    const safeId = String(browserId || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
    const target = path.resolve(base, safeId || 'browser');
    if (target !== base && !target.startsWith(base + path.sep)) {
        throw browserExecutionError('浏览器隔离 Profile 路径无效。', 'LOCAL_BROWSER_PROFILE_INVALID');
    }
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    return target;
}

async function confirmLocalBrowserAction(confirmAction, details) {
    if (typeof confirmAction !== 'function') {
        throw browserExecutionError('本机浏览器操作缺少用户确认通道。', 'LOCAL_BROWSER_CONFIRMATION_UNAVAILABLE', 409);
    }
    const accepted = await confirmAction(details);
    if (accepted !== true) throw browserExecutionError('用户取消了本机浏览器操作。', 'LOCAL_BROWSER_USER_CANCELLED', 409);
}

async function runLocalBrowserTask({ toolName, input, grant, profileRoot, confirmAction, signal } = {}) {
    if (!isLocalBrowserConnectorTool(toolName) || require('../server/services/local-interactive-tools').browserActions.includes(toolName)
        || input?.sessionId !== undefined || input?.tabId !== undefined) {
        throw browserExecutionError('不支持的本机浏览器任务。', 'LOCAL_BROWSER_TOOL_INVALID');
    }
    const normalizedGrant = normalizeLocalBrowserGrant(grant);
    const task = await normalizeLocalBrowserTask(toolName, input, normalizedGrant);
    const browser = resolveGrantedBrowser(grant, task.browserId);
    const policy = browserNetworkPolicy({ ...normalizedGrant, allowedOrigins: [new URL(task.url).origin] });
    const profile = profileDirectory(profileRoot, browser.id);
    if (activeProfiles.has(profile)) throw browserExecutionError('该浏览器正在执行其他本机操作，请稍后重试。', 'LOCAL_BROWSER_BUSY', 409);
    activeProfiles.add(profile);
    let context;
    const abort = () => { if (context) void closeAgentBrowserContext(context).catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
        signal?.throwIfAborted();
        context = await createManagedBrowserContext({
            engine: browser.engine,
            executablePath: browser.executablePath,
            userDataDir: profile,
            headless: false,
            networkPolicy: policy,
            viewport: { width: 1440, height: 900 }
        });
        signal?.throwIfAborted();
        const page = context.pages()[0] || await context.newPage();
        let navigationError = null;
        try {
            await page.goto(task.url, { waitUntil: 'domcontentloaded', timeout: task.timeoutMs });
        } catch (navErr) {
            const isTimeout = /timeout/i.test(navErr?.message || '') || navErr?.name === 'TimeoutError';
            const currentUrl = String(page.url() || '');
            const hasNavigated = currentUrl && currentUrl !== 'about:blank';
            if (isTimeout && hasNavigated) {
                navigationError = navErr;
            } else {
                throw navErr;
            }
        }
        const origin = new URL(task.url).origin;
        const current = () => {
            signal?.throwIfAborted();
            const parsed = new URL(page.url());
            if (parsed.origin !== origin || parsed.username || parsed.password || !['http:', 'https:'].includes(parsed.protocol)) {
                throw browserExecutionError('页面已离开当前授权站点，请重新核对。', 'LOCAL_BROWSER_ORIGIN_FORBIDDEN', 403);
            }
            return parsed.origin + parsed.pathname;
        };
        let revision = 0;
        page.on('framenavigated', frame => { if (frame === page.mainFrame()) revision++; });
        const base = { browserId: browser.id, browser: browser.label, engine: browser.engine };
        if (toolName === 'browser.open') {
            await confirmLocalBrowserAction(confirmAction, {
                kind: 'login', title: '本机浏览器已打开', url: current(), browser: browser.label,
                message: '请在独立浏览器窗口中完成登录或验证后点击“继续”。请勿在对话中输入凭据。'
            });
            return { ...base, action: 'opened', url: current(), title: await page.title().catch(() => ''), profile: 'isolated',
                ...(navigationError ? { warning: '页面加载耗时较长，已在浏览器中打开。' } : {}) };
        }
        const action = toolName.slice(8);
        const initial = revision;
        const confirm = async message => {
            await confirmLocalBrowserAction(confirmAction, {
                kind: action, title: '确认本机浏览器操作', url: current(), browser: browser.label, message,
                ...(action === 'click' ? { target: task.target } : {})
            });
            current();
            if (revision !== initial) throw browserExecutionError('确认时页面已变化，请重新检查。', 'LOCAL_BROWSER_TARGET_CHANGED');
        };
        const result = await pageAction({ session: { origin }, page, action, task, confirm });
        if (action !== 'click' && revision !== initial) throw browserExecutionError('读取时页面已变化，请重新核对。', 'LOCAL_BROWSER_TARGET_CHANGED');
        return { ...base, url: current(), title: await page.title().catch(() => ''),
            ...(action === 'click' ? { action: 'clicked', target: result } :
                action === 'inspect' ? { action: 'inspected', text: result.text } : { action, ...result }) };
    } catch (error) {
        if (/^(LOCAL_BROWSER_|AGENT_BROWSER_)/.test(error.code || '')) throw error;
        throw browserExecutionError('操作未确认，请检查浏览器和实际业务结果，勿重复提交。', 'LOCAL_BROWSER_RECHECK_REQUIRED', 409);
    } finally {
        signal?.removeEventListener('abort', abort);
        try { await closeAgentBrowserContext(context); } finally { activeProfiles.delete(profile); }
    }
}

module.exports = {
    MAX_SCREENSHOT_BYTES,
    browserExecutionError,
    profileDirectory,
    resolveGrantedBrowser,
    runLocalBrowserTask
};
