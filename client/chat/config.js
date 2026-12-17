/* 对话页面逻辑 Chat Page Logic */

/* exported API_BASE, APP_NAME, APP_VERSION, APP_COPYRIGHT, csrfToken, currentUser, currentSessionId, authHeaders, authFetch, apiFetch, checkLogin, setCsrfToken, isAdminUser, isSuperAdminUser, getPermissionTier, getPermissionLabel */
const API_BASE = '/api';
const APP_NAME = '智枢';
const appVersionTag = document.documentElement?.dataset?.appVersion || window.APP_VERSION_TAG || '';
const APP_VERSION = (appVersionTag && appVersionTag !== '__APP_VERSION__') ? appVersionTag : 'v0.0.67';
const APP_COPYRIGHT = `© ${new Date().getFullYear()} ${APP_NAME} ${APP_VERSION} 保留所有权利`;
localStorage.removeItem('pivot_token');
let csrfToken = sessionStorage.getItem('pivot_csrf_token') || '';
let currentUser = null;
let currentSessionId = null;

function isAdminUser(user = currentUser) {
    return user?.isAdmin === true || user?.is_admin === true || user?.role === 'admin';
}

function isSuperAdminUser(user = currentUser) {
    if (user?.isSuperAdmin === true || user?.is_super_admin === true) return true;
    return (user?.permissionTier || user?.permission_tier) === 'admin';
}

function getPermissionTier(user = currentUser) {
    if (user?.permissionTier) return user.permissionTier;
    if (user?.permission_tier) return user.permission_tier;
    if (isSuperAdminUser(user)) return 'admin';
    return isAdminUser(user) ? 'manager' : 'user';
}

function getPermissionLabel(user = currentUser) {
    if (user?.permissionLabel) return user.permissionLabel;
    if (user?.permission_label) return user.permission_label;
    const tier = getPermissionTier(user);
    if (tier === 'admin') return '系统管理员';
    if (tier === 'manager') return '管理员';
    return '用户';
}

// 刷新状态管理
const REFRESHABLE_AUTH_CODES = new Set(['TOKEN_EXPIRED', 'AUTH_MISSING', 'TOKEN_INVALID']);
const CSRF_INVALID_CODE = 'CSRF_INVALID';
const DEFAULT_API_TIMEOUT_MS = 30000;
const AUTH_REFRESH_TIMEOUT_MS = 15000;
const PROACTIVE_REFRESH_LEAD_MS = 5 * 60 * 1000;
const MIN_PROACTIVE_REFRESH_DELAY_MS = 15 * 1000;
const MAX_PROACTIVE_REFRESH_DELAY_MS = 2147483647;
let isRefreshing = false;
let refreshQueue = [];
let authFailureHandled = false;
let proactiveRefreshTimer = null;
let tokenExpiresAtMs = 0;
let allowEarlyRefresh = true;
let sessionEpoch = 0;
let logoutPending = false;

function clearProactiveTokenRefresh() {
    if (proactiveRefreshTimer) {
        clearTimeout(proactiveRefreshTimer);
        proactiveRefreshTimer = null;
    }
    tokenExpiresAtMs = 0;
}

function isTokenNearExpiry() {
    const lead = allowEarlyRefresh ? PROACTIVE_REFRESH_LEAD_MS : 0;
    return Boolean(currentUser && tokenExpiresAtMs && Date.now() >= tokenExpiresAtMs - lead);
}

function isTokenRefreshing() {
    return Boolean(isRefreshing);
}

function notifyAuthRefreshed() {
    if (typeof document === 'undefined' || typeof document.dispatchEvent !== 'function') return;
    try {
        const event = typeof window !== 'undefined' && typeof window.CustomEvent === 'function'
            ? new window.CustomEvent('pivot:auth-refreshed', { detail: { tokenExpiresAt: tokenExpiresAtMs || null } })
            : { type: 'pivot:auth-refreshed' };
        document.dispatchEvent(event);
    } catch (_) {}
}

function scheduleProactiveTokenRefresh(expiresAtMs, hasRefreshToken = true) {
    const target = Number(expiresAtMs);
    if (logoutPending || !Number.isFinite(target) || target <= 0) return;
    tokenExpiresAtMs = target;
    // 访问凭证仍可用时保留当前会话。缺少续期凭证则等到到期再复查。
    allowEarlyRefresh = hasRefreshToken !== false;
    if (proactiveRefreshTimer) {
        clearTimeout(proactiveRefreshTimer);
        proactiveRefreshTimer = null;
    }
    const remaining = target - Date.now();
    const lead = allowEarlyRefresh && remaining > 0 ? Math.min(PROACTIVE_REFRESH_LEAD_MS, Math.max(5000, Math.floor(remaining * 0.1))) : 0;
    const delay = Math.min(MAX_PROACTIVE_REFRESH_DELAY_MS, Math.max(MIN_PROACTIVE_REFRESH_DELAY_MS, remaining - lead));
    proactiveRefreshTimer = setTimeout(() => {
        proactiveRefreshTimer = null;
        if (!currentUser) return;
        refreshAccessToken({ proactive: true }).catch(err => {
            if (err?.sessionInvalid) handleUnauthorized();
        });
    }, delay);
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
        if (document.hidden || !currentUser || !tokenExpiresAtMs) return;
        if (isTokenNearExpiry()) {
            refreshAccessToken({ proactive: true }).catch(err => {
                if (err?.sessionInvalid) handleUnauthorized();
            });
        }
    });
}

function resolveRequestTimeout(options = {}, fallback = DEFAULT_API_TIMEOUT_MS) {
    if (Object.prototype.hasOwnProperty.call(options, 'timeoutMs')) {
        const value = Number(options.timeoutMs);
        return Number.isFinite(value) ? Math.max(0, value) : fallback;
    }
    // 流式请求已有自己的 AbortController，由调用方负责生命周期。
    if (options.signal) return 0;
    return fallback;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_API_TIMEOUT_MS) {
    const timeout = Math.max(0, Number(timeoutMs) || 0);
    if (!timeout || typeof AbortController === 'undefined') return fetch(url, options);

    const controller = new AbortController();
    const externalSignal = options.signal;
    let timedOut = false;
    let timer = null;
    const abortFromCaller = () => {
        try {
            controller.abort(externalSignal?.reason);
        } catch (_) {
            controller.abort();
        }
    };

    if (externalSignal) {
        if (externalSignal.aborted) abortFromCaller();
        else externalSignal.addEventListener('abort', abortFromCaller, { once: true });
    }

    timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeout);

    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } catch (error) {
        if (!timedOut) throw error;
        const timeoutError = new Error(`请求超时（已等待 ${timeout} 毫秒）`);
        timeoutError.name = 'TimeoutError';
        timeoutError.code = 'CLIENT_REQUEST_TIMEOUT';
        timeoutError.cause = error;
        throw timeoutError;
    } finally {
        if (timer) clearTimeout(timer);
        externalSignal?.removeEventListener?.('abort', abortFromCaller);
    }
}

async function refreshAccessToken() {
    if (!isRefreshing) {
        isRefreshing = true;
        const epoch = sessionEpoch;
        const assertCurrent = () => {
            if (logoutPending || epoch !== sessionEpoch) {
                throw Object.assign(new Error('登录状态已变更，已停止续期。'), { name: 'AbortError' });
            }
        };
        try {
            const refresh = async signal => {
                // 拿到跨标签页执行权后重新检查，等待期间其他页面可能已续期或退出。
                assertCurrent();
                const current = await fetchWithTimeout(`${API_BASE}/auth/me`, { credentials: 'same-origin', cache: 'no-store', ...(signal ? { signal } : {}) }, AUTH_REFRESH_TIMEOUT_MS);
                if (!current.ok && current.status !== 401) throw new Error('认证服务暂时不可用，请稍后重试。');
                const state = await current.json().catch(() => null);
                assertCurrent();
                if (!state || (current.ok && typeof state.authenticated !== 'boolean')) {
                    throw new Error('暂时无法确认登录状态，请稍后重试。');
                }
                if (state.authenticated) {
                    if (currentUser && state.user && String(currentUser.id) !== String(state.user.id)) {
                        throw Object.assign(new Error('登录账号已在另一页面变更，请重新进入当前页面。'), { sessionInvalid: true });
                    }
                    const serverExpiry = Number(state.tokenExpiresAt) || 0;
                    const stillNearExpiry = serverExpiry > 0 && serverExpiry <= Date.now() + PROACTIVE_REFRESH_LEAD_MS;
                    if (!stillNearExpiry || state.hasRefreshToken === false) {
                        setCsrfToken(state.csrfToken || '');
                        if (serverExpiry > 0) scheduleProactiveTokenRefresh(serverExpiry, state.hasRefreshToken);
                        return;
                    }
                } else if (state.hasRefreshToken === false) {
                    throw Object.assign(new Error('登录已失效，请重新登录。'), { sessionInvalid: true });
                }
                const refreshRes = await fetchWithTimeout(
                    `${API_BASE}/auth/refresh`,
                    { method: 'POST', credentials: 'same-origin', ...(signal ? { signal } : {}) },
                    AUTH_REFRESH_TIMEOUT_MS
                );
                assertCurrent();
                if (!refreshRes.ok) throw Object.assign(new Error(refreshRes.status === 401 ? '令牌刷新失败' : '认证服务暂时不可用，请稍后重试。'), { sessionInvalid: refreshRes.status === 401 });
                const refreshData = await refreshRes.json();
                assertCurrent();
                if (refreshData.csrfToken) setCsrfToken(refreshData.csrfToken);
                if (refreshData.tokenExpiresAt) scheduleProactiveTokenRefresh(refreshData.tokenExpiresAt);
            };
            if (window.Pivot.authSession) await window.Pivot.authSession.run(refresh);
            else await refresh();
            assertCurrent();
            isRefreshing = false;
            flushRefreshQueue();
            notifyAuthRefreshed();
            window.Pivot.authSession?.broadcast?.('refreshed', { tokenExpiresAt: tokenExpiresAtMs || null, hasRefreshToken: allowEarlyRefresh });
            return true;
        } catch (e) {
            isRefreshing = false;
            flushRefreshQueue(e);
            throw e;
        }
    }

    return new Promise((resolve, reject) => {
        refreshQueue.push({ resolve, reject });
    });
}

function flushRefreshQueue(error) {
    const queue = refreshQueue;
    refreshQueue = [];
    queue.forEach(({ resolve, reject }) => {
        if (error) reject(error);
        else resolve(true);
    });
}

function authHeaders(extra = {}) {
    // Cookie 由同源页面共享；sessionStorage 仅保留兼容副本，不能作为跨页权威。
    if (typeof document.cookie === 'string') {
        const cookie = document.cookie.split(';').map(part => part.trim()).find(part => part.startsWith('pivot_csrf_token='));
        setCsrfToken(cookie ? cookie.slice('pivot_csrf_token='.length) : '');
    }
    const headers = { ...extra };
    if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
    return headers;
}

async function authFetch(url, options = {}) {
    return apiFetch(url, options);
}

function resolveApiPath(url) {
    try {
        return new URL(url, window.location?.origin || 'http://localhost').pathname;
    } catch (e) {
        return String(url || '').split('?')[0];
    }
}

function isAuthLifecycleRequest(url) {
    const path = resolveApiPath(url);
    return path === `${API_BASE}/auth/login`
        || path === `${API_BASE}/auth/me`
        || path === `${API_BASE}/auth/logout`
        || path === `${API_BASE}/auth/register`
        || path === `${API_BASE}/auth/config`
        || path === `${API_BASE}/auth/refresh`;
}

function shouldPreRefreshBeforeRequest(url) {
    if (!currentUser || isAuthLifecycleRequest(url)) return false;
    const path = resolveApiPath(url);
    if (path === `${API_BASE}/auth/logout-all`) {
        return false;
    }
    return isRefreshing || isTokenNearExpiry();
}

function isRefreshableAuthCode(code) {
    return REFRESHABLE_AUTH_CODES.has(code);
}

function shouldRefreshAfterAuthFailure(res, data, url) {
    if (isAuthLifecycleRequest(url)) return false;
    if (res.status === 401) return isRefreshableAuthCode(data.code);
    if (res.status === 403) return data.code === CSRF_INVALID_CODE;
    return false;
}

function shouldEndSessionAfterRetry(res, data, url) {
    if (isAuthLifecycleRequest(url)) return false;
    return (res.status === 401 && isRefreshableAuthCode(data.code))
        || (res.status === 403 && data.code === CSRF_INVALID_CODE);
}

// 长时间验证只轮询已接纳的任务。短暂断网时重试读取，绝不重放提交。
async function fetchModelCheck(url, options) {
    const owner = currentUser;
    const epoch = sessionEpoch;
    const current = () => owner && owner === currentUser && epoch === sessionEpoch && !logoutPending && !options.signal?.aborted;
    const response = await apiFetch(url, { ...options, modelCheck: false, headers: { ...options.headers, Prefer: 'respond-async' } });
    if (!current()) throw new Error('当前账号已变更，请刷新后查看。');
    if (response.status !== 202) return response;
    const result = await response.clone().json();
    const learning = result.job?.id && result.scheduled;
    const taskId = learning ? result.job.id : result.task?.id;
    const stopAt = Date.now() + 2 * 60 * 60 * 1000;
    if (result.scheduled === false || learning && ['failed', 'validation_failed'].includes(result.job.status)) throw new Error('未完成学习，请在原任务中核对处理记录。');
    if (!taskId || learning && !['queued', 'analyzing', 'candidate_created'].includes(result.job.status)) return response;
    const statusUrl = API_BASE + (learning ? '/agents/learning/jobs/' : '/tools/tasks/') + encodeURIComponent(taskId);
    const read = { cache: 'no-store', backgroundPoll: true };
    let failures = 0;
    while (current()) {
        if (Date.now() >= stopAt) throw new Error('检查仍未结束，请稍后刷新任务记录查看结果。');
        await new Promise(resolve => setTimeout(resolve, failures ? 4000 : 1500));
        if (!current()) break;
        let status;
        try {
            status = await apiFetch(statusUrl, read);
            if (status.status >= 500) throw new Error('查询暂不可用');
        } catch (_) {
            if (++failures <= 3) continue;
            throw new Error('暂时无法确认后台进度，请稍后刷新查看结果。');
        }
        if (!status.ok || !current()) break;
        const { data } = await status.json();
        failures = 0;
        if (!current()) break;
        if (['queued', 'analyzing', 'working', 'candidate_created'].includes(data?.status)) continue;
        if (learning && ['completed', 'validating'].includes(data?.status)) return globalThis.Response.json({ scheduled: true, job: data });
        if (data?.status !== 'completed') throw new Error(data?.error?.message || '后台任务未完成，请检查任务记录后重试。');
        if (data.result?.failedCount) throw new Error('部分模型检查未完成，请刷新查看已保存的结果。');
        const final = await apiFetch(url, read);
        if (current()) return final;
        break;
    }
    throw new Error('无法继续读取任务进度，请刷新后核对当前账号和结果。');
}

async function apiFetch(url, options = {}) {
    if (options.modelCheck) return fetchModelCheck(url, options);
    const visit = window.Pivot.getModule?.('settings.audit')?.requestVisit?.(url, options.method);
    if (!visit) return fetchWithSession(url, options);
    try {
        const response = await fetchWithSession(url, {
            ...options, headers: { ...options.headers, 'X-Pivot-Settings-Visit': visit.id }
        });
        if (!response.ok && !options.signal?.aborted) visit.failed();
        return response;
    } catch (error) {
        if (!options.signal?.aborted && error.name !== 'AbortError') visit.failed();
        throw error;
    }
}

async function fetchWithSession(url, options) {
    const timeoutMs = resolveRequestTimeout(options);
    const { backgroundPoll = false, ...requestOptions } = options;
    const owner = currentUser;
    const stale = () => backgroundPoll && (!owner || currentUser !== owner || requestOptions.signal?.aborted);
    delete requestOptions.timeoutMs;
    delete requestOptions.modelCheck;
    const originalRequest = async () => {
        const headers = authHeaders(requestOptions.headers || {});
        if (stale() || (backgroundPoll && !headers['X-CSRF-Token'])) {
            throw new Error('当前会话不可用，已暂停后台请求。');
        }
        return fetchWithTimeout(url, { credentials: 'same-origin', ...requestOptions, headers }, timeoutMs);
    };

    // 唤醒切回前台或令牌临近过期/正在续期时，先等待单飞续期完成再发业务请求，避免抢跑触发瞬时 401 AUTH_MISSING。
    if (stale()) throw new Error('后台请求已停止。');
    if (shouldPreRefreshBeforeRequest(url) || (backgroundPoll && !authHeaders()['X-CSRF-Token'])) {
        try {
            await refreshAccessToken({ proactive: true });
        } catch (e) {
            if (e?.sessionInvalid && !stale()) handleUnauthorized();
            if (e?.sessionInvalid || e?.name === 'AbortError' || backgroundPoll) throw e;
        }
    }

    const lifecycleWrite = String(requestOptions.method || 'GET').toUpperCase() === 'POST'
        && ['/api/auth/login', '/api/auth/register', '/api/auth/logout', '/api/auth/logout-all'].includes(resolveApiPath(url));
    const res = lifecycleWrite && window.Pivot.authSession
        ? await window.Pivot.authSession.run(originalRequest) : await originalRequest();
    const data = (res.status === 401 || res.status === 403) ? await res.clone().json().catch(() => ({})) : {};

    if (stale()) return res;
    if (backgroundPoll && res.status === 401 && ['AUTH_IP_BINDING_REQUIRED', 'AUTH_IP_MISMATCH'].includes(data.code)) {
        handleUnauthorized();
        return res;
    }
    if (shouldRefreshAfterAuthFailure(res, data, url)) {
        try {
            await refreshAccessToken();
            const retryRes = await originalRequest();
            const retryData = (retryRes.status === 401 || retryRes.status === 403) ? await retryRes.clone().json().catch(() => ({})) : {};
            if (!stale() && (shouldEndSessionAfterRetry(retryRes, retryData, url) || (backgroundPoll && retryRes.status === 401))) {
                handleUnauthorized();
            }
            return retryRes;
        } catch (e) {
            if (e.sessionInvalid && !stale()) handleUnauthorized();
            throw e;
        }
    }

    return res;
}

let initialAuthPromise = null;

window.Pivot.api = {
    fetch: apiFetch,
    authFetch,
    authHeaders,
    refreshAccessToken,
    scheduleProactiveTokenRefresh,
    clearProactiveTokenRefresh,
    beginLogout() {
        logoutPending = true;
        sessionEpoch++;
        clearProactiveTokenRefresh();
    },
    isTokenNearExpiry,
    isTokenRefreshing,
    waitForInitialAuth: () => initialAuthPromise || Promise.resolve()
};
window.Pivot.permissions = {
    isAdminUser,
    isSuperAdminUser,
    getPermissionTier,
    getPermissionLabel
};

Object.defineProperties(window.Pivot.legacy, {
    API_BASE: { get: () => API_BASE },
    apiFetch: { get: () => apiFetch },
    authFetch: { get: () => authFetch },
    authHeaders: { get: () => authHeaders },
    currentUser: { get: () => currentUser, set: value => { currentUser = value; } },
    currentSessionId: { get: () => currentSessionId, set: value => { currentSessionId = value; } }
});

async function runCheckLogin(hasRetried = false) {
    if (logoutPending) return;
    const epoch = sessionEpoch;
    try {
        const res = await apiFetch(`${API_BASE}/auth/me`, { cache: 'no-store' });
        if (epoch !== sessionEpoch) return;
        if (res.ok) {
            const data = await res.json();
            if (epoch !== sessionEpoch) return;
            if (data.authenticated === false) {
                // 旧版服务没有此字段，仅在明确缺少续期凭证时跳过自动登录。
                if (!hasRetried && data.hasRefreshToken !== false && isRefreshableAuthCode(data.code)) {
                    try {
                        await refreshAccessToken();
                        return runCheckLogin(true);
                    } catch (e) {
                        if (e.sessionInvalid) handleUnauthorized();
                        return;
                    }
                }
                handleUnauthorized();
                return;
            }
            if (data.csrfToken) setCsrfToken(data.csrfToken);
            if (data.tokenExpiresAt) scheduleProactiveTokenRefresh(data.tokenExpiresAt, data.hasRefreshToken);
            currentUser = data.user;
            authFailureHandled = false;
            if (window.Pivot.legacy.showApp) window.Pivot.legacy.showApp();
        } else if (res.status === 401) {
            handleUnauthorized();
        }
    } catch (e) {
        console.error('自动登录失败:', e);
        if (e.sessionInvalid) handleUnauthorized();
    }
}

async function checkLogin(hasRetried = false) {
    if (!hasRetried && initialAuthPromise) return initialAuthPromise;
    const task = runCheckLogin(hasRetried);
    if (!hasRetried) {
        const pending = task.finally(() => {
            if (initialAuthPromise === pending) initialAuthPromise = null;
        });
        initialAuthPromise = pending;
        return initialAuthPromise;
    }
    return task;
}

function handleUnauthorized(options = {}) {
    sessionEpoch++;
    const hadSession = Boolean(currentUser);
    clearProactiveTokenRefresh();
    if (!options?.fromBroadcast && hadSession) {
        window.Pivot.authSession?.broadcast?.('logout');
    }
    window.Pivot?.moduleApi?.('settings.audit')?.reset?.();
    window.Pivot?.moduleApi?.('settings.runtime')?.resetAccount?.();
    window.Pivot?.moduleApi?.('apps.policyReview')?.reset?.();
    window.Pivot?.moduleApi?.('apps.officialWriting')?.reset?.();
    window.Pivot?.moduleApi?.('rag.documents')?.onWorkspaceClose?.();
    window.Pivot?.moduleApi?.('knowledge.product')?.resetAccount?.();
    currentUser = null;
    currentSessionId = null;
    localStorage.removeItem('pivot_token');
    try {
        localStorage.removeItem('pivot_official_writing_state_v1');
        localStorage.removeItem('pivot_official_writing_library_v2');
    } catch (_) {}
    setCsrfToken('');
    if (window.Pivot.legacy.closeAgentRealtime) window.Pivot.legacy.closeAgentRealtime();
    if (window.Pivot.legacy.stopAnnouncements) window.Pivot.legacy.stopAnnouncements();
    if (authFailureHandled) return;
    authFailureHandled = true;
    if (window.Pivot.legacy.showAuth) window.Pivot.legacy.showAuth();
}

if (window.Pivot.authSession?.subscribe) {
    window.Pivot.authSession.subscribe(event => {
        if (!event || logoutPending) return;
        if (event.type === 'logout') {
            if (currentUser || initialAuthPromise || isRefreshing) handleUnauthorized({ fromBroadcast: true });
            return;
        }
        if (currentUser && event.type === 'refreshed') {
            authHeaders();
            if (event.tokenExpiresAt) scheduleProactiveTokenRefresh(event.tokenExpiresAt, event.hasRefreshToken);
            notifyAuthRefreshed();
        }
    });
}

function setCsrfToken(value) {
    csrfToken = value || '';
    if (csrfToken) {
        authFailureHandled = false;
        sessionStorage.setItem('pivot_csrf_token', csrfToken);
    } else {
        sessionStorage.removeItem('pivot_csrf_token');
    }
}
