'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const express = require('express');
const {
    THREE_ADDONS,
    SANDBOX_OFFLINE_LIBRARIES,
    resolveOfflineLibraryUrl,
    analyzeHtmlForPreview,
    buildOfflineSandboxDocument,
    buildStandaloneOfflineHtml
} = require('../client/common/sandbox-offline-runtime');
const { buildAllowedAssetMap, registerSandboxPreviewAssets } = require('../server/routes/sandbox-preview-assets');

test('所有内置离线库与 Three.js 扩展均在服务端白名单与磁盘文件中真实存在', () => {
    const allowed = buildAllowedAssetMap();
    assert.ok(SANDBOX_OFFLINE_LIBRARIES.length >= 25, `内置离线库数量应不少于 25，实际=${SANDBOX_OFFLINE_LIBRARIES.length}`);
    for (const lib of SANDBOX_OFFLINE_LIBRARIES) {
        for (const field of ['global', 'esm', 'css']) {
            if (!lib[field]) continue;
            assert.ok(allowed.has(lib[field]), `服务端白名单缺少 ${lib.id}.${field}: ${lib[field]}`);
            assert.ok(fs.existsSync(allowed.get(lib[field])), `磁盘缺少离线库文件: ${lib[field]}`);
        }
    }
    for (const addon of THREE_ADDONS) {
        const rel = `three/addons/${addon}`;
        assert.ok(allowed.has(rel), `服务端白名单缺少 Three.js 扩展: ${rel}`);
        assert.ok(fs.existsSync(allowed.get(rel)), `磁盘缺少 Three.js 扩展文件: ${rel}`);
    }
    assert.ok(allowed.has('three/orbit-controls.global.min.js'));
    assert.equal(allowed.has('provenance.json'), false, '不应公开 provenance.json');
    assert.equal(allowed.has('LICENSES.txt'), false, '不应公开 LICENSES.txt');
});

test('常见公网 CDN、ImportMap 与 Three.js 扩展地址均可准确重写为内网本地路径', () => {
    const base = 'http://10.0.0.8:3000/common/sandbox-assets';
    const cases = [
        ['https://unpkg.com/three@0.160.0/build/three.module.js', 'module', 'three/three.module.min.mjs'],
        ['https://unpkg.com/three@0.160.0/examples/jsm/', 'importmap', 'three/addons/'],
        ['https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/controls/OrbitControls.js', 'module', 'three/addons/controls/OrbitControls.js'],
        ['https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/postprocessing/UnrealBloomPass.js', 'module', 'three/addons/postprocessing/UnrealBloomPass.js'],
        ['https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js', 'script', 'three/three.global.min.js'],
        ['https://cdn.jsdelivr.net/npm/three@0.145.0/examples/js/controls/OrbitControls.js', 'script', 'three/orbit-controls.global.min.js'],
        ['https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js', 'script', 'chart.js/chart.umd.min.js'],
        ['https://cdn.jsdelivr.net/npm/echarts@5.5.0/dist/echarts.min.js', 'script', 'echarts/echarts.min.js'],
        ['https://unpkg.com/vue@3/dist/vue.global.js', 'script', 'vue/vue.global.prod.js'],
        ['https://cdn.tailwindcss.com', 'script', 'tailwindcss/browser.min.js'],
        ['https://unpkg.com/lucide@latest/dist/umd/lucide.min.js', 'script', 'lucide/lucide.min.js'],
        ['https://unpkg.com/leaflet@1.9.4/dist/leaflet.css', 'css', 'leaflet/leaflet.css'],
        ['https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.css', 'css', 'katex/katex.min.css'],
        ['https://esm.sh/d3@7', 'module', 'd3/d3.min.mjs'],
        ['https://cdn.bootcdn.net/ajax/libs/lodash.js/4.17.21/lodash.min.js', 'script', 'lodash/lodash.min.js'],
        ['https://cdn.example.com/unknown-sdk/1.0.0/index.js', 'script', null],
        ['https://cdn.bootcdn.net/ajax/libs/dayjs/1.11.10/dayjs.min.js', 'script', 'dayjs/dayjs.min.js'],
        ['https://unpkg.com/matter-js@0.20.0/build/matter.min.js', 'script', 'matter-js/matter.min.js'],
        ['https://esm.sh/cannon-es@0.20.0', 'module', 'cannon-es/cannon-es.esm.min.mjs'],
        ['https://unpkg.com/alpinejs@3.14.0/dist/cdn.min.js', 'script', 'alpinejs/alpine.min.js']
    ];
    for (const [url, mode, expectedRel] of cases) {
        const resolved = resolveOfflineLibraryUrl(url, { mode, assetBase: base });
        if (expectedRel === null) {
            assert.equal(resolved, null, `预期不匹配: ${url}`);
        } else {
            assert.ok(resolved, `应成功映射: ${url}`);
            assert.equal(resolved.rel, expectedRel, `映射路径不匹配: ${url}`);
            assert.equal(resolved.url, `${base}/${expectedRel}`);
        }
    }
});

test('analyzeHtmlForPreview 准确区分纯脚本画布页与静态内容页', () => {
    const threePage = `<!doctype html><html><head>
        <style>html,body{margin:0;background:#0a0d16;overflow:hidden}</style>
        <script type="importmap">{"imports":{"three":"https://unpkg.com/three@0.160.0/build/three.module.js","three/addons/":"https://unpkg.com/three@0.160.0/examples/jsm/"}}</script>
    </head><body><script type="module">import * as THREE from 'three';import {OrbitControls} from 'three/addons/controls/OrbitControls.js';</script></body></html>`;
    const analysis1 = analyzeHtmlForPreview(threePage);
    assert.equal(analysis1.hasScript, true);
    assert.equal(analysis1.hasCanvasOrWebgl, true);
    assert.equal(analysis1.isScriptDrivenEmpty, true);
    assert.ok(analysis1.detectedLibraries.some(name => name.includes('Three.js')));

    const staticPage = '<!doctype html><html><body><h1>年度汇报</h1><p>这是一份完整的静态页面内容。</p></body></html>';
    const analysis2 = analyzeHtmlForPreview(staticPage);
    assert.equal(analysis2.hasScript, false);
    assert.equal(analysis2.isScriptDrivenEmpty, false);
});

test('buildOfflineSandboxDocument 注入离线 CSP、重写 CDN 并拦截未内置外链', () => {
    const source = `<!doctype html><html><head>
        <meta http-equiv="Content-Security-Policy" content="default-src *">
        <base href="https://evil.example.com/">
        <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" integrity="sha384-fake" crossorigin="">
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">
        <script type="importmap">{"imports":{"three":"https://unpkg.com/three@0.160.0/build/three.module.js","three/addons/":"https://unpkg.com/three@0.160.0/examples/jsm/"}}</script>
        <script src="https://cdn.example.com/unknown-sdk.js"></script>
    </head><body><script type="module">import * as THREE from 'three';</script></body></html>`;

    const built = buildOfflineSandboxDocument(source, { origin: 'http://127.0.0.1:3000', token: 'tok-1' });
    assert.ok(built.csp.includes("connect-src 'none'"));
    assert.ok(built.csp.includes("form-action 'none'"));
    assert.ok(built.html.includes('http://127.0.0.1:3000/common/sandbox-assets/three/three.module.min.mjs'));
    assert.ok(built.html.includes('http://127.0.0.1:3000/common/sandbox-assets/three/addons/'));
    assert.ok(built.html.includes('http://127.0.0.1:3000/common/sandbox-assets/leaflet/leaflet.css'));
    assert.equal(built.html.includes('integrity="sha384-fake"'), false, '重写后应剥离外网 SRI integrity');
    assert.equal(built.html.includes('<base '), false, '应移除用户 base 标签');
    assert.equal(built.html.includes('default-src *'), false, '应移除用户宽松 CSP');
    assert.ok(built.unmappedExternalUrls.includes('https://cdn.example.com/unknown-sdk.js'));
    assert.ok(built.unmappedExternalUrls.includes('https://fonts.googleapis.com/css2?family=Inter'));
});

test('离线沙箱只重写文档标签，保留脚本、注释与属性里的 HTML 文本', () => {
    const source = `<!-- 片段中的 <head> -->
<textarea><link rel=stylesheet href="https://example.com/textarea.css"></textarea>
<div title="<link rel=stylesheet href='https://example.com/attribute.css'>">示例</div>
<script>const example = "<head><base href='/example'><link rel='stylesheet' href='https://example.com/example.css'>";</script>
<link rel="stylesheet" href="https://example.com/real.css">`;
    const built = buildOfflineSandboxDocument(source, { token: 'tok-2' });
    assert.deepEqual(analyzeHtmlForPreview(source).unmappedExternalUrls, ['https://example.com/real.css']);
    assert.deepEqual(built.unmappedExternalUrls, ['https://example.com/real.css']);
    assert.match(built.html, /<head>\s*<meta charset="utf-8">\s*<meta http-equiv="Content-Security-Policy"/);
    assert.ok(built.html.includes(source.slice(0, source.lastIndexOf('<link'))));
});

test('buildStandaloneOfflineHtml 可内联经典脚本与 ES Module data URI，脱离服务端独立离线打开', async () => {
    const allowed = buildAllowedAssetMap();
    const fetchLocal = async (assetUrl) => {
        const rel = assetUrl.replace(/^\/common\/sandbox-assets\//, '');
        return fs.readFileSync(allowed.get(rel), 'utf8');
    };
    const source = `<!doctype html><html><head>
        <script type="importmap">{"imports":{"three":"https://unpkg.com/three@0.160.0/build/three.module.js","three/addons/":"https://unpkg.com/three@0.160.0/examples/jsm/"}}</script>
        <script src="https://cdn.jsdelivr.net/npm/dayjs@1.11.10/dayjs.min.js"></script>
    </head><body><script type="module">
        import * as THREE from 'three';
        import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
        console.log(THREE.REVISION, typeof OrbitControls);
    </script></body></html>`;

    const packaged = await buildStandaloneOfflineHtml(source, fetchLocal);
    assert.equal(packaged.html.includes('https://unpkg.com/'), false, '独立离线版不应残留已内置的 unpkg 地址');
    assert.equal(packaged.html.includes('https://cdn.jsdelivr.net/'), false, '独立离线版不应残留已内置的 jsdelivr 地址');
    assert.ok(packaged.html.includes('data:text/javascript;base64,'), 'ES 模块应编码为 importmap data URI');
    assert.ok(packaged.inlinedLibraries.includes('Three.js'));
    assert.ok(packaged.inlinedLibraries.includes('Three.js (OrbitControls)'));
    assert.ok(packaged.inlinedLibraries.includes('Day.js'));
});

test('registerSandboxPreviewAssets 附带沙箱跨源头并拒绝越权路径与非白名单文件', async () => {
    const app = express();
    registerSandboxPreviewAssets(app);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
        const okRes = await fetch(`${baseUrl}/common/sandbox-assets/three/addons/controls/OrbitControls.js`);
        assert.equal(okRes.status, 200);
        assert.equal(okRes.headers.get('access-control-allow-origin'), '*');
        assert.equal(okRes.headers.get('cross-origin-resource-policy'), 'cross-origin');
        assert.match(okRes.headers.get('content-type') || '', /javascript/);

        const blockedMeta = await fetch(`${baseUrl}/common/sandbox-assets/provenance.json`);
        assert.equal(blockedMeta.status, 404);

        const traversal = await fetch(`${baseUrl}/common/sandbox-assets/..%2f..%2fserver%2fapp.js`);
        assert.equal(traversal.status, 404);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});
