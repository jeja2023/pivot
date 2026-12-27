/* 认证路由模块 Authentication Routes */
const express = require('express');
const {
    register,
    login,
    refreshTokens,
    getCookie,
    AUTH_COOKIE_NAME,
    REFRESH_COOKIE_NAME,
    DEVICE_COOKIE_NAME,
    CSRF_COOKIE_NAME,
    ACCESS_COOKIE_OPTIONS,
    REFRESH_COOKIE_OPTIONS,
    DEVICE_COOKIE_OPTIONS,
    CLEAR_COOKIE_OPTIONS,
    CLEAR_REFRESH_COOKIE_OPTIONS,
    CLEAR_DEVICE_COOKIE_OPTIONS,
    CLEAR_LEGACY_REFRESH_COOKIE_OPTIONS,
    CLEAR_CSRF_COOKIE_OPTIONS,
    generateCsrfToken,
    generateDeviceId,
    resolveAuthenticatedUserAsync,
    hashRefreshToken,
    getSessionClientIp
} = require('../auth');
const { asyncHandler } = require('../http');
const { query, queryOne, execute, transaction } = require('../db/client');
const crypto = require('crypto');
const { revokeRealtimeSessions } = require('../services/realtime-session');
const { hashApiKey, previewApiKey } = require('../auth');
const { getApiAccessSetting } = require('../services/api-access-settings');
const { isSuperAdmin } = require('../permissions');
const { getBeijingTimestamp } = require('../time');
const { connectionFailure } = require('../services/database-poll');
const { getClientDownloads: readClientDownloads } = require('../services/client-downloads');

const jwt = require('jsonwebtoken');

function readTokenExpiresAtMs(token) {
    const exp = Number(jwt.decode(String(token || ''))?.exp);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
}

function createAuthRouter({
    authMiddleware,
    loginLimiter,
    loginAccountLimiter,
    registerLimiter,
    isPublicRegistrationEnabled,
    logAction,
    publicUrl,
    getClientDownloads = readClientDownloads
}) {
    const router = express.Router();
    const effectiveRegisterLimiter = registerLimiter || ((_req, _res, next) => next());

    router.post('/auth/register', effectiveRegisterLimiter, asyncHandler(async (req, res) => {
        if (!isPublicRegistrationEnabled()) {
            logAction(req, '注册拦截', `尝试注册账号: ${req.body?.username || '-'}`);
            return res.status(403).json({ error: '当前已关闭公开注册，请联系管理员创建账号' });
        }
        const { username, password, nickname, unit } = req.body;
        try {
            const user = await register(username, password, nickname, unit);
            logAction(req, '用户注册', `注册账号: ${username}`, { objectType: 'users', objectId: user.id });
            res.json(user);
        } catch (e) {
            if (e.status === 400) {
                logAction(req, '用户注册失败', `注册账号: ${username || '-'}，原因: ${e.message}`);
                return res.status(400).json({ error: e.message });
            }
            throw e;
        }
    }));

    router.get('/auth/config', asyncHandler(async (req, res) => {
        // Docker 环境默认禁用客户端下载（因为镜像中不包含 .exe）
        const enableDesktopDownload = process.env.ENABLE_DESKTOP_DOWNLOAD === 'true';
        res.set('Cache-Control', 'no-store');
        res.json({
            allowPublicRegistration: isPublicRegistrationEnabled(),
            publicUrl: publicUrl,
            desktopDownloadEnabled: enableDesktopDownload,
            clientDownloads: await getClientDownloads({ desktopEnabled: enableDesktopDownload })
        });
    }));

    const effectiveLoginAccountLimiter = loginAccountLimiter || ((_req, _res, next) => next());

    router.post('/auth/login', loginLimiter, effectiveLoginAccountLimiter, asyncHandler(async (req, res) => {
        try {
            const previousAuth = await resolveAuthenticatedUserAsync(req);
            const deviceId = getCookie(req, DEVICE_COOKIE_NAME) || generateDeviceId();
            const data = await login(req.body.username, req.body.password, { deviceId, clientIp: getSessionClientIp(req) });
            if (previousAuth?.user) await require('../repositories/web-local-helper').revoke(previousAuth.user.id, { browserKey: require('../services/helper-browser-key').helperBrowserKey(req, previousAuth.user) });
            req.user = data.user;
            if (res.destroyed || req.operationAudit?.disconnected) {
                logAction(req, '用户登录', '账号验证已通过，连接中断，无法确认登录响应送达', {
                    result: 'interrupted', reason: 'CLIENT_CLOSED'
                });
                req.operationAudit?.settle?.({ aborted: true });
                return;
            }
            logAction(req, '用户登录', '登录成功', { result: 'success' });
            
            // 设置两个 Cookie
            res.setHeader('Clear-Site-Data', '"cache"');
            res.cookie(AUTH_COOKIE_NAME, data.accessToken, ACCESS_COOKIE_OPTIONS);
            res.clearCookie(REFRESH_COOKIE_NAME, CLEAR_LEGACY_REFRESH_COOKIE_OPTIONS);
            res.cookie(REFRESH_COOKIE_NAME, data.refreshToken, REFRESH_COOKIE_OPTIONS);
            res.cookie(DEVICE_COOKIE_NAME, deviceId, DEVICE_COOKIE_OPTIONS);
            const csrfToken = generateCsrfToken();
            res.cookie(CSRF_COOKIE_NAME, csrfToken, {
                sameSite: 'lax',
                path: '/',
                secure: process.env.COOKIE_SECURE === 'true',
                maxAge: ACCESS_COOKIE_OPTIONS.maxAge
            });
            
            res.json({ 
                user: data.user,
                csrfToken,
                tokenExpiresAt: readTokenExpiresAtMs(data.accessToken)
            });
        } catch (e) {
            if (e.securityConfirmationPending) throw e;
            if (e.code === 'AUTH_SERVICE_UNAVAILABLE' || connectionFailure(e)) {
                const message = '认证服务暂时不可用，请稍后重试。';
                logAction(req, '登录失败', message, { result: 'failed', reason: 'AUTH_SERVICE_UNAVAILABLE' });
                return res.status(503).json({ error: message, code: 'AUTH_SERVICE_UNAVAILABLE' });
            }
            const busy = e.code === 'AUTH_HASH_BUSY' || e.code === 'AUTH_HASH_UNAVAILABLE';
            logAction(req, '登录失败', `账号: ${req.body?.username || '-'}，原因: ${e.message}`, { result: busy ? 'failed' : 'denied' });
            if (busy) return res.status(503).json({ error: e.message, code: e.code });
            res.status(401).json({ error: e.message });
        }
    }));

    router.post('/auth/refresh', asyncHandler(async (req, res) => {
        const refreshToken = getCookie(req, REFRESH_COOKIE_NAME);
        if (!refreshToken) {
            return res.status(401).json({ error: '缺失刷新令牌', code: 'REFRESH_TOKEN_MISSING' });
        }

        try {
            const deviceId = getCookie(req, DEVICE_COOKIE_NAME) || generateDeviceId();
            const data = await refreshTokens(refreshToken, { deviceId, clientIp: getSessionClientIp(req) });
            res.cookie(AUTH_COOKIE_NAME, data.accessToken, ACCESS_COOKIE_OPTIONS);
            res.clearCookie(REFRESH_COOKIE_NAME, CLEAR_LEGACY_REFRESH_COOKIE_OPTIONS);
            res.cookie(REFRESH_COOKIE_NAME, data.refreshToken, REFRESH_COOKIE_OPTIONS);
            res.cookie(DEVICE_COOKIE_NAME, deviceId, DEVICE_COOKIE_OPTIONS);
            const csrfToken = generateCsrfToken();
            res.cookie(CSRF_COOKIE_NAME, csrfToken, {
                sameSite: 'lax',
                path: '/',
                secure: process.env.COOKIE_SECURE === 'true',
                maxAge: ACCESS_COOKIE_OPTIONS.maxAge
            });
            res.json({ success: true, csrfToken, tokenExpiresAt: readTokenExpiresAtMs(data.accessToken) });
        } catch (e) {
            if (e.code !== 'REFRESH_TOKEN_INVALID') return res.status(503).json({ error: '认证服务暂时不可用，请稍后重试。', code: 'AUTH_SERVICE_UNAVAILABLE' });
            res.clearCookie(AUTH_COOKIE_NAME, CLEAR_COOKIE_OPTIONS);
            res.clearCookie(REFRESH_COOKIE_NAME, CLEAR_REFRESH_COOKIE_OPTIONS);
            res.clearCookie(DEVICE_COOKIE_NAME, CLEAR_DEVICE_COOKIE_OPTIONS);
            res.status(401).json({ error: e.message, code: 'REFRESH_TOKEN_INVALID' });
        }
    }));

    router.get('/auth/me', asyncHandler(async (req, res) => {
        res.setHeader('Cache-Control', 'private, no-store');
        const auth = await resolveAuthenticatedUserAsync(req);
        // 只提示本次请求是否带有续期凭证。有效性仍由续期接口验证。
        const hasRefreshToken = Boolean(getCookie(req, REFRESH_COOKIE_NAME));
        if (!auth.user) {
            return res.json({ authenticated: false, code: auth.code, hasRefreshToken });
        }

        const existingCsrf = getCookie(req, CSRF_COOKIE_NAME);
        const csrfToken = /^[A-Za-z0-9_-]{32}$/.test(existingCsrf || '') ? existingCsrf : generateCsrfToken();
        res.cookie(CSRF_COOKIE_NAME, csrfToken, {
            sameSite: 'lax',
            path: '/',
            secure: process.env.COOKIE_SECURE === 'true',
            maxAge: ACCESS_COOKIE_OPTIONS.maxAge
        });
        res.json({ authenticated: true, user: auth.user, csrfToken, tokenExpiresAt: readTokenExpiresAtMs(auth.token), hasRefreshToken });
    }));

    router.post('/auth/logout', asyncHandler(async (req, res) => {
        res.setHeader('Clear-Site-Data', '"cache"');
        try {
            const auth = await resolveAuthenticatedUserAsync(req);
            if (auth?.user) {
                req.user = auth.user;
                await require('../repositories/web-local-helper').revoke(auth.user.id, { browserKey: require('../services/helper-browser-key').helperBrowserKey(req, auth.user) });
                revokeRealtimeSessions(auth.user.id, { token: auth.token });
                logAction(req, '用户退出', '退出登录');
            }
        } catch (_) {}
        
        // 尝试从 Cookie 中获取并删除数据库中的 Refresh Token
        const refreshToken = getCookie(req, REFRESH_COOKIE_NAME);
        if (refreshToken) {
            try {
                await execute('DELETE FROM refresh_tokens WHERE token = ?', [hashRefreshToken(refreshToken)]);
            } catch (_) {}
        }

        res.clearCookie(AUTH_COOKIE_NAME, CLEAR_COOKIE_OPTIONS);
        res.clearCookie(REFRESH_COOKIE_NAME, CLEAR_REFRESH_COOKIE_OPTIONS);
        res.clearCookie(DEVICE_COOKIE_NAME, CLEAR_DEVICE_COOKIE_OPTIONS);
        res.clearCookie(REFRESH_COOKIE_NAME, CLEAR_LEGACY_REFRESH_COOKIE_OPTIONS);
        res.clearCookie(CSRF_COOKIE_NAME, CLEAR_CSRF_COOKIE_OPTIONS);
        res.json({ success: true });
    }));

    router.post('/auth/logout-all', authMiddleware, asyncHandler(async (req, res) => {
        res.setHeader('Clear-Site-Data', '"cache"');
        await require('../repositories/web-local-helper').revoke(req.user.id);
        await transaction(async trx => {
            await trx.execute('UPDATE users SET token_version = COALESCE(token_version, 0) + 1 WHERE id = ?', [req.user.id]);
            await trx.execute('DELETE FROM refresh_tokens WHERE user_id = ?', [req.user.id]);
            await logAction.inTransaction?.(trx, req, '退出所有设备', '已撤销当前账号的访问令牌和刷新令牌');
        });
        if (!logAction.inTransaction) logAction(req, '退出所有设备', '已撤销当前账号的访问令牌和刷新令牌');
        revokeRealtimeSessions(req.user.id);
        res.clearCookie(AUTH_COOKIE_NAME, CLEAR_COOKIE_OPTIONS);
        res.clearCookie(REFRESH_COOKIE_NAME, CLEAR_REFRESH_COOKIE_OPTIONS);
        res.clearCookie(DEVICE_COOKIE_NAME, CLEAR_DEVICE_COOKIE_OPTIONS);
        res.clearCookie(REFRESH_COOKIE_NAME, CLEAR_LEGACY_REFRESH_COOKIE_OPTIONS);
        res.clearCookie(CSRF_COOKIE_NAME, CLEAR_CSRF_COOKIE_OPTIONS);
        res.json({ success: true });
    }));

    // --- API Key 管理 ---
    router.get('/auth/keys', authMiddleware, asyncHandler(async (req, res) => {
        const maxOutputExpr = "GREATEST(COALESCE(output_tokens, 0), COALESCE(usage_tokens, 0) - COALESCE(input_tokens, 0))";
        const keys = await query(`
            SELECT id, name, key_preview, created_at, last_used_at, status, usage_tokens,
                   scopes, expires_at,
                   COALESCE(input_tokens, 0) AS input_tokens,
                   ${maxOutputExpr} AS output_tokens
            FROM api_keys
            WHERE user_id = ?
            ORDER BY created_at DESC
        `, [req.user.id]);
        res.json({
            apiAccessEnabled: getApiAccessSetting(),
            keys: keys.map(k => ({ ...k, key: k.key_preview || 'sk-****' }))
        });
    }));

    router.post('/auth/keys', authMiddleware, asyncHandler(async (req, res) => {
        if (!getApiAccessSetting()) {
            return res.status(403).json({ error: 'API 接入已由管理员关闭，暂不能创建新密钥' });
        }
        const { name } = req.body;
        const expiresAtInput = req.body?.expiresAt ?? req.body?.expires_at;
        const expiresInDays = req.body?.expiresInDays ?? req.body?.expires_in_days;
        let expiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
        if (expiresInDays === 'never' || expiresInDays === 0 || expiresAtInput === null || expiresAtInput === 'never') {
            expiresAt = null;
        } else if (expiresInDays !== undefined && expiresInDays !== null && expiresInDays !== '') {
            const days = Math.floor(Number(expiresInDays));
            if (!Number.isFinite(days) || days < 1 || days > 3650) {
                return res.status(400).json({ error: '有效天数必须在 1 到 3650 天之间' });
            }
            expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
        } else if (expiresAtInput) {
            const parsed = new Date(expiresAtInput);
            if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now() || parsed.getTime() > Date.now() + 3650 * 24 * 60 * 60 * 1000) {
                return res.status(400).json({ error: 'API Key 有效期必须在有效时间范围内' });
            }
            expiresAt = parsed;
        }
        const key = 'sk-' + crypto.randomBytes(24).toString('hex');
        const expiryDesc = expiresAt ? getBeijingTimestamp(expiresAt) : '永久有效';
        const created = await transaction(async trx => {
            const row = await trx.queryOne('INSERT INTO api_keys (user_id, name, key_hash, key_preview, key, scopes, expires_at) VALUES (?, ?, ?, ?, NULL, ?, ?) RETURNING id', [
                req.user.id, name || '未命名密钥', hashApiKey(key), previewApiKey(key), 'openai', expiresAt ? expiryDesc : null
            ]);
            await logAction.inTransaction?.(trx, req, '创建 API Key', `编号: ${row.id}，有效期: ${expiryDesc}`, { objectType: 'keys', objectId: row.id });
            return row;
        });
        if (!logAction.inTransaction) logAction(req, '创建 API Key', `编号: ${created.id}，有效期: ${expiryDesc}`);
        res.json({
            key,
            name: name || '未命名密钥',
            expires_at: expiresAt ? getBeijingTimestamp(expiresAt) : null
        });
    }));

    router.delete('/auth/keys/:id', authMiddleware, asyncHandler(async (req, res) => {
        const targetUserId = isSuperAdmin(req.user) ? null : req.user.id;
        const key = targetUserId
            ? await queryOne('SELECT id, user_id FROM api_keys WHERE id = ? AND user_id = ?', [req.params.id, targetUserId])
            : await queryOne('SELECT id, user_id FROM api_keys WHERE id = ?', [req.params.id]);
        if (!key) return res.status(404).json({ error: '密钥不存在' });

        const changes = await transaction(async trx => {
            await trx.execute('UPDATE api_call_logs SET api_key_id = NULL WHERE api_key_id = ?', [key.id]);
            const count = await trx.execute('DELETE FROM api_keys WHERE id = ?', [key.id]);
            if (count) await logAction.inTransaction?.(trx, req, '删除 API Key', `编号: ${key.id}，归属用户ID: ${key.user_id}`);
            return count;
        });
        if (changes === 0) return res.status(404).json({ error: '密钥不存在' });
        if (!logAction.inTransaction) logAction(req, '删除 API Key', `编号: ${key.id}，归属用户ID: ${key.user_id}`);
        res.json({ success: true });
    }));

    return router;
}

module.exports = { createAuthRouter };
