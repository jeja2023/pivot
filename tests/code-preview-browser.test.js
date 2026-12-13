'use strict';
/* global window, document, getComputedStyle */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const express = require('express');
const helmet = require('helmet');
const { chromium } = require('playwright');
const { normalizeCodeFile } = require('../server/services/agent-code-renditions');
const { registerSandboxPreviewAssets } = require('../server/routes/sandbox-preview-assets');
const { inputPromptMarkup, answerInputPrompt } = require('./helpers/code-input-prompt');

async function fixture(run) {
    const app = express(); const calls = []; const files = new Map();
    app.use(express.json({ limit: '3mb' }));
    app.use(helmet({ crossOriginEmbedderPolicy: false, hsts: false, contentSecurityPolicy: { directives: {
        ...helmet.contentSecurityPolicy.getDefaultDirectives(), 'script-src': ["'self'", "'nonce-code-preview-fixture'", 'blob:'],
        'script-src-elem': ["'self'", "'nonce-code-preview-fixture'", 'blob:'], 'style-src': ["'self'", "'unsafe-inline'"],
        'img-src': ["'self'", 'data:', 'blob:'], 'frame-src': ["'self'", 'blob:'], 'connect-src': ["'self'"], 'upgrade-insecure-requests': null
    } } }));
    registerSandboxPreviewAssets(app);
    app.use('/common', express.static(path.resolve('client/common'))); app.use('/chat', express.static(path.resolve('client/chat')));
    app.get('/fixture.js', (_req, res) => res.type('js').send(`
        window.API_BASE = '/api'; window.apiFetch = (url, options) => fetch(url, options); window.showToast = message => { document.getElementById('notice').textContent = message; };
        window.Pivot.legacy.currentUser = { id: 1 };
        window.prompt = () => { throw new Error('当前环境不支持原生 prompt()'); };
        const device = { available: true, registered: true, deviceId: 'code-device', grants: [{ grantId: 'code-dir', allowedFormats: [] }] };
        window.pivotDesktop = { getDeliveryStatus: async () => device, prepareDelivery: async () => device, startDelivery: async () => {} };
    `));
    app.post('/api/agents/code-renditions', (req, res) => {
        const file = normalizeCodeFile(req.body); const id = String(files.size + 1); files.set(id, file);
        calls.push({ route: 'code', body: req.body }); res.status(201).json({ artifact: { title: file.filename }, rendition: { id, format: file.format } });
    });
    app.post('/api/agents/renditions/:id/download-token', (req, res) => res.json({ token: req.params.id }));
    app.get('/api/agents/renditions/:id/download', (req, res) => {
        const file = files.get(req.params.id);
        res.setHeader('Content-Type', file.mimeType); res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`); res.send(file.content);
    });
    app.post('/api/agents/deliveries', (req, res) => { calls.push({ route: 'delivery', body: req.body }); res.json({ intent: { id: '交付测试' } }); });
    app.get('/', (_req, res) => res.send(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
        <link rel="stylesheet" href="/common/styles/theme.css"><link rel="stylesheet" href="/chat/chat.shell.css">
        ${['/common/vendor/marked.min.js', '/common/vendor/purify.min.js', '/chat/pivot-core.js', '/chat/safe-html.js', '/common/code-formats.js',
        '/common/sandbox-preview-telemetry.js', '/common/sandbox-offline-runtime.js', '/chat/render-code-preview.js', '/chat/render-markdown-emphasis.js', '/chat/render.js', '/chat/render-charts.js', '/chat/render-messages.js', '/chat/code-delivery.js', '/fixture.js', '/chat/app/dialogs.js'].map(src => `<script defer src="${src}"></script>`).join('')}
        </head><body>${inputPromptMarkup}<main class="text-body" id="answer"></main><p id="notice"></p></body></html>`));
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    const service = app.listen(0, '127.0.0.1'); await new Promise(resolve => service.once('listening', resolve));
    const browser = await chromium.launch({ headless: true });
    try {
        const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        const page = await context.newPage();
        await page.goto(`http://127.0.0.1:${service.address().port}/`);
        await page.waitForFunction(() => (
            window.Pivot?.moduleApi('chat.codeFormats')?.extensionForLanguage
            && window.Pivot?.moduleApi('chat.codeDelivery')?.downloadCodeBlock
            && window.pivotDesktop?.getDeliveryStatus
        ));
        await run({ page, calls });
    } finally { await browser.close(); service.closeAllConnections(); await new Promise(resolve => service.close(resolve)); }
}
async function show(page, language, content, streaming = false) {
    await page.evaluate(({ language, content, streaming }) => {
        const root = document.getElementById('answer');
        window.Pivot.html.setHtml(root, window.Pivot.legacy.renderMarkdown('以下是源码：\n\n```' + language + '\n' + content + (streaming ? '' : '\n```'), { streaming }));
        window.Pivot.legacy.renderPivotCharts(root);
    }, { language, content, streaming });
}

async function openCodeMoreMenu(page) {
    await page.locator('[data-code-more]').click();
    await page.locator('.code-more-menu.is-open').waitFor({ state: 'visible' });
}

async function clickCodeMoreItem(page, selector) {
    await openCodeMoreMenu(page);
    await page.locator(`.code-more-menu.is-open ${selector}`).click();
}

test('HTML/HTM 静态预览隔离脚本、网络、表单和页面样式，保留原始源码下载及本机保存', { timeout: 60000 }, async () => fixture(async ({ page, calls }) => {
    const outbound = []; const errors = [];
    page.on('request', request => { if (!request.url().startsWith(new URL(page.url()).origin) && !request.url().startsWith('blob:')) outbound.push(request.url()); });
    page.on('pageerror', error => errors.push(error.message));
    const source = '<!doctype html><html><head><style>body{background:lightblue;color:navy}h1{font-size:28px} .box{border:2px solid navy;padding:24px}</style></head><body><div class="box"><h1>静态页面示例</h1><p>中文、样式与布局</p></div><script>parent.document.body.textContent="被覆盖";fetch("https://example.com/leak")</script><img src="https://example.com/a.png" onerror="alert(1)"><iframe src="/fixture.js"></iframe><form action="/leak"><input autofocus><button>提交</button></form><a href="https://example.com/leak">外部链接</a></body></html>';
    await show(page, 'HTM', source);
    await page.waitForFunction(() => document.querySelector('.code-preview-status').textContent.includes('脚本和外部资源未加载'));
    const frame = page.locator('.code-preview-frame');
    assert.equal(await frame.getAttribute('sandbox'), '');
    assert.equal(await frame.evaluate(element => element.contentDocument), null);
    const preview = page.frameLocator('.code-preview-frame');
    assert.equal(await preview.locator('h1').textContent(), '静态页面示例');
    assert.equal(await preview.locator('h1').evaluate(element => getComputedStyle(element).color), 'rgb(0, 0, 128)');
    assert.equal(await preview.locator('script,iframe,form,input,button,[href],[src]').count(), 0);
    assert.ok((await frame.getAttribute('srcdoc')).includes("default-src 'none'"));
    assert.equal(await page.locator('#answer h1').count(), 0);
    await page.locator('[data-code-view="source"]').click();
    assert.equal(await page.locator('.code-preview-source').isVisible(), true);
    assert.equal(await page.locator('code').textContent(), source);
    const filenameInput = answerInputPrompt(page, '页面.htm', '代码.html');
    const [downloaded] = await Promise.all([
        page.waitForEvent('download', { timeout: 30000 }),
        clickCodeMoreItem(page, '.code-download-btn')
    ]);
    assert.equal(downloaded.suggestedFilename(), '页面.html');
    await filenameInput;
    assert.equal(await fs.readFile(await downloaded.path(), 'utf8'), source);
    const saveInput = answerInputPrompt(page, '页面.htm');
    const saved = page.waitForResponse(response => response.url().endsWith('/api/agents/deliveries')); await clickCodeMoreItem(page, '.code-save-local-btn'); await saved;
    await saveInput;
    assert.equal(calls.at(-1).body.targetFilename, '页面.html'); assert.equal(calls.at(-1).body.targetDirGrant, 'code-dir');
    await page.locator('[data-code-view="preview"]').click();
    await fs.mkdir(path.resolve('output/code-preview'), { recursive: true });
    for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        const bounds = await page.locator('.code-block').evaluate(element => ({ width: element.clientWidth, content: element.scrollWidth }));
        assert.ok(bounds.content <= bounds.width + 2, JSON.stringify(bounds));
        await page.screenshot({ path: path.resolve(`output/code-preview/html-${width}.png`), fullPage: true });
    }
    assert.deepEqual(outbound, []); assert.deepEqual(errors, []);
}));

test('CSV/TSV、配置和语言别名可原样下载，未知语言按 TXT 保存，错误扩展名不创建交付', { timeout: 60000 }, async () => fixture(async ({ page, calls }) => {
    for (const [language, extension, source] of [
        ['csv', 'csv', '姓名,说明\r\n小王,"含逗号,和换行\n\n\n文字"'], ['tsv', 'tsv', '姓名\t数量\n小王\t01'],
        ['jsonl', 'jsonl', '{"名称":"一"}\n{"名称":"二"}'], ['ini', 'ini', '[设置]\nname=测试'],
        ['csharp', 'cs', 'Console.WriteLine("测试");'],
        ['', 'txt', '没有语言标记'], ['constructor', 'txt', '不会读取对象原型']
    ]) {
        await show(page, language, source);
        assert.equal(await page.locator('.code-preview-frame').count(), 0);
        await page.locator('[data-code-more]').waitFor({ state: 'visible' });
        await page.waitForFunction(() => !document.querySelector('.code-download-btn')?.disabled);
        const filenameInput = answerInputPrompt(page, `结果.${extension}`, `代码.${extension}`);
        const [file] = await Promise.all([
            page.waitForEvent('download', { timeout: 30000 }),
            clickCodeMoreItem(page, '.code-download-btn')
        ]);
        assert.equal(file.suggestedFilename(), `结果.${extension}`);
        await filenameInput;
        assert.equal(await fs.readFile(await file.path(), 'utf8'), source.replace(/\r\n/g, '\n'));
    }
    await show(page, 'unknown', '原始源码');
    const before = calls.length; const invalidInput = answerInputPrompt(page, '危险.exe');
    await clickCodeMoreItem(page, '.code-save-local-btn'); await invalidInput; await page.waitForFunction(() => !document.querySelector('.code-save-local-btn').disabled);
    assert.equal(calls.length, before); assert.match(await page.locator('#notice').textContent(), /扩展名/);
}));

test('HTML 流式等待与超限反馈保留源码，移除节点、切换账号和迟到下载不恢复旧内容', { timeout: 60000 }, async () => fixture(async ({ page, calls }) => {
    await show(page, 'html', '<h1>接收中', true);
    assert.equal(await page.locator('.code-preview-frame').count(), 0);
    assert.match(await page.locator('.code-preview-status').textContent(), /正在接收/);
    await show(page, 'html', '<h1>完整页面</h1>');
    await page.frameLocator('.code-preview-frame').locator('h1').waitFor();
    await page.evaluate(() => { document.getElementById('answer').replaceChildren(); });
    assert.equal(page.frames().length, 1);
    await show(page, 'html', '<p>' + '大'.repeat(750000) + '</p>');
    assert.match(await page.locator('.code-preview-status').textContent(), /超过大小限制/);
    assert.equal(await page.locator('.code-preview-frame').count(), 0);
    await show(page, 'html', '<h1>旧账号</h1>');
    await page.frameLocator('.code-preview-frame').locator('h1').waitFor();
    let release; const held = new Promise(resolve => { release = resolve; });
    await page.route('**/api/agents/code-renditions', async route => { await held; await route.continue(); });
    const filenameInput = answerInputPrompt(page, '页面.html'); await clickCodeMoreItem(page, '.code-download-btn'); await filenameInput;
    await page.evaluate(() => { window.Pivot.legacy.currentUser = { id: 2 }; document.body.setAttribute('data-theme', 'dark'); });
    await page.waitForFunction(() => document.getElementById('answer').textContent.includes('账号已切换'));
    assert.equal(await page.locator('.code-preview-frame').count(), 0);
    release(); await page.unrouteAll({ behavior: 'wait' });
    assert.equal(calls.filter(call => call.route === 'delivery').length, 0);
}));

test('代码保存输入弹窗支持取消、多个授权目录和账号变化，不使用原生 prompt', { timeout: 60000 }, async () => fixture(async ({ page, calls }) => {
    await show(page, 'txt', '需要保存的内容');
    const canceled = answerInputPrompt(page, null);
    await clickCodeMoreItem(page, '.code-save-local-btn'); await canceled;
    await page.waitForFunction(() => !document.querySelector('.code-save-local-btn').disabled);
    assert.deepEqual(calls, []);
    await page.evaluate(() => {
        window.pivotDesktop.getDeliveryStatus = async () => ({ available: true, deviceId: 'code-device', grants: [{ grantId: 'first', pathHint: '第一个目录', allowedFormats: ['txt'] }, { grantId: 'second', pathHint: '第二个目录', allowedFormats: ['txt'] }] });
    });
    const selected = (async () => {
        await answerInputPrompt(page, '资料.txt', '代码.txt');
        await answerInputPrompt(page, '2', '1');
    })();
    const saved = page.waitForResponse(response => response.url().endsWith('/api/agents/deliveries'));
    await clickCodeMoreItem(page, '.code-save-local-btn'); await selected; await saved;
    assert.equal(calls.at(-1).body.targetDirGrant, 'second');
    await page.waitForFunction(() => !document.querySelector('.code-save-local-btn').disabled);
    const before = calls.length;
    await clickCodeMoreItem(page, '.code-save-local-btn');
    await page.locator('#input-prompt-field').waitFor({ state: 'visible' });
    await page.setViewportSize({ width: 390, height: 844 });
    const bounds = await page.locator('#input-prompt-container .modal').boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 391);
    await fs.mkdir(path.resolve('output/code-preview'), { recursive: true });
    await page.screenshot({ path: path.resolve('output/code-preview/save-modal-390.png'), fullPage: true });
    await page.evaluate(() => { window.Pivot.legacy.currentUser = { id: 2 }; });
    await page.locator('#modal-input-prompt-ok').click();
    await page.waitForFunction(() => !document.querySelector('.code-save-local-btn').disabled);
    assert.equal(calls.length, before);
    await show(page, 'txt', '浏览器中的内容');
    await page.evaluate(() => { delete window.pivotDesktop; });
    await clickCodeMoreItem(page, '.code-save-local-btn');
    assert.match(await page.locator('#notice').textContent(), /手机或浏览器.*下载/);
    assert.equal(calls.length, before);
}));

test('HTML 静态预览按实际内容自适应宽高并缩放宽幅页面，避免多余滚动条且不触发网络请求', { timeout: 60000 }, async () => fixture(async ({ page }) => {
    const outbound = [];
    const errors = [];
    page.on('request', request => {
        if (!request.url().startsWith(new URL(page.url()).origin) && !request.url().startsWith('blob:')) outbound.push(request.url());
    });
    page.on('pageerror', error => errors.push(error.message));

    // 1. 较长多区块 HTML（约 900px 高）应自动撑开预览框，iframe 内无纵向与横向滚动条，且样式中的外部 URL 不产生请求
    const tallHtml = `<!doctype html><html><head><style>
        @import url("https://example.com/should-not-load.css");
        body { margin: 0; padding: 24px; background: #f8fafc; background-image: url("https://example.com/bg-leak.png"); font-family: sans-serif; }
        .card { height: 240px; margin-bottom: 20px; padding: 20px; background: #fff; border: 1px solid #cbd5e1; border-radius: 12px; }
    </style></head><body>
        <h1>年度经营汇报</h1>
        <div class="card">区块一：核心指标总览</div>
        <div class="card">区块二：重点项目进度</div>
        <div class="card">区块三：下阶段行动计划</div>
    </body></html>`;
    await page.setViewportSize({ width: 1280, height: 800 });
    await show(page, 'html', tallHtml);
    await page.waitForFunction(() => document.querySelector('.code-preview-status')?.textContent.includes('脚本和外部资源未加载'));

    const frame = page.locator('.code-preview-frame');
    assert.equal(await frame.getAttribute('sandbox'), '');
    assert.equal(await frame.evaluate(el => el.contentDocument), null);
    assert.equal(await page.locator('#answer h1').count(), 0);

    const tallFrameHeight = await frame.evaluate(el => Math.round(el.getBoundingClientRect().height));
    assert.ok(tallFrameHeight >= 800, `较长 HTML 应突破旧 400px/60vh 限制自动撑高，实际高度=${tallFrameHeight}`);
    const tallScroll = await page.frameLocator('.code-preview-frame').locator('html').evaluate(el => ({
        scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
        scrollWidth: el.scrollWidth, clientWidth: el.clientWidth
    }));
    assert.ok(tallScroll.scrollHeight <= tallScroll.clientHeight + 2, `纵向不应出现滚动条: ${JSON.stringify(tallScroll)}`);
    assert.ok(tallScroll.scrollWidth <= tallScroll.clientWidth + 2, `横向不应出现滚动条: ${JSON.stringify(tallScroll)}`);

    // 2. 固定宽幅 HTML（1200px 宽）在 900px 视口中自动等比缩放适配，内外均无横向/纵向滚动条
    const wideHtml = `<!doctype html><html><head><style>
        body { margin: 0; padding: 16px; background: #ffffff; }
        .poster { width: 1200px; height: 640px; background: #e0f2fe; border: 2px solid #0284c7; padding: 24px; box-sizing: border-box; }
    </style></head><body><div class="poster"><h1>宽幅仪表盘</h1><p>固定 1200px 宽度海报示例</p></div></body></html>`;
    await page.setViewportSize({ width: 900, height: 800 });
    await show(page, 'html', wideHtml);
    await page.waitForFunction(() => document.querySelector('.code-preview-status')?.textContent.includes('脚本和外部资源未加载'));

    const wideMetrics = await page.evaluate(() => {
        const block = document.querySelector('.code-block');
        const f = document.querySelector('.code-preview-frame');
        return {
            blockClientW: block.clientWidth,
            blockScrollW: block.scrollWidth,
            transform: getComputedStyle(f).transform
        };
    });
    assert.ok(wideMetrics.blockScrollW <= wideMetrics.blockClientW + 2, `外层代码块不应横向溢出: ${JSON.stringify(wideMetrics)}`);
    assert.notEqual(wideMetrics.transform, 'none', '固定宽幅 HTML 超出容器宽度时应自动缩放适配');
    const wideScroll = await page.frameLocator('.code-preview-frame').locator('html').evaluate(el => ({
        scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
        scrollWidth: el.scrollWidth, clientWidth: el.clientWidth
    }));
    assert.ok(wideScroll.scrollHeight <= wideScroll.clientHeight + 2, `宽幅缩放后纵向不应出现滚动条: ${JSON.stringify(wideScroll)}`);
    assert.ok(wideScroll.scrollWidth <= wideScroll.clientWidth + 2, `宽幅缩放后横向不应出现滚动条: ${JSON.stringify(wideScroll)}`);

    // 3. 切换源码再切回预览仍保持自适应高度，且无测量残留节点和外部请求
    await page.locator('[data-code-view="source"]').click();
    await page.locator('[data-code-view="preview"]').click();
    const afterToggleHeight = await page.locator('.code-preview-stage').evaluate(el => Math.round(el.getBoundingClientRect().height));
    assert.ok(afterToggleHeight >= 300, `切回预览后应保持完整高度，实际=${afterToggleHeight}`);
    assert.equal(await page.evaluate(() => document.documentElement.querySelectorAll(':scope > div[aria-hidden="true"]').length), 0);
    assert.deepEqual(outbound, []);
    assert.deepEqual(errors, []);
}));

test('内网离线沙箱：纯脚本 Three.js 页默认展示提示遮罩，点击后无外联本地加载并隔离主页面，支持独立离线下载与切回静态', { timeout: 60000 }, async () => fixture(async ({ page }) => {
    const outbound = [];
    const errors = [];
    page.on('request', request => {
        const url = request.url();
        if (!url.startsWith(new URL(page.url()).origin) && !url.startsWith('blob:') && !url.startsWith('data:')) {
            outbound.push(url);
        }
    });
    page.on('pageerror', error => errors.push(error.message));

    const threeHtml = `<!doctype html><html><head>
        <style>html,body{margin:0;background:#0a0d16;color:#e2e8f0;overflow:hidden;font-family:sans-serif}#hud{padding:12px}</style>
        <script type="importmap">
        {
            "imports": {
                "three": "https://unpkg.com/three@0.160.0/build/three.module.js",
                "three/addons/": "https://unpkg.com/three@0.160.0/examples/jsm/"
            }
        }
        </script>
    </head><body>
        <script type="module">
            import * as THREE from 'three';
            import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
            let parentBlocked = false;
            try { void window.parent.document.title; } catch (_) { parentBlocked = true; }
            const scene = new THREE.Scene();
            const example = document.createTextNode("<link rel='stylesheet' href='https://unpkg.com/leaflet@1.9.4/dist/leaflet.css'>");
            const camera = new THREE.PerspectiveCamera(45, 2, 0.1, 100);
            const canvas = document.createElement('canvas');
            canvas.width = 320; canvas.height = 180;
            const controls = new OrbitControls(camera, canvas);
            const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshToonMaterial({ color: 0xffaa00 }));
            scene.add(box);
            const hud = document.createElement('div');
            hud.id = 'hud';
            hud.dataset.example = example.textContent;
            hud.textContent = 'THREE_OK:' + scene.children.length + ':ORBIT:' + (typeof controls.update) + ':ISOLATED:' + parentBlocked;
            document.body.appendChild(hud);
        </script>
    </body></html>`;

    await show(page, 'html', threeHtml);
    // 1. 默认仍保持静态安全预览，不执行脚本、不外联，且给出明确脚本提示遮罩而非黑屏
    await page.waitForFunction(() => document.querySelector('.code-preview-status')?.textContent.includes('脚本和外部资源未加载'));
    const staticFrame = page.locator('.code-preview-frame');
    assert.equal(await staticFrame.getAttribute('sandbox'), '');
    assert.equal(await staticFrame.evaluate(el => el.contentDocument), null);
    assert.equal(await page.locator('.code-preview-script-notice').isVisible(), true);
    const runButton = page.getByRole('button', { name: '离线沙箱运行', exact: true });
    assert.equal(await runButton.count(), 1);
    assert.equal(await page.locator('.code-preview-actions [data-code-sandbox="download-offline"]').count(), 0);
    await openCodeMoreMenu(page);
    assert.equal(await page.getByRole('menuitem', { name: '下载源码' }).isVisible(), true);
    assert.equal(await page.getByRole('menuitem', { name: '下载离线版' }).isVisible(), true);
    assert.equal(await page.getByRole('menuitem', { name: '保存到本机' }).isVisible(), true);
    await page.keyboard.press('Escape');
    for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        const bounds = await page.locator('.code-block').boundingBox();
        assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
        const action = await runButton.boundingBox();
        assert.ok(action.x >= bounds.x && action.x + action.width <= bounds.x + bounds.width + 1);
    }

    // 2. 用户显式点击「离线沙箱运行」
    await runButton.click();
    const interactiveFrame = page.locator('.code-preview-frame-interactive');
    await interactiveFrame.waitFor({ state: 'visible' });
    assert.equal(await interactiveFrame.getAttribute('sandbox'), 'allow-scripts');
    assert.equal(await interactiveFrame.evaluate(el => el.contentDocument), null);

    const hudText = await page.frameLocator('.code-preview-frame-interactive').locator('#hud').textContent({ timeout: 15000 });
    assert.equal(hudText, 'THREE_OK:1:ORBIT:function:ISOLATED:true');
    assert.equal(await page.frameLocator('.code-preview-frame-interactive').locator('#hud').getAttribute('data-example'),
        "<link rel='stylesheet' href='https://unpkg.com/leaflet@1.9.4/dist/leaflet.css'>");
    assert.match(await page.locator('.code-preview-banner').textContent(), /已使用内置库.*Three\.js/);
    assert.equal(await page.locator('.code-preview-banner.is-error').count(), 0);
    assert.deepEqual(outbound, [], '离线沙箱运行 Three.js 与 OrbitControls 不得产生任何外网请求');

    // 3. 下载独立离线版 HTML：外网 CDN 均已转为内联/data URI，可脱离服务端双击打开
    const [offlineDownload] = await Promise.all([
        page.waitForEvent('download', { timeout: 30000 }),
        clickCodeMoreItem(page, '[data-code-sandbox="download-offline"]')
    ]);
    assert.equal(offlineDownload.suggestedFilename(), '离线页面.html');
    const standaloneText = await fs.readFile(await offlineDownload.path(), 'utf8');
    assert.equal(standaloneText.includes('unpkg.com/three'), false, '独立离线文件不应残留 Three.js 的 unpkg 外链');
    assert.ok(standaloneText.includes('data:text/javascript;base64,'), '独立离线文件应内联 Three.js 与 OrbitControls 模块');
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-offline-preview-'));
    const offlinePage = await page.context().newPage();
    try {
        const filename = path.join(directory, 'preview.html');
        await offlineDownload.saveAs(filename);
        await offlinePage.goto(pathToFileURL(filename).href);
        assert.equal(await offlinePage.locator('#hud').getAttribute('data-example', { timeout: 15000 }),
            "<link rel='stylesheet' href='https://unpkg.com/leaflet@1.9.4/dist/leaflet.css'>");
    } finally {
        await offlinePage.close();
        await fs.rm(directory, { recursive: true, force: true });
    }

    // 4. 切回静态预览，恢复严格无脚本状态
    await page.locator('[data-code-sandbox="static"]').click();
    await page.waitForFunction(() => document.querySelector('.code-preview-frame')?.getAttribute('sandbox') === '');
    assert.equal(await page.locator('.code-preview-frame-interactive').count(), 0);
    assert.equal(await runButton.count(), 1);

    // 5. 测试内置经典脚本（Chart.js）+ 未内置外链拦截告警
    const mixedHtml = `<!doctype html><html><head>
        <script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
        <script src="https://cdn.example.com/unbundled-widget.js"></script>
    </head><body>
        <h1>图表沙箱</h1><p>这段静态说明在图表脚本启动前就会显示。</p><canvas id="c" width="320" height="160"></canvas><p id="res"></p>
        <script>document.getElementById('res').textContent = 'CHART:' + typeof window.Chart;</script>
    </body></html>`;
    await show(page, 'html', mixedHtml);
    assert.equal(await runButton.count(), 1);
    assert.equal(await page.locator('.code-preview-script-notice').count(), 0);
    await page.locator('.code-preview-actions [data-code-sandbox="run"]').click();
    const chartText = await page.frameLocator('.code-preview-frame-interactive').locator('#res').textContent({ timeout: 15000 });
    assert.equal(chartText, 'CHART:function');
    assert.match(await page.locator('.code-preview-banner').textContent(), /预览未加载以下外部资源.*unbundled-widget\.js/);
    assert.deepEqual(outbound, [], '未内置外网脚本必须被拦截，不得发起任何外网请求');
    assert.deepEqual(errors, []);
}));

test('交互画布按实际尺寸适配桌面及手机，保留边距且无双向滚动条', { timeout: 60000 }, async () => fixture(async ({ page }) => {
    await page.evaluate(() => { document.getElementById('answer').style.width = 'min(810px,100%)'; });
    await show(page, 'html', '<!doctype html><style>body{padding:10px 16px;display:flex;justify-content:center}</style><canvas width="960" height="600"></canvas><script>document.querySelector("canvas").getContext("2d")</script>');
    await page.getByRole('button', { name: '离线沙箱运行', exact: true }).click();
    const canvas = page.frameLocator('.code-preview-frame-interactive').locator('canvas');
    await canvas.waitFor();
    assert.equal(await page.locator('.code-preview-status').textContent(), '交互预览运行中');
    for (const width of [1280, 390, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        await page.waitForFunction(() => {
            const stage = document.querySelector('.code-preview-stage');
            const frame = stage.querySelector('iframe');
            return frame.clientWidth === 992 && frame.clientHeight === 620
                && Math.abs(stage.clientHeight - stage.clientWidth * 620 / 992) < 1;
        });
        assert.equal(await canvas.evaluate(el => {
            const root = el.ownerDocument.documentElement;
            return root.scrollWidth <= root.clientWidth && root.scrollHeight <= root.clientHeight
                && el.getBoundingClientRect().left >= 0;
        }), true);
    }
    await canvas.evaluate(el => { el.height = 300; });
    await page.waitForFunction(() => document.querySelector('.code-preview-frame-interactive').clientHeight === 320);
}));

test('离线沙箱全屏脱离消息容器裁剪，退出保留运行状态并恢复内嵌尺寸', { timeout: 60000 }, async () => fixture(async ({ page }) => {
    await page.evaluate(() => {
        Object.assign(document.getElementById('answer').style, { width: 'min(520px, 100%)', transform: 'translateY(0)', overflow: 'hidden' });
    });
    await show(page, 'html', '<button id="counter">0</button><script>const button = document.getElementById("counter"); button.onclick = () => button.textContent = Number(button.textContent) + 1;</script>');
    await page.getByRole('button', { name: '离线沙箱运行', exact: true }).click();
    const frame = page.locator('.code-preview-frame-interactive');
    const counter = page.frameLocator('.code-preview-frame-interactive').locator('#counter');
    await counter.click();
    assert.equal(await counter.textContent(), '1');

    for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await page.getByRole('button', { name: '全屏', exact: true }).click();
        await page.waitForFunction(() => document.fullscreenElement?.classList.contains('code-preview-panel'));
        await page.waitForFunction(() => {
            const panel = document.fullscreenElement;
            const bounds = panel.getBoundingClientRect();
            const iframe = panel.querySelector('iframe').getBoundingClientRect();
            return Math.abs(bounds.left) <= 1 && Math.abs(bounds.top) <= 1
                && Math.abs(bounds.width - window.innerWidth) <= 1 && Math.abs(bounds.height - window.innerHeight) <= 1
                && Math.abs(iframe.width - bounds.width) <= 1 && Math.abs(iframe.bottom - bounds.bottom) <= 1;
        });
        assert.equal(await counter.textContent(), '1', '全屏应保留当前沙箱实例');
        assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts');
        if (width === 1280) {
            await page.getByRole('button', { name: '退出全屏' }).click();
        } else {
            await page.evaluate(() => document.exitFullscreen());
        }
        await page.getByRole('button', { name: '全屏', exact: true }).waitFor();
        await page.waitForFunction(() => {
            const preview = document.querySelector('.code-preview-panel').getBoundingClientRect();
            const iframe = document.querySelector('.code-preview-frame-interactive').getBoundingClientRect();
            return !document.fullscreenElement && preview.width <= 520 && iframe.height < window.innerHeight;
        });
        assert.equal(await counter.textContent(), '1');
    }
    await page.getByRole('button', { name: '全屏', exact: true }).click();
    await page.getByRole('button', { name: '退出全屏' }).waitFor();
    await page.getByRole('button', { name: '切回静态' }).click();
    await page.waitForFunction(() => !document.fullscreenElement && document.querySelector('.code-preview-frame')?.getAttribute('sandbox') === '');
}));

test('离线沙箱将源码语法错误与已映射的库分开提示，保留源码和重新运行入口', { timeout: 60000 }, async () => fixture(async ({ page }) => {
    const source = `<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
<script>document.body.appendChild(document.createTextNode('示例');</script>`;
    await show(page, 'html', source);
    await page.getByRole('button', { name: '离线沙箱运行', exact: true }).click();
    const banner = page.locator('.code-preview-banner.is-error');
    const feedback = await banner.textContent({ timeout: 15000 });
    assert.match(feedback, /HTML 脚本语法错误.*missing \) after argument list.*请查看源码/);
    assert.match(feedback, /已使用内置库.*Chart\.js/);
    assert.doesNotMatch(feedback, /Failed to execute 'write'/);
    assert.equal(await page.getByRole('button', { name: '重新运行' }).isVisible(), true);
    await page.getByRole('button', { name: '源码', exact: true }).click();
    assert.equal(await page.locator('.code-preview-source code').textContent(), source);
}));

test('离线沙箱播放交互（100vh/innerHeight 舞台叠字幕与视口裁剪动画）不会把预览区不断拉高', { timeout: 60000 }, async () => fixture(async ({ page }) => {
    await page.evaluate(() => { document.getElementById('answer').style.width = 'min(810px,100%)'; });

    // 1. 模拟 3D 分镜/播放器：canvas 跟随 window.innerHeight，底部有控制栏，点击播放后字幕反复变化
    const storyboardHtml = `<!doctype html><html><head><style>
        html, body { margin: 0; padding: 0; background: #0b1020; color: #fff; font-family: sans-serif; }
        #stage { width: 100%; height: 100vh; position: relative; }
        canvas { display: block; width: 100%; height: 100%; }
        #bar { padding: 14px 16px; background: #141b33; display: flex; gap: 12px; align-items: center; }
        #sub { padding: 0 16px; line-height: 1.6; }
    </style></head><body>
        <div id="stage"><canvas id="c"></canvas></div>
        <div id="bar"><button id="play" type="button">播放</button><span id="state">就绪</span></div>
        <div id="sub"></div>
        <script>
            const c = document.getElementById('c');
            const ctx = c.getContext('2d');
            function syncCanvas() {
                c.width = window.innerWidth;
                c.height = window.innerHeight;
                ctx.fillStyle = '#0f172a';
                ctx.fillRect(0, 0, c.width, c.height);
            }
            window.addEventListener('resize', syncCanvas);
            syncCanvas();
            let tick = 0;
            document.getElementById('play').addEventListener('click', () => {
                tick += 1;
                document.getElementById('state').textContent = '播放中 #' + tick;
                document.getElementById('sub').innerHTML = tick % 2
                    ? '<p>第一幕：画面推进中，显示两行字幕说明。<br>补充说明文字触发高度变化。</p>'
                    : '<p>第二幕：单行字幕。</p>';
            });
        </script>
    </body></html>`;

    await show(page, 'html', storyboardHtml);
    await page.getByRole('button', { name: '离线沙箱运行', exact: true }).click();
    const frame = page.frameLocator('.code-preview-frame-interactive');
    const playBtn = frame.locator('#play');
    await playBtn.waitFor({ state: 'visible' });
    await page.waitForTimeout(350);
    const initialStageHeight = await page.locator('.code-preview-stage').evaluate(el => el.clientHeight);
    assert.ok(initialStageHeight >= 480 && initialStageHeight <= 760, `初始画布舞台高度应稳定在合理区间，实际：${initialStageHeight}`);

    for (let i = 0; i < 6; i += 1) {
        await playBtn.click();
        await page.waitForTimeout(120);
    }
    await page.waitForTimeout(250);
    const afterPlayHeight = await page.locator('.code-preview-stage').evaluate(el => el.clientHeight);
    assert.ok(afterPlayHeight <= 760, `多次点击播放后舞台高度不得被拉高，实际：${afterPlayHeight}`);
    assert.ok(afterPlayHeight <= initialStageHeight + 40, `播放前后舞台高度不应出现棘轮式增长（初值 ${initialStageHeight}，播后 ${afterPlayHeight}）`);

    // 2. 视口锁定（overflow: hidden; height: 100vh）舞台在播放时产生越界动画元素，舞台高度保持不变
    const lockedHtml = `<!doctype html><html><head><style>
        html, body { margin: 0; width: 100%; height: 100vh; overflow: hidden; background: #000; color: #fff; }
        canvas { position: fixed; inset: 0; width: 100%; height: 100%; }
        #play { position: fixed; left: 16px; bottom: 16px; z-index: 2; }
        #offscreen { position: relative; margin-top: 1400px; height: 200px; display: none; }
    </style></head><body>
        <canvas id="c" width="640" height="360"></canvas>
        <button id="play" type="button">播放</button>
        <div id="offscreen">越界动画层</div>
        <script>
            document.getElementById('c').getContext('2d');
            document.getElementById('play').addEventListener('click', () => {
                document.getElementById('offscreen').style.display = 'block';
            });
        </script>
    </body></html>`;
    await show(page, 'html', lockedHtml);
    await page.getByRole('button', { name: '离线沙箱运行', exact: true }).click();
    const lockedPlay = page.frameLocator('.code-preview-frame-interactive').locator('#play');
    await lockedPlay.waitFor({ state: 'visible' });
    await page.waitForTimeout(250);
    const beforeLockedHeight = await page.locator('.code-preview-stage').evaluate(el => el.clientHeight);
    await lockedPlay.click();
    await page.waitForTimeout(300);
    const afterLockedHeight = await page.locator('.code-preview-stage').evaluate(el => el.clientHeight);
    assert.equal(afterLockedHeight, beforeLockedHeight, '视口锁定舞台在播放越界动画元素时不得改变舞台高度');
}));
