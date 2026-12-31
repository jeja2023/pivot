/* global window, document, getComputedStyle, CustomEvent -- 浏览器回归验证上下文 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright');

async function launchBrowser() {
    for (const options of [{ headless: true }, { headless: true, channel: 'chrome' }, { headless: true, channel: 'msedge' }]) {
        try {
            return await chromium.launch(options);
        } catch (_) { /* 尝试下一个可用浏览器通道 */ }
    }
    return chromium.launch({ headless: true });
}

let browser;
test.before(async () => {
    browser = await launchBrowser();
});
test.after(async () => {
    await browser?.close();
});

async function createChatHarness(width = 1440, colorScheme = 'light') {
    const page = await browser.newPage({
        viewport: { width, height: 900 },
        colorScheme,
        reducedMotion: 'reduce'
    });
    const shellHtml = fs.readFileSync(path.resolve(__dirname, '../client/chat/partials/workspaces/chat-shell.html'), 'utf8');
    await page.setContent(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body data-active-workspace="chat">${shellHtml}</body></html>`);
    for (const file of ['client/common/styles/theme.css', 'client/chat/chat.shell.css']) {
        await page.addStyleTag({ path: path.resolve(__dirname, '..', file) });
    }
    await page.evaluate(() => {
        document.getElementById('app')?.classList.remove('hidden');
        document.body.classList.toggle('dark-mode', window.matchMedia('(prefers-color-scheme: dark)').matches);
    });
    for (const file of [
        'client/common/vendor/marked.min.js',
        'client/common/vendor/purify.min.js',
        'client/chat/pivot-core.js',
        'client/chat/safe-html.js',
        'client/chat/chat-preview-drawer.js',
        'client/chat/render-markdown-emphasis.js',
        'client/chat/render.js',
        'client/chat/render-charts.js',
        'client/chat/chat-chart-viewer.js',
        'client/chat/render-messages.js',
        'client/chat/server-voice-synthesis.js',
        'client/chat/voice-text.js',
        'client/chat/reply-read-aloud.js',
        'client/chat/engine-streaming.js',
        'client/chat/engine-mcp-tools.js',
        'client/chat/engine-send-state.js',
        'client/chat/chat-auto-route.js',
        'client/chat/chat-ux-layout.js',
        'client/chat/chat-ux-interactions.js',
        'client/chat/chat-context-compaction.js',
        'client/chat/chat-ux-composer.js',
        'client/chat/chat-ux-advanced.js',
        'client/chat/chat-reply-versions.js'
    ]) {
        if (file === 'client/chat/chat-context-compaction.js') {
            await page.evaluate(() => {
                window.Pivot.exposeModule('chat.tasks', {
                    subscribe(listener) { window.Pivot.legacy._compactionEvent = listener; }
                });
            });
        }
        await page.addScriptTag({ path: path.resolve(__dirname, '..', file) });
    }
    await page.evaluate(() => {
        window.Pivot.legacy.currentUser = { id: 101, username: 'tester' };
        window.Pivot.legacy.currentSessionId = 'sess_ux_test';
        window.Pivot.legacy.API_BASE = '/api';
        window.Pivot.legacy.authHeaders = () => ({});
        window.Pivot.legacy.showToast = (msg) => { window.Pivot.legacy._lastToast = msg; };
        window.Pivot.legacy.resizeUserInput = () => {};
        window.Pivot.legacy._cachedModels = [
            { id: 1, name: 'Qwen-Max', supports_reasoning: 1, status: 'active' },
            { id: 2, name: 'DeepSeek-V3', supports_reasoning: 0, status: 'active' }
        ];
        window.Pivot.legacy.pendingAttachments = [];
        window.Pivot.exposeModule('chat.ui', {
            getContextUsageMeta: () => ({ activeTokens: 11800, totalTokens: 12000, threshold: 32000, effectiveThreshold: 16000, percent: 75, status: 'warn', archivedCount: 4, summaryCount: 1 }),
            isSelectableModelForCurrentUser: () => true
        });
        window.Pivot.exposeModule('chat.generations', {
            busy: () => Boolean(window.Pivot.legacy._mockBusy),
            phase: () => window.Pivot.legacy._mockBusy ? 'generating' : ''
        });
        window.Pivot.legacy.sendMessage = (opts) => {
            window.Pivot.legacy._sentCalls = window.Pivot.legacy._sentCalls || [];
            window.Pivot.legacy._sentCalls.push({
                input: document.getElementById('user-input')?.value || '',
                opts: opts || null
            });
            return true;
        };
    });
    return page;
}

test('对话生成 Mermaid 思维导图可在移除装饰性投影后通过 SVG 产物校验', async () => {
    const page = await browser.newPage();
    try {
        const { sanitizeSvg } = require('../server/services/document-rendering/image-renderer');
        await page.addScriptTag({ path: path.resolve(__dirname, '../client/common/vendor/mermaid/11.17.2/mermaid.min.js') });
        const options = { diagram: true };
        for (const htmlLabels of [false, true]) {
            const svg = await page.evaluate(async htmlLabels => {
                const mermaid = window.Pivot.vendor.mermaid;
                mermaid.initialize({ securityLevel: 'strict', startOnLoad: false, htmlLabels, flowchart: { htmlLabels: false } });
                return (await mermaid.render('diagram', 'mindmap\n  root((项目))\n    规划\n    交付')).svg;
            }, htmlLabels);
            const safe = sanitizeSvg(svg, options);
            assert.doesNotMatch(safe, /<filter|<feDropShadow|<foreignObject|<div/i);
            const labels = await page.evaluate(text => {
                const doc = new window.DOMParser().parseFromString(text, 'image/svg+xml');
                return Array.from(doc.querySelectorAll('text'), node => node.textContent);
            }, sanitizeSvg(safe));
            for (const label of ['项目', '规划', '交付']) assert.ok(labels.includes(label), label);
        }
        for (const element of ['<filter/>', '<script/>', '<image href="https://example.com/a"/>',
            '<g class="label"><foreignObject width="20" height="30"><div><script/></div></foreignObject></g>',
            '<defs><filter id="bad-drop-shadow"><feImage/></filter></defs>']) {
            assert.throws(() => sanitizeSvg('<svg>' + element + '</svg>', options));
        }
    } finally { await page.close(); }
});

test('对话内单次审批在窄屏显示完整服务与参数，支持键盘决策、重试和关闭', async () => {
    const page = await createChatHarness(375, 'dark');
    try {
        await page.evaluate(() => {
            document.querySelector('.sidebar').classList.add('collapsed');
            window.API_BASE = '/api';
            window.requests = [];
            window.apiFetch = async (url, options) => {
                window.requests.push([url, JSON.parse(options.body)]);
                if (window.requests.length === 1) throw new Error('连接中断');
                return { ok: true };
            };
            const root = window.appendMessage('assistant', '', null);
            window.current = true;
            const request = window.Pivot.moduleApi('chat.sendState').createRequest({
                requestSessionId: 'sess_ux_test', content: '绘图', snapshot: { requestId: 'chat-request' },
                chatMode: 'normal', mcpEnabled: true, mcpConfirmed: true, options: {}
            });
            window.approval = window.Pivot.moduleApi('chat.mcpTools').createToolStream(root, request, {
                signal: new window.AbortController().signal, isCurrent: () => window.current, ownsRequest: () => true, updateStatus() {}
            });
            window.approval.handle({
                type: 'mcp_approval_required', requestId: 'chat-request', key: 'test-key', actionName: '绘图', toolFullName: 'mcp.42.render_diagram',
                serverName: '项目绘图服务', reason: '管理员已要求每次调用前审批', riskLevel: 'high', network: true,
                inputPreview: '<svg>文字</svg>' + '参数'.repeat(180), ttlMs: 120000
            });
        });
        const card = page.locator('.chat-tool-approval');
        assert.match(await card.innerText(), /高风险.*管理员/);
        assert.equal(await card.locator('pre svg').count(), 0);
        assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        await page.evaluate(() => { window.current = false; });
        await card.getByText('允许本次执行').click();
        assert.equal(await page.evaluate(() => window.requests.length), 0);
        await page.evaluate(() => { window.current = true; });
        await card.getByText('允许本次执行').press('Enter');
        assert.match(await card.innerText(), /检查网络后重试/);
        await card.getByText('拒绝', { exact: true }).press('Enter');
        assert.ok(await card.getByText('允许本次执行').isDisabled());
        assert.deepEqual(await page.evaluate(() => window.requests[1]), ['/api/chat/turns/chat-request/tool-approval',
            { sessionId: 'sess_ux_test', key: 'test-key', approve: false }]);
        await page.evaluate(() => window.approval.handle({ type: 'mcp_approval_resolved', key: 'test-key', decision: 'rejected' }));
        assert.equal(await card.count(), 0);
    } finally { await page.close(); }
});

test('P0 布局：空对话迎宾态、居中阅读轨道、宽屏切换、取消中文斜体与操作栏内收', async () => {
    const page = await createChatHarness(1440, 'light');
    try {
        // 1. 初始无消息进入空对话迎宾态：输入框保持原有底部位置和大小，顶栏隐藏无意义操作且无重复更多菜单
        const emptyCheck = await page.evaluate(() => {
            const view = document.getElementById('chat-workspace-view');
            const heroRect = document.getElementById('chat-empty-hero').getBoundingClientRect();
            const composerRect = document.querySelector('.input-wrapper').getBoundingClientRect();
            const viewportHeight = window.innerHeight;
            return {
                isEmpty: view.classList.contains('is-empty-chat'),
                heroVisible: heroRect.height > 80,
                composerTop: Math.round(composerRect.top),
                composerBottom: Math.round(composerRect.bottom),
                composerLeft: Math.round(composerRect.left),
                composerWidth: Math.round(composerRect.width),
                viewportHeight,
                searchHidden: getComputedStyle(document.getElementById('chat-in-session-search-btn')).display === 'none',
                outlineHidden: getComputedStyle(document.getElementById('chat-outline-toggle-btn')).display === 'none',
                headerActions: [...document.querySelectorAll('#chat-header-actions button')].filter(button => !button.closest('[hidden]')).map(button => button.textContent.trim()),
                hasDuplicateMoreMenu: Boolean(document.getElementById('chat-header-more-menu'))
            };
        });
        assert.equal(emptyCheck.isEmpty, true);
        assert.equal(emptyCheck.heroVisible, true);
        assert.ok(emptyCheck.composerWidth >= 780, `空对话输入框应保持原有宽度，实际 ${emptyCheck.composerWidth}px`);
        assert.ok(emptyCheck.viewportHeight - emptyCheck.composerBottom <= 40, `空对话输入框应保持在底部原位，实际距底 ${emptyCheck.viewportHeight - emptyCheck.composerBottom}px`);
        assert.equal(emptyCheck.searchHidden, true);
        assert.equal(emptyCheck.outlineHidden, true);
        assert.deepEqual(emptyCheck.headerActions, ['页内查找', '目录', '宽屏']);
        assert.equal(emptyCheck.hasDuplicateMoreMenu, false);
        if (process.env.CHAT_UX_SHOT_DIR) {
            fs.mkdirSync(process.env.CHAT_UX_SHOT_DIR, { recursive: true });
            await page.screenshot({ path: path.join(process.env.CHAT_UX_SHOT_DIR, 'chat-empty-bottom-composer.png') });
        }
        await page.locator('.chat-empty-prompt-card').first().click();
        const filled = await page.locator('#user-input').inputValue();
        assert.ok(filled.includes('核心结论'));

        // 2. 追加用户与助手消息后自动退出空态，居中对齐且操作栏留在气泡内，思考块与引用取消斜体
        await page.evaluate(() => {
            window.appendMessage('user', '请总结一下重点', 10, { createdAt: '2026-09-23 20:42:00' });
            window.appendMessage('assistant', '<thought>内部推理步骤</thought>\n\n> 这是一段中文引用\n\n## 第一节 重点结论\n\n```javascript\n' + Array.from({ length: 32 }, (_, i) => `const line${i} = ${i};`).join('\n') + '\n```\n\n| 指标 | 数值 |\n| --- | ---: |\n| 收入 | 100 |', 11, {
                modelName: 'Qwen-Max', costTime: 2.3, tokenCount: 256, tps: 42.5
            });
            document.dispatchEvent(new window.CustomEvent('pivot:chat-session-updated', {
                detail: { sessionId: 'sess_ux_test', title: '测试会话', systemPrompt: '你是资深分析师' }
            }));
        });

        await page.waitForFunction(() => !document.getElementById('chat-workspace-view').classList.contains('is-empty-chat'));

        const metrics = await page.evaluate(() => {
            const msg = document.querySelector('.message.assistant');
            const bubble = msg.querySelector('.message-content').getBoundingClientRect();
            const actions = msg.querySelector('.message-actions');
            const buttonsInside = Array.from(actions.querySelectorAll('button')).every(btn => {
                const r = btn.getBoundingClientRect();
                return r.left >= bubble.left - 1 && r.right <= bubble.right + 1;
            });
            const thoughtFontStyle = getComputedStyle(msg.querySelector('.thought-content')).fontStyle;
            const quoteFontStyle = getComputedStyle(msg.querySelector('blockquote')).fontStyle;
            const codeCollapsed = msg.querySelector('.code-block')?.classList.contains('is-collapsed');
            const hasLineCount = Boolean(msg.querySelector('.code-line-count'));
            const hasTableCsv = Boolean(msg.querySelector('[data-table-ux="csv"]'));
            const hasPromptBadge = !document.getElementById('chat-header-prompt-badge').classList.contains('hidden');
            const input = document.getElementById('user-input');
            const composerRect = document.querySelector('.input-wrapper').getBoundingClientRect();
            const userActions = document.querySelector('.message.user .message-actions');
            const userActionButtons = Array.from(userActions.querySelectorAll('.action-btn'));
            const userMeta = userActions.querySelector('.message-meta');
            const lastUserActionBtn = userActionButtons[userActionButtons.length - 1];
            const userTimeAfterActions = Boolean(
                userMeta
                && userActions.lastElementChild === userMeta
                && lastUserActionBtn
                && userMeta.getBoundingClientRect().left >= lastUserActionBtn.getBoundingClientRect().right - 1
            );
            // 模拟刚发送时无 id、服务端回传后再绑定 id 的场景，确认时间仍停留在最右侧
            const pendingUserContent = window.appendMessage('user', '刚发送的消息', null, { createdAt: '2026-09-23 20:43:00' });
            window.Pivot.legacy.setMessageActionId(pendingUserContent, 12);
            const pendingActions = pendingUserContent.querySelector('.message-actions');
            const pendingOrder = Array.from(pendingActions.children).map(el => el.dataset.messageAction || (el.classList.contains('message-meta') ? 'time' : 'other'));
            pendingUserContent.closest('.message').remove();
            return {
                avatarCount: document.querySelectorAll('.message .avatar').length,
                userTimeAfterActions,
                pendingOrder,
                msgWidth: msg.getBoundingClientRect().width,
                composerLeft: composerRect.left,
                composerRight: Math.round(composerRect.right),
                composerWidth: Math.round(composerRect.width),
                composerBottom: Math.round(composerRect.bottom),
                inputTextLeft: input.getBoundingClientRect().left + parseFloat(getComputedStyle(input).paddingInlineStart),
                replyBoxLeft: bubble.left,
                replyBoxRight: Math.round(bubble.right),
                replyTextLeft: msg.querySelector('.text-body').getBoundingClientRect().left,
                bodyWidth: msg.querySelector('.text-body').getBoundingClientRect().width,
                buttonsInside,
                thoughtFontStyle,
                quoteFontStyle,
                codeCollapsed,
                hasLineCount,
                hasTableCsv,
                hasPromptBadge
            };
        });

        assert.equal(metrics.avatarCount, 0, '对话消息区不应渲染用户或大模型头像');
        assert.equal(metrics.userTimeAfterActions, true, '用户消息时间应显示在操作按钮最右侧');
        assert.deepEqual(metrics.pendingOrder, ['copy', 'edit', 'fork', 'delete', 'time'], '补绑消息 ID 后用户操作栏仍应保持按钮在前、时间在最右侧');
        assert.ok(metrics.msgWidth <= 885, `标准阅读轨道不应超宽: ${metrics.msgWidth}`);
        assert.ok(metrics.bodyWidth >= 870 && metrics.bodyWidth <= 885, `去掉头像后正文宽度应铺满标准阅读范围: ${metrics.bodyWidth}`);
        assert.equal(metrics.composerLeft, metrics.replyBoxLeft);
        assert.equal(metrics.composerRight, metrics.replyBoxRight, '输入框右边缘应与回复卡片右边缘对齐');
        assert.equal(metrics.composerWidth, emptyCheck.composerWidth, '发送消息前后输入框宽度应完全一致');
        assert.equal(metrics.composerBottom, emptyCheck.composerBottom, '发送消息前后输入框底部位置应完全一致');
        assert.equal(metrics.composerLeft, metrics.replyTextLeft, '大模型回复左侧应与输入框左侧对齐');
        if (process.env.CHAT_UX_SHOT_DIR) {
            fs.mkdirSync(process.env.CHAT_UX_SHOT_DIR, { recursive: true });
            await page.screenshot({ path: path.join(process.env.CHAT_UX_SHOT_DIR, 'chat-no-avatars.png') });
        }
        assert.equal(metrics.buttonsInside, true);
        assert.equal(metrics.thoughtFontStyle, 'normal');
        const thoughtHeader = page.locator('.thought-summary').first();
        const thoughtIcons = await thoughtHeader.evaluate(summary => {
            const before = getComputedStyle(summary, '::before');
            const after = getComputedStyle(summary, '::after');
            return { align: getComputedStyle(summary).alignItems, bulbSize: [before.width, before.height],
                arrowSize: [after.width, after.height], arrowContent: after.content,
                bulbMask: before.maskImage, arrowMask: after.maskImage };
        });
        assert.equal(thoughtIcons.align, 'center');
        assert.deepEqual(thoughtIcons.bulbSize, ['20px', '20px']);
        assert.deepEqual(thoughtIcons.arrowSize, thoughtIcons.bulbSize);
        assert.equal(thoughtIcons.arrowContent, '""');
        assert.match(thoughtIcons.bulbMask, /image\/svg\+xml/);
        assert.match(thoughtIcons.arrowMask, /image\/svg\+xml/);
        await thoughtHeader.click();
        assert.equal(await thoughtHeader.getAttribute('aria-expanded'), 'true');
        assert.equal(await thoughtHeader.evaluate(summary => getComputedStyle(summary, '::after').transform), 'matrix(-1, 0, 0, -1, 0, 0)');
        await thoughtHeader.click();
        assert.equal(metrics.quoteFontStyle, 'normal');
        assert.equal(metrics.codeCollapsed, true);
        assert.equal(metrics.hasLineCount, true);
        assert.equal(metrics.hasTableCsv, true);
        assert.equal(metrics.hasPromptBadge, true);

        const toolbarParity = await page.evaluate(() => {
            const codeHeights = Array.from(document.querySelectorAll('.code-toolbar-actions > button')).map(b => Math.round(b.getBoundingClientRect().height));
            const tableHeights = Array.from(document.querySelectorAll('.table-toolbar > button')).map(b => Math.round(b.getBoundingClientRect().height));
            return { codeHeights, tableHeights };
        });
        assert.ok(toolbarParity.codeHeights.length >= 2 && Math.max(...toolbarParity.codeHeights) - Math.min(...toolbarParity.codeHeights) <= 1,
            `代码块工具栏按钮应等高，实际：${JSON.stringify(toolbarParity.codeHeights)}`);
        assert.ok(toolbarParity.tableHeights.length >= 2 && Math.max(...toolbarParity.tableHeights) - Math.min(...toolbarParity.tableHeights) <= 1,
            `表格工具栏按钮应等高，实际：${JSON.stringify(toolbarParity.tableHeights)}`);

        const fallbackTpsText = await page.evaluate(() => {
            const el = window.appendMessage('assistant', '历史消息速率自动推导校验', 12, {
                modelName: 'gpt-6-sol', costTime: 459, tokenCount: 116, tps: 0
            });
            return el.querySelector('.message-stats')?.textContent || '';
        });
        assert.match(fallbackTpsText, /0\.3 t\/s/, `历史消息 tps 为 0 但有耗时和 token 时应自动补算显示速率，实际：${fallbackTpsText}`);

        const codeToggle = page.locator('[data-code-ux="collapse"]').first();
        await codeToggle.click();
        assert.equal(await page.locator('.code-block').first().evaluate(block => block.classList.contains('is-collapsed')), false);
        await codeToggle.click();
        await page.locator('[data-table-ux="zoom"]').click();
        const tableDialog = page.getByRole('dialog', { name: '放大查看表格' });
        assert.match(await tableDialog.locator('table').textContent(), /收入/);
        await tableDialog.getByRole('button', { name: '关闭' }).click();

        // 3. 切换宽屏模式后阅读宽度显著扩大
        await page.locator('#chat-layout-width-btn').click();
        const wideWidth = await page.evaluate(() => document.querySelector('.message.assistant').getBoundingClientRect().width);
        assert.ok(wideWidth > 950, `宽屏模式应拓宽阅读区域: ${wideWidth}`);

        for (const width of [1440, 1024, 390, 320]) {
            await page.setViewportSize({ width, height: 900 });
            const layout = await page.evaluate(() => {
                const reply = document.querySelector('.message.assistant .text-body');
                const history = document.getElementById('message-container');
                const composer = document.querySelector('.input-wrapper');
                return {
                    textDelta: reply.getBoundingClientRect().left - composer.getBoundingClientRect().left,
                    historyOverflow: history.scrollWidth - history.clientWidth,
                    composerOverflow: composer.scrollWidth - composer.clientWidth
                };
            });
            assert.ok(Math.abs(layout.textDelta) <= 1, `视口 ${width}px 左对齐偏差 ${layout.textDelta}px`);
            assert.equal(layout.historyOverflow, 0);
            assert.equal(layout.composerOverflow, 0);
        }
    } finally {
        await page.close();
    }
});

test('对话图表收起为紧凑卡片并在右侧抽屉中渲染、切换数据表与释放实例', async () => {
    const page = await createChatHarness(1440, 'dark');
    try {
        const spec = { type: 'pivot_chart', chartType: 'bar', title: '月度支出', labels: ['一月', '二月'], series: [{ name: '支出', data: [100, 110] }] };
        await page.evaluate(spec => window.appendMessage('assistant', ['```pivot-echart', JSON.stringify(spec), '```'].join('\n'), 41), spec);

        // 对话内只展示紧凑卡片，不直接挂载 300px+ 画布
        const card = page.locator('#message-container .pivot-echart-block.chat-preview-file-card[data-chat-chart-card="1"]');
        await card.waitFor({ state: 'visible' });
        assert.equal(await page.locator('#message-container .pivot-echart-block canvas').count(), 0);
        assert.equal(await page.locator('#message-container .pivot-echart-canvas').count(), 0);

        const trigger = card.getByRole('button', { name: '预览图表 月度支出' });
        const drawer = page.locator('.chat-chart-drawer.chat-result-preview');
        await trigger.click();
        await drawer.waitFor({ state: 'visible' });
        assert.equal(await page.evaluate(() => document.body.classList.contains('chat-result-preview-open')), true);
        assert.equal(await drawer.locator('.pivot-echart-block > canvas').isVisible(), true);
        assert.equal(
            await drawer.getByRole('button', { name: '关闭预览' }).evaluate(btn => btn.classList.contains('btn-danger-outline')),
            true,
            '图表抽屉关闭按钮应带红色描边红字语义类 btn-danger-outline'
        );

        // 数据表切换视图与返回图表视图
        await drawer.getByRole('button', { name: '查看数据' }).click();
        const dataPane = drawer.locator('.chat-chart-drawer-data');
        await dataPane.waitFor({ state: 'visible' });
        assert.match(await dataPane.innerText(), /一月[\s\S]*100[\s\S]*二月[\s\S]*110/);
        await drawer.getByRole('button', { name: '返回图表' }).click();
        assert.equal(await drawer.locator('.chat-chart-drawer-stage').isVisible(), true);

        await page.keyboard.press('Escape');
        await drawer.waitFor({ state: 'detached' });
        assert.equal(await page.evaluate(() => document.body.classList.contains('chat-result-preview-open')), false);
        assert.equal(await trigger.evaluate(button => button === document.activeElement), true);

        // 加载 ECharts 后在右侧抽屉渲染并在移动端无横向溢出
        await page.addScriptTag({ path: path.resolve(__dirname, '../client/common/vendor/echarts.min.js') });
        await trigger.click();
        await drawer.locator('.pivot-echart-canvas canvas').first().waitFor();
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForFunction(() => {
            const mount = document.querySelector('.chat-chart-drawer .pivot-echart-canvas');
            return mount && Math.abs(window.echarts.getInstanceByDom(mount).getWidth() - mount.clientWidth) < 2;
        });
        const liveChart = await drawer.evaluate(element => {
            const slot = element.querySelector('.pivot-echart-canvas');
            const chart = window.echarts.getInstanceByDom(slot);
            const options = chart.getOption();
            const bounds = element.getBoundingClientRect();
            return {
                title: options.title[0].text, animation: options.animation,
                drawerWidth: bounds.width, height: bounds.height,
                overflow: slot.scrollWidth - slot.clientWidth,
                pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
            };
        });
        assert.equal(liveChart.title, '月度支出');
        assert.equal(liveChart.animation, false);
        assert.ok(liveChart.drawerWidth <= 390);
        assert.equal(liveChart.overflow, 0);
        assert.equal(liveChart.pageOverflow, 0);

        const chartMount = await drawer.locator('.pivot-echart-canvas').elementHandle();
        await page.evaluate(() => document.dispatchEvent(new window.CustomEvent('pivot:chat-session-changing')));
        await drawer.waitFor({ state: 'detached' });
        assert.equal(await chartMount.evaluate(node => Boolean(window.echarts.getInstanceByDom(node))), false);
        assert.equal(await trigger.isVisible(), true);

        // 非对话卡片消费者（如数据建模 / Agent 步骤详情）仍保留原地渲染
        const inlineMounted = await page.evaluate(spec => {
            const host = document.createElement('div');
            host.id = 'modeling-consumer-result';
            window.Pivot.legacy.PivotSafeHtml.setHtml(host, window.Pivot.moduleApi('chat.markdown').chartMarkup(JSON.stringify(spec)));
            document.body.appendChild(host);
            window.Pivot.legacy.renderPivotCharts(host);
            const slot = host.querySelector('.pivot-echart-canvas');
            const mounted = Boolean(slot && window.echarts.getInstanceByDom(slot));
            window.Pivot.legacy.teardownPivotCharts(host);
            host.remove();
            return mounted;
        }, spec);
        assert.equal(inlineMounted, true, '非对话卡片的 pivot-echart-block 仍应在原地渲染');

        // ArtifactViewer 统一为非模态右侧分屏抽屉并与预览抽屉互斥
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.addScriptTag({ path: path.resolve(__dirname, '../client/chat/artifact-renderer.js') });
        await page.addScriptTag({ path: path.resolve(__dirname, '../client/chat/artifact-viewer.js') });
        await page.evaluate(() => {
            window.Pivot.legacy.apiFetch = async (url) => {
                if (String(url).includes('/api/artifacts/art-drawer-1/versions')) {
                    return { ok: true, json: async () => ({ versions: [{ id: 1, version_number: 1, created_at: '2026-12-31T10:00:00Z' }] }) };
                }
                if (String(url).includes('/api/artifacts/art-drawer-1/comments')) {
                    return { ok: true, json: async () => ({ comments: [] }) };
                }
                return {
                    ok: true,
                    json: async () => ({
                        artifact: {
                            id: 'art-drawer-1',
                            title: '季度经营报告',
                            type: 'markdown',
                            version: 1,
                            content: '# 季度总结\n\n整体达成预期。',
                            created_at: '2026-12-31T10:00:00Z'
                        }
                    })
                };
            };
        });
        await trigger.click();
        await drawer.waitFor({ state: 'visible' });
        await page.evaluate(() => window.Pivot.openArtifact('art-drawer-1'));
        const artifactOverlay = page.locator('#pivot-artifact-modal-overlay.active');
        await artifactOverlay.waitFor({ state: 'visible' });
        assert.equal(await drawer.count(), 0, '打开 ArtifactViewer 右侧抽屉应自动关闭图表抽屉');
        assert.equal(await artifactOverlay.getAttribute('role'), 'region');
        assert.equal(await page.evaluate(() => document.body.classList.contains('chat-result-preview-open')), true);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

        await page.setViewportSize({ width: 390, height: 844 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
        await page.keyboard.press('Escape');
        await page.locator('#pivot-artifact-modal-overlay.active').waitFor({ state: 'detached' });
        assert.equal(await page.evaluate(() => document.body.classList.contains('chat-result-preview-open')), false);
    } finally {
        await page.close();
    }
});

test('P1 交互：过程时间轴、引用右侧非模态抽屉、划词引用消费与上下文详情浮层', async () => {
    const page = await createChatHarness(1440, 'dark');
    try {
        await page.evaluate(() => {
            window.Pivot.legacy.apiFetch = async (url) => {
                if (String(url).includes('/knowledge/citations/cit_1')) {
                    return {
                        ok: true,
                        json: async () => ({
                            citation: {
                                document: { title: '2026 年度经营分析手册.pdf', versionId: 9 },
                                locator: { headingPath: '第三章 预算与成本', page: 12 },
                                quotedText: '预算执行偏差应控制在 5% 以内。',
                                sourceUrl: '/api/knowledge/documents/5/source'
                            }
                        })
                    };
                }
                return { ok: true, json: async () => ([]) };
            };

            const contentEl = window.appendMessage('assistant', '<thought>先检索经营手册</thought>\n\n根据规定，预算偏差不得超过 5% [7]，数字标记 [1]。', 21, {
                modelName: 'Qwen-Max', costTime: 1.5, tokenCount: 128, tps: 50
            });
            window.renderAssistantTraceEvent(contentEl, {
                type: 'rag_grounding',
                status: 'accepted',
                accepted: true,
                sourceCount: 1,
                citations: [{ index: 7, key: 'cit_1' }]
            });
            window.Pivot.moduleApi('chat.uxInteractions').syncProcessTimelineForMessage(contentEl);
        });

        // 1. 过程时间轴与行内引用角标应自动生成
        const hasTimeline = await page.locator('.chat-process-timeline').count();
        assert.equal(hasTimeline, 1);
        const inlineBadge = page.locator('.chat-inline-citation-badge').first();
        assert.equal(await inlineBadge.count(), 1);
        assert.equal(await inlineBadge.textContent(), '7');

        // 2. 点击行内角标打开右侧非模态知识来源抽屉
        await inlineBadge.click();
        await page.waitForSelector('.chat-citation-quote-box');
        const quoteText = await page.locator('.chat-citation-quote-box').textContent();
        assert.ok(quoteText.includes('预算执行偏差应控制在 5% 以内'));
        assert.match(await page.locator('.chat-citation-meta-card').textContent(), /文档版本 9/);
        await page.setViewportSize({ width: 390, height: 844 });
        const sheet = await page.locator('[data-citation-drawer]').boundingBox();
        assert.ok(sheet.y > 300 && sheet.width <= 390);
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.locator('.chat-result-preview-close').click();
        assert.equal(await page.locator('[data-citation-drawer="1"]').count(), 0);

        // 3. 引用追问条设置与消费
        await page.evaluate(() => {
            window.Pivot.moduleApi('chat.uxInteractions').setPendingQuote({
                text: '预算执行偏差应控制在 5% 以内', href: '/chat?session=sess_ux_test&message=21'
            });
        });
        assert.equal(await page.locator('#chat-quote-bar').isVisible(), true);
        const consumed = await page.evaluate(() => window.Pivot.moduleApi('chat.uxInteractions').consumeQuotePrefix());
        assert.ok(consumed.includes('预算执行偏差应控制在 5% 以内'));
        assert.match(consumed, /\[引用的回复\]\(\/chat\?session=sess_ux_test&message=21\)/);
        assert.equal(await page.locator('#chat-quote-bar').isVisible(), false);

        // 4. 上下文用量详情浮层（防按钮被 .input-wrapper 发送按钮样式劫持溢出 + 关闭按钮红框红字）
        await page.evaluate(() => {
            window.Pivot.moduleApi('chat.uxInteractions').toggleContextPopover();
        });
        assert.equal(await page.locator('#chat-context-popover').isVisible(), true);
        const ctxText = await page.locator('#chat-context-popover').textContent();
        assert.ok(ctxText.includes('12,000') && ctxText.includes('16,000') && ctxText.includes('75%') && ctxText.includes('预览压缩范围'));
        const ctxLayout = await page.evaluate(() => {
            const pop = document.getElementById('chat-context-popover');
            const closeBtn = pop.querySelector('.chat-context-popover-close');
            const compactBtn = pop.querySelector('.chat-context-popover-compact');
            const sendBtn = document.getElementById('send-btn');
            const popRect = pop.getBoundingClientRect();
            const closeRect = closeBtn.getBoundingClientRect();
            const compactRect = compactBtn.getBoundingClientRect();
            const sendRect = sendBtn.getBoundingClientRect();
            return {
                closeHasDangerOutline: closeBtn.classList.contains('btn-danger-outline'),
                closeWidth: closeRect.width,
                closeHeight: closeRect.height,
                compactWidth: compactRect.width,
                compactHeight: compactRect.height,
                compactInsideBottom: compactRect.bottom <= popRect.bottom + 1,
                compactInsideRight: compactRect.right <= popRect.right + 1,
                compactTextWrapped: compactBtn.scrollHeight > compactBtn.clientHeight + 2,
                heightDelta: Math.abs(closeRect.height - compactRect.height),
                sendWidth: sendRect.width,
                sendHeight: sendRect.height
            };
        });
        assert.equal(ctxLayout.closeHasDangerOutline, true, '上下文弹窗关闭按钮应为红色描边红字样式');
        assert.ok(ctxLayout.compactWidth >= 96, `立即压缩上下文按钮宽度异常过窄: ${ctxLayout.compactWidth}px`);
        assert.ok(ctxLayout.compactHeight >= 26 && ctxLayout.compactHeight <= 34, `立即压缩上下文按钮高度异常: ${ctxLayout.compactHeight}px`);
        assert.equal(ctxLayout.compactInsideBottom, true, '立即压缩上下文按钮不应溢出弹窗底部');
        assert.equal(ctxLayout.compactInsideRight, true, '立即压缩上下文按钮不应溢出弹窗右侧');
        assert.equal(ctxLayout.compactTextWrapped, false, '立即压缩上下文按钮文案不应折行溢出');
        assert.ok(ctxLayout.heightDelta <= 1, `关闭与压缩按钮高度应一致，偏差 ${ctxLayout.heightDelta}px`);
        assert.ok(Math.abs(ctxLayout.sendWidth - 34) <= 1 && Math.abs(ctxLayout.sendHeight - 34) <= 1, '发送按钮应保持 34x34 圆形尺寸');
    } finally {
        await page.close();
    }
});

test('朗读优先使用设备端，支持切换、停止和切换会话时取消', async () => {
    const page = await createChatHarness();
    try {
        await page.evaluate(() => {
            const localVoice = { lang: 'zh-CN', localService: true };
            window._voiceCalls = [];
            window._voiceStops = 0;
            Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: function Utterance(text) { this.text = text; } });
            Object.defineProperty(window, 'speechSynthesis', { value: {
                getVoices: () => [{ lang: 'zh-CN', localService: false }, localVoice],
                speak(utterance) { window._voiceCalls.push(utterance); utterance.onstart(); },
                cancel() { window._voiceStops += 1; }
            } });
            window.apiFetch = async () => { throw new Error('已有本地声音时无需请求服务器'); };
            window.appendMessage('assistant', '<thought>仅供内部参考</thought>\n\n第一条正式回复。', 201);
            window.appendMessage('assistant', '第二条正式回复。', 202);
        });
        const first = page.locator('.message[data-message-id="201"]').getByRole('button', { name: '朗读回复' });
        const second = page.locator('.message[data-message-id="202"]').getByRole('button', { name: '朗读回复' });
        await first.click();
        await page.waitForFunction(() => window._voiceCalls.length === 1);
        assert.deepEqual(await page.evaluate(() => [window._voiceCalls[0].text, window._voiceCalls[0].voice.localService]), ['第一条正式回复。', true]);
        assert.equal(await first.getAttribute('aria-pressed'), 'true');
        await second.click();
        await page.waitForFunction(() => window._voiceCalls.length === 2);
        assert.equal(await first.getAttribute('aria-pressed'), 'false');
        assert.equal(await second.getAttribute('aria-pressed'), 'true');
        await second.click();
        assert.equal(await second.getAttribute('aria-pressed'), 'false');
        await first.click();
        await page.waitForFunction(() => window._voiceCalls.length === 3);
        await page.evaluate(() => document.dispatchEvent(new window.CustomEvent('pivot:chat-session-changing')));
        assert.equal(await first.getAttribute('aria-pressed'), 'false');
        assert.equal(await page.evaluate(() => window._voiceStops), 3);
    } finally { await page.close(); }
});

test('客户端内置浏览器没有声音时，优先使用 Windows 原生朗读并可取消', async () => {
    const page = await createChatHarness();
    try {
        const text = '客户端直接朗读当前回复。'.repeat(50) + '这是结尾。';
        await page.evaluate(text => {
            Object.defineProperty(window, 'speechSynthesis', { value: { getVoices: () => [] } });
            window.apiFetch = async () => { throw new Error('原生朗读不可发送到服务端'); };
            window._nativeSpeech = [];
            window._stopNativeSpeech = [];
            window.pivotDesktop = {
                async speakReply(input) {
                    window._nativeSpeech.push(input);
                    if (window._nativeSpeech.length === 1) return { success: true };
                    return await new Promise(resolve => { window._completeNativeSpeech = resolve; });
                },
                async stopReplySpeech(id) {
                    window._stopNativeSpeech.push(id);
                    window._completeNativeSpeech?.({ success: false, code: 'cancelled', error: '已停止朗读。' });
                }
            };
            window.appendMessage('assistant', text, 210);
        }, text);
        const button = page.getByRole('button', { name: '朗读回复' });
        await button.click();
        await page.waitForFunction(() => window._nativeSpeech.length === 2);
        assert.equal(await button.getAttribute('aria-pressed'), 'true');
        const calls = await page.evaluate(() => window._nativeSpeech);
        assert.ok(calls.every(call => call.language === 'zh-CN' && call.text.length <= 360));
        assert.equal(calls.map(call => call.text).join(''), text);
        assert.notEqual(calls[0].id, calls[1].id);
        await button.click();
        assert.deepEqual(await page.evaluate(() => window._stopNativeSpeech), [calls[1].id]);
        assert.equal(await button.getAttribute('aria-pressed'), 'false');
    } finally { await page.close(); }
});

test('内网朗读按服务上限分段播放完整回复，缺少服务时提示可用条件', async () => {
    const page = await createChatHarness();
    try {
        // 使用离线音频解码验证分段内容，结束事件由夹具触发以隔离系统音频输出。
        const samples = 1600;
        const wave = Buffer.alloc(44 + samples * 2);
        wave.write('RIFF', 0); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
        wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
        wave.writeUInt32LE(16000, 24); wave.writeUInt32LE(32000, 28); wave.writeUInt16LE(2, 32);
        wave.writeUInt16LE(16, 34); wave.write('data', 36); wave.writeUInt32LE(samples * 2, 40);
        const text = `${'这是需要完整朗读的回复。'.repeat(300)}末段结束。`;
        await page.evaluate(({ audio, text }) => {
            Object.defineProperty(window, 'speechSynthesis', { value: { getVoices: () => [{ lang: 'zh-CN', localService: false }] } });
            window.pivotDesktop = {
                async speakReply() { return { success: false, code: 'unsupported', error: '当前系统不支持客户端原生朗读。' }; },
                async stopReplySpeech() {}
            };
            window.API_BASE = '/api';
            window._ttsRequests = [];
            window._decodedTtsSegments = 0;
            window._ttsAvailable = true;
            const decoder = new window.OfflineAudioContext(1, 1600, 16000);
            window.Audio = class {
                constructor(url) { this.src = url; }
                pause() { this.paused = true; }
                async play() {
                    const bytes = await (await window.fetch(this.src)).arrayBuffer();
                    const decoded = await decoder.decodeAudioData(bytes);
                    if (decoded.length !== 1600) throw new Error('朗读样本解码长度不正确。');
                    window._decodedTtsSegments++;
                    window.setTimeout(() => { if (!this.paused) this.onended?.(); }, 0);
                }
            };
            window.apiFetch = async (_url, options) => {
                if (options?.method === 'POST') {
                    window._ttsRequests.push(JSON.parse(options.body).text);
                    if (window._holdSynthesis) {
                        return new Promise((_, reject) => {
                            options.signal.addEventListener('abort', () => {
                                window._synthesisCancelled = true;
                                reject(options.signal.reason);
                            }, { once: true });
                        });
                    }
                    return new window.Response(Uint8Array.from(window.atob(audio), char => char.charCodeAt(0)), { headers: { 'Content-Type': 'audio/wav' } });
                }
                return new window.Response(JSON.stringify({ available: window._ttsAvailable }));
            };
            window.appendMessage('assistant', text, 203);
        }, { audio: wave.toString('base64'), text });
        const button = page.locator('.message[data-message-id="203"]').getByRole('button', { name: '朗读回复' });
        await button.click();
        await page.waitForFunction(() => window._ttsRequests.join('').endsWith('末段结束。') && document.querySelector('[data-ux-adv-action="tts"]').getAttribute('aria-pressed') === 'false');
        const requests = await page.evaluate(() => window._ttsRequests);
        assert.ok(requests.length > 1);
        assert.equal(await page.evaluate(() => window._decodedTtsSegments), requests.length);
        assert.ok(requests.every(segment => segment.length <= 2000));
        assert.equal(requests.join(''), text);
        await page.evaluate(() => { window._holdSynthesis = true; });
        await button.click();
        await page.waitForFunction(count => window._ttsRequests.length === count + 1, requests.length);
        await button.click();
        await page.waitForFunction(() => window._synthesisCancelled === true);
        assert.equal(await button.getAttribute('aria-pressed'), 'false');
        await page.evaluate(() => { window._ttsAvailable = false; });
        await button.click();
        await page.waitForFunction(() => /没有可用的朗读声音/.test(window.Pivot.legacy._lastToast || ''));
        assert.equal(await button.getAttribute('aria-pressed'), 'false');
    } finally { await page.close(); }
});

test('点击换模型后保留选择菜单，选中的模型用于原回复重答', async () => {
    const page = await createChatHarness();
    try {
        await page.evaluate(() => {
            window.Pivot.exposeModule('chat.sessionActions', {
                regenerateMsg(id, _button, options) { window.Pivot.legacy._regenerateRequest = { id, ...options }; }
            });
            window.appendMessage('assistant', '旧回复仍可查看。', 206, { modelName: 'Qwen-Max' });
        });
        const more = page.getByRole('button', { name: '更多回复操作' });
        const modelMenu = page.getByRole('menu', { name: '选择模型重新回答' });
        await more.click();
        await page.getByRole('menuitem', { name: '换模型重新回答' }).click();
        assert.equal(await modelMenu.isVisible(), true);
        await modelMenu.getByRole('menuitem', { name: 'DeepSeek-V3' }).click();
        assert.deepEqual(await page.evaluate(() => window.Pivot.legacy._regenerateRequest), { id: 206, overrideModelId: 2 });
        assert.equal(await modelMenu.isVisible(), false);

        await more.press('Enter');
        await page.keyboard.press('Enter');
        assert.equal(await modelMenu.isVisible(), true);
        await page.keyboard.press('Escape');
        assert.equal(await modelMenu.isVisible(), false);
        assert.equal(await more.evaluate(button => button === document.activeElement), true);
    } finally { await page.close(); }
});

test('手动压缩先预览，旧会话的任务完成后不刷新当前会话', async () => {
    const page = await createChatHarness();
    try {
        await page.evaluate(() => {
            const legacy = window.Pivot.legacy;
            const json = data => ({ ok: true, json: async () => data });
            legacy._compactPosts = 0;
            legacy._compactRefreshes = [];
            legacy.refreshCurrentContextUsage = async session => { legacy._compactRefreshes.push(session); };
            legacy.showConfirm = async (_title, message) => {
                legacy._compactPreview = message;
                return legacy._allowCompaction === true;
            };
            legacy.apiFetch = async (url, options) => {
                if (options?.method === 'POST') {
                    legacy._compactPosts += 1;
                    legacy._compactRequest = JSON.parse(options.body);
                    return json({ job: { id: 'job-test', status: 'running' } });
                }
                if (url.includes('jobId=')) {
                    return await new Promise(resolve => {
                        legacy._finishCompaction = () => resolve(json({ job: { id: 'job-test', status: 'completed', message: '已释放 900 Token' } }));
                    });
                }
                return json({ modelId: 1, preview: { selectionId: 'a'.repeat(64), turnCount: 2, messageCount: 4, retainedTurns: 3, estimatedFreedTokens: 900 } });
            };
        });
        await page.evaluate(() => window.Pivot.moduleApi('chat.contextCompaction').run());
        assert.match(await page.evaluate(() => window.Pivot.legacy._compactPreview), /2 个较早的可压缩轮次.*900/s);
        assert.equal(await page.evaluate(() => window.Pivot.legacy._compactPosts), 0);
        await page.evaluate(() => {
            window.Pivot.legacy._allowCompaction = true;
            window.Pivot.legacy._compactionDone = window.Pivot.moduleApi('chat.contextCompaction').run();
        });
        await page.waitForFunction(() => Boolean(window.Pivot.legacy._finishCompaction));
        assert.ok(await page.locator('#context-usage-pill').isDisabled());
        assert.match(await page.locator('#chat-compaction-status').innerText(), /正在压缩上下文，可以继续发送/);
        await page.evaluate(() => window.Pivot.moduleApi('chat.contextCompaction').run());
        const result = await page.evaluate(async () => {
            const legacy = window.Pivot.legacy;
            document.dispatchEvent(new CustomEvent('pivot:chat-session-changing'));
            legacy.currentSessionId = 'another_session';
            document.dispatchEvent(new CustomEvent('pivot:chat-session-updated'));
            legacy._finishCompaction();
            await legacy._compactionDone;
            return { submitted: legacy._compactRequest, posts: legacy._compactPosts, refreshed: legacy._compactRefreshes, toast: legacy._lastToast || '' };
        });
        assert.equal(result.posts, 1);
        assert.ok(await page.locator('#context-usage-pill').isEnabled());
        assert.ok(await page.locator('#chat-compaction-status').isHidden());
        assert.deepEqual(result.submitted, { modelId: 1, selectionId: 'a'.repeat(64), async: true });
        assert.deepEqual(result.refreshed, []);
        assert.doesNotMatch(result.toast, /已释放/);
    } finally { await page.close(); }
});

test('自动压缩实时提示、禁用重复压缩、发送可用，完成后恢复且忽略迟到事件', async () => {
    for (const width of [1440, 375]) {
        const page = await createChatHarness(width, width === 375 ? 'dark' : 'light');
        try {
            const status = page.locator('#chat-compaction-status');
            const pill = page.locator('#context-usage-pill');
            const compact = page.locator('.chat-context-popover-compact');
            await page.evaluate(() => {
                const legacy = window.Pivot.legacy;
                legacy._compactionCalls = [];
                legacy.apiFetch = async url => { legacy._compactionCalls.push(url); throw new Error('压缩期间不应重复请求'); };
                legacy.refreshCurrentContextUsage = async id => { legacy._compactionCalls.push(id); };
                legacy._emitJob = (id, status, sessionId = legacy.currentSessionId) => {
                    const compaction = { id, startedAt: Number(id), status, automatic: true, releasedTokens: 1200 };
                    legacy._compactionEvent(status === 'completed' ? 'chat.context_compacted' : 'chat.context_compaction',
                        { data: JSON.stringify({ sessionId, compaction }) });
                };
                window.Pivot.moduleApi('chat.uxInteractions').toggleContextPopover();
                legacy._emitJob('1', 'running', 'other');
            });
            assert.ok(await status.isHidden());
            await page.evaluate(() => window.Pivot.legacy._emitJob('2', 'running'));
            assert.ok(await status.isVisible());
            assert.match(await status.innerText(), /正在自动压缩上下文，可以继续发送消息/);
            assert.equal(await status.getAttribute('role'), 'status');
            assert.ok(await pill.isDisabled());
            assert.ok(await compact.isDisabled());
            assert.equal(await pill.getAttribute('aria-busy'), 'true');
            await page.evaluate(() => {
                window.Pivot.moduleApi('chat.uxInteractions').toggleContextPopover();
                return window.Pivot.moduleApi('chat.contextCompaction').run();
            });
            assert.deepEqual(await page.evaluate(() => window.Pivot.legacy._compactionCalls), []);
            await page.locator('#user-input').fill('压缩时继续提问');
            assert.ok(await page.locator('#send-btn').isEnabled());
            assert.ok(await status.evaluate(node => {
                const rect = node.getBoundingClientRect();
                return rect.width > 0 && rect.left >= 0 && rect.right <= window.innerWidth && node.scrollWidth <= node.clientWidth
                    && rect.bottom <= document.getElementById('user-input').getBoundingClientRect().top;
            }), '压缩提示应在输入框上方完整显示');
            await page.evaluate(() => {
                window.Pivot.legacy._emitJob('2', 'completed');
                window.Pivot.legacy._emitJob('2', 'running');
                window.Pivot.legacy._emitJob('1', 'failed');
            });
            assert.match(await status.innerText(), /自动压缩完成.*1,200 Token/);
            assert.ok(await pill.isEnabled());
            assert.ok(await compact.isEnabled());
            assert.deepEqual(await page.evaluate(() => window.Pivot.legacy._compactionCalls), ['sess_ux_test']);
            assert.equal(await page.locator('#user-input').inputValue(), '压缩时继续提问');
            await page.evaluate(() => {
                window.Pivot.legacy._emitJob('3', 'running');
                window.Pivot.legacy._emitJob('3', 'failed');
            });
            assert.ok(await pill.isEnabled());
            assert.match(await status.innerText(), /自动压缩失败.*原文已保留/);
            await page.evaluate(() => {
                const api = window.Pivot.moduleApi('chat.contextCompaction');
                api.sync({ id: '4', automatic: true, status: 'running', startedAt: 4 });
                window.Pivot.legacy.currentUser = { id: 202 };
                api.sync(null);
            });
            assert.ok(await status.isHidden());
            assert.ok(await pill.isEnabled());
        } finally { await page.close(); }
    }
});

test('会话内搜索、目录历史加载、服务器版本对比、快捷模板与排队发送', async () => {
    const page = await createChatHarness(1440, 'light');
    try {
        await page.evaluate(() => {
            window.Pivot.legacy.apiFetch = async url => ({ ok: true, json: async () => String(url).endsWith('/102/versions') ? { versions: [
                { revision: 0, modelName: 'Qwen-Max', content: '优先建立复合索引并覆盖高频查询。' },
                { revision: 1, modelName: 'DeepSeek-V3', content: '使用部分索引与 BRIN 降低写入开销。' }
            ] } : { matches: new URL(String(url), 'http://test.local').searchParams.get('keyword') === '索引'
                ? [{ id: 100, role: 'user' }, { id: 102, role: 'assistant' }] : [] } });
            window.appendMessage('user', '第一轮问题：如何优化数据库索引？', 100);
            window.appendMessage('assistant', '## 新版索引方案\n\n使用部分索引与 BRIN 降低写入开销。', 102, { modelName: 'DeepSeek-V3', replyRevision: 1 });
        });

        await page.getByRole('button', { name: '回答版本' }).click();
        const dialog = page.getByRole('dialog', { name: '回答版本' });
        await dialog.getByLabel('选择对比版本').selectOption('0');
        assert.equal(await dialog.locator('.chat-reply-version-panel').count(), 2);
        assert.match(await dialog.textContent(), /复合索引/);
        assert.match(await dialog.textContent(), /DeepSeek-V3/);
        const checkVersionLayout = async () => dialog.evaluate(element => {
            const bounds = element.getBoundingClientRect();
            const content = document.getElementById('message-container').getBoundingClientRect();
            const workspace = document.getElementById('chat-workspace-view').getBoundingClientRect();
            const select = element.querySelector('select');
            const selectStyle = getComputedStyle(select);
            const panels = Array.from(element.querySelectorAll('.chat-reply-version-panel'), panel => panel.getBoundingClientRect());
            return { centerX: Math.abs((bounds.left + bounds.right - content.left - content.right) / 2),
                centerY: Math.abs((bounds.top + bounds.bottom - workspace.top - workspace.bottom) / 2),
                withinContent: bounds.left >= content.left && bounds.right <= content.right,
                controlHeight: selectStyle.height, controlFont: selectStyle.fontFamily,
                bodyFont: getComputedStyle(document.body).fontFamily,
                overflow: element.scrollWidth > element.clientWidth,
                stacked: panels[1].top >= panels[0].bottom };
        });
        let layout = await checkVersionLayout();
        assert.ok(layout.centerX <= 1 && layout.centerY <= 1 && layout.withinContent, JSON.stringify(layout));
        assert.equal(layout.controlHeight, '40px');
        assert.equal(layout.controlFont, layout.bodyFont);
        assert.equal(layout.overflow, false);
        assert.equal(layout.stacked, false);
        const desktopInsets = await dialog.evaluate(element => ({
            left: element.style.getPropertyValue('--reply-versions-left'),
            right: element.style.getPropertyValue('--reply-versions-right')
        }));
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForFunction(() => {
            const content = document.getElementById('message-container').getBoundingClientRect();
            return Math.abs(content.left + content.right - window.innerWidth) < 2;
        });
        const withDesktopInsets = await dialog.evaluate((element, { left, right }) => {
            const previousStyle = element.getAttribute('style');
            try {
                element.style.setProperty('--reply-versions-left', left);
                element.style.setProperty('--reply-versions-right', right);
                const { left: popupLeft, right: popupRight, width } = element.getBoundingClientRect();
                return { center: (popupLeft + popupRight) / 2, width };
            } finally {
                element.setAttribute('style', previousStyle);
            }
        }, desktopInsets);
        assert.deepEqual(withDesktopInsets, { center: 195, width: 366 });
        layout = await checkVersionLayout();
        assert.ok(layout.centerX <= 1 && layout.centerY <= 1 && layout.withinContent, JSON.stringify(layout));
        assert.equal(layout.overflow, false);
        assert.equal(layout.stacked, true);
        await page.setViewportSize({ width: 1440, height: 900 });
        await dialog.getByLabel('选择回答版本').selectOption('0');
        assert.equal(await dialog.locator('.chat-reply-version-panel').count(), 1);
        await dialog.getByRole('button', { name: '关闭' }).click();
        assert.match(await page.locator('.message.assistant .text-body').textContent(), /BRIN/);

        // 2. 会话内查找（右上角悬浮胶囊）
        await page.locator('#chat-in-session-search-btn').click();
        await page.locator('#chat-in-session-search-input').fill('索引');
        await page.waitForFunction(() => document.getElementById('chat-in-session-search-count').textContent === '1 / 2');
        assert.equal(await page.locator('#chat-in-session-search-count').textContent(), '1 / 2');
        const searchBox = await page.locator('#chat-in-session-search').boundingBox();
        assert.ok(searchBox.width <= 420 && searchBox.x > 600, `页内查找应悬浮在右上角胶囊位置，实际：${JSON.stringify(searchBox)}`);
        if (process.env.CHAT_UX_SHOT_DIR) {
            fs.mkdirSync(process.env.CHAT_UX_SHOT_DIR, { recursive: true });
            await page.screenshot({ path: path.join(process.env.CHAT_UX_SHOT_DIR, 'chat-floating-search.png') });
        }

        // 3. 对话目录抽屉（含附件路径清洗与层级样式校验）
        await page.evaluate(() => {
            window.appendMessage('user', '[附件: 报告目录/7.docx](/uploads/1/c45c6aaf-8f95-4fb3-8af0-1234567890ab.docx)\n请帮我提炼这份文档的核心指标', 30);
            window.appendMessage('user', '[附件: 8.pdf](/uploads/1/99999999-aaaa-bbbb-cccc.pdf)', 31);
        });
        await page.locator('#chat-in-session-search-input').fill('c45c6aaf');
        await page.waitForFunction(() => document.getElementById('chat-in-session-search-count').textContent === '0 / 0');
        assert.equal(await page.locator('#chat-in-session-search-count').textContent(), '0 / 0', '页内查找不应误命中隐藏的 /uploads/ 路径');
        await page.locator('#chat-in-session-search-close').click();

        await page.locator('#chat-outline-toggle-btn').click();
        assert.equal(await page.locator('#chat-outline-drawer').isVisible(), true);
        const drawer = await page.locator('#chat-outline-drawer').boundingBox();
        const composer = await page.locator('.input-wrapper').boundingBox();
        assert.ok(composer.x + composer.width <= drawer.x + 1);
        const outlineText = await page.locator('#chat-outline-list').textContent();
        assert.ok(outlineText.includes('如何优化数据库索引'));
        assert.ok(outlineText.includes('7.docx'), '目录应展示纯文件名 7.docx');
        assert.ok(outlineText.includes('8.pdf'), '纯附件轮次目录应展示纯文件名 8.pdf');
        assert.ok(!outlineText.includes('/uploads/'), `目录中不应出现 /uploads/ 路径：${outlineText}`);
        assert.ok(!outlineText.includes('c45c6aaf'), `目录中不应出现附件 UUID：${outlineText}`);
        assert.ok(!outlineText.includes('报告目录/'), `目录中不应出现文件夹相对路径前缀：${outlineText}`);
        assert.equal(await page.locator('#chat-outline-count').textContent(), '3 轮');
        const loadOlder = page.locator('#chat-outline-load-older');
        assert.equal(await loadOlder.isVisible(), false, '目录已包含全部轮次时应隐藏加载入口');
        if (process.env.CHAT_UX_SHOT_DIR) {
            fs.mkdirSync(process.env.CHAT_UX_SHOT_DIR, { recursive: true });
            await page.screenshot({ path: path.join(process.env.CHAT_UX_SHOT_DIR, 'chat-outline-refined.png') });
        }
        await page.getByRole('button', { name: '新版索引方案', exact: true }).click();
        assert.match(await page.locator('h2.message-search-highlight').textContent(), /新版索引方案/);
        await page.evaluate(() => {
            let hasOlder = true;
            window.Pivot.exposeModule('chat.messageVirtualizer', {
                hasOlder: () => hasOlder,
                async loadOlderMessages() {
                    const earlier = window.appendMessage('user', '较早的问题', 20);
                    document.getElementById('message-container').prepend(earlier.closest('.message'));
                    hasOlder = false;
                }
            });
            document.dispatchEvent(new window.CustomEvent('pivot:chat-history-loaded'));
        });
        await page.getByRole('button', { name: '加载更早轮次' }).click();
        assert.match(await page.locator('#chat-outline-list').textContent(), /较早的问题/);
        assert.equal(await loadOlder.isVisible(), false, '加载完最后一页后应隐藏入口');

        // 4. / 斜杠快捷模板
        await page.locator('#user-input').fill('/总结');
        await page.waitForSelector('#chat-slash-menu:not([hidden]) .chat-slash-item');
        await page.locator('#user-input').press('Enter');
        assert.ok((await page.locator('#user-input').inputValue()).includes('核心结论'));

        // 5. 生成中排队发送：busy=true 时按 Enter 进队列，busy=false 自动续发
        await page.evaluate(() => {
            window.Pivot.legacy._mockBusy = true;
            window.Pivot.legacy._sentCalls = [];
        });
        await page.locator('#user-input').fill('下一条排队追问');
        await page.locator('#user-input').press('Enter');
        assert.equal(await page.locator('#chat-send-queue-bar').isVisible(), true);
        assert.equal(await page.locator('#user-input').inputValue(), '');

        await page.evaluate(() => {
            window.Pivot.legacy._mockBusy = false;
            document.dispatchEvent(new window.CustomEvent('pivot:chat-generation-state', {
                detail: { busy: false, sessionId: 'sess_ux_test' }
            }));
        });
        await page.waitForFunction(() => (window.Pivot.legacy._sentCalls || []).length === 1);
        const sent = await page.evaluate(() => window.Pivot.legacy._sentCalls[0]);
        assert.equal(sent.opts.snapshot.content, '下一条排队追问');
        assert.equal(sent.input, '');
    } finally {
        await page.close();
    }
});

test('队首开始发送立即让出待发名额，清空队列不删除在途回执，失败只重试原消息', async () => {
    const page = await createChatHarness(390, 'dark');
    try {
        await page.evaluate(() => {
            document.querySelector('.sidebar').classList.add('collapsed');
            const { legacy } = window.Pivot;
            legacy._mockBusy = true;
            legacy._sentCalls = [];
            legacy._removed = [];
            window.Pivot.exposeModule('chat.sendRecovery', {
                save: async () => true,
                remove: snapshot => legacy._removed.push(snapshot.requestId)
            });
            legacy.sendMessage = ({ snapshot, onRequest }) => {
                legacy._sentCalls.push(snapshot);
                onRequest(() => { legacy._sentCalls.push(snapshot); return true; });
                return new Promise(resolve => { legacy._endRequest = resolve; });
            };
        });
        const input = page.locator('#user-input');
        const bar = page.locator('#chat-send-queue-bar');
        const rows = bar.getByRole('listitem');
        for (let i = 1; i <= 6; i++) {
            await input.fill('问题' + i);
            await input.press('Enter');
        }
        assert.equal(await rows.count(), 5);
        assert.equal(await input.inputValue(), '问题6');
        assert.match(await page.evaluate(() => window.Pivot.legacy._lastToast), /最多保留 5 条/);
        await page.evaluate(() => {
            window.Pivot.legacy._mockBusy = false;
            const idle = () => document.dispatchEvent(new CustomEvent('pivot:chat-generation-state', { detail: { busy: false } }));
            idle();
            idle();
            window.Pivot.legacy._mockBusy = true;
        });
        assert.equal(await rows.count(), 4);
        assert.doesNotMatch(await bar.textContent(), /问题1/);
        await input.press('Enter');
        assert.equal(await input.inputValue(), '');
        assert.equal(await rows.count(), 5);
        assert.equal(await page.evaluate(() => window.Pivot.legacy._sentCalls.length), 1);
        await rows.last().getByLabel('取消排队').click();
        assert.equal(await rows.count(), 4);
        await rows.first().getByLabel('更多排队操作').click();
        await rows.first().getByText('清空队列').click();
        assert.equal(await bar.isHidden(), true);
        assert.equal(await page.evaluate(() => window.Pivot.legacy._removed.length), 5);
        await page.evaluate(() => {
            window.Pivot.legacy._mockBusy = false;
            window.Pivot.legacy._endRequest(false);
        });
        assert.match(await bar.textContent(), /问题1/);
        await bar.getByRole('button', { name: '重新发送' }).click();
        assert.equal(await bar.isHidden(), true);
        const { _removed, _sentCalls } = await page.evaluate(() => {
            const { _removed, _sentCalls } = window.Pivot.legacy;
            return { _removed, _sentCalls };
        });
        assert.equal(_sentCalls.length, 2);
        assert.equal(_sentCalls[0].requestId, _sentCalls[1].requestId);
        assert.deepEqual(_removed.slice(5), [_sentCalls[0].requestId]);
    } finally { await page.close(); }
});

test('刷新队列排除服务端处理中的请求，保留等待授权和未提交项，续接失败恢复原按钮', async () => {
    const page = await createChatHarness(375);
    try {
        await page.evaluate(() => {
            document.querySelector('.sidebar').classList.add('collapsed');
            const { legacy } = window.Pivot;
            const rows = ['已受理', '等待选择', '未提交'].map((text, i) => ({
                queued: true, requestId: 'item-' + i, consent: i === 1 ? { messageId: 88 } : null,
                snapshot: { ...window.Pivot.moduleApi('chat.sendState').capture({ rawText: text }), requestId: 'item-' + i, createdAt: i }
            }));
            legacy._removed = [];
            window.Pivot.exposeModule('chat.sendRecovery', {
                read: async () => rows,
                remove: snapshot => legacy._removed.push(snapshot.requestId)
            });
            legacy.apiFetch = async url => ({ ok: true, json: async () => ({
                turn: url.includes('/item-0?') ? { status: 'processing', user_message_id: 87 }
                    : url.includes('/item-1?') ? { status: 'released', outcome_status: 'awaiting_consent', user_message_id: 88 } : null
            }) });
            document.dispatchEvent(new CustomEvent('pivot:chat-session-updated'));
        });
        const bar = page.locator('#chat-send-queue-bar');
        const skip = bar.getByRole('button', { name: '直接回答' });
        await skip.waitFor();
        assert.equal(await bar.getByRole('listitem').count(), 2);
        assert.doesNotMatch(await bar.textContent(), /已受理/);
        assert.match(await bar.textContent(), /未提交/);
        assert.deepEqual(await page.evaluate(() => window.Pivot.legacy._removed), ['item-0']);
        assert.equal(await bar.evaluate(node => node.scrollWidth <= node.clientWidth), true);
        await skip.evaluate(button => {
            button._retryContinuation = () => '同一续接请求';
            window.Pivot.legacy._restoreConsent = window.Pivot.moduleApi('chat.uxComposer')
                .suspendQueuedConsent(window.Pivot.legacy.currentSessionId, 88);
        });
        assert.equal(await skip.count(), 0);
        await page.evaluate(() => window.Pivot.legacy._restoreConsent());
        assert.equal(await skip.evaluate(button => button._retryContinuation()), '同一续接请求');
        assert.equal(await page.evaluate(() => window.Pivot.legacy._sentCalls?.length || 0), 0);
    } finally { await page.close(); }
});

test('编辑排队消息时暂停自动发送，保留附件、原模型、引用和新草稿', async () => {
    const page = await createChatHarness();
    try {
        await page.evaluate(async () => {
            const { legacy } = window.Pivot;
            legacy._mockBusy = true;
            legacy.showInputPrompt = () => new Promise(resolve => { legacy._edit = resolve; });
            window.Pivot.exposeModule('chat.sendRecovery', {
                save: async snapshot => { legacy._saved = snapshot; return true; }
            });
            legacy.pendingAttachments = [{ id: 'q', name: '原图.png' }];
            window.Pivot.moduleApi('chat.uxInteractions').getQuotePrefix = () => '引用\n';
            await window.Pivot.moduleApi('chat.uxComposer').enqueuePendingMessage('编辑前');
            legacy._before = legacy._saved;
            legacy.pendingAttachments = [];
        });
        const bar = page.locator('#chat-send-queue-bar');
        await page.locator('#user-input').fill('新草稿');
        await bar.getByLabel('更多排队操作').click();
        await page.keyboard.press('Escape');
        assert.equal(await bar.locator('details[open]').count(), 0);
        await bar.getByLabel('更多排队操作').click();
        await bar.getByText('编辑消息').click();
        await page.evaluate(() => {
            window.Pivot.legacy._mockBusy = false;
            document.dispatchEvent(new CustomEvent('pivot:chat-generation-state', { detail: { busy: false } }));
        });
        assert.equal(await page.evaluate(() => window.Pivot.legacy._sentCalls?.length || 0), 0);
        await page.evaluate(() => window.Pivot.legacy._edit('/ocr 编辑后'));
        await bar.waitFor({ state: 'hidden' });
        const { sent, before, saved } = await page.evaluate(() => {
            const { _sentCalls, _before, _saved } = window.Pivot.legacy;
            return { sent: _sentCalls[0].opts.snapshot, before: _before, saved: _saved };
        });
        assert.deepEqual(sent, saved);
        assert.deepEqual(sent, { ...before, inputValue: '/ocr 编辑后', content: '引用\n/ocr 编辑后', documentApp: true });
        assert.equal(await page.locator('#user-input').inputValue(), '新草稿');
    } finally { await page.close(); }
});

test('流式生成期间用户向上滚动不被拉回底部，点击回到最新后恢复自动跟随', async () => {
    const page = await createChatHarness(1920, 'light');
    try {
        await page.evaluate(() => {
            for (let i = 1; i <= 8; i += 1) {
                window.appendMessage('user', `第 ${i} 轮提问：请详细展开说明。`, 100 + i * 2);
                window.appendMessage('assistant', `第 ${i} 轮回答：\n\n` + Array.from({ length: 6 }, (_, j) => `- 要点 ${i}.${j + 1}：用于撑开滚动高度以验证流式期间向上翻阅体验。`).join('\n'), 101 + i * 2);
            }
            window.Pivot.legacy._mockBusy = true;
            window.Pivot.legacy.scrollMessagesToBottom({ duration: 0 });
        });

        const streamingBox = await page.evaluate(() => {
            const container = document.getElementById('message-container');
            const bodies = container.querySelectorAll('.message.assistant .text-body');
            const latestBody = bodies[bodies.length - 1];
            const statsEl = latestBody.closest('.message-content').querySelector('.message-stats') || document.createElement('div');
            const initialBottom = container.scrollTop;

            // 先模拟正常底部跟随
            const wasNearBefore = window.isMessageContainerNearBottom();
            window.renderStreamingAssistantContent(latestBody, statsEl, latestBody.textContent + '\n\n新增底部流式段落 1\n\n新增底部流式段落 2', 120, Date.now() - 1000);
            window.keepMessageContainerPinnedToBottom(wasNearBefore);
            window.Pivot.moduleApi('chat.scroll').followBottomIfPinned(48);
            const followedTop = container.scrollTop;

            // 模拟用户滚轮轻轻向上滚 90px（低于旧 120px/160px 阈值）
            container.dispatchEvent(new window.WheelEvent('wheel', { deltaY: -100, bubbles: true }));
            const targetUpTop = Math.max(0, container.scrollTop - 90);
            container.scrollTop = targetUpTop;
            container.dispatchEvent(new window.Event('scroll'));

            // 再连续模拟 6 次流式输出分片与渲染
            for (let step = 3; step <= 8; step += 1) {
                const near = window.isMessageContainerNearBottom();
                window.renderStreamingAssistantContent(latestBody, statsEl, latestBody.textContent + `\n\n持续流式追加段落 ${step}：验证向上查看历史内容时不会被强制拉回底部。`, 120 + step * 20, Date.now() - 1000);
                window.keepMessageContainerPinnedToBottom(near);
                window.Pivot.moduleApi('chat.scroll').followBottomIfPinned(48);
            }

            window.Pivot.moduleApi('chat.uxLayout').syncScrollBottomButton();
            const btn = document.getElementById('chat-scroll-bottom-btn');
            return {
                initialBottom,
                followedTop,
                targetUpTop,
                afterStreamingTop: container.scrollTop,
                scrollHeight: container.scrollHeight,
                clientHeight: container.clientHeight,
                paused: window.Pivot.moduleApi('chat.scroll').isAutoFollowPaused(),
                btnVisible: !btn.hidden
            };
        });

        assert.ok(streamingBox.followedTop >= streamingBox.initialBottom, '未手动上滚时流式输出应继续自动跟随底部');
        assert.equal(streamingBox.paused, true, '向上滚动后应立即暂停自动跟随');
        assert.ok(Math.abs(streamingBox.afterStreamingTop - streamingBox.targetUpTop) <= 2,
            `流式持续输出期间不应把用户拉回底部：期望约 ${streamingBox.targetUpTop}，实际 ${streamingBox.afterStreamingTop}`);
        assert.equal(streamingBox.btnVisible, true, '流式期间上滚后应显示悬浮回到最新按钮');
        const returnToLatest = page.getByRole('button', { name: '回到最新回复', exact: true });
        const streamingDot = returnToLatest.locator('.chat-scroll-bottom-dot');
        assert.equal(await returnToLatest.getAttribute('title'), '回到最新回复（正在生成）');
        assert.equal(await streamingDot.isVisible(), true);
        assert.equal((await returnToLatest.textContent()).trim(), '');

        const composer = page.locator('.input-wrapper');
        const input = page.locator('#user-input');
        const readArrowButtonBox = async () => {
            const [button, arrow] = await Promise.all([
                returnToLatest.boundingBox(), returnToLatest.locator('svg').boundingBox()
            ]);
            assert.equal(button.width, 34);
            assert.equal(button.height, 34);
            assert.equal(arrow.x + arrow.width / 2, button.x + button.width / 2, '向下箭头应水平居中');
            assert.equal(arrow.y + arrow.height / 2, button.y + button.height / 2, '向下箭头应垂直居中');
            return button;
        };
        const checkStableComposer = async () => {
            const scrollHistory = atBottom => page.evaluate(atBottom => {
                const history = document.getElementById('message-container');
                if (!atBottom) window.Pivot.moduleApi('chat.scroll')?.pauseAutoFollow?.();
                history.scrollTop = atBottom ? history.scrollHeight : 0;
                window.Pivot.moduleApi('chat.uxLayout').syncScrollBottomButton();
            }, atBottom);
            const readComposerLayout = () => Promise.all([composer.boundingBox(), input.boundingBox()]);
            await scrollHistory(true);
            assert.equal(await returnToLatest.isVisible(), false);
            const before = await readComposerLayout();
            await scrollHistory(false);
            assert.equal(await returnToLatest.isVisible(), true);
            assert.deepEqual(await readComposerLayout(), before, '回到最新出现时，输入框和正文输入区的位置与尺寸应保持稳定');
        };
        const checkDesktopPosition = async () => {
            const [button, message, history] = await Promise.all([
                readArrowButtonBox(),
                page.locator('#message-container .message.assistant').first().boundingBox(),
                page.locator('#message-container').boundingBox()
            ]);
            assert.ok(button.x >= message.x + message.width + 4, '回到最新应位于正文右侧');
            assert.ok(button.x + button.width <= history.x + history.width, '回到最新应留在对话区域内');
        };
        const checkButtonBesideInput = async () => {
            const [button, composerBox, inputBox] = await Promise.all([
                readArrowButtonBox(), composer.boundingBox(), input.boundingBox()
            ]);
            assert.ok(button.x >= inputBox.x + inputBox.width && button.x + button.width <= composerBox.x + composerBox.width,
                '侧边空间不足时，按钮应位于输入行右侧并避开文本区');
            assert.ok(button.y >= inputBox.y && button.y + button.height <= inputBox.y + inputBox.height,
                '按钮应与文本区同行并避开底部工具栏');
        };
        await checkDesktopPosition();
        await page.evaluate(() => window.Pivot.moduleApi('chat.uxLayout').applyWideLayout(true, { persist: false }));
        await checkDesktopPosition();
        await page.evaluate(() => window.Pivot.moduleApi('chat.uxLayout').applyWideLayout(false, { persist: false }));
        await page.locator('#chat-outline-toggle-btn').click();
        await checkDesktopPosition();

        // 宽屏和目录同时开启时，收起左侧栏会给正文右侧腾出放箭头的空间。
        await page.setViewportSize({ width: 1643, height: 900 });
        await page.locator('#chat-layout-width-btn').click();
        await checkStableComposer();
        await checkButtonBesideInput();
        await page.evaluate(() => document.querySelector('.sidebar').classList.add('collapsed'));
        await checkStableComposer();
        await checkDesktopPosition();
        const [desktopButton, outline] = await Promise.all([
            returnToLatest.boundingBox(), page.locator('#chat-outline-drawer').boundingBox()
        ]);
        assert.ok(desktopButton.x + desktopButton.width <= outline.x, '回到最新应留在目录左侧');

        // 点击「回到最新」后恢复自动跟随
        await returnToLatest.click();
        const resumed = await page.evaluate(() => {
            const container = document.getElementById('message-container');
            const bodies = container.querySelectorAll('.message.assistant .text-body');
            const latestBody = bodies[bodies.length - 1];
            const statsEl = latestBody.closest('.message-content').querySelector('.message-stats') || document.createElement('div');
            const near = window.isMessageContainerNearBottom();
            window.renderStreamingAssistantContent(latestBody, statsEl, latestBody.textContent + '\n\n恢复跟随后的最新流式段落。', 320, Date.now() - 1000);
            window.keepMessageContainerPinnedToBottom(near);
            window.Pivot.moduleApi('chat.scroll').followBottomIfPinned(48);
            return {
                paused: window.Pivot.moduleApi('chat.scroll').isAutoFollowPaused(),
                distanceFromBottom: Math.round(container.scrollHeight - container.scrollTop - container.clientHeight)
            };
        });
        assert.equal(resumed.paused, false, '点击回到最新后应恢复自动跟随');
        assert.ok(resumed.distanceFromBottom <= 4, `恢复跟随后应贴紧底部，实际距底 ${resumed.distanceFromBottom}px`);

        await page.locator('#chat-outline-close-btn').click();
        await page.setViewportSize({ width: 390, height: 844 });
        await checkStableComposer();
        await page.evaluate(() => {
            window.Pivot.legacy._mockBusy = false;
            window.Pivot.moduleApi('chat.uxLayout').syncScrollBottomButton();
        });
        assert.equal(await returnToLatest.getAttribute('title'), '回到最新回复');
        assert.equal(await streamingDot.isVisible(), false);
        await checkButtonBesideInput();
    } finally {
        await page.close();
    }
});

test('聊天输入栏保留自动增高和快捷触发，简化模型、附件和输入提示', async () => {
    const page = await createChatHarness(1440, 'dark');
    try {
        // 1. 初始空态：发送按钮弱化、场景芯片显示、元信息提示 Enter 发送
        const initial = await page.evaluate(() => ({
            sendEmpty: document.getElementById('send-btn').classList.contains('is-send-empty'),
            metaText: document.getElementById('chat-composer-meta').textContent.trim(),
            shortcutsVisible: !document.getElementById('chat-scene-shortcuts').hidden
                && getComputedStyle(document.getElementById('chat-scene-shortcuts')).display === 'flex',
            hasChevron: Boolean(document.querySelector('#model-selector-btn .model-selector-chevron')),
            hasExpand: Boolean(document.getElementById('chat-composer-expand-btn')),
            borders: ['chat-tools-menu-btn', 'model-selector-btn'].map(id => getComputedStyle(document.getElementById(id)).borderTopWidth)
        }));
        assert.equal(initial.sendEmpty, true);
        assert.equal(initial.metaText, 'Enter 发送');
        assert.equal(initial.shortcutsVisible, true);
        assert.equal(initial.hasChevron, false);
        assert.equal(initial.hasExpand, false);
        assert.deepEqual(initial.borders, ['0px', '0px']);

        if (process.env.CHAT_UX_SHOT_DIR) {
            fs.mkdirSync(process.env.CHAT_UX_SHOT_DIR, { recursive: true });
            await page.screenshot({ path: path.join(process.env.CHAT_UX_SHOT_DIR, 'chat-composer-dark-empty.png') });
        }

        // 2. 点击场景快捷芯片填入模板，同步点亮发送按钮、更新字数并收起场景芯片
        await page.locator('.chat-scene-chip[data-scene-prompt]').first().click();
        const afterChip = await page.evaluate(() => ({
            value: document.getElementById('user-input').value,
            sendEmpty: document.getElementById('send-btn').classList.contains('is-send-empty'),
            metaText: document.getElementById('chat-composer-meta').textContent.trim(),
            shortcutsHidden: document.getElementById('chat-scene-shortcuts').hidden
        }));
        assert.ok(afterChip.value.includes('核心结论'));
        assert.equal(afterChip.sendEmpty, false);
        assert.match(afterChip.metaText, /^\d+ 字$/);
        assert.equal(afterChip.shortcutsHidden, true);

        // 3. 点击 / 按钮无需先输入 / 也可打开快捷提示词菜单，点击 @ 按钮打开知识库/工具选择器
        await page.locator('#chat-slash-trigger-btn').click();
        await page.waitForFunction(() => !document.getElementById('chat-slash-menu').hidden);
        await page.locator('#chat-mention-trigger-btn').click();
        await page.waitForFunction(() => !document.getElementById('chat-route-mention-menu').hidden);
        assert.equal(await page.evaluate(() => document.getElementById('chat-slash-menu').hidden), true);

        // 只有附件时也允许发送，但输入栏只统计文字。
        await page.locator('#chat-mention-trigger-btn').click();
        const composer = await page.evaluate(() => {
            const api = window.Pivot.moduleApi('chat.uxComposer');
            const input = document.getElementById('user-input');
            const meta = document.getElementById('chat-composer-meta');
            window.Pivot.legacy.pendingAttachments = [{ name: '材料.pdf' }, { name: '截图.png' }];
            input.value = '';
            api.resizeComposerInput();
            const result = {
                onlyFiles: meta.textContent,
                startHeight: input.offsetHeight,
                sendEmpty: document.getElementById('send-btn').classList.contains('is-send-empty'),
                shortcutsHidden: document.getElementById('chat-scene-shortcuts').hidden
            };
            input.value = '分析附件';
            api.resizeComposerInput();
            result.withText = meta.textContent;
            input.value = '自动增高\n'.repeat(24);
            api.resizeComposerInput();
            result.maxHeight = input.offsetHeight;
            input.value = '';
            api.resizeComposerInput();
            result.minHeight = input.offsetHeight;
            return result;
        });
        assert.equal(composer.onlyFiles, '');
        assert.equal(composer.sendEmpty, false);
        assert.equal(composer.shortcutsHidden, true);
        assert.equal(composer.withText, '4 字');
        assert.equal(composer.maxHeight, 240);
        assert.ok(composer.startHeight >= 50 && composer.startHeight < composer.maxHeight);
        assert.equal(composer.minHeight, composer.startHeight);

        // 4. 生成态反馈：渐变流光描边 + 分阶段律动胶囊（连接模型 -> 深度思考 -> 生成回复 -> 排队输入 -> 恢复空闲）
        const genStates = await page.evaluate(() => {
            window.Pivot.legacy.pendingAttachments = [];
            const wrapper = document.querySelector('.chat-workspace-view .input-wrapper');
            const input = document.getElementById('user-input');
            const meta = document.getElementById('chat-composer-meta');
            const originalGenerations = window.Pivot.moduleApi('chat.generations');
            let mockBusy = true;
            let mockPhase = 'sending';
            window.Pivot.exposeModule('chat.generations', {
                ...originalGenerations,
                busy: () => mockBusy,
                phase: () => mockPhase
            });
            const snapshot = () => ({
                isGenerating: wrapper.classList.contains('is-generating'),
                isThinking: wrapper.classList.contains('is-thinking'),
                metaGenerating: meta.classList.contains('is-generating-meta'),
                metaText: meta.textContent.trim(),
                placeholder: input.getAttribute('placeholder') || ''
            });

            document.dispatchEvent(new window.CustomEvent('pivot:chat-generation-state', { detail: { busy: true } }));
            const sending = snapshot();

            mockPhase = 'generating';
            const assistantContent = window.appendMessage('assistant', '', 999);
            const body = assistantContent.querySelector('.text-body');
            const stats = assistantContent.querySelector('.message-stats') || document.createElement('div');
            window.renderStreamingAssistantContent(body, stats, '<thought>分析问题中', 12, Date.now() - 500);
            const thinking = snapshot();

            window.renderStreamingAssistantContent(body, stats, '<thought>分析完成</thought>\n\n正式回复开始', 36, Date.now() - 900);
            const answering = snapshot();

            input.value = '追问一句';
            window.Pivot.moduleApi('chat.uxComposer').syncComposerState();
            const queueing = snapshot();

            input.value = '';
            mockBusy = false;
            mockPhase = '';
            document.dispatchEvent(new window.CustomEvent('pivot:chat-generation-state', { detail: { busy: false } }));
            const idle = snapshot();
            window.Pivot.exposeModule('chat.generations', originalGenerations);
            return { sending, thinking, answering, queueing, idle };
        });
        assert.equal(genStates.sending.isGenerating, true);
        assert.equal(genStates.sending.metaGenerating, true);
        assert.equal(genStates.sending.metaText, '正在连接模型');
        assert.match(genStates.sending.placeholder, /加入排队/);
        assert.equal(genStates.thinking.isThinking, true);
        assert.equal(genStates.thinking.metaText, '正在深度思考');
        assert.equal(genStates.answering.isThinking, false);
        assert.equal(genStates.answering.metaText, '正在生成回复');
        assert.equal(genStates.queueing.metaText, '4 字 · Enter 排队');
        assert.equal(genStates.idle.isGenerating, false);
        assert.equal(genStates.idle.metaGenerating, false);
        assert.equal(genStates.idle.metaText, 'Enter 发送');
        assert.match(genStates.idle.placeholder, /输入消息/);
    } finally {
        await page.close();
    }
});
