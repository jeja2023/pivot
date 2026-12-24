'use strict';

const fs = require('node:fs');
const path = require('node:path');

const CLIENT_ROOT = path.resolve(__dirname, '../../client');
const SANDBOX_VENDOR_ROOT = path.join(CLIENT_ROOT, 'common', 'vendor', 'sandbox');
const PROVENANCE_PATH = path.join(SANDBOX_VENDOR_ROOT, 'provenance.json');

const MODEL_ASSETS = Object.freeze({
    'model/theme.css': 'common/styles/theme.css',
    'model/viewer.css': 'common/sandbox-model-viewer.css',
    'model/viewer.mjs': 'common/sandbox-model-viewer.mjs',
    'model/studio.mjs': 'common/sandbox-model-studio.mjs',
    'model/geometry.mjs': 'common/sandbox-model-geometry.mjs',
    ...Object.fromEntries(['policy.js', 'formats.mjs', 'budget.mjs', 'codecs.mjs', 'gltf.mjs', 'worker.mjs',
        'import.mjs', 'export.mjs', 'mount.mjs', 'interaction.mjs', 'quality.mjs', 'still.mjs',
        'scene.js', 'solids.mjs', 'construction.mjs', 'scene-editor.mjs', 'terrain.mjs', 'resources.mjs', 'library.mjs',
        'assistant.mjs', 'scene-tree.mjs', 'changes.mjs',
        'surfaces.mjs', 'cinema.mjs', 'camera.mjs', 'rig.mjs', 'dialogue.mjs', 'environment.mjs',
        'inspection.mjs', 'delivery.mjs',
        'tour.mjs', 'tour-render.mjs', 'film.mjs', 'lens.mjs', 'performance.mjs'].map(file =>
        ['model/sandbox-model-' + file, 'common/sandbox-model-' + file]))
});

const LEGACY_VENDOR_FILES = Object.freeze({
    'echarts/echarts.min.js': 'common/vendor/echarts.min.js',
    'mermaid/mermaid.min.js': 'common/vendor/mermaid/11.17.2/mermaid.min.js',
    'katex/katex.min.js': 'common/vendor/katex.min.js',
    'katex/katex.min.css': 'common/vendor/katex.min.css',
    'marked/marked.min.js': 'common/vendor/marked.min.js',
    'dompurify/purify.min.js': 'common/vendor/purify.min.js',
    'highlight.js/highlight.min.js': 'common/vendor/highlight.min.js',
    'highlight.js/github-dark.min.css': 'common/vendor/github-dark.min.css'
});

const MIME_BY_EXT = Object.freeze({
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.woff2': 'font/woff2',
    '.png': 'image/png',
    '.svg': 'image/svg+xml; charset=utf-8'
});

const VALID_HOST_PATTERN = /^[a-zA-Z0-9.\-:\[\]]{1,255}$/;

function buildAllowedAssetMap() {
    const allowed = new Map();
    if (fs.existsSync(PROVENANCE_PATH)) {
        const manifest = JSON.parse(fs.readFileSync(PROVENANCE_PATH, 'utf8'));
        for (const rel of Object.keys(manifest.files || {})) {
            if (rel === 'LICENSES.txt' || rel === 'provenance.json') continue;
            const fullPath = path.join(SANDBOX_VENDOR_ROOT, rel);
            allowed.set(rel, fullPath);
            if (rel.startsWith('model-codecs/')) allowed.set('model/vendor/sandbox/' + rel, fullPath);
            // Three.js 扩展以 .mjs 落盘以通过模块语法门禁，同时兼容标准 importmap 的 .js 请求路径。
            if (rel.startsWith('three/addons/') && rel.endsWith('.mjs')) {
                allowed.set(rel.replace(/\.mjs$/i, '.js'), fullPath);
            }
        }
    }
    for (const [assetPath, clientRel] of Object.entries({ ...LEGACY_VENDOR_FILES, ...MODEL_ASSETS })) {
        const full = path.join(CLIENT_ROOT, clientRel);
        if (fs.existsSync(full)) allowed.set(assetPath, full);
    }
    const katexFontsDir = path.join(CLIENT_ROOT, 'common', 'vendor', 'fonts');
    if (fs.existsSync(katexFontsDir)) {
        for (const entry of fs.readdirSync(katexFontsDir, { withFileTypes: true })) {
            if (entry.isFile() && /\.(?:woff2|woff|ttf)$/i.test(entry.name)) {
                allowed.set(`katex/fonts/${entry.name}`, path.join(katexFontsDir, entry.name));
            }
        }
    }
    return allowed;
}

function resolveSandboxAssetFile(allowedAssets, rawParam) {
    const rel = Array.isArray(rawParam) ? rawParam.join('/') : String(rawParam || '');
    const normalized = rel.replace(/^\/+/, '');
    if (!normalized || normalized.includes('..') || normalized.includes('\0') || !allowedAssets.has(normalized)) {
        return null;
    }
    const filePath = allowedAssets.get(normalized);
    const ext = path.extname(filePath).toLowerCase();
    return { filePath, mimeType: MIME_BY_EXT[ext] || '' };
}

function isValidSandboxHost(host) {
    return VALID_HOST_PATTERN.test(String(host || '').trim());
}

function buildSandboxRunnerCsp(host) {
    const safeHost = String(host || '').trim();
    const assetOrigins = VALID_HOST_PATTERN.test(safeHost)
        ? `http://${safeHost}/common/sandbox-assets/ https://${safeHost}/common/sandbox-assets/`
        : '';
    return [
        "default-src 'none'",
        `script-src 'unsafe-inline' 'unsafe-eval' blob: data: ${assetOrigins}`.trim(),
        `style-src 'unsafe-inline' ${assetOrigins}`.trim(),
        `img-src data: blob: ${assetOrigins}`.trim(),
        `font-src data: blob: ${assetOrigins}`.trim(),
        'media-src data: blob:',
        'worker-src blob:',
        "connect-src 'none'",
        "frame-src 'none'",
        "object-src 'none'",
        "form-action 'none'",
        "base-uri 'none'"
    ].join('; ');
}

const SANDBOX_RUNNER_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>Pivot 离线交互沙箱</title>
<style>html,body{margin:0;padding:0;width:100%;height:100%;background:Canvas;color:CanvasText;font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;font-size:13px;}</style>
</head>
<body>
<div>正在初始化离线交互沙箱…</div>
<script>
(function () {
    var token = decodeURIComponent((location.hash || '').replace(/^#/, ''));
    var loaded = false;
    window.addEventListener('message', function (event) {
        if (loaded || event.source !== window.parent) return;
        var data = event.data;
        if (!data || data.type !== 'pivot-sandbox-load' || data.token !== token || typeof data.html !== 'string') return;
        loaded = true;
        document.open();
        document.write(data.html);
        document.close();
    });
    if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'pivot-sandbox-ready', token: token }, '*');
    }
})();
</script>
</body>
</html>`;

module.exports = {
    SANDBOX_RUNNER_HTML,
    buildAllowedAssetMap,
    buildSandboxRunnerCsp,
    isValidSandboxHost,
    resolveSandboxAssetFile
};
