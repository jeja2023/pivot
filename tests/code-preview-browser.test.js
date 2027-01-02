'use strict';
/* global window, document, getComputedStyle, Blob */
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

async function fixture(run, { viewport = { width: 1280, height: 900 } } = {}) {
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
        window.Pivot.exposeModule('chat.ui', { showToast: window.showToast });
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
        '/common/sandbox-edition.js', '/common/sandbox-library-catalog.js', '/common/sandbox-office.js', '/common/sandbox-presentation.js', '/common/chat-presentation.js', '/chat/presentation-viewer.js', '/chat/render-presentation.js',
        '/common/chat-office.js', '/common/official-writing-format.js', '/common/sandbox-documents.js', '/chat/office-viewer.js', '/chat/render-office.js', '/common/sandbox-delivery.js', '/common/sandbox-preview-telemetry.js', '/common/sandbox-offline-runtime.js', '/chat/chat-preview-drawer.js', '/chat/render-code-preview.js', '/chat/artifact-renderer.js', '/chat/render-markdown-emphasis.js', '/chat/render.js', '/chat/render-charts.js', '/chat/render-messages.js', '/chat/code-delivery.js', '/fixture.js', '/chat/app/dialogs.js'].map(src => `<script defer src="${src}"></script>`).join('')}
        </head><body><div id="confirm-container" class="modal-overlay hidden"><h2 id="confirm-title"></h2><p id="confirm-message"></p>
            <button id="confirm-ok-btn">确认</button><button id="modal-confirm-cancel">取消</button></div>${inputPromptMarkup}<main class="text-body" id="answer"></main><p id="notice"></p></body></html>`));
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    const service = app.listen(0, '127.0.0.1'); await new Promise(resolve => service.once('listening', resolve));
    const browser = await chromium.launch({ headless: true });
    try {
        const context = await browser.newContext({ viewport });
        const page = await context.newPage();
        await page.goto(`http://127.0.0.1:${service.address().port}/`);
        await page.waitForFunction(() => (
            window.Pivot?.moduleApi('chat.codeFormats')?.extensionForLanguage
            && window.Pivot?.moduleApi('chat.codeDelivery')?.downloadCodeBlock
            && typeof window.Pivot?.legacy?.showConfirm === 'function'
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

test('对话文稿在桌面与窄屏以文件卡片打开右侧抽屉预览，支持键盘翻页、讲稿、全屏与停止播放', async () => fixture(async ({ page }) => {
    const source = JSON.stringify({ title: '项目进展', slides: [
        { title: '季度项目', points: ['从目标到落地'] },
        { title: '重点工作', points: ['评估进度', '确认验收'], speakerNotes: '说明验收安排。' },
        { title: '未来计划', points: ['推进下一阶段'] }
    ] });
    await show(page, 'pivot-ppt', source, true);
    assert.equal(await page.locator('.chat-ppt').count(), 0);
    assert.equal(await page.locator('[data-chat-ppt-open]').isDisabled(), true);
    await show(page, 'pivot-ppt', source);
    assert.equal(await page.locator('.chat-ppt').count(), 0);
    assert.equal(await page.locator('.chat-ppt-block.chat-preview-file-card').count(), 1);
    assert.match(await page.locator('[data-chat-ppt-open]').innerText(), /项目进展\.pptx/);
    assert.match(await page.locator('[data-chat-ppt-open]').innerText(), /PPTX/);
    await page.locator('[data-chat-ppt-open]').click();
    const drawer = page.locator('.chat-ppt-drawer.chat-result-preview');
    await drawer.waitFor({ state: 'visible' });
    const viewer = drawer.locator('.chat-ppt');
    const slide = viewer.locator('.chat-ppt-stage canvas');
    await slide.waitFor({ timeout: 3000 });
    assert.equal(await viewer.locator('.chat-ppt-strip button').count(), 3);
    await viewer.press('ArrowRight');
    assert.match(await slide.getAttribute('aria-label'), /重点工作/);
    await viewer.getByText('讲稿备注').click();
    assert.equal(await viewer.getByText('说明验收安排。').isVisible(), true);
    await viewer.getByText('播放', { exact: true }).click();
    await viewer.getByText('暂停', { exact: true }).click();
    await viewer.getByText('全屏', { exact: true }).click();
    await page.waitForFunction(() => Boolean(document.fullscreenElement), null, { timeout: 3000 });
    await viewer.press('End');
    assert.equal(await viewer.locator('.chat-ppt-page').textContent(), '3 / 3');
    await viewer.getByText('退出全屏').click();
    for (const width of [1280, 375]) {
        await page.setViewportSize({ width, height: 800 });
        await viewer.locator('[data-slide="0"]').click();
        assert.equal(await viewer.evaluate(box => box.scrollWidth <= box.clientWidth + 1), true);
        assert.ok((await slide.boundingBox()).height > 135);
    }
    await show(page, 'pivot-ppt', '{"title":"不完整"}');
    assert.equal(await page.locator('.chat-ppt').count(), 0);
    assert.equal(await page.locator('.chat-result-preview').count(), 0);
    assert.match(await page.locator('.chat-ppt-block').textContent(), /1 至 40 页/);
}));

async function openHtmlDrawer(page, index = 0) {
    await page.locator('[data-code-preview-open]').nth(index).click();
    await page.locator('.code-preview-drawer').waitFor({ state: 'visible' });
}

async function openCodeMoreMenu(page) {
    await page.locator('[data-code-more]').click();
    await page.locator('.code-more-menu.is-open').waitFor({ state: 'visible' });
    // 等待合成器提交菜单与禁用 iframe 指针事件的最新帧，避免跨进程沙箱 iframe 吞掉重叠菜单点击。
    await page.evaluate(() => new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))));
}

async function clickCodeMoreItem(page, selector) {
    await openCodeMoreMenu(page);
    await page.locator(`.code-more-menu.is-open ${selector}`).click();
}

test('HTML/HTM 静态预览在对话内显示紧凑文件卡片，点击后于右侧抽屉隔离脚本并支持关闭销毁', { timeout: 60000 }, async () => fixture(async ({ page }) => {
    const outbound = []; const errors = [];
    page.on('request', request => { if (!request.url().startsWith(new URL(page.url()).origin) && !request.url().startsWith('blob:')) outbound.push(request.url()); });
    page.on('pageerror', error => errors.push(error.message));
    const source = '<!doctype html><html><head><style>body{background:lightblue;color:navy}h1{font-size:28px} .box{border:2px solid navy;padding:24px}</style></head><body><div class="box"><h1>静态页面示例</h1><p>中文、样式与布局</p></div><script>parent.document.body.textContent="被覆盖";fetch("https://example.com/leak")</script><img src="https://example.com/a.png" onerror="alert(1)"><iframe src="/fixture.js"></iframe><form action="/leak"><input autofocus><button>提交</button></form><a href="https://example.com/leak">外部链接</a></body></html>';
    await show(page, 'HTM', source);
    // 对话中默认仅显示紧凑文件卡片，不直接展开内嵌 iframe
    assert.equal(await page.locator('.chat-preview-file-card').count(), 1);
    assert.equal(await page.locator('.chat-preview-file-name').textContent(), '静态页面示例.html');
    assert.equal(await page.locator('.code-preview-frame').count(), 0);
    await openHtmlDrawer(page);
    await page.waitForFunction(() => document.querySelector('.code-preview-drawer .code-preview-status')?.textContent.includes('脚本和外部资源未加载'));
    const frame = page.locator('.code-preview-drawer .code-preview-frame');
    assert.equal(await frame.getAttribute('sandbox'), '');
    assert.equal(await frame.evaluate(element => element.contentDocument), null);
    const preview = page.frameLocator('.code-preview-drawer .code-preview-frame');
    assert.equal(await preview.locator('h1').textContent(), '静态页面示例');
    assert.equal(await preview.locator('h1').evaluate(element => getComputedStyle(element).color), 'rgb(0, 0, 128)');
    assert.equal(await preview.locator('script,iframe,form,input,button,[href],[src]').count(), 0);
    assert.ok((await frame.getAttribute('srcdoc')).includes("default-src 'none'"));
    assert.equal(await page.locator('#answer h1').count(), 0);
    await page.locator('.code-preview-drawer [data-code-view="source"]').click();
    assert.equal(await page.locator('.code-preview-drawer .code-preview-source').isVisible(), true);
    assert.equal(await page.locator('.code-preview-drawer .code-preview-source code').textContent(), source);
    const filenameInput = answerInputPrompt(page, '页面.htm', '代码.html');
    const [downloaded] = await Promise.all([
        page.waitForEvent('download', { timeout: 30000 }),
        clickCodeMoreItem(page, '.code-download-btn')
    ]);
    assert.equal(downloaded.suggestedFilename(), '页面.html');
    await filenameInput;
    assert.equal(await fs.readFile(await downloaded.path(), 'utf8'), source);
    assert.equal(await page.locator('.code-save-local-btn').count(), 0);
    await page.locator('.code-preview-drawer [data-code-view="preview"]').click();
    await fs.mkdir(path.resolve('output/code-preview'), { recursive: true });
    for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        const bounds = await page.locator('.code-preview-drawer').evaluate(element => ({ width: element.clientWidth, content: element.scrollWidth }));
        assert.ok(bounds.content <= bounds.width + 2, JSON.stringify(bounds));
        await page.screenshot({ path: path.resolve(`output/code-preview/html-${width}.png`), fullPage: true });
    }
    await page.getByRole('button', { name: '关闭预览' }).click();
    assert.equal(await page.locator('.code-preview-drawer').count(), 0);
    assert.equal(page.frames().length, 1);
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
    await clickCodeMoreItem(page, '.code-download-btn'); await invalidInput; await page.waitForFunction(() => !document.querySelector('.code-download-btn').disabled);
    assert.equal(calls.length, before); assert.match(await page.locator('#notice').textContent(), /扩展名/);
}));

test('HTML 流式等待与超限反馈保留源码，移除节点、切换账号和迟到下载不恢复旧内容', { timeout: 60000 }, async () => fixture(async ({ page, calls }) => {
    await show(page, 'html', '<h1>接收中', true);
    assert.equal(await page.locator('.code-preview-frame').count(), 0);
    assert.equal(await page.locator('[data-code-preview-open]').isDisabled(), true);
    assert.match(await page.locator('.chat-preview-file-desc').textContent(), /正在接收/);
    await show(page, 'html', '<h1>完整页面</h1>');
    await openHtmlDrawer(page);
    await page.frameLocator('.code-preview-frame').locator('h1').waitFor();
    await page.evaluate(() => { document.getElementById('answer').replaceChildren(); });
    assert.equal(page.frames().length, 1);
    assert.equal(await page.locator('.code-preview-drawer').count(), 0);
    await show(page, 'html', '<p>' + '大'.repeat(750000) + '</p>');
    await openHtmlDrawer(page);
    assert.match(await page.locator('.code-preview-status').textContent(), /超过大小限制/);
    assert.equal(await page.locator('.code-preview-frame').count(), 0);
    await show(page, 'html', '<h1>旧账号</h1>');
    await openHtmlDrawer(page);
    await page.frameLocator('.code-preview-frame').locator('h1').waitFor();
    let release; const held = new Promise(resolve => { release = resolve; });
    await page.route('**/api/agents/code-renditions', async route => { await held; await route.continue(); });
    const filenameInput = answerInputPrompt(page, '页面.html'); await clickCodeMoreItem(page, '.code-download-btn'); await filenameInput;
    await page.evaluate(() => { window.Pivot.legacy.currentUser = { id: 2 }; document.body.setAttribute('data-theme', 'dark'); });
    await page.waitForFunction(() => document.getElementById('answer').textContent.includes('账号已切换'));
    assert.equal(await page.locator('.code-preview-drawer').count(), 0);
    assert.equal(await page.locator('.code-preview-frame').count(), 0);
    release(); await page.unrouteAll({ behavior: 'wait' });
    assert.equal(calls.filter(call => call.route === 'delivery').length, 0);
}));

test('代码下载输入弹窗支持取消与账号变化，不使用原生 prompt', { timeout: 60000 }, async () => fixture(async ({ page, calls }) => {
    await show(page, 'txt', '需要保存的内容');
    assert.equal(await page.locator('.code-save-local-btn').count(), 0);
    const canceled = answerInputPrompt(page, null);
    await clickCodeMoreItem(page, '.code-download-btn'); await canceled;
    await page.waitForFunction(() => !document.querySelector('.code-download-btn').disabled);
    assert.deepEqual(calls, []);
    const before = calls.length;
    await clickCodeMoreItem(page, '.code-download-btn');
    await page.locator('#input-prompt-field').waitFor({ state: 'visible' });
    await page.setViewportSize({ width: 390, height: 844 });
    const bounds = await page.locator('#input-prompt-container .modal').boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 391);
    await fs.mkdir(path.resolve('output/code-preview'), { recursive: true });
    await page.screenshot({ path: path.resolve('output/code-preview/save-modal-390.png'), fullPage: true });
    await page.evaluate(() => { window.Pivot.legacy.currentUser = { id: 2 }; });
    await page.locator('#modal-input-prompt-ok').click();
    await page.waitForFunction(() => !document.querySelector('.code-download-btn').disabled);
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
    await openHtmlDrawer(page);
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
    await openHtmlDrawer(page);
    await page.waitForFunction(() => document.querySelector('.code-preview-status')?.textContent.includes('脚本和外部资源未加载'));

    const wideMetrics = await page.evaluate(() => {
        const block = document.querySelector('.code-preview-drawer');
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
    const beforeToggleHeight = await page.locator('.code-preview-stage').evaluate(el => Math.round(el.getBoundingClientRect().height));
    await page.locator('.code-preview-drawer [data-code-view="source"]').click();
    await page.locator('.code-preview-drawer [data-code-view="preview"]').click();
    const afterToggleHeight = await page.locator('.code-preview-stage').evaluate(el => Math.round(el.getBoundingClientRect().height));
    assert.ok(afterToggleHeight >= 220 && Math.abs(afterToggleHeight - beforeToggleHeight) <= 2, `切回预览后应保持完整比例高度，切前=${beforeToggleHeight}，切后=${afterToggleHeight}`);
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
    await openHtmlDrawer(page);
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
    assert.equal(await page.getByRole('menuitem', { name: '保存到本机' }).count(), 0);
    await page.keyboard.press('Escape');
    for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        const bounds = await page.locator('.code-preview-drawer').boundingBox();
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
    assert.doesNotMatch(await page.locator('.code-preview-banner').textContent() || '', /已使用内置库/);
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
    await openHtmlDrawer(page);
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
    await openHtmlDrawer(page);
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

test('离线沙箱全屏脱离抽屉裁剪，退出保留运行状态并恢复右侧抽屉尺寸', { timeout: 60000 }, async () => fixture(async ({ page }) => {
    await page.evaluate(() => {
        Object.assign(document.getElementById('answer').style, { width: 'min(520px, 100%)', transform: 'translateY(0)', overflow: 'hidden' });
    });
    await show(page, 'html', '<button id="counter">0</button><script>const button = document.getElementById("counter"); button.onclick = () => button.textContent = Number(button.textContent) + 1;</script>');
    await openHtmlDrawer(page);
    await page.getByRole('button', { name: '离线沙箱运行', exact: true }).click();
    await page.locator('.code-preview-status', { hasText: '交互预览运行中' }).waitFor();
    const frame = page.locator('.code-preview-frame-interactive');
    const counter = page.frameLocator('.code-preview-frame-interactive').locator('#counter');
    await counter.waitFor({ state: 'visible' });
    // 等待沙箱脚本完成装载与首轮尺寸适配帧提交，避免跨进程 iframe 点击早于事件绑定或落入过期命中区。
    await page.frameLocator('.code-preview-frame-interactive').locator('html').evaluate(() => (
        document.readyState === 'complete'
            ? undefined
            : new Promise(resolve => window.addEventListener('load', resolve, { once: true }))
    ));
    await page.evaluate(() => new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))));
    await counter.click();
    await counter.filter({ hasText: '1' }).waitFor({ timeout: 5000 });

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
            const expectedMax = window.innerWidth > 700 ? Math.min(880, window.innerWidth * 0.5) + 2 : window.innerWidth + 2;
            return !document.fullscreenElement && preview.width <= expectedMax && iframe.height < window.innerHeight;
        });
        assert.equal(await counter.textContent(), '1');
    }
    await page.getByRole('button', { name: '全屏', exact: true }).click();
    await page.getByRole('button', { name: '退出全屏' }).waitFor();
    await page.getByRole('button', { name: '切回静态' }).click();
    await page.waitForFunction(() => !document.fullscreenElement && document.querySelector('.code-preview-frame')?.getAttribute('sandbox') === '');
}));

test('右侧抽屉支持在多个 HTML 文件卡片间切换、关闭立即销毁并在重开时重新加载', { timeout: 60000 }, async () => fixture(async ({ page }) => {
    await page.evaluate(() => {
        const root = document.getElementById('answer');
        const md = [
            '第一个页面：',
            '```html',
            '<title>计数器甲</title><button id="c1">0</button><script>const b=document.getElementById("c1");b.onclick=()=>b.textContent=Number(b.textContent)+1;</script>',
            '```',
            '第二个页面：',
            '```html',
            '<title>看板乙</title><h1>看板乙正文</h1>',
            '```'
        ].join('\n');
        window.Pivot.html.setHtml(root, window.Pivot.legacy.renderMarkdown(md));
        window.Pivot.legacy.renderPivotCharts(root);
    });
    assert.deepEqual(await page.locator('.chat-preview-file-name').allTextContents(), ['计数器甲.html', '看板乙.html']);
    assert.equal(await page.locator('.code-preview-drawer').count(), 0);

    // 1. 打开第一个卡片并运行沙箱，点击计数变为 1
    await openHtmlDrawer(page, 0);
    assert.equal(await page.locator('.chat-result-preview-title').textContent(), '计数器甲.html');
    assert.equal(await page.locator('.chat-preview-file-card').nth(0).evaluate(el => el.classList.contains('is-preview-active')), true);
    await page.getByRole('button', { name: '离线沙箱运行', exact: true }).click();
    const c1 = page.frameLocator('.code-preview-frame-interactive').locator('#c1');
    await c1.click();
    assert.equal(await c1.textContent(), '1');

    // 2. 点击第二个卡片，立即销毁第一个沙箱并切换右侧抽屉内容
    await openHtmlDrawer(page, 1);
    assert.equal(await page.locator('.chat-result-preview-title').textContent(), '看板乙.html');
    assert.equal(await page.locator('.chat-preview-file-card').nth(0).evaluate(el => el.classList.contains('is-preview-active')), false);
    assert.equal(await page.locator('.chat-preview-file-card').nth(1).evaluate(el => el.classList.contains('is-preview-active')), true);
    assert.equal(await page.locator('.code-preview-frame-interactive').count(), 0);
    assert.equal(await page.frameLocator('.code-preview-frame').locator('h1').textContent(), '看板乙正文');

    // 3. 按 Esc 关闭抽屉，释放全部 iframe 并恢复触发卡片焦点；重新打开卡片甲并运行后状态重置为 0
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.code-preview-drawer').count(), 0);
    assert.equal(page.frames().length, 1);
    assert.equal(await page.locator('[data-code-preview-open]').nth(1).evaluate(el => el === document.activeElement), true);

    await openHtmlDrawer(page, 0);
    await page.getByRole('button', { name: '离线沙箱运行', exact: true }).click();
    assert.equal(await page.frameLocator('.code-preview-frame-interactive').locator('#c1').textContent(), '0');

    // 4. 会话切换事件自动关闭抽屉并销毁沙箱
    await page.evaluate(() => document.dispatchEvent(new window.CustomEvent('pivot:chat-session-changing')));
    assert.equal(await page.locator('.code-preview-drawer').count(), 0);
    assert.equal(page.frames().length, 1);
}));

test('离线沙箱将源码语法错误与已映射的库分开提示，保留源码和重新运行入口', { timeout: 60000 }, async () => fixture(async ({ page }) => {
    const source = `<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
<script>document.body.appendChild(document.createTextNode('示例');</script>`;
    await show(page, 'html', source);
    await openHtmlDrawer(page);
    await page.getByRole('button', { name: '离线沙箱运行', exact: true }).click();
    const banner = page.locator('.code-preview-banner.is-error');
    const feedback = await banner.textContent({ timeout: 15000 });
    assert.match(feedback, /HTML 脚本语法错误.*missing \) after argument list.*请查看源码/);
    assert.doesNotMatch(feedback, /已使用内置库/);
    assert.doesNotMatch(feedback, /Failed to execute 'write'/);
    assert.equal(await page.getByRole('button', { name: '重新运行' }).isVisible(), true);
    await page.getByRole('button', { name: '源码', exact: true }).click();
    assert.equal(await page.locator('.code-preview-drawer .code-preview-source code').textContent(), source);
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
    await openHtmlDrawer(page);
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
    await openHtmlDrawer(page);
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

// 新增库必须同时通过实际隔离页和 file: 单文件验证。
async function verifySandboxPair(page, source, check) {
    const outbound = [];
    const errors = [];
    const observe = target => {
        target.on('pageerror', error => errors.push(error.message.slice(0, 220)));
        target.on('request', request => {
            if (/^https?:/.test(request.url()) && !request.url().startsWith(new URL(page.url()).origin + '/')) outbound.push(request.url());
        });
    };
    observe(page);
    await show(page, 'html', source);
    await openHtmlDrawer(page);
    await page.getByRole('button', { name: '离线沙箱运行', exact: true }).click();
    const frame = page.frameLocator('.code-preview-frame-interactive');
    const offlinePage = await page.context().newPage();
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-sandbox-pair-'));
    try {
        await check(frame);
        const [download] = await Promise.all([
            page.waitForEvent('download'), clickCodeMoreItem(page, '[data-code-sandbox="download-offline"]')
        ]);
        const filename = path.join(directory, 'demo.html');
        await download.saveAs(filename);
        observe(offlinePage);
        await offlinePage.route('http://**/*', route => route.abort());
        await offlinePage.route('https://**/*', route => route.abort());
        await offlinePage.goto(pathToFileURL(filename).href);
        await check(offlinePage);
        assert.deepEqual(outbound, []);
        assert.deepEqual(errors, []);
    } catch (error) {
        error.message += '，页面错误：' + errors.join('、') + ' ' + await page.locator('.code-preview-banner').first().textContent();
        throw error;
    } finally {
        await offlinePage.close();
        await fs.rm(directory, { recursive: true, force: true });
    }
}

test('新增离线库支持经典 JSX 与模块 JSX、React Hooks 和客户端入口', { timeout: 60000 }, async () => fixture(async ({ page }) => {
    await verifySandboxPair(page, `<div id="a"></div><div id="b"></div>
        <script type="text/babel">
            const Counter = () => {const [n,set] = React.useState(0);return <button onClick={()=>set(n+1)}>{n}</button>};
            ReactDOM.createRoot(document.getElementById("a")).render(<Counter/>);
        </script>
        <script data-type="module" type="text/jsx">
            import { useState } from 'react';
            import { jsx } from 'react/jsx-runtime';
            import { createRoot } from 'react-dom/client';
            function Demo(){ const [n,set]=useState(2);return <button onClick={()=>set(n+1)}>{n}</button> }
            createRoot(document.getElementById("b")).render(jsx(Demo,{}));
        </script>`, async view => {
        for (const [id, value] of [['a', '1'], ['b', '3']]) {
            const button = view.locator('#' + id + ' button');
            await button.click({ timeout: 8000 });
            assert.equal(await button.textContent(), value);
        }
    });
}));

test('新增离线库支持底图数据、控制面板、三维扩展与二维引擎', { timeout: 60000 }, async () => fixture(async ({ page }) => {
    await verifySandboxPair(page, `<div id="stage"></div><output></output>
        <script src="d3"></script><script src="topojson-client"></script>
        <script type="module">
            import GUI from 'lil-gui';
            import { ArcballControls } from 'three/addons/controls/ArcballControls.js';
            import { MTLLoader } from 'three/addons/loaders/MTLLoader.js';
            import { EXRLoader } from 'three/addons/loaders/EXRLoader.js';
            import { GPUComputationRenderer } from 'three/addons/misc/GPUComputationRenderer.js';
            import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
            import Konva from 'konva';
            import { Container } from 'pixi.js';
            import { evaluate } from 'mathjs';
            import { Frequency } from 'tone';
            import { toPng } from 'html-to-image';
            const params={n:1};new GUI().add(params,'n',0,10).setValue(3);
            const atlas=await d3.json('https://cdn.jsdelivr.net/npm/world-atlas@2/countries-110m.json');
            const features=topojson.feature(atlas,atlas.objects.countries).features;
            const stage=new Konva.Stage({container:'stage',width:20,height:20});
            stage.add(new Konva.Layer());
            const valid=[ArcballControls,MTLLoader,EXRLoader,GPUComputationRenderer,SkeletonUtils.clone,toPng].every(x=>typeof x==='function');
            document.querySelector('output').textContent=[features.length>150,params.n,valid,new Container().children.length,evaluate('3*7'),Frequency('A4').toFrequency(),stage.width()].join('/');
        </script>`, async view => {
        assert.equal(await view.locator('output:not(:empty)').textContent({ timeout: 9000 }), 'true/3/true/0/21/440/20');
    });
}));

test('新增离线库支持图表插件、日历、数学计算和媒体全局入口', { timeout: 60000 }, async () => fixture(async ({ page }) => {
    await verifySandboxPair(page, `<output></output><canvas></canvas><div id="cal"></div><div id="word"></div>
        <script src="chartjs-plugin-datalabels"></script><script src="chartjs-plugin-annotation"></script>
        <script src="echarts-wordcloud"></script><script src="echarts-gl"></script>
        <script src="fullcalendar"></script><script src="mathjs"></script><script src="tone"></script>
        <script src="pixi.js"></script><script src="konva"></script><script src="lil-gui"></script>
        <script>
            Chart.register(ChartDataLabels);
            const chart = new Chart(document.querySelector('canvas'), {type:'bar',data:{labels:['甲'],datasets:[{data:[2]}]},options:{responsive:false,animation:false}});
            const word = echarts.init(document.querySelector('#word'),null,{width:300,height:160});
            word.setOption({series:[{type:'wordCloud',data:[{name:'测试',value:1}]}]});
            new FullCalendar.Calendar(document.querySelector('#cal'), {initialView:'dayGridMonth'}).render();
            const libs=[lil.GUI,Konva.Stage,PIXI.Container,Tone.Synth,echarts.SeriesModel.getClass('series','surface')];
            document.querySelector('output').textContent=[chart.isPluginEnabled('datalabels'),chart.isPluginEnabled('annotation'),!!document.querySelector('.fc-daygrid-day'),word.getOption().series[0].type,math.evaluate('2^3'),libs.every(x=>typeof x==='function')].join('/');
        </script>`, async view => {
        assert.equal(await view.locator('output:not(:empty)').textContent({ timeout: 9000 }), 'true/true/true/wordCloud/8/true');
    });
}));

test('新增离线库导出图片和 PDF 需要宿主确认且撤销后不能下载', { timeout: 45000 }, async () => fixture(async ({ page }) => {
    await show(page, 'html', `<button id="png" disabled>图片</button><button id="pdf" disabled>文档</button>
        <script src="html-to-image"></script><script src="jspdf"></script>
        <script>
            document.getElementById('png').onclick=async()=>PivotExport.save(await htmlToImage.toBlob(document.getElementById('png')),'图片.png');
            document.getElementById('pdf').onclick=()=>new jspdf.jsPDF().save('报告.pdf');
            document.getElementById('png').disabled=false;
            document.getElementById('pdf').disabled=false;
        </script>`);
    await openHtmlDrawer(page);
    await page.getByRole('button', { name: '离线沙箱运行', exact: true }).click();
    await page.locator('.code-preview-status', { hasText: '交互预览运行中' }).waitFor();
    const frame = page.frameLocator('.code-preview-frame-interactive');
    await frame.locator('#png:enabled').waitFor();
    // 等待新建沙箱 iframe 完成首轮尺寸适配与合成帧提交，避免点击落入过期区域。
    await page.evaluate(() => new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))));
    const downloads = [];
    page.on('download', item => downloads.push(item.suggestedFilename()));
    await frame.locator('#png').click();
    await page.locator('#confirm-ok-btn').waitFor({ timeout: 5000 });
    assert.deepEqual(downloads, []);
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#confirm-ok-btn').click()]);
    assert.equal(download.suggestedFilename(), '图片.png');
    await page.waitForTimeout(1050);
    await frame.locator('#pdf').click();
    await page.locator('#confirm-ok-btn').waitFor({ timeout: 5000 });
    assert.match(await page.locator('#confirm-message').textContent(), /报告\.pdf/);
    await page.evaluate(() => { window.Pivot.legacy.currentUser = { id: 2 }; });
    await page.locator('#confirm-ok-btn').click();
    await page.waitForTimeout(200);
    assert.deepEqual(downloads, ['图片.png']);
}));

test('新增离线库支持交互空间的 JSX 默认组件，运行前仅显示源码', { timeout: 30000 }, async () => fixture(async ({ page }) => {
    await page.evaluate(() => {
        new window.Pivot.ArtifactRenderer().render('#answer', {
            type: 'react',
            content: 'import { useState } from "react";\nexport default function Demo(){const [v,set]=useState(1);return <button onClick={()=>set(v+1)}>{v}</button>}'
        }, { showToolbar: false });
    });
    assert.equal(await page.locator('#answer iframe').count(), 0);
    await page.getByRole('button', { name: '离线沙箱运行' }).click();
    const control = page.frameLocator('.pivot-artifact-iframe').locator('#root button');
    await control.click({ timeout: 8000 });
    assert.equal(await control.textContent(), '2');
}));

test('扩展兼容库在沙箱和单文件中渲染图表、画板、图标、高亮与截图', { timeout: 90000 }, async () => fixture(async ({ page }) => {
    await verifySandboxPair(page, `<output></output><div id="shot">内容</div><i class="ti ti-home"></i>
        <canvas id="board" width="60" height="40"></canvas><div id="plot"></div><div id="line"></div>
        <script src="https://cdn.plot.ly/plotly-2.35.2.min.js"></script>
        <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@tabler/icons-webfont@3/dist/tabler-icons.min.css">
        <script src="https://cdnjs.cloudflare.com/ajax/libs/fabric.js/5.3.0/fabric.min.js"></script>
        <script src="prismjs"></script><script src="html2canvas"></script><script src="htm"></script>
        <script src="https://unpkg.com/vis-timeline/standalone/umd/vis-timeline-graph2d.min.js"></script>
        <script>
        (async () => {
            const board=new fabric.StaticCanvas('board'); board.add(new fabric.Rect({width:12,height:20}));
            const syntax=Prism.highlight('a = 1',Prism.languages.python,'python');
            const list=new vis.DataSet([{id:1,content:'事件',start:'2026-01-01'}]);
            const timeline=new vis.Timeline(document.getElementById('line'),list,{height:100});
            await Plotly.newPlot('plot',[{type:'scatter',x:[1,2],y:[2,3]}],{width:300,height:180},{displayModeBar:false});
            const canvas=await html2canvas(document.getElementById('shot'),{logging:false});
            const mask=getComputedStyle(document.querySelector('.ti'), '::before').maskImage;
            document.querySelector('output').textContent=[board.size(),syntax.includes('token'),timeline.itemsData.length,
                !!document.querySelector('#plot .scatterlayer'),canvas.width>0,mask.startsWith('url('),typeof htm].join('/');
        })().catch(e=>{document.querySelector('output').textContent=e.message});
        </script>`, async view => {
        assert.equal(await view.locator('output:not(:empty)').textContent({ timeout: 14000 }), '1/true/1/true/true/true/function');
    });
}));

test('历史 PptxGenJS 下载按钮先打开本地预览，返回网页、撤销导入和切换账号都不产生下载', { timeout: 45000 }, async () => fixture(async ({ page }) => {
    const downloads = [], outbound = [], errors = [];
    page.on('download', item => downloads.push(item));
    page.on('request', request => {
        if (request.url().includes('/api/apps/presentations')) outbound.push(request.url());
    });
    page.on('pageerror', error => errors.push(error.message));
    const source = `<button id="old" disabled>生成PPT文件</button>
        <script src="pptxgenjs"></script><script>
        const oldBtn = document.querySelector('#old');
        oldBtn.onclick=async()=>{
            const doc = new PptxGenJS();
            const first = doc.addSlide();
            first.addText('旧版文稿',{x:1,y:1,w:5,h:1});
            first.addShape(doc.ShapeType.rect,{x:1,y:2,w:3,h:1,fill:{color:'23A993'}});
            doc.addSlide().addTable([['季度','进度'],['一季度','完成']],{x:1,y:1,w:6,h:3});
            await doc.writeFile({fileName:'历史文稿.pptx'});
        };
        oldBtn.disabled = false;</script>`;
    await show(page, 'html', source);
    await openHtmlDrawer(page);
    await page.getByRole('button', { name: '离线沙箱运行', exact: true }).click();
    await page.locator('.code-preview-status', { hasText: '交互预览运行中' }).waitFor();
    const frame = page.frameLocator('.code-preview-frame-interactive');
    const generate = frame.locator('#old');
    // 等待离线库装载完成（按钮解除禁用）与首轮尺寸适配合成帧提交，避免跨进程 iframe 吞掉首轮点击。
    await frame.locator('#old:enabled').waitFor({ timeout: 10000 });
    await page.evaluate(() => new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))));
    await generate.click();
    const card = page.locator('.chat-ppt');
    await card.locator('.chat-ppt-stage canvas').waitFor({ timeout: 10000 });
    await card.getByText('下一页').click();
    await card.locator('.chat-ppt-stage canvas').waitFor({ timeout: 3000 });
    await card.getByText('原稿编辑').click();
    await page.locator('#modal-confirm-cancel').click();
    assert.deepEqual(outbound, []);
    await card.getByText('返回网页').click();
    await generate.waitFor({ state: 'visible' });
    await page.waitForTimeout(1050);
    // 返回网页后沙箱 iframe 重新显示，同样等待合成帧提交再点击。
    await page.evaluate(() => new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))));
    await generate.click();
    await card.locator('.chat-ppt-stage canvas').waitFor({ timeout: 10000 });
    await card.getByText('下载 PPTX').click();
    await page.locator('#confirm-ok-btn').waitFor();
    await page.evaluate(() => { window.Pivot.legacy.currentUser = { id: 88 }; document.body.setAttribute('data-theme', 'dark'); });
    await page.locator('#confirm-ok-btn').click();
    await card.waitFor({ state: 'detached', timeout: 3000 });
    assert.deepEqual(downloads, []);
    assert.deepEqual(errors, []);
}));

const officeExample = `<output></output><button id="xlsx">导出工作簿</button>
<button id="docx">导出文档</button><button id="pptx">导出演示</button><button id="sheet">导出表</button>
<script src="exceljs"></script><script src="xlsx"></script><script src="read-excel-file"></script>
<script src="write-excel-file"></script><script src="docx"></script><script src="pptxgenjs"></script>
<script src="file-saver"></script>
<script>
(async () => {
    const book = new ExcelJS.Workbook();
    const tab = book.addWorksheet('示例');
    tab.addRow(['名称','数量']); tab.addRow(['示例',42]);
    const binary = await book.xlsx.writeBuffer();
    const rows = await readXlsxFile(binary);
    const sheet = XLSX.read(binary,{type:'array'});
    const light = await writeXlsxFile([[{type:String,value:'离线'}]]).toBlob();
    const again = new ExcelJS.Workbook();
    await again.xlsx.load(await light.arrayBuffer());
    const doc = new docx.Document({sections:[{children:[new docx.Paragraph('离线文档')]}]});
    const slides = new PptxGenJS(); slides.addSlide().addText('离线演示',{x:1,y:1,w:5,h:1});
    slides.addSlide().addText('第二页',{x:1,y:2,w:6,h:1});
    const presentation = await slides.write({outputType:'blob'});
    const word = await docx.Packer.toBlob(doc);
    document.querySelector('#xlsx').onclick=()=>saveAs(new Blob([binary]), '工作簿.xlsx');
    document.querySelector('#docx').onclick=()=>PivotExport.save(word, '文档.docx');
    document.querySelector('#pptx').onclick=()=>PivotExport.save(presentation, '演示.pptx');
    document.querySelector('#sheet').onclick=()=>XLSX.writeFile(sheet,'数据.xlsx');
    document.querySelector('output').textContent=[rows[1][1],sheet.Sheets['示例'].B2.v,
        again.worksheets[0].getCell('A1').value,word.size>1000,presentation.size>1000].join('/');
})().catch(e=>{document.querySelector('output').textContent=e.message});
</script>`;

test('办公兼容库跨库读写并在宿主确认后下载 XLSX、DOCX、PPTX', { timeout: 90000 }, async () => fixture(async ({ page }) => {
    const JSZip = require('jszip');
    await verifySandboxPair(page, officeExample, async view => {
        assert.equal(await view.locator('output:not(:empty)').textContent({ timeout: 15000 }), '42/42/离线/true/true');
        for (const [id, name, part] of [
            ['xlsx','工作簿.xlsx','xl/workbook.xml'], ['sheet','数据.xlsx','xl/workbook.xml'],
            ['docx','文档.docx','word/document.xml'], ['pptx','演示.pptx','ppt/presentation.xml']
        ]) {
            const embedded = typeof view.waitForEvent !== 'function';
            const owner = embedded ? page : view;
            const action = view.locator('#' + id);
            if (embedded) {
                await action.click({ timeout: 5000 });
                if (id === 'pptx') {
                    const viewer = page.locator('.chat-ppt');
                    await viewer.locator('.chat-ppt-stage canvas').waitFor({ timeout: 5000 });
                    assert.equal(await page.locator('#confirm-container').isVisible(), false);
                    assert.equal(await viewer.locator('.chat-ppt-page').textContent(), '1 / 2');
                    await viewer.getByText('下一页').click();
                    assert.equal(await viewer.locator('.chat-ppt-page').textContent(), '2 / 2');
                    await viewer.getByText('下载 PPTX').click();
                } else {
                    const viewer = page.locator('.chat-office');
                    await viewer.getByText(id === 'docx' ? '离线文档' : '示例', { exact: true }).first().waitFor({ timeout: 5000 });
                    assert.equal(await page.locator('#confirm-container').isVisible(), false);
                    if (id !== 'docx') assert.equal(await viewer.locator('tr').nth(1).locator('td').last().textContent(), '42');
                    await viewer.getByText(id === 'docx' ? '下载 DOCX' : '下载 XLSX').click();
                }
                await page.locator('#confirm-ok-btn').waitFor({ timeout: 5500 }).catch(async error => {
                    throw new Error(name + ' 未出现确认框，' + await page.locator('#notice').textContent(), { cause: error });
                });
            }
            const [file] = await Promise.all([
                owner.waitForEvent('download', { timeout: 10000 }),
                (embedded ? page.locator('#confirm-ok-btn') : action).click({ timeout: 5000 })
            ]);
            assert.equal(file.suggestedFilename(), name);
            if (embedded) await page.getByText('返回网页', { exact: true }).click();
            const bytes = await fs.readFile(await file.path());
            const archive = await JSZip.loadAsync(bytes);
            assert.ok(archive.file(part));
            if (id === 'xlsx') {
                const XLSX = require('@e965/xlsx');
                assert.equal(XLSX.read(bytes).Sheets['示例'].B2.v, 42);
            }
            if (embedded) await page.waitForTimeout(1050);
        }
    });
}));

test('办公兼容库的 ESM 入口保留默认导出与命名导出', { timeout: 60000 }, async () => fixture(async ({ page }) => {
    await verifySandboxPair(page, `<output></output><script type="module">
        import ExcelJS, {Workbook} from 'exceljs';
        import * as XLSX from 'xlsx';
        import {Document, Packer} from 'docx';
        import PptxGenJS from 'pptxgenjs';
        import write from 'write-excel-file/browser';
        import { readSheet } from 'read-excel-file/browser';
        import { saveAs } from 'file-saver';
        import { Rect } from 'fabric';
        import html2canvas from 'html2canvas';
        import htm from 'htm';
        import { Timeline } from 'vis-timeline';
        import Prism from 'prismjs';
        const data = await write([[{type:Number,value:63}]]).toBlob();
        const rows = await readSheet(data);
        const supported = [Workbook, XLSX.read, Document, Packer.toBlob, PptxGenJS, saveAs, Rect, html2canvas, htm, Timeline, Prism.highlight];
        document.querySelector('output').textContent=[Workbook===ExcelJS.Workbook,rows[0][0],supported.every(x=>typeof x==='function')].join('/');
    </script>`, async view => {
        assert.equal(await view.locator('output:not(:empty)').textContent({ timeout: 13000 }), 'true/63/true');
    });
}));

test('办公预览在无效数据时保留源码，不把普通代码块当作文件', async () => fixture(async ({ page }) => {
    await show(page, 'pivot-word', '{"title":"文稿","blocks":[]}');
    assert.equal(await page.locator('.chat-office').count(), 0);
    assert.equal(await page.locator('[data-chat-office] pre').isVisible(), true);
    await show(page, 'pivot-excel', '{"title":"台账","sheets":[');
    assert.match(await page.locator('[data-chat-office] [role=status]').textContent(), /不完整/);
    await show(page, 'xlsx', '{"title":"示例"}');
    assert.equal(await page.locator('.code-block').count(), 1);
    assert.equal(await page.locator('[data-chat-office]').count(), 0);
}));

test('工作簿轻量预览保留稀疏位置，跳过隐藏表，提示无缓存公式、空表和超限截断', async () => fixture(async ({ page }) => {
    const XLSX = require('@e965/xlsx');
    const book = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([['编号', '原值', '说明'], [], ['001', null, '<b>文字</b>']]);
    sheet.B3 = { t: 'n', f: '1+2' };
    sheet.A201 = { t: 's', v: '第201行' };
    sheet['!ref'] = 'A1:C201';
    XLSX.utils.book_append_sheet(book, sheet, '明细');
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([]), '空表');
    XLSX.utils.book_append_sheet(book, sheet, '隐藏表');
    XLSX.utils.book_set_sheet_visibility(book, 2, XLSX.utils.consts.SHEET_HIDDEN);
    const bytes = XLSX.write(book, { type: 'buffer', bookType: 'xlsx', bookSST: true });
    await page.evaluate(async bytes => {
        const office = window.Pivot.moduleApi('chat.sandboxOffice');
        const file = new Blob([new Uint8Array(bytes)], { type: office.formats.xlsx.type });
        if (!await office.validate(file, 'xlsx')) throw new Error('文件校验失败。');
        const data = await window.Pivot.moduleApi('chat.sandboxDocuments').read(file, 'xlsx');
        window.Pivot.moduleApi('chat.officeViewer').workbook(document.getElementById('answer'), data);
    }, Array.from(bytes));
    assert.equal(await page.getByRole('tab').count(), 2);
    assert.deepEqual(await page.locator('tr').nth(2).locator('td').allTextContents(), ['001', '〔公式无缓存值〕', '<b>文字</b>']);
    assert.equal(await page.locator('td b').count(), 0);
    assert.match(await page.locator('.chat-office-count').innerText(), /仅展示部分/);
    await page.getByRole('tab', { name: '空表' }).click();
    assert.equal(await page.locator('.attachment-preview-empty').innerText(), '该工作表为空');
}));

test('办公导出拒绝伪造格式、超限目录、宏和不匹配的文档部件', { timeout: 45000 }, async () => fixture(async ({ page }) => {
    const JSZip = require('jszip');
    const type = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const archive = async (part, extra, documentType = type) => {
        const zip = new JSZip();
        zip.file('_rels/.rels', '<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
        zip.file('[Content_Types].xml', '<Types><Override PartName="/xl/workbook.xml" ContentType="' + documentType + '.main+xml"/></Types>');
        zip.file('xl/workbook.xml', part);
        if (extra) zip.file(extra, '无效部件');
        return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    };
    const sample = await archive('<workbook/>');
    const check = data => page.evaluate(async ({ bytes, type }) => {
        const file = new Blob([new Uint8Array(bytes)], { type });
        return window.Pivot.moduleApi('chat.sandboxOffice').validate(file, 'xlsx');
    }, { bytes: Array.from(data), type });
    assert.equal(await check(sample), true);
    const tooMany = Buffer.from(sample);
    tooMany.writeUInt16LE(3000, tooMany.length - 14);
    tooMany.writeUInt16LE(3000, tooMany.length - 12);
    const cases = [
        Buffer.from('PK\x03\x04普通压缩文件'),
        tooMany,
        await archive('<document/>'),
        await archive('<workbook/>', 'xl/vbaProject.bin'),
        await archive('<workbook/>', 'xl/embeddings/object.dat'),
        await archive('<workbook/>', 'xl/../data.xml'),
        await archive('<workbook/>', '', 'application/vnd.ms-excel.sheet.macroEnabled')
    ];
    for (const data of cases) assert.equal(await check(data), false);
}));

test('动画库的经典入口在隔离页和独立文件中绘制 p5 画布并运行 GSAP 插件', { timeout: 90000 }, async () => fixture(async ({ page }) => {
    const source = `<output></output><div id="block">演示</div>
    <script src="https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.5/ScrollTrigger.min.js"></script>
    <script src="gsap/Flip"></script>
    <script src="https://cdn.jsdelivr.net/npm/p5@1.11.13/lib/p5.min.js"></script>
    <script>
    function setup() {
        createCanvas(90,60);
        noLoop();
        background(42);
        gsap.registerPlugin(ScrollTrigger, Flip);
        gsap.timeline({paused:true}).to('#block',{x:25,duration:1}).progress(1);
        document.querySelector('output').textContent=[width,height,get(1,1)[0],gsap.getProperty('#block','x'),typeof ScrollTrigger.create,typeof Flip.getState].join('/');
    }
    </script>`;
    await verifySandboxPair(page, source, async view => {
        assert.equal(await view.locator('output:not(:empty)').textContent({ timeout: 18000 }), '90/60/42/25/function/function');
    });
}));

test('动画库模块共享 GSAP 实例，p5 支持构造器模式', { timeout: 90000 }, async () => fixture(async ({ page }) => {
    const source = `<output></output><script type="module">
        import p5 from 'p5';
        import gsap, {MotionPathPlugin as core} from 'gsap';
        import MotionPathPlugin from 'gsap/MotionPathPlugin';
        import { DrawSVGPlugin } from 'https://esm.sh/gsap@3.15.1/DrawSVGPlugin';
        gsap.registerPlugin(MotionPathPlugin, DrawSVGPlugin);
        new p5(sketch => {
            sketch.setup=()=>{
                sketch.createCanvas(76,50);
                sketch.noLoop();
                const item={x:0};
                gsap.to(item,{x:12,duration:1,paused:true}).progress(1);
                document.querySelector('output').textContent=[sketch.width,item.x,core===MotionPathPlugin,typeof DrawSVGPlugin.getLength].join('/');
            };
        });
    </script>`;
    await verifySandboxPair(page, source, async view => {
        assert.equal(await view.locator('output:not(:empty)').textContent({ timeout: 18000 }), '76/12/true/function');
    });
}));


test('三维布尔运算、空间索引与导出器在预览及离线 HTML 使用同一 Three.js', { timeout: 60000 }, async () => fixture(async ({ page }) => {
    await verifySandboxPair(page, `<output></output>
    <script type="module">
        import { BoxGeometry, CylinderGeometry, Mesh } from 'three';
        import { Brush, Evaluator, SUBTRACTION, ADDITION, INTERSECTION, computeMeshVolume } from 'three-bvh-csg';
        import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
        const base = new Brush(new BoxGeometry(4, 2, 4));
        const tool = new Brush(new CylinderGeometry(1, 1, 4, 48));
        base.updateMatrixWorld();
        tool.updateMatrixWorld();
        const ev = new Evaluator();
        ev.useGroups = false;
        const parts = [SUBTRACTION, ADDITION, INTERSECTION].map(op=>ev.evaluate(base,tool,op));
        const binary = await new GLTFExporter().parseAsync(parts[0], { binary: true });
        document.querySelector('output').textContent = [base instanceof Mesh, ...parts.map(p=>Math.round(computeMeshVolume(p))),new DataView(binary).getUint32(0,true)===0x46546c67].join('/');
    </script>`, async view => {
        assert.equal(await view.locator('output:not(:empty)').textContent({ timeout: 14000 }), 'true/26/38/6/true');
    });
}));

test('三维经典脚本按顺序加载核心及空间索引，布尔工具可生成实体', { timeout: 45000 }, async () => fixture(async ({ page }) => {
    await verifySandboxPair(page, `<output></output><script src="three-bvh-csg"></script>
        <script>
            const shape = new ThreeBvhCsg.Brush(new THREE.BoxGeometry(3,2,1));
            const bvh = new MeshBVHLib.MeshBVH(shape.geometry);
            document.querySelector('output').textContent = [shape instanceof THREE.Mesh,typeof bvh.raycast,ThreeBvhCsg.computeMeshVolume(shape)].join('/');
        </script>`, async view => {
        assert.equal(await view.locator('output:not(:empty)').textContent({ timeout: 9000 }), 'true/function/6');
    });
}));

test('对话离线沙箱恢复六种三维模型导出，经宿主确认下载并拒绝伪造文件', { timeout: 90000 }, async () => fixture(async ({ page }) => {
    const source = `<button id="glb">GLB</button><button id="gltf">glTF</button><button id="obj">OBJ</button>
    <button id="stl">STL</button><button id="ply">PLY</button><button id="usdz">USDZ</button>
    <button id="bad">假OBJ</button><output></output>
    <script type="module">
        import { BoxGeometry, Mesh, MeshStandardMaterial, Scene } from 'three';
        import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
        import { OBJExporter } from 'three/addons/exporters/OBJExporter.js';
        import { STLExporter } from 'three/addons/exporters/STLExporter.js';
        import { PLYExporter } from 'three/addons/exporters/PLYExporter.js';
        import { USDZExporter } from 'three/addons/exporters/USDZExporter.js';
        const scene = new Scene();
        const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial({ color: 0x23a993 }));
        scene.add(mesh);
        const actions = {
            glb: async () => PivotExport.save(await new GLTFExporter().parseAsync(scene, { binary: true }), '立方体.glb'),
            gltf: async () => PivotExport.save(JSON.stringify(await new GLTFExporter().parseAsync(scene, { binary: false })), '立方体.gltf'),
            obj: () => PivotExport.save(new OBJExporter().parse(scene), '立方体.obj'),
            stl: () => PivotExport.save(new STLExporter().parse(mesh, { binary: true }), '立方体.stl'),
            ply: () => new Promise(resolve => new PLYExporter().parse(mesh, result => resolve(PivotExport.save(result, '立方体.ply')), { binary: false })),
            usdz: async () => PivotExport.save(await new USDZExporter().parseAsync(scene), '立方体.usdz'),
            bad: () => PivotExport.save('<html>不是三维模型</html>', '伪造.obj')
        };
        for (const [id, fn] of Object.entries(actions)) {
            document.getElementById(id).onclick = () => Promise.resolve(fn())
                .catch(e => { document.querySelector('output').textContent = e.message; });
        }
        document.querySelector('output').textContent = 'ready';
    </script>`;
    await show(page, 'html', source);
    await openHtmlDrawer(page);
    await page.getByRole('button', { name: '离线沙箱运行', exact: true }).click();
    await page.locator('.code-preview-status', { hasText: '交互预览运行中' }).waitFor();
    const frame = page.frameLocator('.code-preview-frame-interactive');
    assert.equal(await frame.locator('output:not(:empty)').textContent({ timeout: 14000 }), 'ready');
    // 等待模块就绪触发的尺寸调整与合成帧提交，避免跨进程 iframe 吞掉首轮按钮点击。
    await page.evaluate(() => new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))));
    const downloads = [];
    page.on('download', item => downloads.push(item.suggestedFilename()));
    await frame.locator('#bad').click();
    await page.locator('#notice').filter({ hasText: '三维导出未通过检查' }).waitFor({ timeout: 6000 });
    assert.equal(await page.locator('#confirm-ok-btn').isVisible(), false);
    assert.deepEqual(downloads, []);
    const { validFile } = require('../client/common/sandbox-delivery');
    const mimeByExt = {
        glb: 'model/gltf-binary', gltf: 'model/gltf+json', obj: 'model/obj',
        stl: 'model/stl', ply: 'model/ply', usdz: 'model/vnd.usdz+zip'
    };
    for (const ext of ['glb', 'gltf', 'obj', 'stl', 'ply', 'usdz']) {
        await page.waitForTimeout(1050);
        await frame.locator('#' + ext).click();
        await page.locator('#confirm-message').filter({ hasText: '立方体.' + ext }).waitFor({ timeout: 7000 });
        const [download] = await Promise.all([
            page.waitForEvent('download', { timeout: 10000 }),
            page.locator('#confirm-ok-btn').click()
        ]);
        assert.equal(download.suggestedFilename(), '立方体.' + ext);
        const bytes = await fs.readFile(await download.path());
        assert.equal(await validFile(new Blob([bytes], { type: mimeByExt[ext] })), true, ext);
    }
    assert.deepEqual(downloads, ['立方体.glb', '立方体.gltf', '立方体.obj', '立方体.stl', '立方体.ply', '立方体.usdz']);
}));

