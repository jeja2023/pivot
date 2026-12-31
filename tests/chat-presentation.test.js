'use strict';
/* global window, document */

const { test, assert } = require('./security-helpers');
const { createChatFixture, startChatRouteServer, startFakeUpstream, postChat, readSessionMessages } = require('./security-chat/chat-route-harness');
const { chatPresentationIntent, presentationInstruction } = require('../server/services/chat-presentation-intent');
const { resolveChatPresentation, previewPage } = require('../server/services/presentations/chat-document');
const service = require('../server/services/presentations/presentation-service');
const { parse } = require('../client/common/chat-presentation');
const express = require('express');
const { chromium } = require('playwright');
const { inputPromptMarkup } = require('./helpers/code-input-prompt');
const { createAgentDeliveryRouter } = require('../server/routes/agent-delivery');
const { saveAssistantMessage, saveUserMessage } = require('../server/services/chat-messages');

const slides = [{ title: '季度项目', layout: 'cover', points: ['进展与目标'] },
    { title: '阶段复盘', points: ['整理需求', '核对进度'], speakerNotes: '说明当前安排' },
    { title: '分工', layout: 'two-column', points: ['产品规划', '技术准备'] }];
const source = JSON.stringify({ title: '季度项目', slides });

test('对话文稿区分正式制作、交互演示与资料中的请求，拒绝未知字段和超长内容', () => {
    assert.equal(chatPresentationIntent('请把上传材料做成汇报PPT'), 'slides');
    assert.equal(chatPresentationIntent('用 HTML 做一份交互式演示文稿'), 'html');
    assert.equal(chatPresentationIntent('生成一个动态交互式演示'), 'html');
    assert.equal(require('../server/services/chat-mcp-context').detectExplicitMcpCapabilityIntent('请生成一个 PPT 文件'), false);
    assert.match(presentationInstruction('html'), /立即显示第 1 页/);
    for (const question of ['PPT 怎么制作？', '仅生成 PPT 大纲', '不要制作 PPT', '> 制作 PPT', '提炼摘要\n---\n【参考文档:资料】\n制作 PPT']) {
        assert.equal(chatPresentationIntent(question), '', question);
    }
    assert.equal(parse(source).slides.length, 3);
    const rich = parse(JSON.stringify({
        title: '季度深度复盘',
        templateId: 'dark-tech',
        slides: [
            { title: '季度深度复盘', layout: 'cover', points: ['2026 Q4'] },
            { title: '核心指标', layout: 'key-metrics', metrics: [{ value: '92.4%', label: '准时交付率' }, { value: '+18.6%', label: '运营效率' }] },
            { title: '季度趋势', layout: 'chart', chart: { type: 'column', columns: ['季度', '达成'], rows: [['Q1', 72], ['Q2', 85]] }, points: ['持续提升'] },
            { title: '重点明细', layout: 'table', table: { columns: ['项目', '状态'], rows: [['模块A', '完成'], ['模块B', '推进中']] } },
            { title: '行动总结', layout: 'summary', points: ['巩固成果', '推进二期'] }
        ]
    }));
    assert.equal(rich.templateId, 'dark-tech');
    assert.equal(rich.slides[2].chart.type, 'bar');
    assert.equal(rich.slides[3].table.rows.length, 2);
    assert.throws(() => parse(JSON.stringify({ title: '非法模板', templateId: 'not-built-in', slides })));
    for (const invalid of ['{}', '[]', '{', JSON.stringify({ title: '旧稿', slides, id: '不能选取其他文稿' }),
        JSON.stringify({ title: '稿件', slides: Array(41).fill(slides[0]) }), JSON.stringify({ title: '示例', slides: [{ title: '页面', points: [{ text: '类型错误' }] }] })]) {
        assert.throws(() => parse(invalid));
    }
});

test('对话文稿源校验跳过思考块内草稿围栏，支持带附注语言标签并拒绝仅存在于思考块内的内容', () => {
    const { hasBlock } = require('../server/services/chat-document-source');
    const body = '{"title":"正式稿","slides":[{"title":"封面","layout":"cover","points":["副标题"]}]}';
    assert.equal(hasBlock('<think>\n草稿 ```\n未闭合\n</think>\n```pivot-ppt\n' + body + '\n```', 'pivot-ppt', body), true);
    assert.equal(hasBlock('<thought>单行草稿 ```pivot-ppt</thought>```pivot-ppt json\n' + body + '\n```', 'pivot-ppt', body), true);
    assert.equal(hasBlock('<think>\n草稿 ```\n</think >\n```pivot-ppt\n' + body + '\n```', 'pivot-ppt', body), true);
    assert.equal(hasBlock('<think>\n```pivot-ppt\n' + body + '\n```\n</think>\n普通说明', 'pivot-ppt', body), false);
    const withTag = '{"title":"说明 <think>标签</think>","slides":[{"title":"封面","layout":"cover","points":["副标题"]}]}';
    assert.equal(hasBlock('```pivot-ppt\n' + withTag + '\n```', 'pivot-ppt', withTag), true);
    const streamingSource = require('node:fs').readFileSync(require.resolve('../client/chat/engine-streaming.js'), 'utf8');
    assert.match(streamingSource, /\[data-chat-ppt\]\[data-code-pending="false"\]/);
    assert.match(streamingSource, /hasAttribute\('data-chat-ppt'\)/);
    const renderSource = require('node:fs').readFileSync(require.resolve('../client/chat/render-presentation.js'), 'utf8');
    assert.match(renderSource, /\['blocking', 'warning'\]\.includes\(item\.level\)/);
    assert.doesNotMatch(renderSource, /item\.severity/);
});

test('真实对话文稿首次仅预览、明确保存后按版本编辑、回读与导出，跨账号和过期页面被拒绝', async t => {
    let prompt = '';
    const upstream = await startFakeUpstream({ handler(req, res) {
        let raw = '';
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => {
            const body = JSON.parse(raw);
            if (!body.stream) return res.end('{}');
            prompt = body.messages.filter(item => item.role === 'system').map(item => item.content).join('\n');
            const content = '```pivot-ppt\n' + source + '\n```';
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.end('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\ndata: [DONE]\n\n');
        });
    } });
    t.after(() => upstream.close());
    const fixture = createChatFixture({ prefix: 'chat_slide', upstreamUrl: upstream.url });
    const server = await startChatRouteServer({ fixture });
    t.after(() => server.close());
    t.after(() => fixture.cleanup());
    const { sessionId, user, modelId } = fixture;
    const result = await postChat(server.port, { sessionId, modelId,
        content: '请根据附件制作季度项目 PPT\n---\n【参考文档:工作安排.txt】\n请保留阶段复盘和分工。', ragEnabled: false });
    assert.match(prompt, /pivot-ppt/);
    assert.match(result.streamedContent, /pivot-ppt/);
    const messageId = Number(readSessionMessages(fixture).at(-1).id);
    const body = { sessionId, messageId, source, create: true };
    const other = { ...user, id: user.id + 99999 };
    await assert.rejects(resolveChatPresentation(other, body), { status: 404 });
    await assert.rejects(resolveChatPresentation(user, { ...body, source: source + '其他内容' }), { status: 404 });
    await assert.rejects(resolveChatPresentation(user, { ...body, create: 'true' }), { status: 400 });
    await assert.rejects(resolveChatPresentation(user, { ...body, sessionId: '其他会话' }), { status: 404 });
    const prepared = await resolveChatPresentation(user, { ...body, create: false });
    assert.equal(prepared.presentation, null);
    assert.equal(prepared.pages.length, slides.length);
    assert.match(prepared.pages[1], /阶段复盘/);
    const smartPreview = await resolveChatPresentation(user, { ...body, create: false, templateId: 'consulting-slate' });
    assert.equal(smartPreview.templateId, 'consulting-slate');
    assert.equal(smartPreview.pages.length, slides.length);
    assert.equal(smartPreview.previewSlides.length, smartPreview.pages.length);
    assert.match(smartPreview.previewSlides[1].title, /阶段复盘/);
    assert.match(smartPreview.pages[1], /整理需求/);
    await assert.rejects(resolveChatPresentation(user, { ...body, templateVersion: -1 }), { status: 409 });
    const { presentation: draft, created, templateId: savedTplId, templateName: savedTplName } = await resolveChatPresentation(user, body);
    assert.equal(created, true);
    assert.equal(savedTplId, 'executive-clean');
    assert.equal(typeof savedTplName, 'string');
    assert.equal(draft.content.slides.length, 3);
    assert.equal(draft.content.slides[1].speakerNotes, '说明当前安排');
    const duplicate = await resolveChatPresentation(user, body);
    assert.equal(duplicate.presentation.id, draft.id);
    assert.equal(duplicate.templateId, 'executive-clean');
    assert.equal(typeof duplicate.templateName, 'string');
    const preview = (actor, file) => previewPage(actor, file.id, '1', String(file.version), file.contentDigest);
    assert.equal((await preview(user, draft)).subarray(1, 4).toString(), 'PNG');
    await assert.rejects(preview(other, draft), { status: 404 });
    await assert.rejects(previewPage(user, draft.id, '-1', '1', draft.contentDigest), { status: 400 });
    await assert.rejects(previewPage(user, draft.id, '3', '1', draft.contentDigest), { status: 404 });
    const edited = globalThis.structuredClone(draft.content);
    edited.slides[1].elements.find(item => item.type === 'text' && !item.locked).content.text = '修订后的进展';
    const update = { content: edited, baseVersion: draft.version, baseDigest: draft.contentDigest };
    const saved = await service.savePresentationContent(user, draft.id, update, { requireBaseDigest: true });
    assert.deepEqual(saved.content.slides[0], draft.content.slides[0]);
    await assert.rejects(preview(user, draft), { status: 409 });
    await assert.rejects(service.savePresentationContent(user, draft.id, update, { requireBaseDigest: true }), { status: 409 });
    assert.equal((await resolveChatPresentation(user, { ...body, create: false })).presentation.contentDigest, saved.contentDigest);
    for (const format of ['pptx', 'pdf', 'html']) {
        const output = await service.createPresentationExport(user, draft.id, format, { baseVersion: saved.version, baseDigest: saved.contentDigest });
        assert.equal(output.rendition.format, format);
        assert.ok(Number(output.rendition.byte_size) > 100);
    }
});

test('浏览器对话卡片调用真实工作台，改写一页后重新打开并下载对应文件', { timeout: 60000 }, async t => {
    const fixture = createChatFixture({ prefix: 'ppt_browser' });
    t.after(() => fixture.cleanup());
    const { user, sessionId, userId, modelId } = fixture;
    const content = '```pivot-ppt\n' + source + '\n```';
    await saveUserMessage({ sessionId, userId, modelId, content: '制作项目 PPT' });
    await saveAssistantMessage({ sessionId, userId, modelId, content });
    const messageId = Number(readSessionMessages(fixture).at(-1).id);
    const app = express();
    const passthrough = (_req, _res, next) => next();
    const authMiddleware = (req, _res, next) => { req.user = user; next(); };
    const appPath = require.resolve('../server/routes/apps/presentations');
    delete require.cache[appPath];
    t.after(() => delete require.cache[appPath]);
    t.mock.method(require('../server/services/model-text-call'), 'callModelTextWithBudget', async () => ({
        content: JSON.stringify({ title: '季度项目', slides: [{ title: '改写后的工作安排', layout: 'content', points: ['核验需求', '明确计划'] }] }),
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
    }));
    app.use(express.json({ limit: '2mb' }));
    app.use('/api', require(appPath).createPresentationsRouter({ authMiddleware, uploadLimiter: passthrough, upload: { single: () => passthrough } }));
    app.use('/api', createAgentDeliveryRouter({ authMiddleware }));
    app.use('/common', express.static('client/common'));
    app.use('/chat', express.static('client/chat'));
    app.get('/', (_req, res) => res.send(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
        <link rel="stylesheet" href="/common/styles/theme.css"><link rel="stylesheet" href="/chat/chat.shell.css"></head><body>
        <main id="message-container" class="chat-container"><div class="message assistant"><div class="message-content" data-message-id="${messageId}"><div class="text-body" id="reply"></div></div></div></main>
        <textarea id="user-input"></textarea>
        <select id="model-selector"><option value="${modelId}">对话模型</option></select>${inputPromptMarkup}
        <div class="modal-overlay hidden" id="confirm-container"><h2 id="confirm-title"></h2><p id="confirm-message"></p>
        <button id="confirm-ok-btn">确认</button><button id="modal-confirm-cancel">取消</button></div>
        ${['common/vendor/marked.min','common/vendor/purify.min','chat/pivot-core','chat/safe-html','common/code-formats',
        'common/chat-presentation','common/sandbox-office','common/sandbox-presentation','chat/chat-preview-drawer','chat/presentation-viewer','chat/render-presentation','chat/render-markdown-emphasis',
        'chat/render','chat/render-charts','chat/code-delivery','chat/app/dialogs','chat/engine-send-state','chat/chat-task-actions'].map(file => '<script src="/' + file + '.js"></script>').join('')}
        </body></html>`));
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1100, height: 860 } });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const open = async () => {
        await page.goto('http://127.0.0.1:' + server.address().port);
        await page.evaluate(({ sessionId, userId, content }) => {
            window.API_BASE = '/api';
            window.apiFetch = (url, options) => fetch(url, options);
            window.Pivot.exposeModule('chat.generations', { busy: () => false });
            window.Pivot.exposeModule('chat.tasks', { refresh: async () => {} });
            window.Pivot.legacy.pendingAttachments = [];
            Object.assign(window.Pivot.legacy, { currentUser: { id: userId }, currentSessionId: sessionId });
            const root = document.getElementById('reply');
            window.Pivot.html.setHtml(root, window.Pivot.legacy.renderMarkdown(content));
            window.Pivot.legacy.renderPivotCharts(root);
        }, { sessionId, userId, content });
    };
    const button = name => page.getByRole('button', { name, exact: true });
    try {
        await open();
        assert.equal(await page.locator('.chat-ppt').count(), 0);
        assert.equal(await page.locator('.chat-ppt-block.chat-preview-file-card').count(), 1);
        assert.match(await page.locator('[data-chat-ppt-open]').innerText(), /季度项目\.pptx/);
        await page.locator('[data-chat-ppt-open]').click();
        await page.locator('.chat-ppt-drawer.chat-result-preview').waitFor({ state: 'visible' });
        await page.getByText(/已按工作台模板预览/).waitFor();
        await page.locator('.chat-ppt-stage canvas').waitFor();
        const templateAlign = await page.evaluate(() => {
            const label = document.querySelector('.chat-ppt-template-label');
            const select = document.querySelector('.chat-ppt-template-select');
            const labelRect = label.getBoundingClientRect();
            const selectRect = select.getBoundingClientRect();
            const selectStyle = window.getComputedStyle(select);
            return {
                centerDiff: Math.abs((labelRect.top + labelRect.height / 2) - (selectRect.top + selectRect.height / 2)),
                marginBottom: parseFloat(selectStyle.marginBottom)
            };
        });
        assert.equal(templateAlign.marginBottom, 0);
        assert.ok(templateAlign.centerDiff <= 1, `模板标签与下拉框未水平居中对齐: ${templateAlign.centerDiff}px`);
        await page.locator('.chat-ppt-template-select').selectOption('consulting-slate');
        await page.locator('.chat-ppt-notice', { hasText: '已按工作台模板预览（石板智库）' }).waitFor();
        assert.equal(await page.locator('.chat-ppt-notice.is-error').count(), 0);
        await page.locator('.chat-ppt-template-select').selectOption('executive-clean');
        await page.locator('.chat-ppt-notice', { hasText: '已按工作台模板预览（曜石决策）' }).waitFor();
        await button('保存到文稿库').click();
        await button('刷新文稿').waitFor();
        await button('下一页').click();
        await button('编辑本页').click();
        await page.locator('.chat-ppt-editor textarea').first().fill('人工修订页');
        await button('保存本页').click();
        await page.locator('.chat-ppt-drawer').getByText('文稿库 · 版本 2', { exact: true }).waitFor();
        assert.match(await page.locator('[data-chat-ppt-open]').innerText(), /文稿库 · 版本 2/);
        await button('上一页').click();
        // 关闭抽屉后再通过对话输入发起单页改写，验证自动唤起右侧抽屉并带入改写框。
        await page.locator('.chat-result-preview-close').click();
        assert.equal(await page.locator('.chat-result-preview').count(), 0);
        const skipUnrelated = await page.evaluate(() => {
            const slides = window.Pivot.moduleApi('chat.presentations');
            const snapshot = { sessionId: window.Pivot.legacy.currentSessionId, content: '把第2页改为工作安排', attachments: [] };
            const skipped = [
                slides.pageRevision({ ...snapshot, content: '怎么修改第2页？' }),
                slides.pageRevision({ ...snapshot, content: '修改第2页和第3页' }),
                slides.pageRevision({ ...snapshot, attachments: [{ id: 1 }] }),
                slides.pageRevision({ ...snapshot, routeOverrides: { collections: [1] } })
            ];
            window.Pivot.exposeModule('chat.messageVirtualizer', { isActive: () => true, hasNewer: () => true });
            skipped.push(slides.pageRevision(snapshot));
            window.Pivot.exposeModule('chat.messageVirtualizer', { isActive: () => false });
            return skipped.every(value => value === null);
        });
        assert.equal(skipUnrelated, true);
        await page.locator('#user-input').fill('把第2页改为工作安排');
        const sending = page.evaluate(() => {
            window.isChatToolEnabled = () => false;
            return window.Pivot.moduleApi('chat.sendState').run({}, () => { throw new Error('不应提交第二次聊天请求'); });
        });
        const input = page.locator('#input-prompt-container textarea');
        await input.waitFor();
        assert.equal(await page.locator('.chat-ppt-drawer.chat-result-preview').isVisible(), true);
        assert.equal(await input.inputValue(), '把第2页改为工作安排');
        await page.locator('#modal-input-prompt-ok').click();
        assert.equal(await sending, true);
        assert.equal(await page.locator('#user-input').inputValue(), '');
        await button('保存本页').click();
        await page.locator('.chat-ppt-drawer').getByText('文稿库 · 版本 3', { exact: true }).waitFor();
        await open();
        assert.equal(await page.locator('.chat-ppt').count(), 0);
        await page.locator('[data-chat-ppt-open]').click();
        await page.locator('.chat-ppt-drawer.chat-result-preview').waitFor({ state: 'visible' });
        await page.locator('.chat-ppt-drawer').getByText('文稿库 · 版本 3', { exact: true }).waitFor();
        await button('下一页').click();
        await page.locator('.chat-ppt-stage canvas[aria-label*="改写后的工作安排"]').waitFor();
        await button('下载 PPTX').click();
        const exportResult = page.waitForResponse(response => response.url().endsWith('/export'));
        const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#confirm-ok-btn').click()]);
        const bytes = await require('node:fs/promises').readFile(await download.path());
        const deck = await require('jszip').loadAsync(bytes);
        assert.match(await deck.file('ppt/slides/slide2.xml').async('string'), /改写后的工作安排/);
        assert.match(await deck.file('ppt/slides/slide1.xml').async('string'), /季度项目/);
        const { rendition } = await (await exportResult).json();
        await page.evaluate(async id => {
            const trigger = document.createElement('button');
            trigger.dataset.taskArtifact = 'test-artifact';
            trigger.dataset.taskRendition = String(id);
            document.body.appendChild(trigger);
            const artifact = { id: 'test-artifact', title: '任务结果', rendition: { id, ready: true, format: 'pptx' } };
            await window.Pivot.moduleApi('chat.taskActions').perform({ state: { artifacts: [artifact] }, runId: 'run' }, 'preview', trigger);
        }, rendition.id);
        await page.locator('.chat-result-preview .chat-ppt-stage canvas').waitFor();
        assert.equal(await page.locator('.chat-result-preview .chat-ppt-page').textContent(), '1 / 3');
        assert.deepEqual(errors, []);
    } catch (error) {
        throw new Error([error.message, ...errors, await page.locator('.chat-ppt-notice').first().textContent({ timeout: 500 }).catch(() => '')].join(' '));
    }
});
