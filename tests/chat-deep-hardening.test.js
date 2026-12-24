'use strict';
/* global window, document, getComputedStyle, Event, KeyboardEvent */

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');

const { extractStreamPayload, createStreamAccumulator } = require('../server/streaming');
const { sanitizeUserVisibleText } = require('../server/llm');
const { createRetainedChatResponse, closeUnclosedThoughtTags } = require('../server/services/chat-response-retention');
const { fitMessagesToContextBudget } = require('../server/services/context-budget');
const { normalizeChatError } = require('../server/services/chat-errors');
const { limitVisionImages } = require('../server/services/chat-vision');
const { presentKnowledgeSessions } = require('../server/services/chat-knowledge-history');
const { softDeleteMessageTurn } = require('../server/repositories/sessions');
const voiceText = require('../client/chat/voice-text');

test('流式解析兼容空 reasoning_content、delta.reasoning 与同帧双通道输出', () => {
    // 1. reasoning_content 为空字符串时不得吞掉同帧正文 delta.content
    const emptyReasoning = extractStreamPayload({
        choices: [{ delta: { reasoning_content: '', content: '正式正文' } }]
    });
    assert.equal(emptyReasoning.isThought, false);
    assert.equal(emptyReasoning.delta, '正式正文');

    // 2. 支持 OpenRouter / DeepSeek 兼容的 delta.reasoning 字段
    const altReasoning = extractStreamPayload({
        choices: [{ delta: { reasoning: '分步推导中' } }]
    });
    assert.equal(altReasoning.isThought, true);
    assert.equal(altReasoning.delta, '分步推导中');

    // 3. 同帧同时存在非空 reasoning_content 与 content 时顺序拆分为两段，不丢任一通道
    const dual = extractStreamPayload({
        choices: [{ delta: { reasoning_content: '思考片段', content: '可见答案' } }]
    });
    assert.ok(Array.isArray(dual.segments));
    assert.equal(dual.segments.length, 2);
    assert.deepEqual(dual.segments[0], { delta: '思考片段', isThought: true });
    assert.deepEqual(dual.segments[1], { delta: '可见答案', isThought: false });

    const acc = createStreamAccumulator({ includeThoughtTags: true });
    acc.pushJson({ choices: [{ delta: { reasoning_content: '先推理', content: '再回答' } }] });
    acc.pushJson({ choices: [{ delta: { reasoning_content: '', content: '补充结论' } }] });
    acc.finish();
    assert.equal(acc.getContent(), '<thought>先推理</thought>再回答补充结论');
});

test('sanitizeUserVisibleText 与回复保留器按开关保护思考块并在异常中断时原子落库', async () => {
    const raw = '<thought>内部推理</thought>正式结论\nPIVOT_WORLD_STATE_BEGIN\nsecret\nPIVOT_WORLD_STATE_END';
    // 默认模式继续剥离思考块与内部区块（兼容 Agent 调用方）
    assert.equal(sanitizeUserVisibleText(raw), '正式结论');
    // 开启思考展示时保留思考块，同时仍剥离内部控制区块
    assert.equal(sanitizeUserVisibleText(raw, { preserveThought: true }), '<thought>内部推理</thought>正式结论');
    assert.equal(closeUnclosedThoughtTags('<thought>思考到一半'), '<thought>思考到一半</thought>');

    // 中止时自动闭合未闭合的 <thought> 标签，并保留已生成思考与正文
    const abortRes = new EventEmitter();
    abortRes.writableEnded = false;
    const abortSaved = [];
    const abortWriter = createRetainedChatResponse({
        res: abortRes,
        enabled: true,
        preserveThought: () => true,
        options: () => ({ sessionId: 's-abort', userId: 1 }),
        persist: async (payload) => {
            abortSaved.push(payload);
            return { assistantMessageId: 101 };
        }
    });
    abortWriter.capture(JSON.stringify({ content: '<thought>思考到一半' }));
    abortRes.emit('close');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(abortSaved.length, 1);
    assert.match(abortSaved[0].assistantContent, /<thought>思考到一半<\/thought>/);
    assert.match(abortSaved[0].assistantContent, /生成已中止/);

    // 异常/超时中断时 persistPartialOnError 原子保存已生成正文且只保存一次
    const errRes = new EventEmitter();
    errRes.writableEnded = false;
    const partialSaved = [];
    const emittedEvents = [];
    const errWriter = createRetainedChatResponse({
        res: errRes,
        enabled: true,
        preserveThought: false,
        options: () => ({ sessionId: 's-err', userId: 1 }),
        persist: async (payload) => {
            partialSaved.push(payload);
            return { assistantMessageId: 202 };
        }
    });
    errWriter.capture(JSON.stringify({ content: '已经输出的前半段答案' }));
    const first = await errWriter.persistPartialOnError({
        reasonText: '响应空闲超时，以上为已生成内容',
        code: 'MODEL_STREAM_IDLE_TIMEOUT',
        writeSse: (payload) => emittedEvents.push(payload)
    });
    const second = await errWriter.persistPartialOnError({ reasonText: '重复调用' });
    assert.equal(first?.assistantMessageId, 202);
    assert.equal(second, null);
    assert.equal(partialSaved.length, 1);
    assert.match(partialSaved[0].assistantContent, /已经输出的前半段答案/);
    assert.ok(emittedEvents.some(item => item.includes('"assistant_error"') && item.includes('"partial":true') && item.includes('202')));
});

test('上下文预算固定核心系统提示词，不因包含 MCP 或工具关键词而误删', () => {
    const coreSystem = {
        role: 'system',
        content: '你是企业助手，请遵守安全准则。可用 MCP 工具: 请先确认授权后再执行。'
    };
    const oldHistory = Array.from({ length: 12 }, (_, index) => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `历史对话第 ${index + 1} 轮：${'测试长文本内容'.repeat(180)}`
    }));
    const latestUser = { role: 'user', content: '请总结最新结论' };

    const result = fitMessagesToContextBudget([coreSystem, ...oldHistory, latestUser], {
        max_input_tokens: 1200,
        max_tokens: 200
    });

    assert.equal(result.messages[0].role, 'system');
    assert.equal(result.messages[0].content, coreSystem.content);
    assert.equal(result.messages[result.messages.length - 1].content, latestUser.content);
    assert.ok(result.metadata.droppedMessages > 0, '预算紧张时应裁剪历史消息而非核心系统提示词');
});

test('normalizeChatError 覆盖 403、内容审核、超时、连接重置、网关 502 及 HTML 网页过滤', () => {
    const forbidden = normalizeChatError({ error: '请求失败', detail: 'Access denied', statusCode: 403 });
    assert.equal(forbidden.code, 'FORBIDDEN');
    assert.equal(forbidden.retryable, false);

    const filtered = normalizeChatError({ error: '模型响应异常', detail: 'data_inspection_failed', statusCode: 400 });
    assert.equal(filtered.code, 'CONTENT_FILTERED');
    assert.equal(filtered.retryable, false);

    const timeout = normalizeChatError({ error: '请求失败', detail: 'timeout of 30000ms exceeded' });
    assert.equal(timeout.code, 'UPSTREAM_TIMEOUT');
    assert.equal(timeout.retryable, true);

    const reset = normalizeChatError({ error: '流读取异常', detail: 'socket hang up' });
    assert.equal(reset.code, 'UPSTREAM_CONNECTION_RESET');
    assert.equal(reset.retryable, true);

    const badGateway = normalizeChatError({ error: '模型响应异常', detail: '<html><body>502 Bad Gateway</body></html>', statusCode: 502 });
    assert.equal(badGateway.code, 'UPSTREAM_HTTP_502');
    assert.equal(badGateway.retryable, true);
    assert.doesNotMatch(badGateway.detailText, /<html/i);

    const htmlFallback = normalizeChatError({ error: '模型响应异常', detail: '<!DOCTYPE html><html>Nginx Error</html>', statusCode: 500 });
    assert.doesNotMatch(htmlFallback.detailText, /<!DOCTYPE/i);
});

test('limitVisionImages 按最新消息优先分配图片额度，旧消息图片被降级为占位', () => {
    const { getMaxImagesPerMessage } = require('../server/image-safety');
    const maxImages = getMaxImagesPerMessage();
    const oldParts = [
        { type: 'text', text: '第1轮图片' },
        ...Array.from({ length: maxImages + 1 }, (_, i) => ({
            type: 'image_url',
            image_url: { url: `data:image/png;base64,OLD${i + 1}` }
        }))
    ];
    const messages = [
        { role: 'user', content: oldParts },
        {
            role: 'user',
            content: [
                { type: 'text', text: '最新一轮图片' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,NEW1' } }
            ]
        }
    ];
    const limited = limitVisionImages(messages);
    const oldImages = limited[0].content.filter(part => part.type === 'image_url');
    const newImages = limited[1].content.filter(part => part.type === 'image_url');
    assert.equal(newImages.length, 1);
    assert.equal(newImages[0].image_url.url, 'data:image/png;base64,NEW1');
    assert.equal(oldImages.length, Math.max(0, maxImages - 1));
});

test('语音文本转换剥离思考块/代码块/Markdown，且实时语音流式分片过滤思考过程', async () => {
    const spoken = voiceText.toSpokenText('<thought>内部推理</thought>\n## 标题\n**重点**见 [文档](https://example.com) 与 ```js\nconsole.log(1)\n```');
    assert.doesNotMatch(spoken, /内部推理/);
    assert.doesNotMatch(spoken, /https?:\/\//);
    assert.doesNotMatch(spoken, /\*\*|##/);
    assert.match(spoken, /重点/);
    assert.match(spoken, /代码片段已省略/);

    // 测试 realtime-voice.js 跨分片过滤 <think> 标签
    const spokenQueue = [];
    const modules = {
        'chat.voiceText': voiceText,
        'chat.serverVoiceSynthesis': {
            speak(text, hooks) {
                spokenQueue.push(text);
                hooks?.onstart?.();
                hooks?.onend?.();
            },
            cancel() {},
            async capabilities() { return { available: true }; }
        },
        'chat.voicePlatform': {
            language: () => 'zh-CN',
            availability: () => '',
            async prepareRecognition() {
                return { lang: 'zh-CN', start() { this.onstart?.(); }, abort() {} };
            }
        },
        'chat.execution': { stopVoiceRequest() {} },
        'chat.memoryActions': { stopChatVoiceInput() {} }
    };
    const sandbox = {
        window: {
            Pivot: {
                legacy: { pendingAttachments: [], sendMessage: async () => {} },
                moduleApi: (name) => modules[name] || {},
                exposeModule: (name, api) => { modules[name] = api; }
            }
        },
        document: {
            getElementById: () => null,
            addEventListener() {}
        },
        navigator: { language: 'zh-CN', mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } },
        API_BASE: '/api',
        currentSessionId: 's1',
        apiFetch: async () => ({ ok: true, json: async () => ({ voiceSession: { id: 'vs-1' } }) }),
        showToast() {},
        addEventListener() {},
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        Event: class Event {},
        console
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'client/chat/realtime-voice.js'), 'utf8'), sandbox, { filename: 'realtime-voice.js' });
    const rv = modules['chat.realtimeVoice'];
    await rv.startRealtimeVoice();
    rv.handleAssistantDelta('<thi', 'vs-1');
    rv.handleAssistantDelta('nk>秘密推导步骤。不应该被朗读。</th', 'vs-1');
    rv.handleAssistantDelta('ink>最终结论已经完成。', 'vs-1');
    rv.flushAssistantSpeech('', 'vs-1');
    rv.stopRealtimeVoice();
    assert.ok(spokenQueue.length > 0);
    assert.ok(spokenQueue.every(line => !line.includes('秘密推导')));
    assert.ok(spokenQueue.some(line => line.includes('最终结论已经完成')));
});

test('presentKnowledgeSessions 使用单次批量查询消除 N+1 并正确隔离不可用来源会话', async () => {
    let batchCalls = 0;
    const sessions = Array.from({ length: 8 }, (_, idx) => ({ id: `s-${idx + 1}`, title: `会话 ${idx + 1}` }));
    const result = await presentKnowledgeSessions(sessions, { id: 42 }, {
        deps: {
            readBatch: async (ids, uid) => {
                batchCalls += 1;
                assert.equal(ids.length, 8);
                assert.equal(uid, 42);
                return [
                    { session_id: 's-1', id: 1, role: 'assistant', is_summary: 0, route_metadata: '{}', agent_run_id: null },
                    { session_id: 's-3', id: 2, role: 'assistant', is_summary: 0, route_metadata: JSON.stringify({ rag: { grounding: { accepted: true, sourceCount: 1 } } }), agent_run_id: null }
                ];
            }
        }
    });
    assert.equal(batchCalls, 1, '侧边栏批量血缘校验应只触发 1 次批量查询而非 N+1');
    assert.equal(result.length, 8);
    assert.equal(result[0].title, '会话 1');
    assert.equal(result[2].title, '资料来源不可用的会话');
});

test('softDeleteMessageTurn 支持单删与编辑重发级联截断后续轮次', async () => {
    const executed = [];
    const mockTrx = {
        queryOne: async () => ({ id: 10, session_id: 's-edit' }),
        query: async (sql, params) => sql.includes('FOR UPDATE') ? (params[3] ? [{ id: 10 }, { id: 11 }, { id: 12 }] : [{ id: 10 }]) : [],
        execute: async (sql, params) => {
            executed.push({ sql, params });
            return sql.includes('deleted_by_user') ? params[3].length : 0;
        }
    };
    const single = await softDeleteMessageTurn(mockTrx, { messageId: 10, userId: 7, cascadeAfter: false, now: '2026-12-07 12:00:00' });
    assert.deepEqual(single, { deletedIds: [10], changes: 1 });
    const cascade = await softDeleteMessageTurn(mockTrx, { messageId: 10, userId: 7, cascadeAfter: true, now: '2026-12-07 12:00:00' });
    assert.deepEqual(cascade, { deletedIds: [10, 11, 12], changes: 3 });
    assert.deepEqual(executed.filter(item => item.sql.includes('deleted_by_user')).map(item => item.params[3]), [[10], [10, 11, 12]]);
});

test('浏览器验证 Mermaid 防裁切与防误触发灯箱、移动端侧栏抽屉、暗色浅页可读性、流式卡片保活与虚拟列表删除不复活', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
        const context = await browser.newContext({
            viewport: { width: 1280, height: 860 },
            colorScheme: 'dark'
        });
        const page = await context.newPage();

        const themeCss = fs.readFileSync(path.join(ROOT, 'client/common/styles/theme.css'), 'utf8');
        const shellCss = fs.readFileSync(path.join(ROOT, 'client/chat/chat.shell.css'), 'utf8');
        const dompurifyJs = fs.readFileSync(path.join(ROOT, 'client/common/vendor/purify.min.js'), 'utf8');
        const safeHtmlJs = fs.readFileSync(path.join(ROOT, 'client/chat/safe-html.js'), 'utf8');
        const markedJs = fs.readFileSync(path.join(ROOT, 'client/common/vendor/marked.min.js'), 'utf8');
        const renderJs = fs.readFileSync(path.join(ROOT, 'client/chat/render.js'), 'utf8');
        const renderMessagesJs = fs.readFileSync(path.join(ROOT, 'client/chat/render-messages.js'), 'utf8');
        const renderAttachmentPreviewsJs = fs.readFileSync(path.join(ROOT, 'client/chat/render-attachment-previews.js'), 'utf8');
        const streamingErrorsJs = fs.readFileSync(path.join(ROOT, 'client/chat/engine-streaming-errors.js'), 'utf8');
        const streamingJs = fs.readFileSync(path.join(ROOT, 'client/chat/engine-streaming.js'), 'utf8');
        const virtualizerJs = fs.readFileSync(path.join(ROOT, 'client/chat/message-virtualizer.js'), 'utf8');
        const sidebarSearchJs = fs.readFileSync(path.join(ROOT, 'client/chat/sidebar-search.js'), 'utf8');
        const sidebarJs = fs.readFileSync(path.join(ROOT, 'client/chat/sidebar.js'), 'utf8');
        const uiJs = fs.readFileSync(path.join(ROOT, 'client/chat/ui.js'), 'utf8');
        const chartsJs = fs.readFileSync(path.join(ROOT, 'client/chat/render-charts.js'), 'utf8');
        const mainJs = fs.readFileSync(path.join(ROOT, 'client/chat/app/main.js'), 'utf8');

        const svgDataUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
            '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="320"><rect width="640" height="320" fill="#10a37f"/></svg>'
        );

        await page.setContent(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>${themeCss}\n${shellCss}</style>
</head>
<body class="light-mode">
<div id="app">
  <aside class="sidebar collapsed">
    <div id="session-list"></div>
  </aside>
  <main class="chat-main">
    <div id="message-container" style="height: 420px; overflow-y: auto;">
      <div class="message assistant">
        <div class="message-content" style="width: 720px;">
          <section class="mermaid-card code-block" data-mermaid-card data-code-language="mermaid" data-mermaid-pending="false">
            <div class="mermaid-preview">
              <img id="test-mermaid-img" class="mermaid-image" src="${svgDataUrl}" alt="流程图预览">
            </div>
            <div class="mermaid-source hidden"><pre><code class="language-mermaid">graph TD;A-->B;</code></pre></div>
          </section>
          <div id="stream-body" class="text-body"></div>
          <div id="stream-stats" class="message-stats"></div>
        </div>
      </div>
    </div>
  </main>
</div>
<div id="image-viewer-modal" class="hidden"><span class="close-viewer">&times;</span><img id="viewer-img" src=""></div>
<div id="attachment-preview" class="hidden"></div>
<input id="model-selector" type="hidden" value="1">
<span id="selected-model-name"></span>
<button id="context-usage-pill" type="button" class="btn-secondary"><span id="context-usage-ring"></span></button>
<textarea id="user-input"></textarea>
</body>
</html>`);

        // 1. 验证系统 prefers-color-scheme: dark 下 light-mode 页面文本仍为深色（非白字白底）
        const bodyTextColor = await page.evaluate(() => getComputedStyle(document.body).color);
        assert.notEqual(bodyTextColor, 'rgb(236, 236, 241)', 'light-mode 页面不应继承暗黑浅色文字');

        // 1.5 验证浅色主题下代码块外框、工具栏与代码区采用浅色语义底色（非黑底黑栏）
        const lightCodeColors = await page.evaluate(() => {
            const box = document.createElement('div');
            box.className = 'code-block';
            box.innerHTML = '<div class="code-toolbar"><span class="code-language">bash</span></div><pre><code class="hljs">echo hi</code></pre>';
            document.getElementById('message-container').appendChild(box);
            const result = {
                blockBg: getComputedStyle(box).backgroundColor,
                toolbarBg: getComputedStyle(box.querySelector('.code-toolbar')).backgroundColor,
                preBg: getComputedStyle(box.querySelector('pre')).backgroundColor,
                codeColor: getComputedStyle(box.querySelector('code')).color
            };
            box.remove();
            return result;
        });
        assert.notEqual(lightCodeColors.blockBg, 'rgb(11, 18, 32)');
        assert.notEqual(lightCodeColors.toolbarBg, 'rgb(30, 41, 59)');
        assert.notEqual(lightCodeColors.preBg, 'rgb(11, 18, 32)');
        assert.equal(lightCodeColors.codeColor, 'rgb(55, 65, 81)');

        // 1.6 验证在 <body class="light-mode"> 上显式切换 .dark-mode 时，--surface/--bg-main/--text-main 仍正确进入暗色主题
        const explicitDarkTokens = await page.evaluate(() => {
            document.body.classList.add('dark-mode');
            const probe = document.createElement('div');
            probe.style.backgroundColor = 'var(--surface)';
            probe.style.color = 'var(--text-main)';
            document.body.appendChild(probe);
            const result = {
                surface: getComputedStyle(probe).backgroundColor,
                text: getComputedStyle(probe).color
            };
            probe.remove();
            document.body.classList.remove('dark-mode');
            return result;
        });
        assert.notEqual(explicitDarkTokens.surface, 'rgb(255, 255, 255)', '显式开启 body.dark-mode 时 --surface 应为暗色背景');
        assert.equal(explicitDarkTokens.text, 'rgb(236, 236, 241)', '显式开启 body.dark-mode 时 --text-main 应为浅色文字');

        // 2. 验证 Mermaid 图形不被 .message-content img 强制裁切到 200x140
        const mermaidBox = await page.locator('#test-mermaid-img').boundingBox();
        assert.ok(mermaidBox && mermaidBox.width > 400, `Mermaid 图形宽度应大于 400px，实际：${mermaidBox?.width}`);
        assert.ok(mermaidBox && mermaidBox.height > 200, `Mermaid 图形高度应大于 200px，实际：${mermaidBox?.height}`);

        // 注入模块命名空间并运行客户端脚本
        await page.evaluate(() => {
            window.Pivot = {
                modules: {},
                legacy: {
                    currentUser: { id: 'u1' },
                    currentSessionId: 's1',
                    pendingAttachments: [],
                    teardownPivotCharts() {},
                    renderPivotCharts() {},
                    scrollMessagesToBottom() {}
                },
                exposeModule(name, api, aliases = []) {
                    this.modules[name] = { ...(this.modules[name] || {}), ...api };
                    const entries = Array.isArray(aliases)
                        ? aliases.map(key => [key, key])
                        : Object.entries(aliases || {});
                    for (const [k, v] of entries) this.legacy[v] = this.modules[name][k];
                },
                moduleApi(name) {
                    return this.modules[name] || {};
                }
            };
            window.API_BASE = '/api';
            window.currentSessionId = 's1';
            window.apiFetch = async () => ({ ok: true, json: async () => ({ data: [], messages: [] }) });
            window.showToast = () => {};
            window.APP_COPYRIGHT = 'Pivot';
            window.Pivot.exposeModule('chat.codeFormats', {
                extensionForLanguage: (lang) => (lang === 'html' ? 'html' : '')
            });
            window.Pivot.exposeModule('chat.codePreview', {
                markup: (pending) => `<div class="code-preview-panel">${pending ? 'pending' : 'ready'}</div>`
            });
        });

        await page.addScriptTag({ content: dompurifyJs });
        await page.addScriptTag({ content: safeHtmlJs });
        await page.addScriptTag({ content: markedJs });
        await page.addScriptTag({ content: renderJs });
        await page.addScriptTag({ content: renderMessagesJs });
        await page.addScriptTag({ content: renderAttachmentPreviewsJs });
        await page.addScriptTag({ content: streamingErrorsJs });
        await page.addScriptTag({ content: streamingJs });
        await page.addScriptTag({ content: virtualizerJs });
        await page.addScriptTag({ content: sidebarSearchJs });
        await page.addScriptTag({ content: sidebarJs });
        await page.addScriptTag({ content: uiJs });
        await page.addScriptTag({ content: chartsJs });
        await page.addScriptTag({ content: mainJs });

        // 手动触发一次 DOMContentLoaded 模拟初始绑定
        await page.evaluate(() => document.dispatchEvent(new Event('DOMContentLoaded')));

        // 3. 点击 Mermaid 图片不应打开旧灯箱 #image-viewer-modal
        await page.locator('#test-mermaid-img').click();
        const modalStillHidden = await page.locator('#image-viewer-modal').evaluate(el => el.classList.contains('hidden'));
        assert.equal(modalStillHidden, true, '点击 Mermaid 图片不得误触发通用图片灯箱');

        // 4. 价格 $100 到 $200 不应误判为行内公式；空闭合 <think></think> 不渲染；非流式未闭合不加 .thinking
        const renderChecks = await page.evaluate(() => {
            window.katex = {
                renderToString: (expr) => `<span class="katex-mock">${expr}</span>`
            };
            const priceHtml = window.Pivot.legacy.renderMarkdown('价格在 $100 到 $200 之间，而公式 $x^2 + 1$ 与 \\(a+b\\) 应渲染');
            const emptyThinkHtml = window.Pivot.legacy.renderMarkdown('<think>   </think>只有正文');
            const unclosedStaticHtml = window.Pivot.legacy.renderMarkdown('<think>中途断流未闭合', { streaming: false });
            return { priceHtml, emptyThinkHtml, unclosedStaticHtml };
        });
        assert.doesNotMatch(renderChecks.priceHtml, /katex-mock">100/);
        assert.match(renderChecks.priceHtml, /katex-mock">x\^2 \+ 1/);
        assert.match(renderChecks.priceHtml, /katex-mock">a\+b/);
        assert.doesNotMatch(renderChecks.emptyThinkHtml, /thought-block/);
        assert.doesNotMatch(renderChecks.unclosedStaticHtml, /thought-block thinking/);
        assert.match(renderChecks.unclosedStaticHtml, /未完成/);

        // 5. 流式重渲染期间，已闭合的 HTML 预览卡片 DOM 节点原位保活不销毁
        const cardPreserved = await page.evaluate(() => {
            const body = document.getElementById('stream-body');
            const stats = document.getElementById('stream-stats');
            const streaming = window.Pivot.moduleApi('chat.streaming');
            const frame1 = '说明开始：\n```html\n<div>hello</div>\n```\n后续第1句';
            streaming.renderStreamingAssistantContent(body, stats, frame1, 20, Date.now() - 500);
            const card1 = body.querySelector('[data-code-preview][data-code-pending="false"]');
            if (!card1) return { ok: false, reason: 'card1 missing' };
            card1.dataset.liveMarker = 'alive-node';
            const frame2 = `${frame1}\n后续第2句继续流式输出`;
            streaming.renderStreamingAssistantContent(body, stats, frame2, 40, Date.now() - 1000);
            const card2 = body.querySelector('[data-code-preview][data-code-pending="false"]');
            return { ok: card1 === card2 && card2?.dataset.liveMarker === 'alive-node' };
        });
        assert.equal(cardPreserved.ok, true, '流式增量渲染时已完成预览卡片必须原位保留不重建');

        // 6. 虚拟列表删除消息后 removeRecord 彻底移除 + appendRecord/updateRecord + Mermaid 源码 Tab 记忆
        const virtualDeleteOk = await page.evaluate(() => {
            const v = window.Pivot.moduleApi('chat.messageVirtualizer');
            v.start({
                sessionId: 's1',
                records: [
                    { id: 1, role: 'user', content: '第一条' },
                    { id: 2, role: 'assistant', content: '待删除的第二条' },
                    { id: 3, role: 'user', content: '第三条' }
                ],
                page: { hasMore: false, beforeId: null }
            });
            const removed = v.removeRecord(2);
            const stillThere = Boolean(document.querySelector('#message-container .message[data-message-id="2"]'));
            const appended = v.appendRecord({ id: 4, role: 'assistant', content: '动态追加的新消息' });
            const updated = v.updateRecord(4, { content: '动态更新后的新消息' });
            const remaining = document.querySelectorAll('#message-container .message').length;
            v.stop();
            return { removed, stillThere, appendedOk: Boolean(appended), updated, remaining };
        });
        assert.deepEqual(virtualDeleteOk, { removed: true, stillThere: false, appendedOk: true, updated: true, remaining: 3 });

        const retained = await page.evaluate(async () => {
            const v = window.Pivot.moduleApi('chat.messageVirtualizer');
            const container = document.getElementById('message-container');
            v.start({ sessionId: 's1', records: Array.from({ length: 80 }, (_, i) => ({
                id: i + 1, role: i % 2 ? 'assistant' : 'user', content: String(i)
            })), page: { hasMore: false } });
            const question = container.querySelector('.message[data-message-id="79"]');
            const preview = document.createElement('div');
            preview.style.height = '3200px';
            question.after(preview);
            const release = v.trackEditPreview(question, preview);
            container.scrollTop = container.scrollHeight;
            v.updateRecord(78, { content: '触发列表重绘' });
            await new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
            const mounted = preview.isConnected && question.nextElementSibling === preview;
            release();
            const restored = !container.querySelector('.message-virtual-spacer-bottom').hidden;
            v.stop();
            return { mounted, restored };
        });
        assert.deepEqual(retained, { mounted: true, restored: true });

        // 7. 移动端窄屏（<= 720px）侧边栏抽屉可正常打开并可通过 Escape 关闭
        await page.setViewportSize({ width: 390, height: 844 });
        const mobileSidebar = await page.evaluate(() => {
            const api = window.Pivot.moduleApi('chat.sidebar');
            const opened = api.setChatSidebarDrawerOpen(true);
            const sidebar = document.querySelector('.sidebar');
            const isOpenAfterToggle = opened && !sidebar.classList.contains('collapsed');
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            const isClosedAfterEsc = sidebar.classList.contains('collapsed');
            return { isOpenAfterToggle, isClosedAfterEsc };
        });
        assert.deepEqual(mobileSidebar, { isOpenAfterToggle: true, isClosedAfterEsc: true });

        // 8. 块级增量渲染（已闭合段落原位不重建）+ 思考耗时展示 + 表格复制按钮 + KaTeX 选区提取
        await page.setViewportSize({ width: 1024, height: 800 });
        const advancedRender = await page.evaluate(() => {
            const container = document.getElementById('message-container');
            const body = document.createElement('div');
            body.className = 'text-body';
            const stats = document.createElement('div');
            stats.className = 'message-stats';
            container.append(body, stats);
            const streaming = window.Pivot.moduleApi('chat.streaming');
            streaming.renderStreamingAssistantContent(body, stats, '<thought>深度推理中', 5, Date.now() - 300);
            streaming.renderStreamingAssistantContent(body, stats, '<thought>深度推理中</thought>\n\n第一段已闭合。\n\n第二段流式输出', 20, Date.now() - 800);
            const firstP = body.querySelector('p');
            if (firstP) firstP.dataset.blockIdentity = 'same-p-node';
            streaming.renderStreamingAssistantContent(body, stats, '<thought>深度推理中</thought>\n\n第一段已闭合。\n\n第二段流式输出继续增长', 35, Date.now() - 1000);
            const firstPAfter = body.querySelector('p');
            const thoughtSummary = body.querySelector('.thought-summary')?.textContent || '';
            const tableHtml = window.Pivot.legacy.renderMarkdown('| 列A | 列B |\n| --- | --- |\n| 1 | 2 |');
            return {
                sameParagraphNode: firstP === firstPAfter && firstPAfter?.dataset?.blockIdentity === 'same-p-node',
                hasThoughtDuration: /用时\s+\d+\.\ds/.test(thoughtSummary),
                hasTableCopyBtn: tableHtml.includes('table-copy-btn')
            };
        });
        assert.deepEqual(advancedRender, { sameParagraphNode: true, hasThoughtDuration: true, hasTableCopyBtn: true });

        // 9. 切模型即时重算上下文窗口 + 失败附件独立重试按钮 + 弱网错误一键重试 + 暗色图表配色 + 窄桌面操作栏防溢出
        const uxHardening = await page.evaluate(async () => {
            window.Pivot.legacy._cachedModels = [
                { id: '1', name: '大窗模型', max_input_tokens: 100000 },
                { id: '2', name: '小窗模型', max_input_tokens: 8000 }
            ];
            window.Pivot.legacy.updateContextUsage({ modelId: 1, activeTokens: 7600, totalTokens: 7600, effectiveThreshold: 100000, percent: 8, status: 'ok' });
            window.Pivot.legacy.refreshCurrentContextUsage = async () => {
                window.Pivot.legacy.updateContextUsage({ modelId: 2, activeTokens: 7600, totalTokens: 7600, effectiveThreshold: 8000, percent: 95, status: 'critical' });
            };
            window.Pivot.legacy.selectDropdownModel('2', false);
            const pill = document.getElementById('context-usage-pill');
            const switchedCritical = pill.classList.contains('is-critical') && pill.dataset.tooltip.includes('95%');

            window.Pivot.legacy.pendingAttachments = [{ name: 'report.pdf', kind: 'local', status: 'error', errorMessage: '网络超时' }];
            window.renderAttachmentPreviews();
            const hasRetryAttachmentBtn = Boolean(document.querySelector('[data-retry-attachment="0"]'));

            let retriedArgs = null;
            window.Pivot.legacy.sendMessage = async args => { retriedArgs = args; return true; };
            const errBody = document.createElement('div');
            document.getElementById('message-container').appendChild(errBody);
            window.Pivot.moduleApi('chat.streaming').renderRetryableChatError(errBody, '连接意外断开', { sessionId: 's1', regenerateMessageId: 77, retryable: true });
            errBody.querySelector('[data-chat-retry-session-id]').click();
            await Promise.resolve();
            const retryRequest = retriedArgs;

            // 暗色模式图表选项应读取深色语义变量
            document.body.classList.remove('light-mode');
            document.body.classList.add('dark-mode');
            document.body.style.setProperty('--text-main', 'rgb(241, 245, 249)');
            const opt = window.buildEchartsOptionFromPivotSpec({ title: '测试图', chartType: 'bar', labels: ['A'], series: [{ name: '销量', data: [10] }] });
            const darkChartColorOk = opt.title.textStyle.color === 'rgb(241, 245, 249)';

            // 窄桌面（1024px）消息操作栏在气泡内流式排列，不右侧溢出
            const sampleMsg = document.createElement('div');
            sampleMsg.className = 'message assistant';
            window.Pivot.legacy.PivotSafeHtml.setHtml(sampleMsg, '<div class="message-content"><div class="text-body">ok</div><div class="message-actions"><button type="button" class="action-btn btn-secondary">复制</button></div></div>');
            document.getElementById('message-container').appendChild(sampleMsg);
            const actionsStyle = getComputedStyle(sampleMsg.querySelector('.message-actions'));
            const actionsPosition = actionsStyle.position;
            const actionsLeft = actionsStyle.left;

            // 用户消息编辑重发流程
            let deleted = false;
            window.apiFetch = async (url, init) => {
                if (init?.method === 'DELETE') deleted = true;
                return { ok: true, json: async () => ({ success: true, deletedIds: [88, 89] }) };
            };
            window.Pivot.legacy.selectSession = async () => {};
            const composer = document.getElementById('user-input');
            composer.value = '另一个尚未发送的草稿';
            const userMsgContent = window.appendMessage('user', '原始提问内容', 88);
            const editBtn = userMsgContent.querySelector('[data-message-action="edit"]');
            editBtn.click();
            const textarea = userMsgContent.querySelector('.message-edit-textarea');
            const editorOpened = Boolean(textarea) && textarea.value === '原始提问内容';
            textarea.value = '修改后的新提问';
            userMsgContent.querySelector('.message-inline-editor-actions .btn-primary').click();
            await new Promise(resolve => setTimeout(resolve, 30));

            return {
                switchedCritical,
                hasRetryAttachmentBtn,
                retryRequest, editRequest: retriedArgs,
                darkChartColorOk,
                actionsPosition,
                actionsLeft,
                editorOpened,
                deleted,
                editedInputValue: document.getElementById('user-input').value
            };
        });
        assert.equal(uxHardening.switchedCritical, true);
        assert.equal(uxHardening.hasRetryAttachmentBtn, true);
        assert.equal(uxHardening.darkChartColorOk, true);
        assert.equal(uxHardening.actionsPosition, 'relative');
        assert.equal(uxHardening.actionsLeft, '0px');
        assert.equal(uxHardening.editorOpened, true);
        assert.equal(uxHardening.deleted, false);
        assert.deepEqual(uxHardening.retryRequest, { regenerate: true, regenerateMessageId: 77 });
        assert.deepEqual(uxHardening.editRequest, { editMessageId: '88', editedText: '修改后的新提问' });
        assert.equal(uxHardening.editedInputValue, '另一个尚未发送的草稿');
    } finally {
        await browser.close();
    }
});
