'use strict';
/* global window, document */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const parse5 = require('parse5');
const { chromium } = require('playwright');
const { extractDocumentText } = require('../server/document-text');
const { decodeHtmlBuffer, extractHtmlText, extractHtmlFileText } = require('../server/html-text');
const { matchesUploadedMagic } = require('../server/services/file-magic');
const { chunkDocument } = require('../server/services/rag-chunker');
const { parseRegulationArticles } = require('../server/services/regulations/parser');

const PNG_1X1_BASE64 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK7cAAAAASUVORK5CYII=';

function readAttachmentPreviewModalMarkup() {
    const raw = fs.readFileSync(path.resolve(__dirname, '..', 'client', 'chat', 'partials', 'pre-app-modals.html'), 'utf8');
    const fragment = parse5.parseFragment(raw);
    const findById = (nodes) => {
        for (const node of nodes || []) {
            if ((node.attrs || []).some(attr => attr.name === 'id' && attr.value === 'attachment-preview-modal')) {
                return node;
            }
            const found = findById(node.childNodes);
            if (found) return found;
        }
        return null;
    };
    const modal = findById(fragment.childNodes);
    assert.ok(modal, '应能在 pre-app-modals.html 中找到附件预览弹窗节点');
    return parse5.serialize({ childNodes: [modal] });
}

test('HTML 正文提取会剥离脚本样式与隐藏节点并保留标题段落和表格', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pivot-html-extract-'));
    try {
        const htmlPath = path.join(dir, 'notice.html');
        const longStyle = 'body { color: red; }\n'.repeat(1200);
        const sampleHtml = `<!doctype html>
<html lang="zh-CN">
<head>
    <meta charset="utf-8">
    <title>关于推进数据治理的通知</title>
    <style>${longStyle}</style>
    <script>const secretToken = "SHOULD_NOT_APPEAR"; console.log(secretToken);</script>
</head>
<body>
    <noscript>请启用脚本后浏览</noscript>
    <svg><text>SVG_NOISE_TEXT</text></svg>
    <template><p>TEMPLATE_NOISE_TEXT</p></template>
    <div hidden>隐藏属性内容</div>
    <p style="display: none;">隐藏样式内容</p>
    <h1>关于推进数据治理的通知</h1>
    <p>各有关部门：现就 <span>数</span><span>据</span> &amp; &lt;安全&gt; 要求通知如下。<br>请认真落实。</p>
    <table>
        <thead><tr><th>部门</th><th>指标</th></tr></thead>
        <tbody><tr><td>  信息中心  </td><td>  98%  </td></tr></tbody>
    </table>
    <figure><img src="https://example.com/a.png" alt="系统架构图"></figure>
    <pre>  第1行缩进
  第2行缩进</pre>
</body>
</html>`;
        await fsp.writeFile(htmlPath, sampleHtml, 'utf8');

        // 即使前置 style 体积远大于 maxChars，也应先剥离头部再截取正文，不截断掉 body 内容。
        const extracted = await extractDocumentText(htmlPath, 'text/html; charset=utf-8', 'notice.html', { maxChars: 2000 });
        assert.match(extracted, /^关于推进数据治理的通知\n\n各有关部门：现就 数据 & <安全> 要求通知如下。\n请认真落实。/);
        assert.equal(extracted.match(/关于推进数据治理的通知/g)?.length, 1, '正文开头已包含标题时不应重复拼接');
        assert.match(extracted, /部门\t指标\n信息中心\t98%/);
        assert.match(extracted, /\[图片：系统架构图\]/);
        assert.match(extracted, /  第1行缩进\n  第2行缩进/);
        assert.doesNotMatch(extracted, /SHOULD_NOT_APPEAR|color:\s*red|请启用脚本|SVG_NOISE_TEXT|TEMPLATE_NOISE_TEXT|隐藏属性内容|隐藏样式内容|<h1|<table/);

        // 当正文开头未包含 <title> 时，应自动保留文档标题。
        const withSeparateTitle = extractHtmlText('<html><head><title>季度经营简报</title></head><body><p>本期营收同比增长 12%。</p></body></html>');
        assert.equal(withSeparateTitle, '季度经营简报\n\n本期营收同比增长 12%。');
    } finally {
        await fsp.rm(dir, { recursive: true, force: true });
    }
});

test('HTML 正文提取兼容 UTF-8 BOM、GBK 编码、超深嵌套、空脚本页与体积上限', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pivot-html-edge-'));
    try {
        // 1. 兼容 UTF-8 BOM 编码
        const bomBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('<p>带 BOM 的正文</p>', 'utf8')]);
        assert.equal(extractHtmlText(decodeHtmlBuffer(bomBytes)), '带 BOM 的正文');

        // 2. GBK 编码 .htm（"中文测试" 的 GBK 字节序列）
        const gbkBytes = Buffer.concat([
            Buffer.from('<html><head><meta charset="gbk"></head><body><p>', 'ascii'),
            Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]),
            Buffer.from('</p></body></html>', 'ascii')
        ]);
        const gbkPath = path.join(dir, 'legacy.htm');
        await fsp.writeFile(gbkPath, gbkBytes);
        assert.equal(await extractDocumentText(gbkPath, '', 'legacy.htm'), '中文测试');

        // 未声明 charset 的纯 GBK 片段也应自动回退解码。
        const undeclaredGbk = Buffer.concat([
            Buffer.from('<p>', 'ascii'),
            Buffer.from([0xd6, 0xd0, 0xce, 0xc4]),
            Buffer.from('</p>', 'ascii')
        ]);
        assert.equal(extractHtmlText(decodeHtmlBuffer(undeclaredGbk)), '中文');

        // 3. 超深嵌套 DOM 不触发递归栈溢出
        const depth = 3000;
        const deepHtml = `${'<div>'.repeat(depth)}深层正文内容${'</div>'.repeat(depth)}`;
        assert.equal(extractHtmlText(deepHtml), '深层正文内容');

        // 4. 纯脚本空白页提取为空串
        assert.equal(extractHtmlText('<html><head><script>window.x=1</script></head><body><script>document.write("hi")</script></body></html>'), '');

        // 5. 超出解析上限返回 413 错误码
        const bigPath = path.join(dir, 'oversize.html');
        await fsp.writeFile(bigPath, `<p>${'a'.repeat(4096)}</p>`, 'utf8');
        await assert.rejects(
            () => extractHtmlFileText(bigPath, { maxBytes: 1024 }),
            error => error.status === 413 && error.code === 'DOCUMENT_BUFFER_LIMIT_EXCEEDED'
        );
    } finally {
        await fsp.rm(dir, { recursive: true, force: true });
    }
});

test('HTML 正文提取结果可直接服务于知识库切片和法规条文解析', () => {
    const regulationHtml = `<!doctype html>
<html>
<head><title>数据安全管理暂行办法</title><style>p{margin:0}</style></head>
<body>
    <h1>数据安全管理暂行办法</h1>
    <h2>第一章 总则</h2>
    <p>第一条 为了规范数据处理活动，保障数据安全，制定本办法。</p>
    <p>第二条 在本单位内部开展数据处理活动适用本办法。</p>
    <p>第三条 数据处理应当遵循合法、正当、必要原则。</p>
</body>
</html>`;
    const extracted = extractHtmlText(regulationHtml);
    const chunks = chunkDocument(extracted, { docName: '数据安全管理暂行办法.html', chunkSize: 300, overlap: 50 });
    assert.ok(chunks.length >= 3, '应切出按条组织的知识库分块');
    assert.ok(chunks.every(chunk => !/<\/?[a-z]+/i.test(chunk.content)), '切片内容不应残留 HTML 标签');
    assert.ok(chunks.some(chunk => /第一条/.test(chunk.content) && /第一章/.test(chunk.headingPath)));

    const articles = parseRegulationArticles(extracted, { docTitle: '数据安全管理暂行办法' });
    assert.ok(articles.length >= 3, '法规解析器应识别出三条法规条文');
    assert.ok(articles.some(article => article.articleLabel === '第一条' && /保障数据安全/.test(article.content)));
});

test('聊天前端上传入口已放开 HTML 与 HTM 且保持非白名单拦截与下载隔离', () => {
    const chatShell = fs.readFileSync(path.resolve(__dirname, '..', 'client', 'chat', 'partials', 'workspaces', 'chat-shell.html'), 'utf8');
    const engineAttachments = fs.readFileSync(path.resolve(__dirname, '..', 'client', 'chat', 'engine-attachments.js'), 'utf8');
    const attachmentsRoute = fs.readFileSync(path.resolve(__dirname, '..', 'server', 'routes', 'attachments.js'), 'utf8');

    assert.match(chatShell, /id="file-input"[\s\S]*?\.html,\.htm/);
    assert.match(chatShell, /id="folder-input"[\s\S]*?\.html,\.htm/);

    const regexMatch = engineAttachments.match(/const supportedExtension = (\/[^;\n]+\/[a-z]*);/);
    assert.ok(regexMatch, '应找到前端聊天附件白名单正则');
    const supportedExtension = new RegExp(regexMatch[1].slice(1, regexMatch[1].lastIndexOf('/')), regexMatch[1].slice(regexMatch[1].lastIndexOf('/') + 1));
    assert.equal(supportedExtension.test('report.html'), true);
    assert.equal(supportedExtension.test('LEGACY.HTM'), true);
    assert.equal(supportedExtension.test('malware.exe'), false);
    assert.equal(supportedExtension.test('script.js'), false);

    assert.equal(matchesUploadedMagic(Buffer.from('<!doctype html><p>安全</p>', 'utf8'), '.html'), true);
    assert.equal(matchesUploadedMagic(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]), '.html'), false);

    assert.match(attachmentsRoute, /if\s*\(\['\.html',\s*'\.htm'\]\.includes\(targetExt\)\)[\s\S]*?Content-Disposition/);
});

test('真实浏览器附件预览默认进入安全阅读模式、阻断脚本与外联并支持源码切换', { timeout: 60000 }, async () => {
    const modalMarkup = readAttachmentPreviewModalMarkup();
    const externalHits = [];
    const app = express();
    app.use('/chat', express.static(path.resolve('client/chat')));
    app.use('/common', express.static(path.resolve('client/common')));

    app.get('/external-probe/:name', (req, res) => {
        externalHits.push(req.params.name);
        res.status(200).type('text/plain').send('blocked-probe');
    });

    app.get('/uploads/1/s1/sample.html', (_req, res) => {
        res.setHeader('Content-Disposition', 'attachment; filename="sample.html"');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.type('text/html; charset=utf-8').send(`<!doctype html>
<html>
<head>
    <meta charset="utf-8">
    <style>
        @import url("/external-probe/css-import");
        body { background-image: url("/external-probe/css-bg"); }
        h1 { font-weight: 700; }
    </style>
    <script>window.parent.__pivotHtmlXss = 'script'; window.__innerXss = 'script';</script>
</head>
<body>
    <h1 id="top">安全网页测试标题</h1>
    <p>这是正文内容。</p>
    <a id="toc-link" href="#sec-2">跳到第二节</a>
    <a id="ext-link" href="https://example.invalid/phish" target="_blank">外部链接文本</a>
    <a id="js-link" href="javascript:alert(1)">脚本链接文本</a>
    <img id="inline-img" src="${PNG_1X1_BASE64}" alt="内嵌图">
    <img id="ext-img" src="/external-probe/img-tag" onerror="window.parent.__pivotHtmlXss='onerror'">
    <iframe src="/external-probe/nested-iframe"></iframe>
    <h2 id="sec-2">第二节内容</h2>
</body>
</html>`);
    });

    app.get('/uploads/1/s1/gbk.htm', (_req, res) => {
        res.setHeader('Content-Disposition', 'attachment; filename="gbk.htm"');
        const gbkBody = Buffer.concat([
            Buffer.from('<!doctype html><html><head><meta charset="gbk"></head><body><h1>', 'ascii'),
            Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb1, 0xea, 0xcc, 0xe2]),
            Buffer.from('</h1></body></html>', 'ascii')
        ]);
        res.type('application/octet-stream').send(gbkBody);
    });

    app.get('/uploads/1/s1/huge.html', (_req, res) => {
        res.setHeader('Content-Disposition', 'attachment; filename="huge.html"');
        res.type('text/html; charset=utf-8').send(`<p>${'超长网页内容'.repeat(130000)}</p>`);
    });

    app.get('/uploads/1/s1/script-only.html', (_req, res) => {
        res.setHeader('Content-Disposition', 'attachment; filename="script-only.html"');
        res.type('text/html; charset=utf-8').send('<!doctype html><html><body><div id="app"></div><script>document.getElementById("app").textContent="动态渲染";</script></body></html>');
    });

    app.get('/fixture.js', (_req, res) => res.type('js').send(`
        window.Pivot = {
            legacy: {},
            exposeModule: (_name, api) => { Object.assign(window.Pivot.legacy, api); },
            moduleApi: () => ({})
        };
        window.apiFetch = fetch;
        window.authHeaders = (extra = {}) => ({ ...extra });
    `));

    app.get('/', (_req, res) => {
        res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data: blob:; frame-src 'self'");
        res.send(`<!doctype html>
<html lang="zh-CN">
<head>
    <meta charset="utf-8">
    <link rel="stylesheet" href="/common/styles/theme.css">
    <link rel="stylesheet" href="/chat/chat.shell.css">
</head>
<body>
    ${modalMarkup}
    <script src="/common/vendor/purify.min.js"></script>
    <script src="/fixture.js"></script>
    <script src="/chat/safe-html.js"></script>
    <script src="/chat/attachment-preview.js"></script>
</body>
</html>`);
    });

    const service = http.createServer(app);
    await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
    let browser;
    try {
        browser = await chromium.launch({
            headless: true,
            executablePath: require('../server/services/agent-browser').resolveChromiumExecutable(chromium)
        });
        const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
        await page.goto(`http://127.0.0.1:${service.address().port}/`);

        // 1. 普通 HTML：默认进入安全阅读模式，阻断脚本和外部请求，保留内嵌图与页内锚点
        await page.evaluate(() => window.Pivot.legacy.openAttachmentPreview('/uploads/1/s1/sample.html', 'sample.html', 'text/html'));
        await page.locator('#attachment-preview-modal').waitFor({ state: 'visible' });
        assert.match(await page.locator('#attachment-preview-meta').innerText(), /HTML 网页/);

        const renderBtn = page.locator('[data-html-preview-switch="render"]');
        const sourceBtn = page.locator('[data-html-preview-switch="source"]');
        assert.equal(await renderBtn.getAttribute('aria-pressed'), 'true');
        assert.equal(await sourceBtn.getAttribute('aria-pressed'), 'false');

        const iframeEl = page.locator('.attachment-preview-html-frame');
        await iframeEl.waitFor({ state: 'visible' });
        assert.equal(await iframeEl.getAttribute('sandbox'), '');
        assert.equal(await iframeEl.getAttribute('referrerpolicy'), 'no-referrer');

        const frame = page.frameLocator('.attachment-preview-html-frame');
        assert.equal(await frame.locator('h1').innerText(), '安全网页测试标题');
        assert.equal(await frame.locator('#toc-link').getAttribute('href'), '#sec-2');
        assert.equal(await frame.locator('#ext-link').getAttribute('href'), null);
        assert.match(await frame.locator('#ext-link').getAttribute('title'), /已禁用外部链接/);
        assert.equal(await frame.locator('#js-link').getAttribute('href'), null);
        assert.equal(await frame.locator('#inline-img').getAttribute('src'), PNG_1X1_BASE64);
        assert.equal(await frame.locator('#ext-img').getAttribute('src'), null);
        assert.equal(await frame.locator('iframe').count(), 0);
        assert.equal(await frame.locator('script').count(), 0);

        await page.waitForTimeout(200);
        assert.equal(await page.evaluate(() => window.__pivotHtmlXss), undefined);
        assert.deepEqual(externalHits, [], '安全阅读模式不得发出任何外部资源请求');

        // 2. 切换至「查看源码」并切回「安全阅读」
        await sourceBtn.click();
        assert.equal(await sourceBtn.getAttribute('aria-pressed'), 'true');
        assert.equal(await renderBtn.getAttribute('aria-pressed'), 'false');
        assert.match(await page.locator('[data-html-preview-panel="source"] pre').innerText(), /<script>window\.parent\.__pivotHtmlXss/);
        assert.equal(await page.locator('[data-html-preview-panel="render"]').isVisible(), false);

        await renderBtn.click();
        assert.equal(await renderBtn.getAttribute('aria-pressed'), 'true');
        assert.equal(await iframeEl.isVisible(), true);

        // 3. 移动端视口工具栏不溢出
        await page.setViewportSize({ width: 390, height: 844 });
        const barBox = await page.locator('.attachment-preview-html-bar').boundingBox();
        const modeBtnBox = await sourceBtn.boundingBox();
        assert.ok(barBox && modeBtnBox && modeBtnBox.x + modeBtnBox.width <= 390, '移动端预览模式切换按钮不应溢出视口');

        // 4. GBK 编码 .htm 正确显示中文
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.evaluate(() => window.Pivot.legacy.openAttachmentPreview('/uploads/1/s1/gbk.htm', 'gbk.htm', 'application/octet-stream'));
        await iframeEl.waitFor({ state: 'visible' });
        assert.equal(await frame.locator('h1').innerText(), '中文标题');

        // 5. 超过 2 MB 的 HTML 自动降级为源码模式并禁用安全阅读
        await page.evaluate(() => window.Pivot.legacy.openAttachmentPreview('/uploads/1/s1/huge.html', 'huge.html', 'text/html'));
        await page.locator('[data-html-preview-panel="source"]').waitFor({ state: 'visible' });
        assert.equal(await renderBtn.isDisabled(), true);
        assert.equal(await sourceBtn.getAttribute('aria-pressed'), 'true');
        assert.match(await page.locator('[data-html-preview-notice]').innerText(), /超过 2 MB 安全预览上限/);

        // 6. 纯脚本动态渲染页给出明确中文降级提示，并仍保持安全阅读无脚本执行
        await page.evaluate(() => window.Pivot.legacy.openAttachmentPreview('/uploads/1/s1/script-only.html', 'script-only.html', 'text/html'));
        await iframeEl.waitFor({ state: 'visible' });
        assert.match(await page.locator('[data-html-preview-notice]').innerText(), /主要依赖脚本动态渲染/);
    } finally {
        await browser?.close();
        service.closeAllConnections?.();
        await new Promise(resolve => service.close(resolve));
    }
});

test('对话内上传附件点击后在右侧非模态抽屉预览，管理端仍保留居中弹窗回退', async () => {
    const app = express();
    app.use('/common', express.static(path.join(__dirname, '../client/common')));
    app.use('/chat', express.static(path.join(__dirname, '../client/chat')));

    const modalMarkup = readAttachmentPreviewModalMarkup();

    app.get('/uploads/1/s1/report.html', (_req, res) => {
        res.type('text/html; charset=utf-8').send('<!doctype html><html><body><h1>抽屉网页标题</h1><p>正文内容</p><script>window.parent.__drawerXss=true;</script></body></html>');
    });
    app.get('/uploads/1/s1/monthly.csv', (_req, res) => {
        res.type('text/csv; charset=utf-8').send('地区,金额\n华东,120\n华南,240\n');
    });
    app.get('/uploads/1/s1/memo.pdf', (_req, res) => {
        res.type('application/pdf').send(Buffer.from('%PDF-1.4\n%%EOF\n'));
    });

    app.get('/fixture.js', (_req, res) => res.type('js').send(`
        const modules = {};
        window.__workflowCalls = [];
        window.Pivot = {
            legacy: { currentUser: { id: 7 } },
            exposeModule: (name, api) => { modules[name] = api; Object.assign(window.Pivot.legacy, api); },
            registerModule: (name, api) => { modules[name] = api; },
            moduleApi: (name) => modules[name] || {}
        };
        window.Pivot.registerModule('agent.workflowLauncher', {
            open: (payload) => { window.__workflowCalls.push(payload); }
        });
        window.Pivot.registerModule('chat.inputMenu', {
            isStandaloneApplicationEnabled: () => true
        });
        window.apiFetch = fetch;
        window.authHeaders = (extra = {}) => ({ ...extra });
    `));

    app.get('/', (_req, res) => {
        res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data: blob:; frame-src 'self' blob:");
        res.send(`<!doctype html>
<html lang="zh-CN">
<head>
    <meta charset="utf-8">
    <link rel="stylesheet" href="/common/styles/theme.css">
    <link rel="stylesheet" href="/chat/chat.shell.css">
</head>
<body data-active-workspace="chat">
    <div class="chat-container">
        <main id="message-container">
            <div class="doc-card-wrap"><button type="button" data-attachment-preview="1" data-attachment-url="/uploads/1/s1/report.html" data-attachment-name="report.html" data-attachment-type="text/html">report.html</button></div>
            <div class="doc-card-wrap"><button type="button" data-attachment-preview="1" data-attachment-url="/uploads/1/s1/monthly.csv" data-attachment-name="monthly.csv" data-attachment-type="text/csv">monthly.csv</button></div>
            <div class="doc-card-wrap"><button type="button" data-attachment-preview="1" data-attachment-url="/uploads/1/s1/memo.pdf" data-attachment-name="memo.pdf" data-attachment-type="application/pdf">memo.pdf</button></div>
        </main>
    </div>
    <aside id="admin-attachments">
        <button type="button" id="admin-open-csv" data-attachment-preview="1" data-attachment-url="/uploads/1/s1/monthly.csv" data-attachment-name="monthly.csv" data-attachment-type="text/csv">管理端查看</button>
    </aside>
    ${modalMarkup}
    <script src="/common/vendor/purify.min.js"></script>
    <script src="/fixture.js"></script>
    <script src="/chat/safe-html.js"></script>
    <script src="/chat/chat-preview-drawer.js"></script>
    <script src="/chat/attachment-preview.js"></script>
</body>
</html>`);
    });

    const service = http.createServer(app);
    await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
    let browser;
    try {
        browser = await chromium.launch({
            headless: true,
            executablePath: require('../server/services/agent-browser').resolveChromiumExecutable(chromium)
        });
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        await page.goto(`http://127.0.0.1:${service.address().port}/`);

        // 1. 对话内 HTML 附件进入右侧非模态抽屉，且居中弹窗保持隐藏
        await page.locator('#message-container [data-attachment-name="report.html"]').click();
        const drawer = page.locator('.chat-attachment-drawer.chat-result-preview');
        await drawer.waitFor({ state: 'visible' });
        assert.equal(await page.locator('#attachment-preview-modal').isVisible(), false);
        assert.equal(await page.evaluate(() => document.body.classList.contains('chat-result-preview-open')), true);
        assert.equal(await page.frameLocator('.chat-attachment-drawer .attachment-preview-html-frame').locator('h1').innerText(), '抽屉网页标题');
        assert.equal(await page.evaluate(() => window.__drawerXss), undefined);

        // 2. 切换至 PDF 附件展示转交按钮并直接渲染 PDF iframe
        await page.locator('#message-container [data-attachment-name="memo.pdf"]').click();
        await drawer.locator('.attachment-preview-frame').waitFor({ state: 'visible' });
        assert.equal(await drawer.getByRole('button', { name: '文字识别', exact: true }).isVisible(), true);
        assert.equal(await drawer.getByRole('button', { name: 'PDF 工具', exact: true }).isVisible(), true);

        // 3. 切换至 CSV 附件在移动端无溢出并支持「用于工作流」
        await page.locator('#message-container [data-attachment-name="monthly.csv"]').click();
        await page.waitForFunction(() => (document.querySelector('.chat-attachment-drawer [data-attachment-preview-content]')?.textContent || '').includes('华南,240'));
        await page.setViewportSize({ width: 390, height: 844 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
        await drawer.locator('[data-attachment-drawer-action="workflow"]').click();
        await drawer.waitFor({ state: 'detached' });
        const workflowCalls = await page.evaluate(() => window.__workflowCalls);
        assert.equal(workflowCalls.length, 1);
        assert.equal(workflowCalls[0].source.name, 'monthly.csv');

        // 4. 非对话触发器（如管理端附件列表）仍回退到居中弹窗模式
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.locator('#admin-open-csv').click();
        await page.locator('#attachment-preview-modal').waitFor({ state: 'visible' });
        assert.equal(await drawer.count(), 0);
        assert.match(await page.locator('#attachment-preview-content').innerText(), /华东,120/);
    } finally {
        await browser?.close();
        service.closeAllConnections?.();
        await new Promise(resolve => service.close(resolve));
    }
});
