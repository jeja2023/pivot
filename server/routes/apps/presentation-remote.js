'use strict';

/**
 * 演示文稿远程投屏公开读取路由（含独立限流保护）。
 */
const rateLimit = require('express-rate-limit');
const { getClientIp } = require('../../http');
const { createRateLimitStore } = require('../../services/rate-limit-store');
const { getPresentationRemoteState, getPresentationRemoteAsset } = require('../../services/presentations/presentation-service');
const { loadCatalog: loadIconCatalog } = require('../../services/presentations/presentation-icons');

function registerPresentationRemoteRoutes(router, { asyncHandler, contentDisposition }) {
    const remoteStateLimiter = rateLimit({
        store: createRateLimitStore('apps:presentation-remote'),
        windowMs: 60 * 1000,
        max: 240,
        keyGenerator: req => getClientIp(req),
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: '远程演示访问过于频繁，请稍后重试。', code: 'PRESENTATION_REMOTE_RATE_LIMITED' }
    });
    router.get('/apps/presentations/remote/icons', remoteStateLimiter, (_req, res) => {
        const catalog = loadIconCatalog();
        res.set({ 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' }).json({
            viewBox: catalog.viewBox || '0 0 24 24',
            icons: catalog.icons || {}
        });
    });
    router.get('/apps/presentations/remote/:token/state', remoteStateLimiter, asyncHandler(async (req, res) => {
        const remote = await getPresentationRemoteState(req.params.token);
        if (!remote) return res.status(404).json({ error: '远程演示链接不存在、已关闭或已过期。', code: 'PRESENTATION_REMOTE_SESSION_NOT_FOUND' });
        res.setHeader('Cache-Control', 'no-store');
        res.json({ remote });
    }));
    router.get('/apps/presentations/remote/:token/assets', remoteStateLimiter, asyncHandler(async (req, res) => {
        const asset = await getPresentationRemoteAsset(req.params.token, req.query.ref);
        if (!asset) return res.status(404).json({ error: '远程演示素材不存在、无权访问或链接已过期。' });
        res.setHeader('Content-Type', asset.mimeType);
        res.setHeader('Content-Disposition', contentDisposition(asset.filename));
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.send(asset.buffer);
    }));
}

module.exports = { registerPresentationRemoteRoutes };
