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

async function fixture(run, { models = false, modelFeatures, executablePath, viewport = { width: 1280, height: 900 } } = {}) {
    let modelMarkup = '';
    let modelScripts = [];
    if (models) {
        const { loadChatWorkspaceTemplate } = require('../server/chat-template');
        modelMarkup = '<div id="app"><div class="chat-container" data-active-workspace="apps">'
            + loadChatWorkspaceTemplate('apps') + '</div></div>';
        const workspace = await fs.readFile('client/chat/app-workspaces.js', 'utf8');
        const group = workspace.match(/const WORKSPACE_SCRIPT_GROUPS = \{\s*apps: \[([\s\S]*?)\]/)[1];
        modelScripts = Array.from(group.matchAll(/'([^']+\.js)'/g), match => match[1]);
    }
    const app = express(); const calls = []; const files = new Map();
    app.use(express.json({ limit: '3mb' }));
    app.use(helmet({ crossOriginEmbedderPolicy: false, hsts: false, contentSecurityPolicy: { directives: {
        ...helmet.contentSecurityPolicy.getDefaultDirectives(), 'script-src': ["'self'", "'nonce-code-preview-fixture'", 'blob:'],
        'script-src-elem': ["'self'", "'nonce-code-preview-fixture'", 'blob:'], 'style-src': ["'self'", "'unsafe-inline'"],
        'img-src': ["'self'", 'data:', 'blob:'], 'frame-src': ["'self'", 'blob:'], 'connect-src': ["'self'"], 'upgrade-insecure-requests': null
    } } }));
    if (modelFeatures) app.get('/common/sandbox-edition.js', (_req, res) => {
        res.type('js').send("window.Pivot.exposeModule('chat.sandboxEdition'," + JSON.stringify({ model: modelFeatures }) + ');');
    });
    registerSandboxPreviewAssets(app);
    if (models) {
        app.get('/api/apps/catalog', (_req, res) => res.json({ canManage: false, apps: [
            { id: 'mindmaps', enabled: true }, { id: 'presentations', enabled: true },
            { id: 'official-writing', enabled: true }, { id: 'modeling-3d', enabled: true },
            { id: 'data-analysis', enabled: true }, { id: 'data-modeling', enabled: true },
            { id: 'ocr', enabled: true }, { id: 'transcription', enabled: true },
            { id: 'pdf-tools', enabled: true }, { id: 'regulations', enabled: true }
        ] }));
        app.get('/api/agents/workflows', (_req, res) => res.json({ data: [] }));
        app.post('/api/apps/modeling-3d/visits', (_req, res) => { calls.push({ route: 'model-visit' }); res.json({ success: true }); });
        const modelProjects = new Map();
        const scene = require('../client/common/sandbox-model-scene');
        const { assignIds, applyPatch } = require('../server/services/modeling-3d-patches');
        app.get('/api/apps/modeling-3d/projects', (_req, res) => {
            const rows = Array.from(modelProjects.values()).map(item => ({
                id: item.id, name: item.name, updated: item.updated,
                revision: item.revision, versionCount: item.versions.length,
                objectCount: scene.inspect(item.versions.at(-1).parameters).objects
            })).sort((a, b) => b.updated - a.updated);
            res.json({ rows });
        });
        app.get('/api/apps/modeling-3d/projects/:id', (req, res) => {
            const row = modelProjects.get(req.params.id);
            if (!row) return res.status(404).json({ error: '项目不存在。' });
            res.json(row);
        });
        app.post('/api/apps/modeling-3d/projects/:id/patches', (req, res) => {
            const row = modelProjects.get(req.params.id);
            if (!row || row.revision !== req.body.baseRevision) return res.sendStatus(409);
            const { parameters, selectedId } = applyPatch(row.versions.at(-1).parameters, req.body);
            const revision = ++row.revision;
            const version = { revision, parameters, updated: Date.now() };
            row.versions.push(version);
            res.json({ patchId: req.body.patchId, selectedId, revision, currentRevision: revision, version });
        });
        app.post('/api/apps/modeling-3d/projects', (req, res) => {
            const { id, name, revision, initialPatch } = req.body;
            const { parameters, assigned } = initialPatch ? applyPatch(scene.create([], () => 'light'), initialPatch)
                : assignIds(req.body.parameters, modelProjects.get(id)?.versions || []);
            const now = Date.now();
            if (id && modelProjects.has(id)) {
                const existing = modelProjects.get(id);
                if (existing.revision !== revision) return res.status(409).json({ error: '版本冲突。' });
                const nextRev = existing.revision + 1;
                const versions = [...existing.versions, { revision: nextRev, updated: now, parameters }].slice(-30);
                const updated = { id, name, revision: nextRev, updated: now, versions };
                modelProjects.set(id, updated);
                return res.json({ ...updated, assigned });
            }
            const newId = id || ('proj-' + (modelProjects.size + 1));
            const created = { id: newId, name, revision: 1, updated: now, versions: [{ revision: 1, updated: now, parameters }] };
            modelProjects.set(newId, created);
            res.json({ ...created, assigned });
        });
        app.delete('/api/apps/modeling-3d/projects/:id', (req, res) => {
            modelProjects.delete(req.params.id);
            res.json({ deleted: true, id: req.params.id });
        });
    }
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
        ${models ? '<link rel="stylesheet" href="/chat/chat.workspace.apps.css">' : ''}
        ${['/common/vendor/marked.min.js', '/common/vendor/purify.min.js', '/chat/pivot-core.js', '/chat/safe-html.js', '/common/code-formats.js',
        '/common/sandbox-edition.js', '/common/sandbox-library-catalog.js', '/common/sandbox-office.js', '/common/sandbox-presentation.js', '/common/chat-presentation.js', '/chat/presentation-viewer.js', '/chat/render-presentation.js',
        '/common/chat-office.js', '/common/sandbox-documents.js', '/chat/office-viewer.js', '/chat/render-office.js', '/common/sandbox-model-policy.js', '/common/sandbox-delivery.js', '/common/sandbox-preview-telemetry.js', '/common/sandbox-offline-runtime.js', '/chat/render-code-preview.js', '/chat/artifact-renderer.js', '/chat/render-markdown-emphasis.js', '/chat/render.js', '/chat/render-charts.js', '/chat/render-messages.js', '/chat/code-delivery.js', '/fixture.js', '/chat/app/dialogs.js', ...modelScripts].map(src => `<script defer src="${src}"></script>`).join('')}
        </head><body>${modelMarkup}<div id="confirm-container" class="modal-overlay hidden"><h2 id="confirm-title"></h2><p id="confirm-message"></p>
            <button id="confirm-ok-btn">确认</button><button id="modal-confirm-cancel">取消</button></div>${inputPromptMarkup}<main class="text-body" id="answer"></main><p id="notice"></p></body></html>`));
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    const service = app.listen(0, '127.0.0.1'); await new Promise(resolve => service.once('listening', resolve));
    const desktop = executablePath === 'electron';
    const browser = desktop ? await require('playwright')._electron.launch({ args: [require.resolve('./helpers/modeling-electron')] })
        : await chromium.launch({ headless: true, executablePath });
    try {
        const context = desktop ? null : await browser.newContext({ viewport });
        const page = desktop ? await browser.firstWindow() : await context.newPage();
        await page.goto(`http://127.0.0.1:${service.address().port}/`);
        await page.waitForFunction(() => (
            window.Pivot?.moduleApi('chat.codeFormats')?.extensionForLanguage
            && window.Pivot?.moduleApi('chat.codeDelivery')?.downloadCodeBlock
            && window.pivotDesktop?.getDeliveryStatus
        ));
        if (models) {
            await page.evaluate(async () => {
                document.body.classList.add('is-main-workspace-full');
                document.body.dataset.activeWorkspace = 'apps';
                const panel = document.getElementById('apps-workbench-modal');
                panel.classList.remove('hidden');
                await window.Pivot.moduleApi('workspaces.implementations').openAppsWorkbench({ home: true });
            });
        }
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

test('对话文稿在桌面与窄屏直接预览，支持键盘翻页、讲稿、全屏与停止播放', async () => fixture(async ({ page }) => {
    const source = JSON.stringify({ title: '项目进展', slides: [
        { title: '季度项目', points: ['从目标到落地'] },
        { title: '重点工作', points: ['评估进度', '确认验收'], speakerNotes: '说明验收安排。' },
        { title: '未来计划', points: ['推进下一阶段'] }
    ] });
    await show(page, 'pivot-ppt', source, true);
    assert.equal(await page.locator('.chat-ppt').count(), 0);
    await show(page, 'pivot-ppt', source);
    const viewer = page.locator('.chat-ppt');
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
    assert.equal(await viewer.count(), 0);
    assert.match(await page.locator('.chat-ppt-block').textContent(), /1 至 40 页/);
}));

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
    assert.doesNotMatch(feedback, /已使用内置库/);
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
    await page.getByRole('button', { name: '离线沙箱运行', exact: true }).click();
    const frame = page.frameLocator('.code-preview-frame-interactive');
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

test('历史 PptxGenJS 下载按钮先打开本地预览，返回网页、撤销导入和切换账号都不产生下载', { timeout: 30000 }, async () => fixture(async ({ page }) => {
    const downloads = [], outbound = [], errors = [];
    page.on('download', item => downloads.push(item));
    page.on('request', request => {
        if (request.url().includes('/api/apps/presentations')) outbound.push(request.url());
    });
    page.on('pageerror', error => errors.push(error.message));
    const source = `<button id="old">生成PPT文件</button>
        <script src="pptxgenjs"></script><script>
        document.querySelector('#old').onclick=async()=>{
            const doc = new PptxGenJS();
            const first = doc.addSlide();
            first.addText('旧版文稿',{x:1,y:1,w:5,h:1});
            first.addShape(doc.ShapeType.rect,{x:1,y:2,w:3,h:1,fill:{color:'23A993'}});
            doc.addSlide().addTable([['季度','进度'],['一季度','完成']],{x:1,y:1,w:6,h:3});
            await doc.writeFile({fileName:'历史文稿.pptx'});
        };</script>`;
    await show(page, 'html', source);
    await page.getByRole('button', { name: '离线沙箱运行', exact: true }).click();
    const frame = page.frameLocator('.code-preview-frame-interactive');
    const generate = frame.locator('#old');
    await generate.click();
    const card = page.locator('.chat-ppt');
    await card.locator('.chat-ppt-stage canvas').waitFor({ timeout: 6000 });
    await card.getByText('下一页').click();
    await card.locator('.chat-ppt-stage canvas').waitFor({ timeout: 3000 });
    await card.getByText('原稿编辑').click();
    await page.locator('#modal-confirm-cancel').click();
    assert.deepEqual(outbound, []);
    await card.getByText('返回网页').click();
    await generate.waitFor({ state: 'visible' });
    await page.waitForTimeout(1050);
    await generate.click();
    await card.locator('.chat-ppt-stage canvas').waitFor({ timeout: 6000 });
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

async function createModelProject(page, name, shape = 'cube') {
    await page.locator('#m3d-new-project').click();
    await page.locator('#m3d-create-name').fill(name);
    await page.locator('#m3d-create-shape').selectOption(shape);
    await page.locator('#m3d-create-submit').click();
    await page.locator('.m3d-projects-table tbody tr').filter({ hasText: name }).locator('[data-m3d-open]').click();
    return page.frameLocator('#modeling-3d-view iframe');
}

async function chooseModels(page, frame, files) {
    const [chooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: 10000 }),
        frame.locator('#open:enabled').click({ timeout: 10000 })
    ]);
    assert.ok(chooser.isMultiple());
    await chooser.setFiles(files);
}

function triangleObj(name) {
    return { name, mimeType: 'model/obj', buffer: Buffer.from('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n') };
}

test('三维阶段 4 受限项目拒绝打开，删除确认说明队列和结果，取消保留项目', async () => fixture(async ({ page }) => {
    const base = '**/api/apps/modeling-3d/projects';
    let deleted = false;
    await page.route(base, route => route.fulfill({ json: { rows: deleted ? [] : [{ id: 'blocked', name: '受限项目', restricted: true }] } }));
    await page.route(base + '/blocked', route => {
        assert.equal(route.request().method(), 'DELETE');
        deleted = true;
        return route.fulfill({ json: { deleted } });
    });
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    const button = page.locator('[data-m3d-open="blocked"]');
    await button.waitFor({ timeout: 6500 });
    assert.ok(await button.isDisabled());
    assert.equal(await button.textContent(), '资产受限');
    const remove = page.locator('[data-m3d-delete="blocked"]');
    await remove.click();
    assert.match(await page.locator('#confirm-message').textContent(), /服务器渲染任务及结果/);
    await page.locator('#modal-confirm-cancel').click();
    assert.equal(deleted, false);
    await remove.click();
    await page.locator('#confirm-ok-btn').click();
    await page.locator('.m3d-projects-empty').waitFor({ timeout: 6000 });
    assert.ok(deleted);
}, { models: true, viewport: { width: 360, height: 740 } }));

test('三维聊天内首次预览直接加载节点场景，关闭后释放视图', async () => fixture(async ({ page }) => {
    const parameters = require('../client/common/sandbox-model-scene').create([{ shape: 'cube', dimensions: [3, 4, 5] }]);
    await page.route('**/api/apps/modeling-3d/scenes/*', route => route.fulfill({ json: { parameters, sessionId: 'preview' } }));
    await page.evaluate(async () => {
        await window.Pivot.loadScriptOnce('/chat/apps-workbench-modeling-3d.js');
        const target = document.createElement('section');
        target.className = 'chat-task-artifacts';
        document.body.append(target);
        await window.Pivot.moduleApi('apps.modeling3d').preview(target, { runId: 'model', sessionId: 'preview' });
    });
    const frame = page.frameLocator('.modeling-inline-preview iframe');
    await frame.locator('#stats').filter({ hasText: '3 × 5 × 4' }).waitFor({ state: 'attached', timeout: 12000 });
    assert.ok(await frame.locator('#save-project').isHidden());
    await page.evaluate(() => document.dispatchEvent(new window.CustomEvent('pivot:chat-session-changing')));
    assert.equal(await page.locator('.modeling-inline-preview iframe').count(), 0);
}, { models: true }));

test('三维画面检查逐轮确认、自动复拍、对比和单次保存', { timeout: 85000 }, () =>
    fixture(({ page }) => require('./helpers/modeling-inspection').reviewFlow(page, createModelProject), { models: true }));

test('三维渲染交付取消发送、窄屏 4K 静帧和服务器指定帧审批', { timeout: 85000 }, () =>
    fixture(({ page }) => require('./helpers/modeling-inspection').deliveryFlow(page, createModelProject),
        { models: true, viewport: { width: 390, height: 844 } }));

test('三维材质库、环境贴图、阴影、GLB 导出和镜头编排', { timeout: 65000 }, () =>
    fixture(({ page }) => require('./helpers/modeling-cinema').surfaces(page, createModelProject), { models: true }));

test('三维内置人物骨骼、口型轨道与本机原声封装', { timeout: 200000 }, () =>
    fixture(({ page }) => require('./helpers/modeling-cinema').actor(page, createModelProject),
        { models: true, viewport: { width: 390, height: 844 } }));

test('三维助手从新建项目先预览并细化，确认一次才写入首版', { timeout: 35000 }, () =>
    fixture(async ({ page }) => require('./helpers/modeling-assistant').draftFlow(page), { models: true }));

test('三维助手预览对比、失败恢复、连续修改、原子保存和撤销重做', { timeout: 55000 }, () =>
    fixture(({ page }) => require('./helpers/modeling-assistant').previewFlow(page, createModelProject), { models: true }));

for (const width of [1280, 390]) test('三维场景树多选、平移、编组、保存并发送和放弃预览 ' + width, { timeout: 60000 }, () =>
    fixture(({ page }) => require('./helpers/modeling-assistant').multiSelection(page, createModelProject, width),
        { models: true, viewport: { width, height: 844 } }));

test('三维助手从空场景创建项目，只提交一次初始补丁', async () => fixture(async ({ page }) => {
    const writes = [], turns = [];
    const patch = { patchId: 'initial', baseRevision: 0, operationCount: 1, operations: [
        { op: 'add', node: { shape: 'cube', dimensions: [6, 4, 2] } }
    ] };
    await page.route('**/api/apps/modeling-3d/assistant', route => {
        turns.push(route.request().postDataJSON());
        return route.fulfill({ json: { answer: '添加长方体。', patch } });
    });
    page.on('request', req => {
        if (req.method() === 'POST' && req.url().endsWith('/modeling-3d/projects')) writes.push(req.postDataJSON());
    });
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    await page.locator('#m3d-new-project').click();
    await page.locator('#m3d-create-name').fill('初始场景');
    await page.locator('#m3d-create-shape').selectOption('ai');
    await page.locator('#m3d-create-prompt').fill('做一个长方体');
    await page.locator('#m3d-create-submit').click();
    await page.locator('[data-m3d-open]').click({ timeout: 6000 });
    assert.equal(turns.length, 1);
    const { modelId: _modelId, ...request } = turns[0];
    assert.deepEqual(request, { instruction: '做一个长方体', create: true, baseRevision: 0 });
    assert.deepEqual(writes, [{ name: '初始场景', initialPatch: patch }]);
    const frame = page.frameLocator('#modeling-3d-view iframe');
    await frame.locator('#stats').filter({ hasText: '6 × 2 × 4' }).waitFor({ timeout: 12000 });
}, { models: true }));

test('三维现代角色试拍自动生成有表情的连续视频，使用已签发的内置资源', { timeout: 1800000 }, async t => fixture(async ({ page }) => {
    const { assist } = require('../server/services/modeling-3d');
    const { readPiece } = require('../server/services/modeling-3d-film');
    const output = process.env.PIVOT_TEST_FILM_OUTPUT;
    await page.evaluate(() => {
        window.Pivot.legacy.loadSelectableModels = async () => ({ models: [{ id: 101, name: '试拍视觉模型', supports_vision: 1 }] });
    });
    const seconds = output ? Number(process.env.PIVOT_TEST_TOUR_SECONDS || 3) : 1;
    const height = output ? Number(process.env.PIVOT_TEST_TOUR_HEIGHT || 4320) : 720;
    const errors = [], pieces = [];
    let submitted;
    await page.route('**/api/apps/modeling-3d/capabilities', route => route.fulfill({ json: { online: 0, renderQueue: true } }));
    await page.route('**/api/apps/modeling-3d/renders?*', route => route.fulfill({ json: { movie: true, workers: 1, rows: [] } }));
    await page.route('**/api/apps/modeling-3d/renders', route => {
        submitted = route.request().postDataJSON();
        return route.fulfill({ json: { status: 'queued' } });
    });
    await page.route('**/api/apps/modeling-3d/lighting/1/*', async route => {
        const key = route.request().url().split('/').pop();
        const data = await readPiece(key, 1, true);
        return route.fulfill({ body: data, contentType: 'application/octet-stream',
            headers: { 'X-Content-SHA256': require('node:crypto').createHash('sha256').update(data).digest('hex') } });
    });
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type() === 'error' && /WebGL|THREE/.test(m.text())) errors.push(m.text().slice(0, 400)); });
    await page.route('**/api/apps/modeling-3d/sets/1/*', async route => {
        const key = route.request().url().split('/').pop();
        const data = await readPiece(key, 1);
        pieces.push(key);
        return route.fulfill({ body: data, contentType: 'model/gltf-binary',
            headers: { 'X-Content-SHA256': require('node:crypto').createHash('sha256').update(data).digest('hex') } });
    });
    await page.route('**/api/apps/modeling-3d/assistant', async route => {
        const request = route.request().postDataJSON();
        assert.equal(request.planner, 'film');
        return route.fulfill({ json: await assist({ id: 1 }, request) });
    });
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    await page.locator('#m3d-new-project').click();
    await page.locator('#m3d-create-shape').selectOption('film');
    const description = output && process.env.PIVOT_TEST_FILM_SCENE || '现代办公大厅，女建筑师微笑讲话，从全景推到面部特写';
    await page.locator('#m3d-create-prompt').fill(description + '，' + seconds + '秒，' + height + 'p');
    await page.locator('#m3d-auto-tour').check();
    await page.locator('#m3d-create-submit').click();
    const view = page.frameLocator('#modeling-3d-view iframe');
    const timeout = output ? 1770000 : 180000;
    try {
        await Promise.race([
            page.locator('#confirm-message').filter({ hasText: 'VP9' }).waitFor({ timeout }),
            view.locator('#status[data-error]').waitFor({ timeout }).then(() => assert.fail('试拍失败'))
        ]);
        const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#confirm-ok-btn').click()]);
        const bytes = await fs.readFile(await download.path());
        assert.equal(bytes.readUInt32BE(bytes.indexOf('stsz') + 12), seconds * 24);
        assert.equal(bytes.readUInt16BE(bytes.indexOf('vp09') + 30), height);
        assert.ok(bytes.length > 12000);
        if (output) await download.saveAs(output);
        else {
            assert.deepEqual(pieces, ['atrium', 'architect']);
            assert.ok(await view.locator('#save').isDisabled());
            await view.locator('#part-select').selectOption({ label: '女建筑师' });
            assert.equal(await view.locator('#actor-emotion').inputValue(), 'happy');
            assert.ok(await view.locator('#actor-speaking').isChecked());
            assert.ok(await view.locator('#actor-emotion').isVisible());
            await view.locator('#queue-panel summary').click();
            await view.locator('#queue-film-submit').click({ timeout: 6000 });
            await page.locator('#confirm-message').filter({ hasText: '按已保存路线逐帧渲染' }).waitFor({ timeout: 6000 });
            assert.equal(submitted, undefined);
            await page.locator('#confirm-ok-btn').click();
            await view.locator('#status').filter({ hasText: '已提交服务器渲染' }).waitFor({ timeout: 6000 });
            assert.deepEqual(submitted.settings.movie, { format: 'mp4', resolution: '1280x720', fps: 24, seconds: 1, samples: 32 });
            await view.locator('#queue-panel summary').click();
            let sent;
            await page.route('**/api/apps/modeling-3d/review', route => {
                sent = route.request().postDataJSON();
                return route.fulfill({ json: { revision: 1, answer: '检查衣料。' } });
            });
            const reference = await require('sharp')({ create: { width: 512, height: 360, channels: 3, background: 'orange' } }).png().toBuffer();
            await view.locator('#inspection-panel > summary').click();
            await view.locator('#film-references').setInputFiles({ name: '测试参考.png', mimeType: 'image/png', buffer: reference });
            await view.locator('#film-compare').click();
            await page.locator('#confirm-message').filter({ hasText: '试拍帧' }).waitFor({ timeout: 25000 });
            assert.equal(sent, undefined);
            await page.locator('#confirm-ok-btn').click();
            await view.locator('#film-feedback').filter({ hasText: '检查衣料' }).waitFor({ timeout: 6000 });
            assert.equal(sent.frames.length, 3);
            assert.equal(new Set(sent.frames).size, 3);
            assert.equal(sent.references.length, 1);
            assert.equal(sent.modelId, '101');
            assert.equal(sent.baseRevision, 1);
            await view.locator('#actor-emotion').selectOption('sad');
            assert.ok(await view.locator('#film-feedback').isHidden());
        }
        assert.deepEqual(errors, []);
    } catch (error) {
        t.diagnostic('素材 ' + pieces.join('、') + ' ' + errors.join('、'));
        t.diagnostic(await view.locator('#status').textContent({ timeout: 1000 }).catch(() => '画布未载入'));
        throw error;
    }
}, { models: true }));

test('三维一句话生成世界、预览、停止与逐帧下载漫游视频', { timeout: 1200000 }, async t => fixture(async ({ page }) => {
    const { assist } = require('../server/services/modeling-3d');
    const sample = process.env.PIVOT_TEST_TOUR_OUTPUT;
    const seconds = sample ? Number(process.env.PIVOT_TEST_TOUR_SECONDS || 3) : 1;
    const height = sample ? Number(process.env.PIVOT_TEST_TOUR_HEIGHT || 4320) : 720;
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/api/apps/modeling-3d/assistant', async route => {
        const request = route.request().postDataJSON();
        assert.equal(request.planner, 'builtin');
        await route.fulfill({ json: await assist({ id: 1 }, request) });
    });
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    await page.locator('#m3d-new-project').click();
    await page.locator('#m3d-create-shape').selectOption('world');
    await page.locator('#m3d-create-prompt').fill('秋日山间小镇，公园湖泊、森林、鹿群、游客和汽车，日落沿街漫游 ' + seconds + ' 秒，8K');
    await page.locator('#m3d-create-submit').click();
    const view = page.frameLocator('#modeling-3d-view iframe');
    const field = id => view.locator('#' + id);
    try {
        await field('tour-info').filter({ hasText: '7680 × 4320' }).waitFor({ timeout: 15000 });
        assert.match(await field('tour-path').textContent(), /7 个机位/);
        await field('tour-seconds').fill('12');
        await field('tour-preview').click();
        await field('tour-stop').click({ timeout: 4000 });
        await field('status').filter({ hasText: '已停止' }).waitFor({ timeout: 10000 });
        await field('tour-reset').click();
        assert.equal(await field('tour-seconds').inputValue(), String(seconds));
        if (height !== 4320) await field('tour-height').selectOption(String(height));
        await field('tour-export').click();
        await Promise.race([
            page.locator('#confirm-message').filter({ hasText: 'VP9' }).waitFor({ timeout: sample ? 1150000 : 60000 }),
            view.locator('#status[data-error]').waitFor({ timeout: sample ? 1150000 : 60000 }).then(() => assert.fail('导出失败'))
        ]);
        const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#confirm-ok-btn').click()]);
        const bytes = await fs.readFile(await download.path());
        assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
        assert.equal(bytes.readUInt32BE(bytes.indexOf('stsz') + 12), seconds * 24);
        assert.equal(bytes.readUInt16BE(bytes.indexOf('vp09') + 28), height * 16 / 9);
        assert.equal(bytes.readUInt16BE(bytes.indexOf('vp09') + 30), height);
        if (sample) await download.saveAs(sample);
        if (!sample) {
            const decoded = await field('tour-display').evaluate(async (node, encoded) => {
                const video = node.ownerDocument.createElement('video');
                const canvas = node.ownerDocument.createElement('canvas');
                canvas.width = 80;
                canvas.height = 45;
                const ctx = canvas.getContext('2d');
                const url = URL.createObjectURL(new Blob([Uint8Array.from(window.atob(encoded), c => c.charCodeAt(0))], { type: 'video/mp4' }));
                const wait = event => new Promise((resolve, reject) => {
                    video.addEventListener(event, resolve, { once: true });
                    video.onerror = () => reject(new Error('无法解码实际下载的漫游视频。'));
                });
                try {
                    video.muted = true;
                    video.src = url;
                    await wait('loadeddata');
                    const read = () => {
                        ctx.drawImage(video, 0, 0, 80, 45);
                        return ctx.getImageData(0, 0, 80, 45).data;
                    };
                    const first = read();
                    video.currentTime = 0.6;
                    await wait('seeked');
                    const other = read();
                    return { framesDiffer: first.some((v, i) => Math.abs(v - other[i]) > 40), duration: video.duration,
                        width: video.videoWidth, height: video.videoHeight };
                } finally { URL.revokeObjectURL(url); }
            }, bytes.toString('base64'));
            assert.deepEqual(decoded, { framesDiffer: true, duration: 1, width: 1280, height: 720 });
        }
        t.diagnostic('视频字节数 ' + bytes.length);
        assert.ok(bytes.length > 5000);
        assert.deepEqual(errors, []);
    } catch (error) {
        t.diagnostic(errors.join(' '));
        for (const id of ['status', 'tour-progress']) t.diagnostic(await field(id).textContent({ timeout: 1500 }).catch(() => '画布未载入'));
        throw error;
    }
}, { models: true }));

test('三维窄屏从描述自动出片，取消下载后允许记录并保存自定义路线', { timeout: 110000 }, async () => fixture(async ({ page }) => {
    const { assist } = require('../server/services/modeling-3d');
    await page.route('**/api/apps/modeling-3d/assistant', async route => {
        const request = route.request().postDataJSON();
        return route.fulfill({ json: await assist({ id: 1 }, request) });
    });
    let downloads = 0;
    page.on('download', () => { downloads++; });
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    await page.locator('#m3d-new-project').click();
    await page.locator('#m3d-create-shape').selectOption('world');
    await page.locator('#m3d-create-prompt').fill('冬天清晨的湖畔小镇，环绕 1 秒，720p');
    await page.locator('#m3d-auto-tour').check();
    await page.locator('#m3d-create-submit').click();
    const view = page.frameLocator('#modeling-3d-view iframe');
    const field = id => view.locator('#' + id);
    await page.locator('#confirm-message').filter({ hasText: '1280 × 720' }).waitFor({ timeout: 60000 });
    await page.locator('#modal-confirm-cancel').click();
    await field('status').filter({ hasText: '已取消下载' }).waitFor({ timeout: 4000 });
    assert.equal(downloads, 0);
    assert.ok(await view.locator('.settings').evaluate(el => el.scrollWidth <= el.clientWidth));
    await field('tour-record').click();
    await view.locator('#viewport canvas').press('ArrowLeft');
    await field('tour-record').click();
    await field('tour-keep').click();
    await field('status').filter({ hasText: '应用到画布' }).waitFor({ timeout: 9000 });
    await field('save-project').click();
    await field('status').filter({ hasText: '第 2 版' }).waitFor({ timeout: 9000 });
    await field('back-projects').click();
    await page.locator('[data-m3d-open]').click({ timeout: 5000 });
    await field('tour-path').filter({ hasText: '2 个机位' }).waitFor({ timeout: 10000 });
    assert.ok(await field('tour-player').isHidden());
}, { models: true, viewport: { width: 360, height: 740 } }));

test('三维从对话打开后须先保存，助手按已保存的节点标识提交', async () => fixture(async ({ page }) => {
    const base = '**/api/apps/modeling-3d/';
    await page.route(base + 'scenes/*', route => route.fulfill({ json: { parameters: require('../client/common/sandbox-model-scene').create([{ shape: 'cube', dimensions: [1, 2, 3] }]) } }));
    let calls = 0;
    await page.route(base + 'assistant', route => {
        const input = route.request().postDataJSON();
        assert.equal(input.schemaVersion, undefined);
        assert.equal(input.projectId, 'proj-1');
        assert.equal(input.baseRevision, 1);
        assert.ok(input.selectedId && !input.selectedId.startsWith('draft_'));
        assert.equal(input.parameters, undefined);
        calls++;
        return route.fulfill({ json: { answer: '已收到节点信息。' } });
    });
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.implementations').openAppsWorkbench({ app: 'modeling-3d', runId: 'source-run' }));
    const view = page.frameLocator('#modeling-3d-view iframe');
    const click = id => view.locator('#' + id).click({ timeout: 6000 });
    await view.locator('#save:enabled').waitFor({ timeout: 12000 });
    await click('toggle-ai');
    await view.locator('#instruction').fill('调整选中对象');
    await click('submit-ai');
    await view.locator('#status').filter({ hasText: '请先保存' }).waitFor({ timeout: 4000 });
    assert.equal(calls, 0);
    await click('save-project');
    await view.locator('#status').filter({ hasText: '已保存第 1 版' }).waitFor({ timeout: 6000 });
    await click('submit-ai');
    await view.locator('#conversation').filter({ hasText: '已收到节点信息' }).waitFor({ timeout: 6000 });
    assert.equal(calls, 1);
}, { models: true }));

for (const width of [1280, 360]) test('三维阶段 4 工作台加载代理、流式地形、变换和服务器队列 ' + width, { timeout: 45000 }, async t => fixture(async ({ page }) => {
    const { proxy } = require('./helpers/modeling-scenes');
    const { terrainBudget, tileBytes } = await import('../client/common/sandbox-model-terrain.mjs');
    const { startMeasurement, interact } = require('./helpers/modeling-benchmark');
    const row = { name: '测试构件', assetId: 'asset', version: 1, digest: 'e'.repeat(64), type: 'AssetRef',
        source: '受控来源'.repeat(25), license: '内部使用', bytes: proxy().length, textures: [] };
    const rows = [row, { ...row, name: '山地', type: 'Terrain', assetId: 'hill' }];
    const base = '**/api/apps/modeling-3d/';
    const tiles = [], jobs = [];
    let saved, denied = false, interrupted = false, damaged = false;
    await page.route(base + 'capabilities', route => route.fulfill({ json: { online: 0, assets: true, renderQueue: true } }));
    await page.route(base + 'assets?*', route => route.fulfill(interrupted ? { status: 503, json: { error: '目录不可用' } } : { json: { rows } }));
    await page.route(base + 'preview', route => {
        if (denied) return route.fulfill({ status: 403, json: { error: '请重新核对资产授权' } });
        const input = route.request().postDataJSON();
        if (input.type === 'AssetRef') return route.fulfill({ contentType: 'model/gltf-binary', body: proxy(),
            headers: { 'X-Model-Stats': JSON.stringify({ triangles: 1, vertices: 3, decoded: 60 }) } });
        if (!input.tiles) return route.fulfill({ json: { terrain: { width: 64, depth: 64, height: 12, levels: 3 }, stats: terrainBudget } });
        tiles.push(input.tiles);
        return route.fulfill({ body: Buffer.alloc(tileBytes * input.tiles.length, 128), contentType: 'application/octet-stream' });
    });
    await page.route(base + 'renders?*', route => route.fulfill(interrupted ? { status: 503, json: { error: '队列不可用' } }
        : { json: { workers: 2, rows: jobs, exr: true, high: true, highExr: false } }));
    await page.route(base + 'renders', route => {
        saved = route.request().postDataJSON();
        jobs.push({ ...saved, ...saved.settings.still, attempts: 0, status: 'queued' });
        return route.fulfill({ json: jobs[0] });
    });
    await page.route(base + 'renders/*/cancel', route => {
        jobs[0].status = 'cancelled';
        return route.fulfill({ json: jobs[0] });
    });
    const output = await require('sharp')({ create: { width: 12, height: 8, channels: 3, background: 'green' } }).png().toBuffer();
    const digest = require('node:crypto').createHash('sha256').update(output).digest('hex');
    await page.route(base + 'renders/*/retry', route => {
        Object.assign(jobs[0], { status: 'completed', attempts: 1, digest });
        return route.fulfill({ json: jobs[0] });
    });
    await page.route(base + 'renders/*/result', route => route.fulfill({ body: damaged ? output.subarray(0, 40) : output, contentType: 'image/png',
        headers: { 'X-Content-SHA256': digest } }));
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    const frame = await createModelProject(page, '地形项目', 'empty');
    const field = id => frame.locator('#' + id);
    const click = id => field(id).click({ timeout: 5000 });
    await field('project-title').filter({ hasText: '地形项目' }).waitFor({ timeout: 10000 });
    if (await field('toggle-inspector').getAttribute('aria-pressed') !== 'true') await click('toggle-inspector');
    await field('asset-panel').locator('summary').click({ timeout: 5000 });
    await field('asset-source').filter({ hasText: '内部使用' }).waitFor({ timeout: 3000 });
    interrupted = true;
    await click('assets-refresh');
    await field('asset-source').filter({ hasText: '目录不可用' }).waitFor({ timeout: 3000 });
    assert.equal(await field('asset-select').locator('option').count(), 0);
    assert.ok(await field('asset-add').isDisabled());
    interrupted = false;
    await click('assets-refresh');
    await field('asset-add:enabled').waitFor({ timeout: 3000 });
    await click('asset-add');
    await field('resource-label').filter({ hasText: '代理' }).waitFor({ timeout: 5000 });
    assert.ok(await field('save').isDisabled());
    assert.ok(await field('shape').isHidden());
    await field('resource-scale').fill('1.5');
    await click('generate');
    await field('stats').filter({ hasText: '3 × 3' }).waitFor({ timeout: 5000 });
    const canvas = frame.locator('canvas');
    await canvas.evaluate(startMeasurement);
    await field('asset-select').selectOption({ index: 1 });
    await click('asset-add');
    await field('resource-label').filter({ hasText: '地形' }).waitFor({ timeout: 5000 });
    assert.deepEqual(tiles[0], ['0_0_0']);
    const stats = await field('stats').textContent();
    assert.match(stats, /64 × 12 × 64/);
    denied = true;
    await click('generate');
    await field('status').filter({ hasText: '资产授权' }).waitFor({ timeout: 4000 });
    assert.equal(await field('stats').textContent(), stats);
    denied = false;
    await click('save-project');
    await field('status').filter({ hasText: '已保存第 2 版' }).waitFor({ timeout: 5000 });
    await field('queue-panel').locator('summary').click();
    await field('queue-health').filter({ hasText: '在线' }).waitFor({ timeout: 4000 });
    await field('queue-resolution').selectOption('3840x2160');
    assert.equal(await field('queue-samples').locator('option').count(), 2);
    assert.ok(await field('queue-high').isEnabled());
    await field('queue-format').selectOption('exr');
    assert.ok(await field('queue-high').isDisabled());
    await field('queue-format').selectOption('png');
    await click('queue-submit');
    await page.locator('#confirm-ok-btn').click({ timeout: 4000 });
    await field('job-action').filter({ hasText: '取消任务' }).waitFor({ timeout: 4000 });
    assert.equal(saved.revision, 2);
    assert.equal(saved.settings.still.resolution, '3840x2160');
    assert.equal(saved.parameters, undefined);
    await click('job-action');
    await page.locator('#confirm-ok-btn').click({ timeout: 4000 });
    await field('job-action').filter({ hasText: '重试' }).waitFor({ timeout: 4000 });
    await click('job-action');
    await page.locator('#confirm-ok-btn').click({ timeout: 4000 });
    await field('job-action').filter({ hasText: '下载静帧' }).waitFor({ timeout: 4000 });
    interrupted = true;
    await click('jobs-refresh');
    await field('queue-health').filter({ hasText: '队列不可用' }).waitFor({ timeout: 3000 });
    assert.ok(await field('job-action').isHidden());
    assert.ok(await field('queue-submit').isDisabled());
    interrupted = false;
    await click('jobs-refresh');
    await field('job-action').filter({ hasText: '下载静帧' }).waitFor({ timeout: 4000 });
    damaged = true;
    await click('job-action');
    await page.locator('#confirm-ok-btn').click({ timeout: 4000 });
    await field('status').filter({ hasText: '下载内容与渲染结果不一致' }).waitFor({ timeout: 4000 });
    damaged = false;
    await click('job-action');
    const [download] = await Promise.all([page.waitForEvent('download', { timeout: 7000 }), page.locator('#confirm-ok-btn').click()]);
    assert.equal(download.suggestedFilename(), 'Pivot-' + saved.id + '.png');
    assert.deepEqual(await fs.readFile(await download.path()), output);
    for (const id of ['asset-panel', 'queue-panel']) assert.ok(await field(id).evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await click('close-inspector');
    const measurement = await canvas.evaluate(interact);
    assert.ok(measurement.first && measurement.last.triangles >= 2305);
    await canvas.focus();
    for (let i = 0; i < 17; i++) await page.keyboard.press('=');
    await field('stats').filter({ hasNotText: '2,305' }).waitFor({ timeout: 6000 });
    assert.ok(tiles.some(keys => keys.length > 1 && keys.every(key => !key.startsWith('0_'))));
    assert.ok(tiles.every(keys => keys.length <= 64));
    for (let i = 0; i < 17; i++) await page.keyboard.press('-');
    await field('stats').filter({ hasText: '2,305' }).waitFor({ timeout: 6000 });
    await click('toggle-inspector');
    await field('part-select').selectOption('1');
    await field('node-visible').uncheck();
    await click('generate');
    await field('stats').filter({ hasText: '1 个三角面' }).waitFor({ timeout: 5000 });
    const afterHide = tiles.length;
    await click('close-inspector');
    await canvas.focus();
    for (let i = 0; i < 15; i++) await page.keyboard.press('=');
    await canvas.evaluate(() => new Promise(resolve => setTimeout(resolve, 300)));
    assert.equal(tiles.length, afterHide);
    t.diagnostic(JSON.stringify({ width, stats, measurement, digest: require('node:crypto').createHash('sha256').update(proxy()).digest('hex'),
        bytes: row.bytes, ram: os.totalmem(), cpu: os.cpus()[0].model }));
}, { models: true, viewport: { width, height: width === 360 ? 740 : 900 } }));

test('三维工作台按稳定标识确认 AI 补丁，导出真实千实例，冲突保留旧画布', { timeout: 50000 }, async t => fixture(async ({ page }) => {
    const { startMeasurement, interact } = require('./helpers/modeling-benchmark');
    const scene = require('../client/common/sandbox-model-scene');
    const { applyPatch } = require('../server/services/modeling-3d-patches');
    const campus = require('./fixtures/modeling-3d/campus.json');
    const parameters = scene.create([], () => 'light');
    const turns = [], commits = [];
    let snapshot = parameters;
    await page.route('**/api/apps/modeling-3d/projects/proj-1', route => route.fulfill({ json: {
        id: 'proj-1', name: '阵列工作台', revision: 1, versions: [{ revision: 1, parameters }]
    } }));
    await page.route('**/api/apps/modeling-3d/assistant', route => {
        const request = route.request().postDataJSON();
        const operations = campus[turns.length];
        turns.push(request);
        return route.fulfill({ json: { answer: '请确认园区编辑。', patch: {
            patchId: 'patch' + turns.length, baseRevision: request.baseRevision, operationCount: operations.length, operations
        } } });
    });
    await page.route('**/api/apps/modeling-3d/projects/proj-1/patches', route => {
        const patch = route.request().postDataJSON();
        commits.push(patch);
        if (commits.length > 1) return route.fulfill({ status: 409, json: { error: '项目已更新到第 3 版，请重新打开。' } });
        const result = applyPatch(snapshot, patch);
        snapshot = result.parameters;
        return route.fulfill({ json: { patchId: patch.patchId, revision: 2, currentRevision: 2,
            selectedId: result.selectedId, version: { revision: 2, parameters: snapshot, updated: Date.now() } } });
    });
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    const view = await createModelProject(page, '阵列工作台', 'empty');
    const field = id => view.locator('#' + id);
    const click = id => field(id).click({ timeout: 5500 });
    await field('project-title').filter({ hasText: '阵列工作台' }).waitFor({ timeout: 10000 });
    await click('toggle-ai');
    const ask = async instruction => {
        await field('instruction').fill(instruction, { timeout: 5000 });
        await click('submit-ai');
        await field('apply-patch:enabled').waitFor({ timeout: 5500 });
    };
    await ask('建立园区');
    assert.equal(commits.length, 0);
    assert.match(await field('patch-summary').textContent(), /添加 1 项、调整阵列 1 项、分组 1 项/);
    assert.equal(turns[0].parameters, undefined);
    assert.equal(turns[0].selectedId, null);
    const canvas = view.locator('canvas');
    await canvas.evaluate(startMeasurement);
    await click('apply-patch');
    await field('stats').filter({ hasText: '12,288' }).waitFor({ timeout: 8000 });
    await ask('设置机位和灯光');
    assert.equal(turns[1].selectedId, snapshot.nodes[1].id);
    assert.equal(turns[1].baseRevision, 2);
    assert.equal(turns[1].projectId, 'proj-1');
    assert.equal(turns[1].parameters, undefined);
    await click('apply-patch');
    await field('status').filter({ hasText: '第 3 版' }).waitFor({ timeout: 5000 });
    assert.match(await field('stats').textContent(), /12,288/);
    await click('discard-patch');
    await click('close-ai');
    const measurement = await canvas.evaluate(interact);
    assert.ok(measurement.first && measurement.last.triangles >= 12288);
    assert.ok(measurement.stats.some(row => row.triangles === 12288));
    await click('save');
    await view.getByRole('menuitem', { name: 'GLB 模型' }).click();
    await page.locator('#confirm-message').filter({ hasText: '.glb' }).waitFor({ timeout: 9000 });
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#confirm-ok-btn').click()]);
    const glb = await fs.readFile(await download.path());
    t.diagnostic(JSON.stringify({ ...measurement, bytes: glb.length,
        digest: require('node:crypto').createHash('sha256').update(glb).digest('hex'), cpu: os.cpus()[0].model, ram: os.totalmem() }));
    const json = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString());
    const instance = json.nodes.find(n => n.extensions?.EXT_mesh_gpu_instancing);
    assert.equal(json.accessors[instance.extensions.EXT_mesh_gpu_instancing.attributes.TRANSLATION].count, 1024);
    await click('undo');
    assert.match(await field('stats').textContent(), /空白/);
    await click('redo');
    assert.match(await field('stats').textContent(), /12,288/);
}, { models: true }));

test('三维窄屏编辑矩形工具、分组显隐与楼层阵列，取消计算保留旧网格', { timeout: 45000 }, async () => fixture(async ({ page }) => {
    const scene = require('../client/common/sandbox-model-scene');
    const parameters = scene.create([{ shape: 'cube', dimensions: [30, 20, 2],
        color: [0.1111, 0.3333, 0.5432], cutters: [{ operation: 'subtract', diameter: 5 }] }]);
    const writes = [];
    await page.route('**/api/apps/modeling-3d/projects', route => {
        const body = route.request().method() === 'POST' && route.request().postDataJSON();
        return body && !body.id ? route.continue({ postData: JSON.stringify({ ...body, parameters }) }) : route.continue();
    });
    page.on('request', r => { if (r.method() === 'POST' && r.url().endsWith('/projects')) writes.push(r.postDataJSON()); });
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    const view = await createModelProject(page, '窄屏');
    const field = id => view.locator('#' + id);
    const click = id => field(id).click({ timeout: 5500 });
    await field('save:enabled').waitFor({ timeout: 12000 });
    await click('toggle-inspector');
    await field('array-kind').selectOption('floors');
    await field('scene-unit').selectOption('m');
    await field('array-count').fill('10');
    await field('array-step').fill('3');
    await field('cutter-kind').selectOption('rectangle');
    await field('tool-depth').fill('4');
    const before = await field('stats').textContent();
    await field('generate').evaluate(btn => { btn.click(); document.getElementById('cancel-build').click(); });
    await field('status').filter({ hasText: '取消计算' }).waitFor({ timeout: 6000 });
    assert.equal(await field('stats').textContent(), before);
    await click('generate');
    await field('stats').filter({ hasText: '30 × 29 × 20' }).waitFor({ timeout: 6000 });
    await click('group-node');
    await field('part-select option').nth(1).waitFor({ state: 'attached', timeout: 6000 });
    await field('node-visible').uncheck();
    await click('generate');
    await field('save:disabled').waitFor({ timeout: 6000 });
    await field('node-visible').check();
    await click('generate');
    await field('save:enabled').waitFor({ timeout: 6000 });
    await click('save-project');
    await field('status').filter({ hasText: '已保存第 2 版' }).waitFor({ timeout: 6000 });
    const saved = writes.at(-1).parameters;
    assert.equal(saved.unit, 'm');
    assert.equal(saved.nodes[0].array.count, 10);
    assert.equal(saved.nodes[0].parentId, saved.nodes[1].id);
    assert.equal(saved.nodes[0].cutters[0].depth, 4);
    assert.deepEqual(saved.nodes[0].color, parameters.nodes[0].color);
    await field('part-select').selectOption('0');
    await field('array-kind').selectOption('none');
    await field('shape').selectOption('polygon');
    await field('operation').selectOption('none');
    await field('polygon-points').fill('0 0\n0.4 0.4\n0.4 0\n0 0.3');
    await click('generate');
    await field('status').filter({ hasText: '交叉边' }).waitFor({ timeout: 3000 });
    await field('polygon-points').fill('-0.5 -0.5\n0.5 -0.5\n0 0.5');
    await click('generate');
    await field('stats').filter({ hasText: '8 个三角面' }).waitFor({ timeout: 3000 });
    await click('capture-camera');
    assert.equal(await field('clear-camera').isDisabled(), false);
    await click('clear-camera');
    assert.equal(await field('clear-camera').isDisabled(), true);
    assert.ok(await view.locator('body').evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.ok(await view.locator('.settings').evaluate(el => el.scrollWidth <= el.clientWidth));
}, { models: true, viewport: { width: 360, height: 740 } }));

test('三维关闭画质选项后仍可编辑阵列并导出实例', { timeout: 40000 }, async () => fixture(async ({ page }) => {
    const scene = require('../client/common/sandbox-model-scene');
    const parameters = scene.create([{ shape: 'cube', dimensions: [5, 6, 7] }], key => 'node-' + key);
    Object.assign(parameters.nodes[0], { type: 'Instance', array: { kind: 'linear', count: 2, step: [10, 0, 0] } });
    await page.route('**/api/apps/modeling-3d/projects/proj-1', route => route.fulfill({ json: {
        id: 'proj-1', name: '阵列项目', revision: 3, versions: [{ revision: 3, parameters }]
    } }));
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    const view = await createModelProject(page, '阵列项目', 'empty');
    await view.locator('#status').filter({ hasText: '已打开项目' }).waitFor({ timeout: 12000 });
    assert.ok(await view.locator('#save-project').isEnabled());
    assert.ok(await view.locator('#submit-ai').isEnabled());
    assert.ok(await view.locator('#generate').isEnabled());
    assert.match(await view.locator('#stats').textContent(), /24 个三角面/);
    await view.locator('#save').click();
    await view.getByRole('menuitem', { name: 'GLB 模型' }).click();
    await page.locator('#confirm-message').filter({ hasText: '.glb' }).waitFor({ timeout: 8000 });
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#confirm-ok-btn').click()]);
    const bytes = await fs.readFile(await download.path());
    const json = JSON.parse(bytes.subarray(20, 20 + bytes.readUInt32LE(12)).toString());
    assert.equal(json.nodes.filter(n => n.mesh !== undefined).length, 1);
    assert.ok(json.extensionsUsed.includes('EXT_mesh_gpu_instancing'));
}, { models: true, modelFeatures: {} }));

const features = { quality: true, compression: true, ceiling: 'standard' };
test('三维压缩模型与离线交互基准', { timeout: 180000 }, async t => fixture(async ({ page }) => {
    const { runBenchmark } = require('./helpers/modeling-benchmark');
    await runBenchmark({ page, t, createModelProject });
}, { models: true, modelFeatures: features, executablePath: process.env.PIVOT_TEST_MODEL_BROWSER || undefined }));

test('三维窄屏中取消后丢弃迟到结果，重复导入、错误恢复和切换账号可释放工作线程', { timeout: 60000 }, async () => fixture(async ({ page }) => {
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    const frame = await createModelProject(page, '窄屏取消', 'empty');
    const canvas = frame.locator('canvas');
    await frame.locator('#open:enabled').waitFor({ timeout: 10000 });
    await canvas.evaluate(() => {
        const Native = window.Worker;
        window.Worker = class extends Native {
            postMessage(...args) {
                if (!window.hold) return super.postMessage(...args);
                window.waiting = this;
                this.onmessage({ data: { stage: 1, ratio: 0 } });
            }
            terminate() {
                document.body.dataset.terminated = 'true';
                return super.terminate();
            }
        };
        window.hold = true;
    });
    await chooseModels(page, frame, [triangleObj('待取消.obj'), triangleObj('队列.obj')]);
    await frame.locator('#status').filter({ hasText: '解码' }).waitFor();
    assert.ok(await frame.locator('#cancel-import').isVisible());
    assert.equal(await frame.locator('body').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await frame.locator('#cancel-import').click();
    assert.equal(await frame.locator('body').getAttribute('data-terminated'), 'true');
    await canvas.evaluate(() => {
        window.hold = false;
        window.waiting.onmessage({ data: { error: '迟到结果' } });
    });
    await chooseModels(page, frame, [triangleObj('保留.obj')]);
    await frame.locator('#model-name').filter({ hasText: '保留.obj' }).waitFor();
    await chooseModels(page, frame, [{ name: '损坏'.repeat(50) + '.obj', mimeType: 'model/obj', buffer: Buffer.from('mtllib 1') }]);
    await frame.locator('#status[data-error]').waitFor();
    assert.equal(await frame.locator('#import-select option').count(), 1);
    assert.equal(await frame.locator('body').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await canvas.evaluate(() => { window.hold = true; });
    await chooseModels(page, frame, [triangleObj('切换账号.obj')]);
    await frame.locator('#status').filter({ hasText: '解码' }).waitFor();
    await page.evaluate(() => {
        window.Pivot.legacy.currentUser = { id: 7 };
        document.dispatchEvent(new window.CustomEvent('pivot:app-shown'));
    });
    assert.equal(await page.locator('#modeling-3d-view iframe').count(), 0);
}, { models: true, modelFeatures: features, viewport: { width: 360, height: 740 } }));

test('三维工作台框选和删除多个导入模型，取消后仍可选择单项', { timeout: 45000 }, async () => fixture(async ({ page }) => {
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    const frame = await createModelProject(page, '框选', 'empty');
    await chooseModels(page, frame, [triangleObj('对象一.obj'), triangleObj('对象二.obj')]);
    await frame.locator('#status').filter({ hasText: '已导入 2 个' }).waitFor();
    const box = frame.locator('#select-box');
    const drag = async () => {
        await box.click();
        const rect = await frame.locator('canvas').boundingBox();
        await page.mouse.move(rect.x + 4, rect.y + rect.height - 4);
        await page.mouse.down();
        await page.mouse.move(rect.x + rect.width - 4, rect.y + 4, { steps: 6 });
        await page.mouse.up();
        await frame.locator('#status').filter({ hasText: '已框选 2 个' }).waitFor({ timeout: 4000 });
    };
    await drag();
    await frame.locator('canvas').press('Escape');
    assert.equal(await frame.locator('#remove-import').textContent(), '移除');
    await drag();
    await frame.locator('#remove-import').click();
    assert.ok(await frame.locator('#save').isDisabled());
    assert.match(await frame.locator('#stats').textContent(), /空白画布/);
}, { models: true, modelFeatures: features }));

test('三维工作台缺少 WebGL 2 时给出兼容指引并禁止导入', { timeout: 30000 }, async () => fixture(async ({ page }) => {
    await page.addInitScript(() => {
        if (window.parent !== window) window.HTMLCanvasElement.prototype.getContext = () => null;
    });
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    const frame = await createModelProject(page, '禁用硬件加速', 'empty');
    await frame.locator('#status[data-error]').filter({ hasText: 'WebGL 2' }).waitFor({ timeout: 6000 });
    assert.ok(await frame.locator('#open').isDisabled());
}, { models: true, modelFeatures: features }));

test('三维建模从应用中心卡片打开，六种格式均经确认导出，五种可重新打开', { timeout: 110000 }, async () => fixture(async ({ page, calls }) => {
    const errors = [];
    const external = [];
    const projectWrites = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', req => {
        const requestPath = new URL(req.url()).pathname;
        if (requestPath === '/api/apps/modeling-3d/projects' && req.method() === 'POST') projectWrites.push(req.postDataJSON());
        const localApi = req.method() === 'POST' && ['/api/apps/modeling-3d/visits', '/api/apps/modeling-3d/projects'].includes(requestPath);
        if ((req.method() !== 'GET' && !localApi) || (/^https?:/.test(req.url()) && new URL(req.url()).origin !== new URL(page.url()).origin)) external.push(req.url());
    });
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    const frame = await createModelProject(page, '浏览器导出回归');
    const status = frame.locator('#status');
    const save = frame.locator('#save');
    const { validFile } = require('../client/common/sandbox-delivery');
    const types = { glb: 'model/gltf-binary', gltf: 'model/gltf+json', obj: 'model/obj', stl: 'model/stl', ply: 'model/ply', usdz: 'model/vnd.usdz+zip' };
    try {
        await frame.locator('#save:enabled').waitFor({ timeout: 14000 });
        assert.equal(await page.locator('#modeling-3d-view iframe').getAttribute('sandbox'), 'allow-scripts');
        assert.equal(await page.locator('#apps-home-view').isVisible(), false);
        assert.ok((await page.locator('#modeling-3d-view iframe').boundingBox()).height > 650);
        assert.equal(await page.locator('#apps-workspace-title').textContent(), '三维建模');
        assert.equal(calls.filter(item => item.route === 'model-visit').length, 1);
        assert.match(await frame.locator('#stats').textContent(), /80 × 16 × 48/);
        await frame.locator('#toggle-inspector').click();
        await frame.locator('#width').fill('72');
        await frame.locator('#diameter').fill('80');
        await frame.locator('#generate').click();
        assert.match(await status.textContent(), /布尔工具必须位于构件宽深范围内/);
        assert.match(await frame.locator('#stats').textContent(), /80 × 16 × 48/);
        await frame.locator('#diameter').fill('20');
        await frame.locator('#generate').click();
        await frame.locator('#stats').filter({ hasText: '72 × 16 × 48' }).waitFor({ timeout: 6000 });
        await frame.locator('#scale').fill('2');
        await frame.locator('#angle').fill('90');
        await frame.locator('#transform').click();
        await frame.locator('#stats').filter({ hasText: '96 × 32 × 144' }).waitFor({ timeout: 6000 });
        await frame.locator('#wire').click();
        assert.equal(await frame.locator('#wire').getAttribute('aria-pressed'), 'true');
        const results = {};
        for (const [ext,type] of Object.entries(types)) {
            await save.click();
            await frame.locator(`[data-export-format="${ext}"]`).click();
            await page.locator('#confirm-ok-btn').waitFor({ timeout: 9000 }).catch(async () => {
                throw new Error(ext + ' 导出没有确认框，' + await page.locator('#notice').textContent());
            });
            assert.ok((await page.locator('#confirm-message').textContent()).includes('.' + ext));
            const [download] = await Promise.all([page.waitForEvent('download', { timeout: 7000 }), page.locator('#confirm-ok-btn').click({ timeout: 5000 })]);
            const bytes = await fs.readFile(await download.path());
            assert.ok(await validFile(new Blob([bytes], { type })), ext);
            if (ext === 'stl') {
                // 复核导出零件的闭合边，避免仅验证包围盒而漏掉孔壁裂缝。
                const edges = new Map();
                const point = offset => [0, 4, 8].map(k => Math.round(bytes.readFloatLE(offset + k) * 10000)).join(',');
                for (let p = 84; p < bytes.length; p += 50) {
                    const triangle = [12, 24, 36].map(k => point(p + k));
                    for (let j = 0; j < 3; j++) {
                        const key = [triangle[j], triangle[(j + 1) % 3]].sort().join('|');
                        edges.set(key, (edges.get(key) || 0) + 1);
                    }
                }
                assert.ok(edges.size > 30);
                assert.ok([...edges.values()].every(n => n === 2));
            }
            results[ext] = { name: '本机零件.' + ext, mimeType: type, buffer: bytes };
            await page.waitForTimeout(1050);
        }
        for (const [ext, file] of Object.entries(results)) {
            if (ext === 'usdz') continue;
            if (ext === 'glb') {
                await frame.locator('#open').click();
                await page.locator('#confirm-message').filter({ hasText: '替换当前画布' }).waitFor({ timeout: 5000 });
                const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 5000 }), page.locator('#confirm-ok-btn').click()]);
                await chooser.setFiles(file);
            } else {
                await frame.locator('#remove-import').click();
                assert.ok(await save.isDisabled());
                await chooseModels(page, frame, [file]);
            }
            await frame.locator('#model-name').filter({ hasText: file.name }).waitFor({ timeout: 5000 });
            await frame.locator('#stats').filter({ hasText: '96 × 32 × 144' }).waitFor({ timeout: 6000 });
        }
        await chooseModels(page, frame, [{ name: '坏文件.glb', mimeType: types.glb, buffer: Buffer.from('glTF') }]);
        await frame.locator('#status[data-error]').filter({ hasText: '坏文件.glb' }).waitFor({ timeout: 3000 });
        assert.equal(await frame.locator('#model-name').textContent(), results.ply.name);
        assert.equal(projectWrites.length, 1);
        assert.equal(projectWrites[0].parameters.nodes[0].shape, 'cube');
        assert.deepEqual(external, []);
        assert.deepEqual(errors, []);
        await frame.locator('#back-projects').click();
        await page.locator('#confirm-ok-btn').waitFor({ timeout: 5000 });
        await page.locator('#confirm-ok-btn').click();
        await page.locator('#apps-back-btn').click();
        await page.locator('#apps-home-view').waitFor({ state: 'visible' });
        assert.equal(await page.locator('#modeling-3d-view iframe').count(), 0);
        assert.equal(await page.locator('[data-app-id="modeling-3d"]').evaluate(el => el === document.activeElement), true);
    } catch (error) {
        throw new Error(error.message + '；' + await status.textContent({ timeout: 1000 }).catch(() => '页面未完成启动') + '；' + errors.join('、'), { cause: error });
    }
}, { models: true }));

test('三维建模多模型导入支持批量、独立变换、合并导出和离开提醒', { timeout: 70000 }, async () => fixture(async ({ page }) => {
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    const frame = await createModelProject(page, '多模型导入回归', 'empty');
    const stl = { name: '第二个.stl', mimeType: 'model/stl', buffer: Buffer.from('solid test\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid test\n') };
    await chooseModels(page, frame, [triangleObj('第一个.obj'), stl]);
    await frame.locator('#import-select option').nth(1).waitFor({ state: 'attached', timeout: 12000 });
    assert.equal(await frame.locator('#import-select option').count(), 2);
    assert.match(await frame.locator('#model-name').textContent(), /组合导入模型（2 个）/);
    assert.match(await frame.locator('#stats').textContent(), /2 个三角面/);
    await frame.locator('#import-select').selectOption({ index: 1 });
    const canvas = await frame.locator('canvas').boundingBox();
    const drawer = await frame.locator('#inspector-drawer').boundingBox();
    assert.ok(canvas.width > 300 && canvas.x + canvas.width <= drawer.x);
    await frame.locator('#import-scale').fill('2');
    await frame.locator('#apply-import').click();
    await frame.locator('#import-select').selectOption({ index: 0 });
    assert.equal(await frame.locator('#import-scale').inputValue(), '1');
    await frame.locator('#import-select').selectOption({ index: 1 });
    assert.equal(await frame.locator('#import-scale').inputValue(), '2');
    await frame.locator('#undo').click();
    assert.equal(await frame.locator('#import-scale').inputValue(), '1');
    await frame.locator('#redo').click();
    assert.equal(await frame.locator('#import-scale').inputValue(), '2');
    await frame.locator('#save').click();
    await frame.locator('[data-export-format="glb"]').click();
    await page.locator('#confirm-ok-btn').waitFor({ timeout: 8000 });
    const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 8000 }),
        page.locator('#confirm-ok-btn').click()
    ]);
    const bytes = await fs.readFile(await download.path());
    const { validFile } = require('../client/common/sandbox-delivery');
    assert.equal(await validFile(new Blob([bytes], { type: 'model/gltf-binary' })), true);
    const jsonLength = bytes.readUInt32LE(12);
    const gltf = JSON.parse(bytes.toString('utf8', 20, 20 + jsonLength));
    assert.equal(gltf.nodes.filter(node => node.mesh !== undefined).length, 2);
    await frame.locator('#remove-import').click();
    assert.equal(await frame.locator('#import-select option').count(), 1);
    assert.match(await frame.locator('#model-name').textContent(), /第一个\.obj/);
    assert.equal(await frame.locator('#project-title').textContent(), '第一个.obj');
    await page.locator('#apps-back-btn').click();
    await page.locator('#confirm-message').filter({ hasText: '只保存在当前三维视图' }).waitFor({ timeout: 5000 });
    await page.locator('#modal-confirm-cancel').click();
    assert.equal(await frame.locator('#model-name').textContent(), '第一个.obj');
    await page.locator('#apps-back-btn').click();
    await page.locator('#confirm-ok-btn').click({ timeout: 5000 });
    await page.locator('#apps-home-view').waitFor({ timeout: 5000 });
}, { models: true, viewport: { width: 930, height: 900 } }));

test('三维建模依次处理重叠的导入批次，保留有效文件并展示失败原因', { timeout: 40000 }, async () => fixture(async ({ page }) => {
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    const loader = /OBJLoader\.(?:js|mjs)$/;
    let releaseLoader;
    const gate = new Promise(resolve => { releaseLoader = resolve; });
    await page.route(loader, async route => { await gate; await route.continue(); });
    const frame = await createModelProject(page, '导入队列回归', 'empty');
    try {
        const requested = page.waitForRequest(loader, { timeout: 10000 });
        await chooseModels(page, frame, [triangleObj('队列A.obj'), triangleObj('队列B.obj')]);
        await requested;
        const invalid = { ...triangleObj('外部材质.obj'), buffer: Buffer.from('mtllib test.mtl\n') };
        await chooseModels(page, frame, [invalid, triangleObj('队列C.obj')]);
    } finally { releaseLoader(); }
    await frame.locator('#status[data-error]').filter({ hasText: '外部材质.obj' }).waitFor({ timeout: 10000 });
    assert.deepEqual(await frame.locator('#import-select option').allTextContents(), ['1. 队列A.obj', '2. 队列B.obj', '3. 队列C.obj']);
}, { models: true }));

test('三维建模项目详情加载期间禁止导入，完成后允许选择文件', { timeout: 40000 }, async () => fixture(async ({ page }) => {
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    const detail = /\/api\/apps\/modeling-3d\/projects\/proj-1$/;
    let releaseDetail;
    const gate = new Promise(resolve => { releaseDetail = resolve; });
    await page.route(detail, async route => { await gate; await route.continue(); });
    const requested = page.waitForRequest(detail, { timeout: 10000 });
    const frame = await createModelProject(page, '详情加载回归');
    try {
        await requested;
        assert.ok(await frame.locator('#open').isDisabled());
        assert.ok(await frame.locator('#save').isDisabled());
    } finally { releaseDetail(); }
    await frame.locator('#open:enabled').waitFor({ timeout: 10000 });
    assert.equal(await frame.locator('#project-title').textContent(), '详情加载回归');
}, { models: true }));

test('三维工作台按选中对象连续编辑，保存重开后恢复历史版本并逐次审批 Blender 操作', { timeout: 80000 }, async () => fixture(async ({ page }) => {
    const errors = [], turns = [], submissions = [], approvals = [];
    page.on('pageerror', error => errors.push(error.message));
    const shape = { shape: 'cube', dimensions: [2, 3, 4], color: [0, 0, 1] };
    await page.route('**/api/apps/modeling-3d/capabilities', route => route.fulfill({ json: { enabled: true, online: 1 } }));
    await page.route('**/api/apps/modeling-3d/scenes/*', route => route.fulfill({ json: { parameters: require('../client/common/sandbox-model-scene').create([shape]), sessionId: 'studio-session' } }));
    await page.route('**/api/apps/modeling-3d/assistant', route => {
        const body = route.request().postDataJSON();
        turns.push(body);
        const changes = turns.length === 1 ? { color: [1, 0, 0] } : { metallic: 0.9 };
        return route.fulfill({ json: { answer: '请确认选中长方体的改动。', patch: {
            patchId: 'edit-' + turns.length, baseRevision: body.baseRevision, operationCount: 1,
            operations: [{ op: 'update', id: body.selectedId, changes }]
        } } });
    });
    await page.route('**/api/chat', route => {
        submissions.push(route.request().postDataJSON());
        return route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"agent_handoff","runId":"studio-operation"}\n\ndata: [DONE]\n\n' });
    });
    const binding = { key: 'bound', inputHash: 'a'.repeat(64), requestedAt: '2026-12-21' };
    await page.route('**/api/agents/runs/studio-operation/chat-feed*', route => route.fulfill({ json: {
        run: { session_id: 'studio-session', application: 'blender', terminal: !!approvals.length, statusText: '执行中',
            final_answer: approvals.length ? '已保存到本机：Pivot-cube.glb' : '' },
        approval: approvals.length ? null : { title: '导出模型', fields: [{ label: '格式', value: 'glb' }], binding }
    } }));
    await page.route('**/api/agents/runs/studio-operation/approval', route => {
        approvals.push(route.request().postDataJSON());
        return route.fulfill({ json: { success: true } });
    });
    await page.addScriptTag({ url: '/chat/engine-streaming.js' });
    await page.evaluate(() => {
        window.Pivot.legacy.loadSelectableModels = async () => ({
            defaultModelId: '101',
            models: [
                { id: 101, name: '通用大模型' },
                { id: 202, name: '精调建模模型', user_id: 1 }
            ]
        });
        return window.Pivot.moduleApi('workspaces.implementations').openAppsWorkbench({ app: 'modeling-3d', runId: 'source-run' });
    });
    const frame = page.frameLocator('#modeling-3d-view iframe');
    const click = id => frame.locator('#' + id).click({ timeout: 5000 });
    await frame.locator('#save:enabled').waitFor({ timeout: 14000 });
    await click('toggle-ai');
    await frame.locator('#model-select:enabled').waitFor({ timeout: 5000 });
    assert.equal(await frame.locator('#model-select').inputValue(), '101');
    await frame.locator('#model-select').selectOption('202');
    assert.match(await frame.locator('#stats').textContent(), /2 × 4 × 3/);
    await click('toggle-inspector');
    await click('add-part');
    const parts = frame.locator('#part-select');
    assert.equal(await parts.locator('option').count(), 2);
    await parts.selectOption('0');
    await frame.locator('#width').fill('3');
    await parts.selectOption('1');
    assert.equal(await parts.inputValue(), '1');
    assert.equal(await frame.locator('#width').inputValue(), '2');
    await click('save-project');
    await frame.locator('#status').filter({ hasText: '已保存第 1 版' }).waitFor({ timeout: 5000 });
    for (const prompt of ['改成红色', '改成金属材质']) {
        await frame.locator('#instruction').fill(prompt);
        await click('submit-ai');
        await click('apply-patch');
        await frame.locator('#status').filter({ hasText: '补丁已保存为第 ' + (turns.length + 1) + ' 版' }).waitFor({ timeout: 5000 });
    }
    assert.equal(turns.length, 2);
    assert.equal(turns[0].modelId, '202');
    assert.equal(turns[1].modelId, '202');
    assert.deepEqual(turns.map(turn => turn.baseRevision), [1, 2]);
    assert.equal(turns[0].selectedId, turns[1].selectedId);
    assert.ok(turns.every(turn => !turn.parameters && !turn.selectedId.startsWith('draft_')));
    assert.equal(turns[1].history.length, 2);
    await click('undo');
    assert.equal(await frame.locator('#metallic').inputValue(), '0');
    await click('redo');
    assert.equal(await frame.locator('#metallic').inputValue(), '0.9');
    await click('remove-part');
    await click('save-project');
    await frame.locator('#status').filter({ hasText: '已保存第 4 版' }).waitFor({ timeout: 5000 });
    await page.locator('#apps-back-btn').click();
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    const row = page.locator('.m3d-projects-table tbody tr').filter({ hasText: '对话模型' });
    await row.getByText('第 4 版', { exact: true }).waitFor({ timeout: 5000 });
    await row.locator('[data-m3d-open]').click();
    await frame.locator('#save:enabled').waitFor({ timeout: 12000 });
    await click('toggle-inspector');
    assert.equal(await parts.locator('option').count(), 1);
    await frame.locator('#project-history summary').click();
    await frame.getByLabel('选择历史版本').selectOption('3');
    await click('restore-revision');
    assert.equal(await parts.locator('option').count(), 2);
    await frame.locator('#blender-section summary').click();
    await page.evaluate(() => window.Pivot.exposeModule('chat.sessions', { createSession: async () => ({ id: 'studio-session' }) }));
    await frame.locator('#blender-format').selectOption('glb');
    await click('run-blender');
    await click('approve');
    await page.locator('#confirm-message').filter({ hasText: 'glb' }).waitFor({ timeout: 3000 });
    assert.equal(approvals.length, 0);
    await page.locator('#confirm-ok-btn').click({ timeout: 3000 });
    await frame.locator('#job-text').filter({ hasText: '已保存到本机' }).waitFor({ timeout: 5000 });
    assert.deepEqual(approvals, [{ ...binding, approve: true }]);
    assert.equal(submissions[0].modelingScene.parameters.dimensions[0], 3);
    assert.equal(submissions[0].modelingScene.parameters.parts[0].dimensions[0], 2);
    assert.deepEqual(submissions[0].modelingScene.parameters.parts[0].color, [1, 0, 0]);
    assert.equal(submissions[0].modelingScene.parameters.parts[0].metallic, 0.9);
    assert.equal(submissions[0].modelingScene.output, 'glb');
    assert.equal(submissions[0].modelId, '202');
    await click('back-projects');
    await page.locator('#confirm-ok-btn').click({ timeout: 3000 });
    await row.waitFor({ timeout: 5000 });
    await page.locator('[data-m3d-delete]').first().click();
    await page.locator('#confirm-ok-btn').click({ timeout: 3000 });
    await page.locator('.m3d-projects-empty').waitFor({ timeout: 5000 });
    assert.deepEqual(errors, []);
}, { models: true }));

test('静帧工作台按设备过滤选项，提交当前相机，重开可继续轮询并停止', { timeout: 80000 }, async () => fixture(async ({ page }) => {
    const requests = [], cancellations = [];
    const caps = { version: 1, cycles: true, eeveeNext: true, oidn: true, exr: true, optix: false,
        maxSamples: 512, maxResolution: '3840x2160' };
    await page.route('**/api/apps/modeling-3d/capabilities', route => route.fulfill({ json: { online: 1, enabled: true, longRender: true, renderCaps: caps } }));
    await page.route('**/api/apps/modeling-3d/scenes/*', route => route.fulfill({ json: {
        parameters: require('../client/common/sandbox-model-scene').create([{ shape: 'cube', dimensions: [4, 6, 8], location: [9, 10, 11] }]), sessionId: 'still-session' } }));
    await page.route('**/api/chat', route => {
        requests.push(route.request().postDataJSON());
        return route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"agent_handoff","runId":"still-run"}\n\ndata: [DONE]\n\n' });
    });
    await page.route('**/api/agents/runs/still-run/chat-feed*', route => route.fulfill({ json: {
        run: { session_id: 'still-session', application: 'blender', terminal: !!cancellations.length, statusText: '执行中',
            stillProgress: cancellations.length ? { stage: 'cancelled', message: '已取消' } : { stage: 'rendering', message: '正在渲染' } }
    } }));
    await page.route('**/api/agents/runs/still-run/cancel', route => {
        cancellations.push(route.request().postDataJSON());
        return route.fulfill({ json: { success: true } });
    });
    await page.addScriptTag({ url: '/chat/engine-streaming.js' });
    const open = () => page.evaluate(() => window.Pivot.moduleApi('workspaces.implementations').openAppsWorkbench({ app: 'modeling-3d', runId: 'source' }));
    await open();
    const frame = page.frameLocator('#modeling-3d-view iframe');
    const el = id => frame.locator('#' + id);
    await frame.locator('#save:enabled').waitFor({ timeout: 18000 });
    await el('toggle-inspector').click();
    await frame.locator('#blender-section summary').click();
    await el('blender-format').selectOption('still-exr');
    await el('still-resolution').selectOption('3840x2160');
    assert.equal(await el('still-samples').locator('option').count(), 2);
    assert.equal(await el('still-denoiser').locator('[value="optix"]').count(), 0);
    await el('still-engine').selectOption('eevee_next');
    assert.ok(await el('still-denoiser').isDisabled());
    await el('still-engine').selectOption('cycles');
    await el('include-blend').check();
    for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await el('run-blender').scrollIntoViewIfNeeded();
        assert.ok(await el('blender').evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    }
    await el('run-blender').click();
    await el('job-text').filter({ hasText: '正在渲染' }).waitFor({ timeout: 8000 });
    const { modelingScene: scene, content } = requests[0];
    assert.equal(content, '三维建模 · 输出 EXR + BLEND');
    assert.equal(scene.still.denoiser, 'oidn');
    assert.equal(scene.includeBlend, true);
    assert.ok(scene.still.camera.target.every((n, i) => Math.abs(n - (9 + i)) < 1e-6));
    assert.equal(scene.still.camera.aspect, 16 / 9);
    assert.equal(scene.parameters.still, undefined);
    await page.evaluate(() => window.Pivot.moduleApi('apps.modeling3d').suspend());
    await open();
    await el('job-text').filter({ hasText: '正在渲染' }).waitFor({ timeout: 10000 });
    await el('cancel').click();
    await page.locator('#confirm-ok-btn').click();
    await el('job-text').filter({ hasText: '已取消' }).waitFor({ timeout: 6000 });
    assert.equal(requests.length, 1);
    assert.equal(cancellations.length, 1);
}, { models: true }));

test('三维模型窄屏可操作，账号切换后无法继续下载', { timeout: 50000 }, async () => fixture(async ({ page }) => {
    const downloads = [];
    page.on('download', file => downloads.push(file.suggestedFilename()));
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    const frame = await createModelProject(page, '窄屏回归');
    await frame.locator('#save:enabled').waitFor({ timeout: 12000 });
    await frame.locator('#toggle-inspector').click();
    assert.equal(await frame.locator('body').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    const iframeBox = await page.locator('#modeling-3d-view iframe').boundingBox();
    assert.ok(iframeBox.height > 500 && iframeBox.x + iframeBox.width <= 360);
    assert.ok((await frame.locator('canvas').boundingBox()).height > 100);
    await frame.locator('#shape').selectOption('round');
    await frame.locator('#operation').selectOption('add');
    await frame.locator('#generate').click();
    await frame.locator('#stats').filter({ hasText: '80 × 28 × 80' }).waitFor({ timeout: 6000 });
    await frame.locator('#save').click();
    await frame.locator('[data-export-format="glb"]').click();
    await page.locator('#confirm-ok-btn').waitFor({ timeout: 8000 });
    await page.evaluate(() => {
        window.Pivot.legacy.currentUser = { id: 7 };
        document.dispatchEvent(new window.CustomEvent('pivot:app-shown'));
    });
    await page.locator('#confirm-ok-btn').click();
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#modeling-3d-view iframe').count(), 0);
    assert.deepEqual(downloads, []);
}, { models: true, viewport: { width: 360, height: 740 } }));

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

test('三维工作台拒绝伪造模型，导出菜单支持键盘收起，取消宿主确认后不下载', { timeout: 40000 }, async () => fixture(async ({ page }) => {
    const downloads = [];
    page.on('download', result => downloads.push(result.suggestedFilename()));
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    const view = await createModelProject(page, '伪造下载回归');
    await view.locator('#save:enabled').waitFor({ timeout: 12000 });
    await view.locator('canvas').evaluate(() => window.PivotExport.save('纯文本不能作为模型下载', '错误.obj'));
    await page.getByText(/三维导出未通过检查/).waitFor({ timeout: 5000 });
    assert.equal(await page.locator('#confirm-ok-btn').isVisible(), false);
    await page.waitForTimeout(1050);
    await view.locator('#save').click();
    await view.locator('#save').press('Escape');
    assert.equal(await view.locator('#export-menu').isVisible(), false);
    await view.locator('#save').click();
    await view.getByRole('menuitem', { name: 'GLB 模型' }).click();
    await page.locator('#confirm-message').filter({ hasText: '.glb' }).waitFor({ timeout: 7000 });
    await page.locator('#modal-confirm-cancel').click();
    await page.locator('#confirm-container').waitFor({ state: 'hidden' });
    await view.locator('canvas').press('ArrowRight');
    await page.keyboard.press('Escape');
    await page.locator('#m3d-new-project').waitFor({ timeout: 4000 });
    assert.equal(await page.locator('#modeling-3d-view iframe').count(), 0);
    assert.deepEqual(downloads, []);
}, { models: true }));

test('三维建模支持应用搜索和常用入口直达，关闭应用后卸载并阻止重新进入', { timeout: 45000 }, async () => fixture(async ({ page, calls }) => {
    const card = page.getByRole('button', { name: '打开三维建模', exact: true });
    assert.equal(await card.count(), 1);
    assert.equal(await page.locator('#modeling-3d-view iframe').count(), 0);
    assert.equal(await page.locator('script[src*="apps-workbench-modeling-3d"]').count(), 0);
    await page.locator('#apps-search-input').fill('STL');
    assert.equal(await page.locator('#apps-grid [data-app-id]').count(), 1);
    assert.ok(await card.isVisible());
    await page.locator('#apps-filter-clear').click();
    assert.equal(await page.locator('.apps-category[aria-label="实用工具"] [data-app-id="modeling-3d"]').count(), 0);
    assert.equal(await page.locator('.apps-category[aria-label="办公创作"] [data-app-id="modeling-3d"]').count(), 1);
    const openDirect = () => page.evaluate(() => window.Pivot.moduleApi('workspaces.implementations').openAppsWorkbench({ app: 'modeling-3d' }));
    await openDirect();
    const frame = await createModelProject(page, '应用搜索回归');
    await frame.locator('#save:enabled').waitFor({ timeout: 13000 });
    assert.equal(await page.evaluate(() => window.Pivot.moduleApi('workspaces.apps').getStoredAppsActiveApp()), 'modeling-3d');
    await page.evaluate(() => window.Pivot.moduleApi('apps.availability').refresh());
    assert.equal(calls.filter(item => item.route === 'model-visit').length, 1);
    await page.route('**/api/apps/catalog', route => route.fulfill({ json: { apps: [{ id: 'mindmaps', enabled: true }], canManage: false } }));
    await page.evaluate(() => window.Pivot.moduleApi('apps.availability').refresh());
    assert.equal(await page.locator('#modeling-3d-view iframe').count(), 0);
    assert.equal(await card.count(), 0);
    await openDirect();
    assert.ok(await page.locator('#apps-home-view').isVisible());
    assert.equal(await page.locator('#modeling-3d-view iframe').count(), 0);
    assert.equal(calls.filter(item => item.route === 'model-visit').length, 1);
}, { models: true }));

test('三维建模延迟加载时切换账号，不打开旧账号的画布', { timeout: 40000 }, async () => fixture(async ({ page, calls }) => {
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    await page.route('**/chat/apps-workbench-modeling-3d.js*', async route => {
        await hold;
        await route.continue();
    });
    const requested = page.waitForRequest('**/chat/apps-workbench-modeling-3d.js*', { timeout: 8000 });
    await page.locator('[data-app-id="modeling-3d"]').click();
    await requested;
    await page.evaluate(() => { window.Pivot.legacy.currentUser = { id: 88 }; });
    release();
    await page.waitForFunction(() => typeof window.Pivot.moduleApi('apps.modeling3d')?.show === 'function');
    assert.equal(await page.locator('#modeling-3d-view iframe').count(), 0);
    assert.equal(calls.filter(item => item.route === 'model-visit').length, 0);
}, { models: true }));

test('三维建模直达加载期间返回首页，旧响应不会覆盖应用中心', { timeout: 35000 }, async () => fixture(async ({ page, calls }) => {
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    await page.route('**/chat/apps-workbench-modeling-3d.js*', async route => {
        await hold;
        await route.continue();
    });
    const requested = page.waitForRequest('**/chat/apps-workbench-modeling-3d.js*', { timeout: 8000 });
    const direct = page.evaluate(() => window.Pivot.moduleApi('workspaces.implementations').openAppsWorkbench({ app: 'modeling-3d' }));
    await requested;
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.implementations').openAppsWorkbench({ home: true }));
    release();
    await direct;
    assert.ok(await page.locator('#apps-home-view').isVisible());
    assert.equal(await page.locator('#modeling-3d-view iframe').count(), 0);
    assert.equal(calls.filter(item => item.route === 'model-visit').length, 0);
}, { models: true }));
