'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const rateLimit = require('express-rate-limit');
const { asyncHandler, getClientIp } = require('../http');
const { applyAppVersionTemplate } = require('../version');
const { createRateLimitStore } = require('../services/rate-limit-store');

const SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{24,96}$/;

function registerArtifactSharePage(app, version) {
    const sharePageLimiter = rateLimit({
        store: createRateLimitStore('http:artifact-shared-page'),
        windowMs: 60 * 1000,
        max: 60,
        keyGenerator: req => getClientIp(req),
        message: '公开分享页面访问过于频繁，请稍后再试。'
    });
    app.get('/artifacts/shared/:shareId', sharePageLimiter, asyncHandler(async (req, res) => {
        res.setHeader('Cache-Control', 'private, no-store');
        if (!SHARE_TOKEN_PATTERN.test(String(req.params?.shareId || '').trim())) {
            return res.status(404).type('text/plain; charset=utf-8').send('分享链接无效或不存在。');
        }
        const template = await fs.readFile(path.resolve(__dirname, '../../client/artifact-share.html'), 'utf8');
        res.type('html').send(applyAppVersionTemplate(template, version));
    }));
}

module.exports = { registerArtifactSharePage };
