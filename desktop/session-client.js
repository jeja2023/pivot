/**
 * Desktop 主进程会话请求客户端。
 *
 * 保持网络会话、Cookie、CSRF 同步、隐身签名与 401 自动续期均在 Electron 主进程内完成，
 * 供持久化本机 MCP 连接器与服务端通信，避免向渲染进程暴露敏感凭据。
 */
const crypto = require('crypto');

const REFRESHABLE_AUTH_CODES = new Set(['TOKEN_EXPIRED', 'AUTH_MISSING', 'TOKEN_INVALID']);

function needsSessionRefresh(status, code) {
    return (status === 401 && REFRESHABLE_AUTH_CODES.has(code))
        || (status === 403 && code === 'CSRF_INVALID');
}

function parseSetCookie(headerLine, targetOrigin) {
    const parts = String(headerLine || '').split(';').map(part => part.trim()).filter(Boolean);
    if (!parts.length) return null;
    const eqIndex = parts[0].indexOf('=');
    if (eqIndex <= 0) return null;
    const name = parts[0].slice(0, eqIndex).trim();
    const value = parts[0].slice(eqIndex + 1).trim();
    const cookie = { url: targetOrigin, name, value, path: '/' };
    for (let index = 1; index < parts.length; index += 1) {
        const segment = parts[index];
        const sep = segment.indexOf('=');
        const attrName = (sep === -1 ? segment : segment.slice(0, sep)).trim().toLowerCase();
        const attrValue = sep === -1 ? '' : segment.slice(sep + 1).trim();
        if (attrName === 'path' && attrValue) cookie.path = attrValue;
        else if (attrName === 'httponly') cookie.httpOnly = true;
        else if (attrName === 'secure') cookie.secure = true;
        else if (attrName === 'samesite' && attrValue) {
            const lower = attrValue.toLowerCase();
            if (lower === 'lax') cookie.sameSite = 'lax';
            else if (lower === 'strict') cookie.sameSite = 'strict';
            else if (lower === 'none') cookie.sameSite = 'no_restriction';
        } else if (attrName === 'max-age') {
            const seconds = Number(attrValue);
            if (Number.isFinite(seconds)) cookie.expirationDate = Math.floor(Date.now() / 1000) + seconds;
        } else if (attrName === 'expires' && cookie.expirationDate === undefined) {
            const ts = Date.parse(attrValue);
            if (Number.isFinite(ts)) cookie.expirationDate = Math.floor(ts / 1000);
        }
    }
    return cookie;
}

function readSetCookieHeaders(headers) {
    if (!headers) return [];
    if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
    const single = typeof headers.get === 'function' ? headers.get('set-cookie') : '';
    return single ? [single] : [];
}

function createDesktopSessionClient(options = {}) {
    const getTargetUrl = typeof options.getTargetUrl === 'function' ? options.getTargetUrl : () => '';
    const getSession = typeof options.getSession === 'function' ? options.getSession : () => null;
    const getStealthSecret = typeof options.getStealthSecret === 'function' ? options.getStealthSecret : () => '';
    const getUserAgent = typeof options.getUserAgent === 'function'
        ? options.getUserAgent
        : () => `PivotDesktop Electron/${process.versions?.electron || '0.0.0'}`;
    const refreshAuth = typeof options.refreshAuth === 'function' ? options.refreshAuth : null;
    let refreshPromise = null;
    let pausedSession = null;

    function applyCommonHeaders(headers, targetUrl) {
        const ua = String(getUserAgent() || '').trim();
        if (ua) headers['User-Agent'] = ua;
        const secret = String(getStealthSecret(targetUrl) || '').trim();
        if (secret) {
            const timestamp = Date.now().toString();
            headers['X-Pivot-Stealth-Time'] = timestamp;
            headers['X-Pivot-Stealth-Token'] = crypto.createHmac('sha256', secret).update(timestamp).digest('hex');
        }
    }

    async function persistCookiesFromResponse(activeSession, response, targetOrigin) {
        if (typeof activeSession?.cookies?.set !== 'function') return;
        for (const line of readSetCookieHeaders(response?.headers)) {
            const parsed = parseSetCookie(line, targetOrigin);
            if (!parsed) continue;
            try {
                if (parsed.expirationDate !== undefined && parsed.expirationDate <= Math.floor(Date.now() / 1000)) {
                    await activeSession.cookies.remove?.(targetOrigin, parsed.name);
                } else {
                    await activeSession.cookies.set(parsed);
                }
            } catch (_) {}
        }
    }

    async function refreshSessionAuth(targetOrigin) {
        if (refreshPromise) return refreshPromise;
        refreshPromise = (async () => {
            if (refreshAuth) {
                try {
                    const handled = await refreshAuth();
                    if (handled) return true;
                } catch (_) {}
            }
            const activeSession = getSession();
            if (!activeSession?.cookies?.get) return false;
            const refreshUrl = new URL('/api/auth/refresh', `${targetOrigin}/`);
            const authCookies = await activeSession.cookies.get({ url: refreshUrl.toString() }).catch(() => []);
            if (!authCookies.some(cookie => cookie.name === 'pivot_refresh_token' && cookie.value)) return false;
            const headers = { Accept: 'application/json', Cookie: authCookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ') };
            applyCommonHeaders(headers, refreshUrl.toString());
            const refreshResponse = await fetch(refreshUrl, {
                method: 'POST',
                headers,
                signal: AbortSignal.timeout(15000)
            });
            await persistCookiesFromResponse(activeSession, refreshResponse, targetOrigin);
            return refreshResponse.status >= 200 && refreshResponse.status < 300;
        })().catch(() => false).finally(() => {
            refreshPromise = null;
        });
        return refreshPromise;
    }

    // 用本地摘要识别仍未轮换的会话，避免失效会话持续触发 401/403 轮询。
    function sessionVersion(origin, cookies) {
        const access = cookies.find(cookie => cookie.name === 'pivot_access_token')?.value;
        const csrf = cookies.find(cookie => cookie.name === 'pivot_csrf_token')?.value;
        if (!access || !csrf) return null;
        return crypto.createHash('sha256').update(JSON.stringify([origin, access, csrf])).digest('hex');
    }

    // 未登录时仅检查本地会话；页面登录或正常续期后，下次轮询自动恢复。
    async function canPoll() {
        try {
            const target = new URL(getTargetUrl());
            const cookies = await getSession().cookies.get({ url: target.origin });
            const version = sessionVersion(target.origin, cookies);
            return Boolean(version && version !== pausedSession);
        } catch (_) {
            return false;
        }
    }

    async function performRequest(target, endpoint, reqOptions = {}) {
        const url = new URL(endpoint, `${target.origin}/`);
        if (reqOptions.query && typeof reqOptions.query === 'object') {
            Object.entries(reqOptions.query).forEach(([key, value]) => {
                if (value !== undefined && value !== null && String(value) !== '') url.searchParams.set(key, String(value));
            });
        }
        const headers = { Accept: 'application/json' };
        let cookies = [];
        if (reqOptions.body !== undefined) headers['Content-Type'] = 'application/json';
        try {
            const activeSession = getSession();
            cookies = activeSession ? await activeSession.cookies.get({ url: target.origin }) : [];
            if (cookies.length) {
                headers.Cookie = cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
                // 主进程 fetch 不会像渲染器请求一样自动从 Cookie 同步 CSRF header。
                const csrfCookie = cookies.find(cookie => cookie.name === 'pivot_csrf_token');
                if (csrfCookie?.value) headers['X-CSRF-Token'] = csrfCookie.value;
            }
        } catch (_) {}
        applyCommonHeaders(headers, url.toString());
        const response = await fetch(url, {
            method: String(reqOptions.method || 'GET').toUpperCase(),
            headers,
            body: reqOptions.body === undefined ? undefined : JSON.stringify(reqOptions.body),
            signal: AbortSignal.timeout(Number(reqOptions.timeoutMs) || 30000)
        });
        if (reqOptions.stream === true && response.status >= 200 && response.status < 300) {
            return { status: response.status, body: response.body, headers: Object.fromEntries(response.headers.entries()) };
        }
        let data = {};
        try { data = await response.json(); } catch (_) { data = { error: await response.text().catch(() => '') }; }
        if (needsSessionRefresh(response.status, data?.code)
            || (response.status === 401 && ['AUTH_IP_BINDING_REQUIRED', 'AUTH_IP_MISMATCH'].includes(data?.code))) {
            pausedSession = sessionVersion(target.origin, cookies);
        } else if (pausedSession && response.status >= 200 && response.status < 300
            && pausedSession === sessionVersion(target.origin, cookies)) {
            pausedSession = null;
        }
        return { status: response.status, data, headers: Object.fromEntries(response.headers.entries()) };
    }

    async function request(reqOptions = {}) {
        const target = new URL(getTargetUrl());
        const endpoint = String(reqOptions.path || '').startsWith('/') ? String(reqOptions.path) : `/${String(reqOptions.path || '')}`;
        const result = await performRequest(target, endpoint, reqOptions);
        const code = String(result.data?.code || '');
        const shouldRefresh = endpoint !== '/api/auth/refresh' && needsSessionRefresh(result.status, code);
        if (shouldRefresh) {
            const refreshed = await refreshSessionAuth(target.origin);
            if (refreshed) return performRequest(target, endpoint, reqOptions);
        }
        return result;
    }

    return { canPoll, request };
}

module.exports = { createDesktopSessionClient };
