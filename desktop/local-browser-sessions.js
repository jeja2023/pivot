'use strict';

const crypto = require('node:crypto');
const { createTemporaryDirectory, clearTemporaryDirectory } = require('./local-interactive-storage');
const { createManagedBrowserContext, closeAgentBrowserContext } = require('../server/services/agent-browser');
const { normalizeLocalBrowserTask, localBrowserError } = require('../server/services/local-browser-connector-tools');
const { sanitizeLocalBrowserGrant } = require('./local-browser-authorization');
const { requiresInteractiveGrant } = require('../server/services/local-interactive-tools');
const { resolveGrantedBrowser } = require('./local-browser-automation');
const { pageAction } = require('./browser-session-actions');

const id = () => crypto.randomBytes(16).toString('hex');
const expired = () => localBrowserError('会话已失效或授权已变化，请重新开启单站点会话。', 'LOCAL_BROWSER_SESSION_INVALID', 409);
// 这些错误均发生在浏览器实际动作发出前，不应误触发「可能已生效」的人工订单复核弹窗。
const PRE_EXECUTION_NO_UNCERTAIN = new Set([
    'LOCAL_BROWSER_USER_CANCELLED',
    'LOCAL_BROWSER_TAKEOVER_REQUIRED',
    'LOCAL_BROWSER_EXPECTATION_PRESENT',
    'LOCAL_BROWSER_TAB_INVALID'
]);
const PRE_EXECUTION_NO_REVIEW = new Set([...PRE_EXECUTION_NO_UNCERTAIN, 'LOCAL_BROWSER_TARGET_CHANGED']);

function sameOrigin(page, origin) {
    try {
        const url = new URL(page.url());
        return !page.isClosed() && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && url.origin === origin;
    } catch (_) { return false; }
}

function createBrowserSessions({ createContext = createManagedBrowserContext, idleMs = 10 * 60 * 1000 } = {}) {
    const sessions = new Map();
    const pending = new Set();
    async function release(session) {
        if (!session) return;
        sessions.delete(session.id);
        session.life.abort();
        clearTimeout(session.timer);
        if (!session.context) return;
        if (session.closing) return session.closing;
        session.closing = Promise.resolve().then(async () => {
            await closeAgentBrowserContext(session.context);
            await clearTemporaryDirectory(session.directory);
        }).finally(() => pending.delete(session.closing));
        pending.add(session.closing);
        return session.closing;
    }
    function cleanup(session) {
        release(session).catch(() => console.warn('本机浏览器临时配置清理未完成。'));
    }
    function expire(session) {
        clearTimeout(session.timer);
        session.timer = setTimeout(() => cleanup(session), idleMs);
        session.timer.unref();
    }
    function tabs(session) {
        for (const page of session.context.pages()) {
            if (!session.tabs.has(page)) session.tabs.set(page, id());
        }
        for (const page of session.tabs.keys()) if (page.isClosed()) session.tabs.delete(page);
        return [...session.tabs].filter(([page]) => sameOrigin(page, session.origin))
            .map(([page, tabId]) => ({ tabId, active: tabId === session.active, index: session.context.pages().indexOf(page) + 1 }));
    }

    async function run({ toolName, input, grant, profileRoot, signal, confirmAction, choose, check, onOutput }) {
        const task = await normalizeLocalBrowserTask(toolName, input, sanitizeLocalBrowserGrant(grant));
        if (!input.sessionOwner || !task.activationId || task.activationId !== input.activationId) throw expired();
        const browser = resolveGrantedBrowser(grant, task.browserId);
        const origin = new URL(task.url).origin;
        const action = toolName.slice(8);
        const scope = JSON.stringify([input.sessionOwner, task.browserId, origin, task.activationId]);
        const start = action === 'start';
        let session = sessions.get(task.sessionId);
        if (start) {
            if (sessions.size >= 4 || [...sessions.values()].some(item => item.scope === scope)) {
                throw localBrowserError('已有会话或达到并发上限，请先关闭旧会话。', 'LOCAL_BROWSER_BUSY', 409);
            }
            session = { id: id(), life: new AbortController(), scope, origin, runId: input.runId, browser: browser.label, tabs: new Map(), maxBytes: task.policy.max_download_size_bytes };
            sessions.set(session.id, session);
        }
        if (!session || session.scope !== scope) throw expired();
        if (session.busy) throw localBrowserError('当前会话正在操作，请稍后重试。', 'LOCAL_BROWSER_BUSY', 409);
        session.busy = true;
        clearTimeout(session.timer);
        session.operation = action;
        const abort = () => cleanup(session);
        signal?.addEventListener('abort', abort, { once: true });
        const confirmationSignal = signal ? AbortSignal.any([signal, session.life.signal]) : session.life.signal;
        let page;
        const current = async () => {
            if (signal?.aborted || !sessions.has(session.id)) throw expired();
            await check();
            if (signal?.aborted || !sessions.has(session.id)) throw expired();
        };
        async function confirm(message, navigation = false) {
            confirmationSignal.throwIfAborted();
            const url = page?.url();
            const revision = page && session.revisions.get(page);
            if (page) await page.bringToFront();
            if (await confirmAction({ signal: confirmationSignal, kind: action, title: '确认本机浏览器操作', url: origin, browser: browser.label, message }) !== true) {
                throw localBrowserError('已取消本机浏览器操作。', 'LOCAL_BROWSER_USER_CANCELLED', 409);
            }
            await current();
            if (page && (!sameOrigin(page, origin) || !navigation && (page.url() !== url || session.revisions.get(page) !== revision))) throw expired();
        }
        try {
            await current();
            if (start) {
                await confirm('仅允许本任务访问下方站点及其端口，其他站点不会自动加入。空闲十分钟后清理临时会话。');
                session.directory = await createTemporaryDirectory(profileRoot, 'browser', session.id);
                await current();
                session.context = await createContext({
                    engine: browser.engine, executablePath: browser.executablePath, userDataDir: session.directory,
                    headless: false, networkPolicy: task.policy, acceptDownloads: true,
                    isDownloadAllowed: candidate => {
                        if (candidate !== session.downloadPage || !sameOrigin(candidate, origin)) return false;
                        session.downloadPage = null;
                        return true;
                    }
                });
                session.context.once('close', abort);
                session.revisions = new WeakMap();
                const observe = candidate => {
                    session.revisions.set(candidate, 0);
                    candidate.on('framenavigated', frame => {
                        if (frame === candidate.mainFrame()) session.revisions.set(candidate, session.revisions.get(candidate) + 1);
                    });
                    candidate.on('dialog', dialog => {
                        session.lastDialog = {
                            type: String(dialog.type?.() || 'dialog').slice(0, 24),
                            message: String(dialog.message?.() || '').replace(/[\u0000-\u001f]+/g, ' ').slice(0, 200)
                        };
                        void dialog.dismiss().catch(() => {});
                    });
                };
                session.context.pages().forEach(observe);
                session.context.on('page', opened => {
                    observe(opened);
                    if (session.context.pages().length > 12) void opened.close().catch(() => {});
                });
                await current();
                page = session.context.pages()[0] || await session.context.newPage();
                let startWarning = '';
                try {
                    await page.goto(task.url, { waitUntil: 'domcontentloaded', timeout: task.timeoutMs });
                } catch (navError) {
                    const isTimeout = /timeout/i.test(navError?.message || '') || navError?.name === 'TimeoutError';
                    if (isTimeout && sameOrigin(page, origin)) {
                        startWarning = '页面加载耗时较长，会话已开启，请先检查页面内容。';
                    } else {
                        throw navError;
                    }
                }
                if (!sameOrigin(page, origin)) throw expired();
                tabs(session);
                session.active = session.tabs.get(page);
                if (startWarning) session.startWarning = startWarning;
            }
            if (action === 'close') {
                await confirm('关闭此会话全部标签并清理临时配置，未保存的内容将丢失。');
                await release(session);
                return { action: 'closed' };
            }
            const available = tabs(session);
            if (action === 'tabs') return { tabs: available, sessionId: session.id, needsInspection: !!session.uncertain, reviewTabId: session.uncertain || null };
            const tabId = task.tabId || session.active;
            page = [...session.tabs].find(([, key]) => key === tabId)?.[0];
            if (!page || !sameOrigin(page, origin)) throw localBrowserError('目标标签已关闭或站点不符，请重新列出标签。', 'LOCAL_BROWSER_TAB_INVALID');
            if (session.uncertain && (!['inspect', 'takeover', 'switch_tab'].includes(action)
                || action === 'inspect' && available.some(item => item.tabId === session.uncertain) && tabId !== session.uncertain)) {
                throw localBrowserError('上次操作结果待核对，请先检查当前页面，不要重复提交。', 'LOCAL_BROWSER_RECHECK_REQUIRED', 409);
            }
            let result;
            session.lastDialog = null;
            if (action === 'switch_tab') {
                await page.bringToFront();
                session.active = tabId;
            } else if (action === 'close_tab') {
                if (available.length <= 1) throw localBrowserError('请用结束会话关闭最后一个标签。');
                await confirm('关闭当前指定标签，未保存的内容将丢失。');
                await page.close();
                if (session.active === tabId) session.active = tabs(session)[0]?.tabId;
            } else if (!start) {
                session.active = tabId;
                const capturedRevision = session.revisions.get(page);
                result = await pageAction({ session, page, action, task, confirm, check: current, choose, onOutput });
                if (!sameOrigin(page, origin)) throw expired();
                if (['inspect', 'screenshot'].includes(action) && capturedRevision !== session.revisions.get(page)) {
                    throw localBrowserError('读取期间页面发生跳转，请重新检查。', 'LOCAL_BROWSER_TARGET_CHANGED', 409);
                }
                if (action === 'inspect' && session.uncertain) {
                    if (session.reviewRequired) {
                        await confirm('上一次操作可能已经生效。请核对订单、提交记录或已保存的文件。确认实际结果并允许后续操作，无法判断时请取消。此确认不会重复上次操作。');
                        result.recovery = '本人已核对当前页面。请依据实际记录判断结果，禁止自动重放上次操作。';
                    }
                    await current();
                    if (capturedRevision !== session.revisions.get(page) || !sameOrigin(page, origin)) throw expired();
                    session.uncertain = false;
                    session.reviewRequired = false;
                }
                if (action === 'takeover') session.uncertain ||= tabId;
            }
            await current();
            const dialogDismissed = session.lastDialog || undefined;
            session.lastDialog = null;
            const warning = start && session.startWarning ? session.startWarning : undefined;
            if (start) delete session.startWarning;
            return {
                action, sessionId: session.id, origin, activeTabId: session.active, tabs: tabs(session), ...result,
                ...(dialogDismissed ? { dialogDismissed } : {}),
                ...(warning ? { warning } : {})
            };
        } catch (error) {
            if (start) {
                if (!session.context && session.directory) await clearTemporaryDirectory(session.directory).catch(() => {});
                await release(session);
            } else if (!PRE_EXECUTION_NO_UNCERTAIN.has(error.code)) {
                session.uncertain ||= session.tabs.get(page) || session.active;
                if (requiresInteractiveGrant(toolName) && !PRE_EXECUTION_NO_REVIEW.has(error.code)) session.reviewRequired = true;
            }
            if (/^LOCAL_BROWSER_|^AGENT_BROWSER_/.test(error.code || '')) throw error;
            throw localBrowserError(start ? '无法开启会话，请检查站点与浏览器授权。' : '本机操作未能确认，请用 inspect 重新核对页面和结果，勿重复提交。', 'LOCAL_BROWSER_RECHECK_REQUIRED', 409);
        } finally {
            signal?.removeEventListener('abort', abort);
            session.busy = false;
            if (sessions.has(session.id)) expire(session);
        }
    }
    return {
        run,
        closeAll() {
            for (const session of sessions.values()) cleanup(session);
            return Promise.allSettled([...pending]);
        },
        list() {
            return [...sessions.values()].map(session => ({
                id: session.id, runId: session.runId, browser: session.browser, origin: session.origin,
                operation: session.busy ? session.operation : '', needsInspection: !!session.uncertain,
                tabCount: session.context ? tabs(session).length : 0
            }));
        },
        async focus(id) {
            const session = sessions.get(id);
            if (!session || session.busy) throw expired();
            const page = [...session.tabs].find(([, tab]) => tab === session.active)?.[0];
            if (!page || !sameOrigin(page, session.origin)) throw expired();
            await page.bringToFront();
        },
        async close(id) {
            const session = sessions.get(id);
            if (!session) throw expired();
            await release(session);
        },
        requireInspection(input, result) {
            const session = sessions.get(input.sessionId || result?.sessionId);
            if (!session) return;
            if (!input.sessionId) return cleanup(session);
            session.uncertain ||= input.tabId || session.active;
            session.reviewRequired = true;
        }
    };
}

module.exports = { createBrowserSessions };
