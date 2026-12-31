'use strict';
/* global window, document */
const { test, assert } = require('./security-helpers');
const { createChatFixture, startChatRouteServer, startFakeUpstream, postChat, readSessionMessages } = require('./security-chat/chat-route-harness');
const { chatOfficeIntent } = require('../server/services/chat-office-intent');
const { parse } = require('../client/common/chat-office');
const { createAgentDeliveryRouter } = require('../server/routes/agent-delivery');
const { validateDocumentIr } = require('../server/services/document-ir');
const { chromium } = require('playwright');
const express = require('express');
const fs = require('node:fs/promises');

const word = { title: '工作安排', blocks: [
    { type: 'heading', text: '阶段目标' }, { type: 'paragraph', text: '核对 <img src=x> & 文本' },
    { type: 'list', items: ['整理资料', '编制清单'], ordered: true },
    { type: 'table', header: ['事项', '负责人'], rows: [['评审', '项目组']] }
] };
const excel = { title: '项目台账', sheets: [
    { name: '进度', rows: [['编号', '数量', '完成', '备注'], ['003', 42, false, '=1+1']] },
    { name: '验收', rows: [['项目', '状态'], ['项目名称'.repeat(50), '待核对']] }
] };
const pdfDoc = { title: '项目汇报', blocks: [
    { type: 'heading', level: 1, text: '一、背景目标' },
    { type: 'paragraph', text: '汇报内容与核对要点。\t含制表符说明。' },
    { type: 'page_break' },
    { type: 'heading', level: 2, text: '（一）任务清单' },
    { type: 'list', ordered: true, items: ['完成核心联调', '开展验收评审'] }
] };

test('对话办公文稿限定单一创作目标，排除教学、输入资料、工具和多格式任务', () => {
    assert.equal(chatOfficeIntent('请制作一份 Word 文档'), 'docx');
    assert.equal(chatOfficeIntent('请把附件做成 Excel 工作簿'), 'xlsx');
    assert.equal(chatOfficeIntent('把 Excel 文件的内容整理成 Word 报告'), 'docx');
    assert.equal(chatOfficeIntent('请制作一份 PDF 文档'), 'pdf');
    assert.equal(chatOfficeIntent('生成一份项目汇报 PDF 文件'), 'pdf');
    assert.equal(chatOfficeIntent('把 Word 文件的内容整理成 PDF 报告'), 'pdf');
    assert.equal(require('../server/services/chat-mcp-context').detectExplicitMcpCapabilityIntent('生成一个 Excel 文件'), false);
    assert.equal(require('../server/services/chat-mcp-context').detectExplicitMcpCapabilityIntent('生成一个 PDF 文件'), false);
    for (const prompt of ['教我生成 Excel 表格', 'Word 文档怎么制作', '不要制作 Word', '生成 Excel 和 PDF',
        '请制作 Excel 宏命令', '生成 Word 文档的摘要', '下载现有 Word 文件', '写代码生成 Excel', '制作一个网页导出 Excel',
        '读取数据库后生成 Excel', '> 制作 Word', '总结\n---\n【参考文档: 文件】\n生成 Excel', '```txt\n生成 Word\n```',
        '合并附件 PDF', '拆分这份 PDF', '把扫描件做成可搜索 PDF', '生成 Word 和 PDF', '生成 PPT 和 PDF', 'PDF 怎么制作', '生成 PDF 的摘要']) {
        assert.equal(chatOfficeIntent(prompt), '', prompt);
    }
});

test('文稿校验拒绝未知字段、空内容、公式对象、重名表和越界行列，历史表格仍为文本', () => {
    assert.equal(parse(JSON.stringify(word), 'docx').blocks[0].level, 1);
    assert.deepEqual(parse(JSON.stringify(excel), 'xlsx'), excel);
    assert.equal(parse(JSON.stringify(pdfDoc), 'pdf').blocks.some(block => block.type === 'page_break'), true);
    const sheet = excel.sheets[0];
    for (const sheets of [[], [sheet, sheet], [{ ...sheet, name: '表/一' }], [{ ...sheet, name: 'History' }],
        [{ ...sheet, rows: [] }], [{ ...sheet, rows: [['表头'], [1, 2]] }], [{ ...sheet, rows: [['值'], [{ formula: '1+1' }]] }],
        [{ ...sheet, rows: [Array(51).fill('列')] }], [{ ...sheet, rows: Array(1002).fill(['列']) }],
        [{ ...sheet, rows: Array(501).fill(Array(40).fill(0)) }]]) {
        assert.throws(() => parse(JSON.stringify({ ...excel, sheets }), 'xlsx'));
    }
    for (const blocks of [[], [{ type: 'page_break' }], [{ type: 'heading', level: 5, text: '标题' }],
        [{ type: 'paragraph', text: '正文', url: '未授权' }], [{ type: 'paragraph', text: '\u0000' }]]) {
        assert.throws(() => parse(JSON.stringify({ ...word, blocks }), 'docx'));
    }
    assert.throws(() => parse(' '.repeat(160001), 'xlsx'));
    const legacy = { type: 'table', header: ['值'], rows: [[42]] };
    const validate = blocks => validateDocumentIr({ doc_type: 'table', meta: { title: '旧表' }, blocks });
    assert.equal(validate([legacy]).ir.blocks[0].rows[0][0], '42');
    assert.equal(validate([{ ...legacy, sheet_name: '表格', rows: [[{ f: '1+1' }]] }]).valid, false);
    assert.equal(validate([{ ...legacy, sheet_name: 'ABC' }, { ...legacy, sheet_name: 'abc' }]).valid, false);
});

test('对话中直览 Word 和 Excel，确认后下载原生文件，任务可读回工作表，拒绝替换原文和跨账号导出', { timeout: 60000 }, async t => {
    const prompts = [];
    const upstream = await startFakeUpstream({ handler(req, res) {
        let raw = '';
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => {
            const body = JSON.parse(raw);
            if (!body.stream) return res.end('{}');
            const prompt = body.messages.filter(item => item.role === 'system').map(item => item.content).join('\n');
            prompts.push(prompt);
            const data = prompt.includes('pivot-excel') ? excel : prompt.includes('pivot-pdf') ? pdfDoc : word;
            const lang = data === excel ? 'excel' : data === pdfDoc ? 'pdf' : 'word';
            const content = '```pivot-' + lang + '\n' + JSON.stringify(data) + '\n```';
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.end('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\ndata: [DONE]\n\n');
        });
    } });
    t.after(() => upstream.close());
    const fixture = createChatFixture({ prefix: 'chat_office', upstreamUrl: upstream.url });
    const { user, modelId, sessionId } = fixture;
    t.after(() => fixture.cleanup());
    const server = await startChatRouteServer({ fixture });
    t.after(() => server.close());
    for (const [content, language] of [['制作一份项目工作安排 Word 文档', 'pivot-word'], ['制作一份项目台账 Excel 工作簿', 'pivot-excel'], ['制作一份项目汇报 PDF 文档', 'pivot-pdf']]) {
        const reply = await postChat(server.port, { sessionId, modelId, content, ragEnabled: false });
        assert.ok(prompts.at(-1)?.includes(language), language + ' 未生成对应提示');
        assert.ok(reply.streamedContent.includes(language));
    }
    const replies = readSessionMessages(fixture).filter(m => m.role === 'assistant');
    assert.equal(replies.length, 3);
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use('/api', createAgentDeliveryRouter({ authMiddleware(req, res, next) {
        if (req.headers['x-test-user'] === 'anonymous') return res.sendStatus(401);
        req.user = req.headers['x-test-user'] === 'other' ? { ...user, id: user.id + 99999 } : user;
        next();
    } }));
    app.use('/common', express.static('client/common'));
    app.use('/chat', express.static('client/chat'));
    require('../server/routes/document-preview-assets').registerDocumentPreviewAssets(app);
    const scripts = ['common/vendor/marked.min', 'common/vendor/purify.min', 'chat/pivot-core', 'chat/safe-html', 'common/code-formats',
        'common/sandbox-office', 'common/sandbox-documents', 'common/chat-office', 'common/official-writing-format', 'chat/chat-preview-drawer', 'chat/presentation-viewer', 'chat/office-viewer', 'chat/render-office',
        'chat/render-markdown-emphasis', 'chat/render', 'chat/render-charts', 'chat/render-messages', 'chat/engine-streaming', 'chat/code-delivery', 'chat/chat-task-actions'];
    app.get('/', (_req, res) => res.send(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
        <link rel="stylesheet" href="/common/styles/theme.css"><link rel="stylesheet" href="/chat/chat.shell.css">
        <link rel="stylesheet" href="/chat/styles/artifact-viewer.css"></head><body><main id="message-container" class="chat-container"></main>
        ${scripts.map(file => '<script src="/' + file + '.js"></script>').join('')}</body></html>`));
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    const service = app.listen(0, '127.0.0.1');
    await new Promise(resolve => service.once('listening', resolve));
    t.after(() => { service.closeAllConnections(); service.close(); });
    const url = 'http://127.0.0.1:' + service.address().port;
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1080, height: 840 } });
    page.setDefaultTimeout(6000);
    const errors = [], requests = [];
    page.on('pageerror', error => errors.push(error.message));
    const endpoint = url + '/api/agents/chat-office-renditions';
    page.on('request', request => { if (request.url() === endpoint) requests.push(request.postDataJSON()); });
    await page.goto(url);
    await page.evaluate(({ sessionId, user, replies }) => {
        window.API_BASE = '/api';
        window.apiFetch = (url, options) => fetch(url, options);
        window.showToast = message => { document.body.dataset.error = message; };
        const { legacy, html } = window.Pivot;
        Object.assign(legacy, { currentSessionId: sessionId, currentUser: user, showConfirm: async () => false });
        window.Pivot.exposeModule('chat.tasks', { refresh: async () => {} });
        for (const reply of replies) {
            const message = document.createElement('div');
            message.className = 'message assistant';
            message.dataset.messageId = reply.id;
            const body = document.createElement('div');
            body.className = 'message-content text-body';
            message.append(body);
            document.getElementById('message-container').append(message);
            if (reply === replies[1]) {
                const stats = document.createElement('div');
                const stream = text => window.renderStreamingAssistantContent(body, stats, text, 1, Date.now());
                stream(reply.content.slice(0, -3));
                if (body.querySelector('.chat-office') || !body.querySelector('[data-code-pending="true"]')) throw new Error('未闭合的工作簿应等待完整数据。');
                stream(reply.content);
                if (body.querySelector('.chat-office') || !body.querySelector('[data-chat-office-open]:not([disabled])')) throw new Error('完整的工作簿应渲染为可点击的文件卡片。');
            } else html.setHtml(body, legacy.renderMarkdown(reply.content));
            legacy.renderPivotCharts(body);
            legacy.renderPivotCharts(body);
        }
    }, { sessionId, user, replies });
    const button = name => page.getByRole('button', { name, exact: true });
    assert.equal(await page.locator('.chat-office').count(), 0, errors.join(' '));
    assert.equal(await page.locator('.chat-office-block.chat-preview-file-card').count(), 3, errors.join(' '));
    const officeCards = page.locator('[data-chat-office-open]');
    assert.match(await officeCards.nth(0).innerText(), /工作安排\.docx/);
    assert.match(await officeCards.nth(1).innerText(), /项目台账\.xlsx/);
    assert.match(await officeCards.nth(2).innerText(), /项目汇报\.pdf/);

    // 1. 宽屏下在右侧抽屉打开 Word 文档，核验 A4 公文版式与隔离样式
    await page.setViewportSize({ width: 1680, height: 900 });
    await officeCards.nth(0).click();
    const drawer = page.locator('.chat-office-drawer.chat-result-preview');
    await drawer.waitFor({ state: 'visible' });
    assert.equal(await page.locator('.chat-office-block').nth(0).evaluate(el => el.classList.contains('is-preview-active')), true);
    const wordMetrics = await page.evaluate(() => {
        const paper = document.querySelector('.chat-office-drawer .chat-office-paper.is-official');
        const title = paper.querySelector('.chat-office-title');
        const h1 = paper.querySelector('.chat-office-h1');
        const paragraph = paper.querySelector('.chat-office-paragraph');
        const th = paper.querySelector('.chat-office-doc-table th');
        const td = paper.querySelector('.chat-office-doc-table td');
        const style = el => {
            const s = window.getComputedStyle(el);
            return { fontFamily: s.fontFamily, fontSize: s.fontSize, lineHeight: s.lineHeight, fontWeight: s.fontWeight, textAlign: s.textAlign, textIndent: s.textIndent };
        };
        const ps = window.getComputedStyle(paper);
        return {
            paper: { width: ps.width, paddingTop: ps.paddingTop, paddingRight: ps.paddingRight, paddingBottom: ps.paddingBottom, paddingLeft: ps.paddingLeft },
            title: style(title), h1: style(h1), paragraph: style(paragraph), th: style(th), td: style(td)
        };
    });
    assert.match(wordMetrics.title.fontFamily, /方正小标宋_GBK/);
    assert.equal(wordMetrics.title.textAlign, 'center');
    assert.equal(wordMetrics.title.fontWeight, '400');
    assert.ok(Math.abs(parseFloat(wordMetrics.title.fontSize) - 22 * 96 / 72) < 0.5, wordMetrics.title.fontSize);
    assert.match(wordMetrics.h1.fontFamily, /方正黑体_GBK/);
    assert.equal(wordMetrics.h1.fontWeight, '400');
    assert.match(wordMetrics.paragraph.fontFamily, /方正仿宋_GBK/);
    assert.ok(Math.abs(parseFloat(wordMetrics.paragraph.fontSize) - 16 * 96 / 72) < 0.5, wordMetrics.paragraph.fontSize);
    assert.ok(Math.abs(parseFloat(wordMetrics.paragraph.lineHeight) - 28 * 96 / 72) < 0.5, wordMetrics.paragraph.lineHeight);
    assert.ok(parseFloat(wordMetrics.paragraph.textIndent) > 35, wordMetrics.paragraph.textIndent);
    assert.match(wordMetrics.th.fontFamily, /方正黑体_GBK/);
    assert.equal(wordMetrics.th.textAlign, 'center');
    assert.match(wordMetrics.td.fontFamily, /方正仿宋_GBK/);
    assert.equal(wordMetrics.td.textAlign, 'left');
    const isolation = await page.evaluate(() => {
        const paper = document.querySelector('.chat-office-drawer .chat-office-paper.is-official');
        const wrap = paper.querySelector('.chat-office-table');
        const list = paper.querySelector('.chat-office-list');
        const marker = window.getComputedStyle(list.querySelector('li'), '::marker');
        return {
            tableRadius: window.getComputedStyle(wrap).borderRadius,
            tableBorder: window.getComputedStyle(wrap).borderTopWidth,
            listPaddingLeft: window.getComputedStyle(list).paddingLeft,
            markerWeight: marker.fontWeight
        };
    });
    assert.equal(isolation.tableRadius, '0px');
    assert.equal(isolation.tableBorder, '0px');
    assert.equal(isolation.listPaddingLeft, '0px');
    assert.equal(isolation.markerWeight, '400');
    assert.ok(Math.abs(parseFloat(wordMetrics.paper.width) - 210 * 96 / 25.4) < 1, wordMetrics.paper.width);
    assert.ok(Math.abs(parseFloat(wordMetrics.paper.paddingTop) - 37 * 96 / 25.4) < 1, wordMetrics.paper.paddingTop);
    assert.ok(Math.abs(parseFloat(wordMetrics.paper.paddingLeft) - 27 * 96 / 25.4) < 1, wordMetrics.paper.paddingLeft);
    assert.ok(Math.abs(parseFloat(wordMetrics.paper.paddingBottom) - 35 * 96 / 25.4) < 1, wordMetrics.paper.paddingBottom);
    assert.equal(await drawer.locator('.chat-office-paper img').count(), 0);
    assert.match(await drawer.locator('.chat-office-paper').first().innerText(), /核对 <img src=x> & 文本/);
    assert.equal(await drawer.locator('.chat-office-paper').first().locator('ol li').count(), 2);
    await button('下载 DOCX').click();
    await page.getByText('已取消导出。').waitFor();
    assert.equal(requests.length, 0);

    // 2. 切换到 PDF 文档卡片，核验双页公文版式、二级标题与页脚
    await officeCards.nth(2).click();
    assert.equal(await page.locator('.chat-office-block').nth(0).evaluate(el => el.classList.contains('is-preview-active')), false);
    assert.equal(await page.locator('.chat-office-block').nth(2).evaluate(el => el.classList.contains('is-preview-active')), true);
    assert.equal(await drawer.locator('.chat-office-paper.is-pdf').count(), 2);
    await drawer.getByText('— 2 —', { exact: true }).waitFor();
    const pdfMetrics = await page.evaluate(() => {
        const footer = document.querySelector('.chat-office-drawer .chat-office-pdf-page-num');
        const h2 = document.querySelector('.chat-office-drawer .chat-office-h2');
        const style = el => {
            const s = window.getComputedStyle(el);
            return { fontFamily: s.fontFamily, fontSize: s.fontSize, fontWeight: s.fontWeight };
        };
        return { footer: style(footer), h2: style(h2) };
    });
    assert.match(pdfMetrics.h2.fontFamily, /方正楷体_GBK/);
    assert.equal(pdfMetrics.h2.fontWeight, '400');
    assert.match(pdfMetrics.footer.fontFamily, /宋体|SimSun/);
    assert.ok(Math.abs(parseFloat(pdfMetrics.footer.fontSize) - 14 * 96 / 72) < 0.5, pdfMetrics.footer.fontSize);

    // 3. 切换到 Excel 工作簿卡片，验证流式收尾重绘不重置抽屉标签页、源码切换、全屏与桌面/移动端无溢出
    await officeCards.nth(1).click();
    await drawer.getByRole('tab', { name: '进度' }).press('ArrowRight');
    await page.evaluate(content => {
        const body = document.querySelectorAll('.message-content')[1];
        window.Pivot.moduleApi('chat.streaming').applyAssistantMessageHtml(body, window.Pivot.legacy.renderMarkdown(content), { preserveThought: false });
    }, replies[1].content);
    await drawer.getByText('待核对', { exact: true }).waitFor();
    await button('查看源码').click();
    assert.equal(await drawer.locator('.chat-office-source:visible').textContent(), JSON.stringify(excel));
    await button('返回预览').click();
    await button('全屏').click();
    await button('退出全屏').click();
    for (const width of [1080, 360]) {
        await page.setViewportSize({ width, height: 800 });
        assert.ok(await drawer.locator('.chat-office-short-sheet').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        if (process.env.PIVOT_OFFICE_PREVIEW_SCREENSHOT) await page.screenshot({ path: process.env.PIVOT_OFFICE_PREVIEW_SCREENSHOT + width + '.png', fullPage: true });
        assert.ok(await drawer.locator('.chat-office').evaluate(card =>
            card.getBoundingClientRect().right <= window.innerWidth + 1 && card.scrollWidth <= card.clientWidth + 1
            && Array.from(card.querySelectorAll('.chat-ppt-actions button')).every(b => b.getBoundingClientRect().right <= card.getBoundingClientRect().right + 1)));
    }
    await page.setViewportSize({ width: 1080, height: 840 });
    await page.evaluate(() => { window.Pivot.legacy.showConfirm = async () => true; });
    const { officialFontsOrSkip } = require('./helpers/official-writing-rendering');
    const hasOfficialFonts = Boolean(await officialFontsOrSkip({ skip: reason => t.diagnostic(reason) }));
    let xlsx;
    const cardIndexByFormat = { docx: 0, xlsx: 1, pdf: 2 };
    for (const format of ['docx', 'xlsx', 'pdf']) {
        if (!hasOfficialFonts && format !== 'xlsx') { t.diagnostic(`缺少公文字体，跳过 ${format.toUpperCase()} 渲染下载断言`); continue; }
        await officeCards.nth(cardIndexByFormat[format]).click();
        const response = format === 'pdf' ? null : page.waitForResponse(r => r.url() === endpoint);
        if (format === 'pdf') {
            const pdfRes = page.waitForResponse(r => r.url() === endpoint);
            await button('预览成品 PDF').click();
            const createdPdf = await pdfRes;
            assert.equal(createdPdf.status(), 201);
            await drawer.locator('.chat-office-pdf-canvas-wrap canvas').waitFor({ timeout: 15000 }).catch(async err => {
                const notice = await drawer.locator('.chat-office .chat-ppt-notice').last().textContent().catch(() => '');
                throw new Error(err.message + ' ｜ 提示=' + notice + ' ｜ 错误=' + errors.join('; '));
            });
            await drawer.getByText(/已加载真实 PDF 分页成品（共 2 页）/).waitFor();
            await button('返回版式预览').click();
            await drawer.locator('.chat-office-paper.is-pdf').first().waitFor();
        }
        const download = page.waitForEvent('download');
        await button('下载 ' + format.toUpperCase()).click();
        const file = await download;
        const bytes = await fs.readFile(await file.path());
        if (format === 'pdf') {
            assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
            const { PDFDocument, PDFName } = require('pdf-lib');
            const { PDFParse } = require('pdf-parse');
            const loaded = await PDFDocument.load(bytes);
            const fontNames = new Set();
            for (const pdfPage of loaded.getPages()) {
                const fonts = pdfPage.node.Resources().lookup(PDFName.of('Font'));
                if (fonts) for (const [, ref] of fonts.entries()) fontNames.add(String(loaded.context.lookup(ref).get(PDFName.of('BaseFont'))));
            }
            for (const expected of ['FZXBSK--GBK1-0', 'FZFSK--GBK1-0', 'FZHTK--GBK1-0', 'FZKTK--GBK1-0', 'SimSun']) {
                assert.ok([...fontNames].some(item => item.includes(expected)), expected + ' 未嵌入 PDF：' + [...fontNames].join(','));
            }
            const parser = new PDFParse({ data: bytes });
            try {
                const extracted = await parser.getText();
                assert.ok(extracted.text.includes('— 1 —') && extracted.text.includes('— 2 —'), extracted.text);
                assert.ok(!extracted.text.includes('内部'), '不应误加内部密级页眉');
            } finally { await parser.destroy(); }
            continue;
        }
        const result = await response;
        const payload = await result.json();
        assert.equal(result.status(), 201, JSON.stringify(payload));
        if (format === 'docx') {
            const zip = await require('jszip').loadAsync(bytes);
            const xml = await zip.file('word/document.xml').async('string');
            assert.match(xml, /工作安排/);
            assert.match(xml, /核对 &lt;img src=x&gt; &amp; 文本/);
            assert.match(xml, /<w:tbl>/);
            assert.ok(!zip.file('word/header1.xml'), '公开文档不应误加内部页眉');
            assert.match(xml, /w:top="2097"[\s\S]*w:right="1530"[\s\S]*w:bottom="1984"[\s\S]*w:left="1530"/);
            assert.match(xml, /w:linePitch="560"/);
            assert.match(xml, /w:eastAsia="方正小标宋_GBK"/);
            assert.match(xml, /w:eastAsia="方正黑体_GBK"/);
            assert.match(xml, /w:eastAsia="方正仿宋_GBK"/);
            assert.match(xml, /w:ascii="Times New Roman"/);
            assert.match(xml, /w:val="44"/);
            assert.match(xml, /w:val="32"/);
            const footerXml = await zip.file('word/footer1.xml').async('string');
            assert.match(footerXml, /w:eastAsia="宋体"/);
            assert.match(footerXml, /w:val="28"/);
            assert.match(footerXml, /PAGE/);
        } else {
            xlsx = payload.rendition;
            const book = require('@e965/xlsx').read(bytes);
            assert.deepEqual(book.SheetNames, ['进度', '验收']);
            const sheet = book.Sheets['进度'];
            assert.deepEqual([sheet.A2.v, sheet.B2.v, sheet.C2.v, sheet.D2.v, sheet.D2.f], ['003', 42, false, '=1+1', undefined]);
        }
    }
    await page.evaluate(async rendition => {
        const trigger = document.createElement('button');
        trigger.dataset.taskArtifact = 'item';
        trigger.dataset.taskRendition = rendition.id;
        document.body.append(trigger);
        const artifact = { id: 'item', title: '台账', rendition: { ...rendition, ready: true } };
        await window.Pivot.moduleApi('chat.taskActions').perform({ runId: 'task', state: { artifacts: [artifact] } }, 'preview', trigger);
    }, xlsx);
    const panel = page.locator('.chat-result-preview');
    assert.equal(await panel.getByRole('tab').count(), 2, await panel.innerText());
    assert.equal(await panel.getByText('003', { exact: true }).count(), 1);
    await panel.getByRole('tab', { name: '验收' }).click();
    await panel.getByText('待核对', { exact: true }).waitFor();
    await page.evaluate(() => document.dispatchEvent(new window.CustomEvent('pivot:chat-session-changing')));
    assert.equal(await page.locator('.chat-result-preview, .chat-office').count(), 0);
    assert.deepEqual(errors, []);
    const excelRequest = requests.find(item => item.language === 'pivot-excel');
    assert.ok(excelRequest, '应记录 Excel 导出请求');
    const post = (changes, actor = 'owner') => fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-user': actor },
        body: JSON.stringify({ ...excelRequest, ...changes })
    });
    assert.equal((await post({}, 'other')).status, 404);
    assert.equal((await post({}, 'anonymous')).status, 401);
    assert.equal((await post({ messageId: '1' })).status, 400);
    assert.equal((await post({ sessionId: '别的会话' })).status, 404);
    assert.equal((await post({ source: JSON.stringify(word) })).status, 404);
    assert.equal((await post({ source: 'x'.repeat(160001) })).status, 400);
    assert.equal((await post({ format: 'pdf' })).status, 400);
    const repeated = await post({});
    assert.equal(repeated.status, 200);
    assert.deepEqual((await repeated.json()).rendition, xlsx);
    const history = require('../server/services/chat-knowledge-history');
    t.mock.method(history, 'presentKnowledgeMessages', async rows => rows.map(row => ({ ...row, knowledge_evidence: { sources: [] } })));
    assert.equal((await post({})).status, 403);
});
