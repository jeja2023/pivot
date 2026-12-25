'use strict';
/* global Blob -- Node 20+ 原生 Blob 构造器。 */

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
    assert.equal(new Set(SANDBOX_OFFLINE_LIBRARIES.map(lib => lib.id)).size, SANDBOX_OFFLINE_LIBRARIES.length);
    assert.equal(new Set(THREE_ADDONS).size, THREE_ADDONS.length);
    for (const lib of SANDBOX_OFFLINE_LIBRARIES) {
        for (const field of ['global', 'esm', 'css', 'darkCss']) {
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

test('模型可用清单与经典脚本、模块映射均来自实际资源', () => {
    const { applyChatLanguageInstruction } = require('../server/services/chat-helpers');
    const prompt = applyChatLanguageInstruction([])[0].content;
    assert.match(prompt, /直接在对话中要求生成三维交互网页/);
    assert.match(prompt, /GLTFExporter/);
    assert.match(prompt, /GLB、glTF、OBJ、STL、PLY、USDZ/);
    assert.doesNotMatch(prompt, /应用中心打开“三维建模”/);
    assert.doesNotMatch(prompt, /对话＋菜单打开“三维模型”/);
    const preview = buildOfflineSandboxDocument('<script type="module">import React from "react"</script>');
    const imports = JSON.parse(preview.html.match(/<script type="importmap">(.+?)<\/script>/)[1]).imports;
    for (const lib of SANDBOX_OFFLINE_LIBRARIES) {
        assert.ok(prompt.includes(lib.id), lib.id);
        if (lib.global) assert.equal(resolveOfflineLibraryUrl(lib.id).rel, lib.global);
        if (lib.esm) assert.equal(imports[lib.id], '/common/sandbox-assets/' + lib.esm);
    }
    assert.equal(imports['react-dom/client'], imports['react-dom']);
    assert.equal(resolveOfflineLibraryUrl('react-dom/server', { mode: 'module' }), null);
    assert.equal(resolveOfflineLibraryUrl('world-atlas/countries-10m.json'), null);
    assert.equal(resolveOfflineLibraryUrl('https://unpkg.com/@babel/standalone@7/babel.min.js').id, '@babel/standalone');
    assert.equal(resolveOfflineLibraryUrl('https://cdnjs.cloudflare.com/ajax/libs/babel-standalone/7.28.0/babel.min.js').id, '@babel/standalone');
    assert.equal(resolveOfflineLibraryUrl('https://esm.sh/react-dom@19/client', { mode: 'module' }).rel, 'react-dom/react-dom.min.mjs');
});

test('按需补齐 JSX、插件和地图依赖，普通页面不预取资源', async () => {
    const source = '<script src="react"></script><script src="react-dom"></script><script type="text/babel">const x=<b/>;</script>';
    const result = buildOfflineSandboxDocument(source);
    assert.equal(result.html.match(/react\/react\.min\.js/g).length, 1);
    assert.equal(result.html.match(/babel\/babel\.min\.js/g).length, 1);
    assert.ok(result.html.indexOf('react/react.min.js') < result.html.indexOf('react-dom/react-dom.min.js'));
    assert.deepEqual(analyzeHtmlForPreview('<script src="chartjs-plugin-annotation"></script>').detectedLibraries,
        ['Chart.js', 'Chart.js Annotation']);
    assert.deepEqual(analyzeHtmlForPreview('<script>d3.json("https://unpkg.com/world-atlas@2/countries-110m.json")</script>').detectedLibraries, ['World Atlas']);
    assert.deepEqual(analyzeHtmlForPreview('<textarea>' + source + '</textarea>').detectedLibraries, []);
    const empty = await buildStandaloneOfflineHtml('<div>普通内容</div>', () => assert.fail('普通页面不应读取任何库'));
    assert.equal(empty.html, '<div>普通内容</div>');
    const urls = [];
    await buildStandaloneOfflineHtml('<script type="module">import {createRoot} from "react-dom/client";</script>',
        async url => { urls.push(url); return ''; });
    assert.deepEqual(urls.sort(), ['/common/sandbox-assets/react-dom/react-dom.min.mjs', '/common/sandbox-assets/react/react.min.mjs']);
});

test('沙箱宿主拒绝错误文件类型、伪造签名与超限内容', async () => {
    const { validFile } = require('../client/common/sandbox-delivery');
    assert.equal(await validFile(new Blob(['<html>无效</html>'], { type: 'text/html' })), false);
    assert.equal(await validFile(new Blob(['<html>无效</html>'], { type: 'image/png' })), false);
    assert.equal(await validFile(new Blob(['%PDF-1.4 incomplete'], { type: 'application/pdf' })), false);
    const file = new Blob(['%PDF-1.4\n', new Uint8Array(16 * 1024 * 1024), '%%EOF'], { type: 'application/pdf' });
    assert.equal(await validFile(file), false);
    assert.equal(await validFile({ type: 'image/jpeg', size: 20 }), false);
});

test('办公与可视化 CDN、别名和样式映射到实际离线入口', async () => {
    const allowed = buildAllowedAssetMap();
    for (const [url, mode, expected] of [
        ['https://cdn.plot.ly/plotly-latest.min.js', 'script', 'plotly/plotly.min.js'],
        ['https://cdn.plot.ly/plotly-2.32.0.min.js', 'module', 'plotly/plotly.min.mjs'],
        ['https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/themes/prism-tomorrow.min.css', 'css', 'prismjs/prism-tomorrow.min.css'],
        ['https://cdn.jsdelivr.net/npm/@tabler/icons-webfont@3/dist/tabler-icons.min.css', 'css', 'tabler/tabler.min.css'],
        ['https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js', 'script', 'xlsx/xlsx.full.min.js'],
        ['https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js', 'script', 'xlsx/xlsx.full.min.js'],
        ['https://cdnjs.cloudflare.com/ajax/libs/FileSaver.js/2.0.5/FileSaver.min.js', 'script', 'file-saver/FileSaver.min.js'],
        ['https://unpkg.com/vis-timeline/standalone/umd/vis-timeline-graph2d.min.js', 'script', 'vis-timeline/vis.min.js'],
        ['https://cdn.jsdelivr.net/npm/pptxgenjs/dist/pptxgen.bundle.js', 'script', 'pptxgenjs/pptxgen.bundle.js'],
        ['https://esm.sh/docx@9', 'module', 'docx/docx.min.mjs'],
        ['https://unpkg.com/read-excel-file/bundle/read-excel-file.min.js', 'script', 'read-excel-file/read.min.js'],
        ['https://cdn.jsdelivr.net/npm/write-excel-file@4/browser/+esm', 'module', 'write-excel-file/write.min.mjs']
    ]) {
        const resolved = resolveOfflineLibraryUrl(url, { mode });
        assert.equal(resolved?.rel, expected, url);
        assert.ok(allowed.has(expected));
    }
    assert.equal(resolveOfflineLibraryUrl('read-excel-file/node', { mode: 'module' }), null);
    assert.equal(resolveOfflineLibraryUrl('write-excel-file/node', { mode: 'module' }), null);
    const css = '<link rel="stylesheet" href="@tabler/icons"><link rel="stylesheet" href="prismjs">';
    const result = await buildStandaloneOfflineHtml(css, async url => '/* ' + url.split('/').pop() + ' */');
    assert.ok(result.html.includes('tabler.min.css'));
    assert.ok(result.html.includes('prism.min.css'));
    assert.ok(!result.html.includes('<link'));
});

test('GSAP 扩展按需补齐主库，专项许可限于登记的版本与包名', async () => {
    const { GSAP_PLUGINS } = require('../client/common/sandbox-library-catalog');
    const { reviewedLicense } = require('../scripts/sandbox-library-licenses');
    const manifest = require('../client/common/vendor/sandbox/provenance.json');
    for (const name of ['gsap', 'p5']) {
        const entry = manifest.packages.find(pkg => pkg.name === name);
        assert.ok(reviewedLicense(entry));
        assert.equal(reviewedLicense({ ...entry, version: '0.0.0' }), false);
        assert.equal(reviewedLicense({ ...entry, name: 'other' }), false);
        assert.equal(reviewedLicense({ ...entry, license: 'MIT' }), false);
    }
    const allowed = buildAllowedAssetMap();
    for (const name of GSAP_PLUGINS) {
        const resolved = resolveOfflineLibraryUrl('https://cdn.jsdelivr.net/npm/gsap@3/dist/' + name + '.min.js');
        assert.equal(resolved.rel, 'gsap/' + name + '.min.js');
        assert.ok(allowed.has(resolved.rel));
        assert.equal(resolveOfflineLibraryUrl('gsap/' + name, { mode: 'module' }).rel, 'gsap/' + name + '.mjs');
    }
    assert.equal(resolveOfflineLibraryUrl('gsap/unknown'), null);
    assert.equal(resolveOfflineLibraryUrl('p5/lib/addons/p5.sound.min.js'), null);
    const html = '<script src="gsap/ScrollTrigger"></script><script src="gsap"></script><script src="gsap/Flip"></script>';
    const preview = buildOfflineSandboxDocument(html);
    assert.equal(preview.html.match(/\/gsap\/gsap\.min\.js/g).length, 1);
    assert.ok(preview.html.indexOf('/gsap/gsap.min.js') < preview.html.indexOf('/gsap/ScrollTrigger.min.js'));
    const requested = [];
    await buildStandaloneOfflineHtml('<script type="module">import Flip from "gsap/Flip";</script>', async url => {
        requested.push(url);
        return '';
    });
    assert.deepEqual(requested.sort(), ['/common/sandbox-assets/gsap/Flip.mjs', '/common/sandbox-assets/gsap/gsap.min.mjs']);
    const p5 = await buildStandaloneOfflineHtml('<script src="p5"></script>', async url => fs.readFileSync(allowed.get(url.split('/sandbox-assets/')[1]), 'utf8'));
    assert.match(p5.html, /GNU LESSER GENERAL PUBLIC LICENSE/);
    assert.ok(p5.html.includes('p5.js v1.11.13'));
    assert.ok(p5.html.includes('resources: Object.assign(fallbackResources,'));
    assert.ok(!p5.html.includes('/translations/{{lng}}/'));
});

test('Highcharts 可选构建只读取本地包，并检查版本和摘要', () => {
    const { highchartsInput, checkHighcharts } = require('../scripts/sandbox-library-licenses');
    const os = require('node:os');
    const path = require('node:path');
    assert.equal(highchartsInput([]), null);
    assert.throws(() => highchartsInput(['--highcharts-offline']), /已授权/);
    assert.throws(() => highchartsInput(['--highcharts-dir=relative']), /绝对目录/);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-chart-fixture-'));
    try {
        const args = ['--highcharts-dir=' + dir];
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'highcharts', version: '1.2.3' }));
        const script = path.join(dir, 'highcharts.js');
        fs.writeFileSync(script, '/* Highcharts JS v1.2.4 */');
        assert.throws(() => highchartsInput(args), /不一致/);
        fs.writeFileSync(script, '/* Highcharts JS v1.2.3 仅测试入口映射 */\nthrow new Error("构建不得执行第三方脚本");');
        const { metadata } = highchartsInput(args);
        assert.equal(metadata.mode, 'preview');
        assert.equal(highchartsInput([...args, '--highcharts-offline']).metadata.mode, 'internal');
        const files = { 'highcharts/highcharts.js': metadata.sha256 };
        checkHighcharts({ files, highcharts: metadata });
        assert.throws(() => checkHighcharts({ files }), /不一致/);
        assert.throws(() => checkHighcharts({ files, highcharts: { ...metadata, sha256: '0'.repeat(64) } }), /不一致/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('Highcharts 默认禁用，预览和内部离线分发分别生效', async () => {
    const vm = require('node:vm');
    const url = 'https://code.highcharts.com/highcharts.js';
    const source = '<script src="' + url + '"></script>';
    for (const mode of [undefined, 'preview', 'internal']) {
        const modules = { 'chat.sandboxEdition': mode ? { highcharts: { mode } } : {} };
        const context = vm.createContext({
            URL, Buffer,
            Pivot: {
                exposeModule: (key, api) => { modules[key] = api; },
                moduleApi: key => modules[key]
            }
        });
        for (const name of ['sandbox-library-catalog', 'sandbox-offline-runtime']) {
            vm.runInContext(fs.readFileSync(require.resolve('../client/common/' + name), 'utf8'), context);
        }
        const runtime = modules['chat.sandboxOffline'];
        const built = runtime.buildOfflineSandboxDocument(source);
        assert.equal(built.mappedLibraries.length, mode ? 1 : 0);
        assert.equal(built.unmappedExternalUrls.length, mode ? 0 : 1);
        assert.equal(runtime.resolveOfflineLibraryUrl('https://code.highcharts.com/modules/exporting.js'), null);
        if (mode !== 'internal') {
            for (const html of [source, '<script src="highcharts"></script>',
                '<script type="module">import h from "highcharts";</script>',
                '<script type="importmap">{"imports":{"charts":"' + url + '"}}</script>']) {
                await assert.rejects(runtime.buildStandaloneOfflineHtml(html, () => assert.fail('禁止读取授权包')), /未启用 Highcharts/);
            }
        } else {
            const standalone = await runtime.buildStandaloneOfflineHtml(source, async path => {
                assert.equal(path, '/common/sandbox-assets/highcharts/highcharts.js');
                return '/* 测试用内网图表占位 */';
            });
            assert.ok(standalone.html.includes('测试用内网图表占位'));
            assert.equal(standalone.html.includes(url), false);
        }
    }
});

test('三维离线打包递归补齐空间索引和 Three.js，普通页面不加载三维库', async () => {
    const allowed = buildAllowedAssetMap();
    for (const name of ['GLTF', 'OBJ', 'STL', 'PLY', 'USDZ']) {
        const spec = 'three/addons/exporters/' + name + 'Exporter.js';
        assert.equal(resolveOfflineLibraryUrl(spec, { mode: 'module' }).rel, spec);
        assert.ok(allowed.has(spec));
    }
    const loaded = [];
    const fetchLocal = url => {
        const rel = url.slice('/common/sandbox-assets/'.length);
        loaded.push(rel);
        return fs.readFileSync(allowed.get(rel), 'utf8');
    };
    await buildStandaloneOfflineHtml('<script type="module">import { Brush } from "three-bvh-csg";</script>', fetchLocal);
    assert.deepEqual(loaded.sort(), ['three-bvh-csg/index.mjs', 'three-mesh-bvh/index.mjs', 'three/three.module.min.mjs'].sort());
    const source = '<script src="https://cdn.jsdelivr.net/npm/three-bvh-csg@0.0.19/build/index.umd.cjs"></script>';
    assert.deepEqual(buildOfflineSandboxDocument(source).mappedLibraries.map(lib => lib.id), ['three','three-mesh-bvh','three-bvh-csg']);
    assert.deepEqual(buildOfflineSandboxDocument('<script>void 0</script>').mappedLibraries, []);
});

test('三维文件校验允许小型静态网格，拒绝假扩展、越界索引、非有限坐标和外部资源', async () => {
    const { validFile, buildExportScript } = require('../client/common/sandbox-delivery');
    const file = (type, data) => validFile(new Blob([data], { type: 'model/' + type }));
    const exportScript = buildExportScript('tok');
    for (const type of ['model/gltf-binary', 'model/gltf+json', 'model/obj', 'model/stl', 'model/ply', 'model/vnd.usdz+zip']) {
        assert.ok(exportScript.includes(type), type);
    }
    const vertices = 'v 0 0 0\nv 1 0 0\nv 0 1 0\n';
    assert.ok(await file('obj', vertices + 'f -3 -2 -1'));
    assert.equal(await file('obj', vertices + 'f 1 2 4'), false);
    assert.equal(await file('obj', 'mtllib remote.mtl\n' + vertices + 'f 1 2 3'), false);
    assert.equal(await file('obj', '<html>无效模型</html>'), false);
    const stl = 'solid test\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid test';
    assert.ok(await file('stl', stl));
    assert.equal(await file('stl', stl.replace('vertex 1', 'vertex NaN')), false);
    const bin = Buffer.alloc(134);
    bin.writeUInt32LE(2, 80);
    assert.equal(await file('stl', bin), false);
    bin.writeUInt32LE(1, 80);
    bin.writeFloatLE(Infinity, 96);
    assert.equal(await file('stl', bin), false);
    const ply = 'ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n0 1 0\n3 0 1 2\n';
    assert.ok(await file('ply', ply));
    assert.equal(await file('ply', ply.replace('3 0 1 2', '3 0 1 100')), false);
    assert.equal(await file('vnd.usdz+zip', Buffer.alloc(128)), false);
    assert.equal(await file('gltf-binary', 'glTF 1234567890'), false);
    const payload = Buffer.alloc(39);
    payload.writeFloatLE(1, 12);
    payload.writeFloatLE(1, 28);
    payload.set([0, 1, 2], 36);
    const model = {
        asset: { version: '2.0' }, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
        accessors: [{ bufferView: 0, count: 3, type: 'VEC3', componentType: 5126 },
            { bufferView: 1, count: 3, type: 'SCALAR', componentType: 5121 }],
        bufferViews: [{ buffer: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 3 }],
        buffers: [{ byteLength: 39, uri: 'data:application/octet-stream;base64,' + payload.toString('base64') }]
    };
    const valid = () => file('gltf+json', JSON.stringify(model));
    assert.ok(await valid());
    model.nodes[0].children = [0];
    assert.equal(await valid(), false);
    delete model.nodes[0].children;
    model.images = [{ uri: 'https://example.com/texture.png' }];
    assert.equal(await valid(), false);
    delete model.images;
    payload[38] = 3;
    model.buffers[0].uri = 'data:application/octet-stream;base64,' + payload.toString('base64');
    assert.equal(await valid(), false);
    model.buffers[0].uri = 'mesh.bin';
    assert.equal(await valid(), false);
});
