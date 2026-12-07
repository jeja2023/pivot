'use strict';

const {
    SANDBOX_RUNNER_HTML,
    buildAllowedAssetMap,
    buildSandboxRunnerCsp,
    isValidSandboxHost,
    resolveSandboxAssetFile
} = require('../services/sandbox-preview-assets');

// 无同源权限的隔离沙箱页仅通过白名单只读访问内置离线前端库，不改变站内其它资源的跨源策略。
function registerSandboxPreviewAssets(app) {
    const allowedAssets = buildAllowedAssetMap();
    app.get('/common/sandbox-runner.html', (req, res) => {
        const host = String(req.get('host') || '').trim();
        if (!isValidSandboxHost(host)) {
            return res.status(400).type('text/plain').send('Invalid host');
        }
        res.setHeader('Content-Security-Policy', buildSandboxRunnerCsp(host));
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.type('html').send(SANDBOX_RUNNER_HTML);
    });
    app.get('/common/sandbox-assets/{*assetPath}', (req, res) => {
        const asset = resolveSandboxAssetFile(allowedAssets, req.params.assetPath);
        if (!asset) {
            return res.status(404).type('text/plain').send('Sandbox offline asset not found');
        }
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        if (asset.mimeType) res.setHeader('Content-Type', asset.mimeType);
        return res.sendFile(asset.filePath);
    });
}

module.exports = { buildAllowedAssetMap, registerSandboxPreviewAssets };
