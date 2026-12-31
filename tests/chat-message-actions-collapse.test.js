const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function createMockDom() {
    class MockClassList {
        constructor(el) {
            this._el = el;
            this._set = new Set();
        }
        _syncFromString(str) {
            this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
        }
        _syncToString() {
            this._el._className = Array.from(this._set).join(' ');
        }
        add(...tokens) {
            tokens.forEach(token => { if (token) this._set.add(token); });
            this._syncToString();
        }
        remove(...tokens) {
            tokens.forEach(token => this._set.delete(token));
            this._syncToString();
        }
        toggle(token, force) {
            const shouldAdd = force === undefined ? !this._set.has(token) : Boolean(force);
            if (shouldAdd) this._set.add(token);
            else this._set.delete(token);
            this._syncToString();
            return shouldAdd;
        }
        contains(token) {
            return this._set.has(token);
        }
    }

    function attrToDatasetKey(attr) {
        return attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    }

    class MockElement {
        constructor(tagName = 'div') {
            this.tagName = String(tagName || 'div').toUpperCase();
            this.children = [];
            this.parentElement = null;
            this.attributes = new Map();
            this._className = '';
            this.classList = new MockClassList(this);
            this.dataset = new Proxy({}, {
                get: (_, prop) => this.attributes.get(`data-${String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase())}`),
                set: (_, prop, value) => {
                    this.attributes.set(`data-${String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase())}`, String(value));
                    return true;
                },
                deleteProperty: (_, prop) => {
                    this.attributes.delete(`data-${String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase())}`);
                    return true;
                }
            });
            this._innerHTML = '';
            this.scrollHeight = 0;
            this.isConnected = true;
            this.type = '';
            this.title = '';
        }
        get className() {
            return this._className;
        }
        set className(value) {
            this._className = String(value || '');
            this.classList._syncFromString(this._className);
        }
        setAttribute(name, value) {
            const key = String(name);
            const val = String(value);
            if (key === 'class') this.className = val;
            else if (key === 'title') this.title = val;
            else if (key === 'type') this.type = val;
            else this.attributes.set(key, val);
        }
        getAttribute(name) {
            const key = String(name);
            if (key === 'class') return this.className;
            if (key === 'title') return this.title;
            if (key === 'type') return this.type;
            return this.attributes.has(key) ? this.attributes.get(key) : null;
        }
        appendChild(child) {
            if (child.parentElement) child.remove();
            child.parentElement = this;
            this.children.push(child);
            return child;
        }
        append(...nodes) {
            nodes.forEach(node => this.appendChild(node));
        }
        insertBefore(child, reference) {
            if (!reference) return this.appendChild(child);
            if (child.parentElement) child.remove();
            const index = this.children.indexOf(reference);
            if (index < 0) return this.appendChild(child);
            child.parentElement = this;
            this.children.splice(index, 0, child);
            return child;
        }
        insertAdjacentElement(position, child) {
            if (!this.parentElement) return child;
            const siblings = this.parentElement.children;
            const index = siblings.indexOf(this);
            if (position === 'afterend') {
                return this.parentElement.insertBefore(child, siblings[index + 1] || null);
            }
            if (position === 'beforebegin') {
                return this.parentElement.insertBefore(child, this);
            }
            return child;
        }
        remove() {
            if (!this.parentElement) return;
            const index = this.parentElement.children.indexOf(this);
            if (index >= 0) this.parentElement.children.splice(index, 1);
            this.parentElement = null;
        }
        matches(selector) {
            return selector.split(',').map(part => part.trim()).filter(Boolean).some(part => {
                const clean = part.replace(/^:scope\s*>\s*/, '');
                const attrMatches = [...clean.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)];
                for (const [, attrName, expected] of attrMatches) {
                    const actual = this.attributes.get(attrName);
                    if (actual === undefined) return false;
                    if (expected !== undefined && actual !== expected) return false;
                }
                const withoutAttrs = clean.replace(/\[[^\]]+\]/g, '');
                const classes = withoutAttrs.split('.').filter(Boolean);
                for (const cls of classes) {
                    if (!this.classList.contains(cls)) return false;
                }
                return true;
            });
        }
        closest(selector) {
            let cur = this;
            while (cur) {
                if (cur.matches(selector)) return cur;
                cur = cur.parentElement;
            }
            return null;
        }
        querySelectorAll(selector) {
            const directOnly = selector.trim().startsWith(':scope >');
            const out = [];
            const walk = node => {
                for (const child of node.children) {
                    if (child.matches(selector)) out.push(child);
                    if (!directOnly) walk(child);
                }
            };
            walk(this);
            return out;
        }
        querySelector(selector) {
            return this.querySelectorAll(selector)[0] || null;
        }
        addEventListener() {}
    }

    function parseActionButtonsFromHtml(html) {
        const buttons = [];
        const re = /<button\b([^>]*)>([\s\S]*?)<\/button>/g;
        let match;
        while ((match = re.exec(html)) !== null) {
            const btn = new MockElement('button');
            const attrs = match[1];
            const attrRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
            let am;
            while ((am = attrRe.exec(attrs)) !== null) {
                const [, name, val = ''] = am;
                if (name.startsWith('data-')) btn.dataset[attrToDatasetKey(name)] = val;
                else btn.setAttribute(name, val);
            }
            btn._innerHTML = match[2];
            buttons.push(btn);
        }
        return buttons;
    }

    return { MockElement, parseActionButtonsFromHtml };
}

function loadChatUiModules() {
    const { MockElement, parseActionButtonsFromHtml } = createMockDom();
    const messageContainer = new MockElement('div');
    messageContainer.id = 'message-container';
    const docListeners = new Map();
    const modules = new Map();

    const documentStub = {
        readyState: 'complete',
        body: { dataset: { activeWorkspace: 'chat' } },
        getElementById: id => (id === 'message-container' ? messageContainer : null),
        createElement: tag => new MockElement(tag),
        querySelectorAll: selector => messageContainer.querySelectorAll(selector),
        querySelector: selector => messageContainer.querySelector(selector),
        addEventListener: (type, handler) => {
            if (!docListeners.has(type)) docListeners.set(type, []);
            docListeners.get(type).push(handler);
        },
        dispatchEvent(type) {
            const eventName = typeof type === 'string' ? type : type?.type;
            (docListeners.get(eventName) || []).forEach(fn => fn(typeof type === 'string' ? { type } : type));
        },
        dispatchClick(target) {
            const event = { target, stopPropagation() {}, preventDefault() {} };
            (docListeners.get('click') || []).forEach(fn => fn(event));
        }
    };

    const pivot = {
        legacy: {
            currentUser: { id: 1 },
            currentSessionId: 's-1',
            formatChatDateTime: () => '10:00',
            renderPivotCharts() {},
            PivotSafeHtml: {
                escapeHtml: value => String(value ?? ''),
                escapeAttr: value => String(value ?? '').replace(/"/g, '&quot;'),
                setHtml(el, html) {
                    el._innerHTML = String(html || '');
                    if (el.classList.contains('message')) {
                        const content = new MockElement('div');
                        content.className = 'message-content';
                        const body = new MockElement('div');
                        body.className = 'text-body';
                        const actions = new MockElement('div');
                        actions.className = 'message-actions';
                        const actionsMatch = el._innerHTML.match(/<div class="message-actions">([\s\S]*?)<\/div>/);
                        if (actionsMatch) {
                            parseActionButtonsFromHtml(actionsMatch[1]).forEach(btn => actions.appendChild(btn));
                        }
                        content.append(body, actions);
                        el.appendChild(content);
                    }
                }
            }
        },
        exposeModule(name, api) {
            modules.set(name, api);
        },
        moduleApi(name) {
            return modules.get(name) || {};
        }
    };

    const windowStub = {
        Pivot: pivot,
        localStorage: { getItem: () => null, setItem() {} },
        matchMedia: () => ({ matches: false }),
        addEventListener() {},
        setTimeout,
        clearTimeout
    };

    const context = vm.createContext({
        window: windowStub,
        document: documentStub,
        PivotSafeHtml: pivot.legacy.PivotSafeHtml,
        requestAnimationFrame: cb => cb(),
        setInterval: () => 0,
        clearInterval() {},
        setTimeout,
        clearTimeout,
        URLSearchParams,
        AbortController
    });

    for (const file of [
        'client/common/vendor/marked.min.js',
        'client/chat/render-markdown-emphasis.js',
        'client/chat/render.js',
        'client/chat/render-messages.js',
        'client/chat/chat-ux-advanced.js'
    ]) {
        vm.runInContext(fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8'), context, { filename: file });
    }

    return { context, documentStub, messageContainer, MockElement, pivot };
}

function actionKeys(actionsEl) {
    return actionsEl.children.map(btn => (
        btn.dataset.messageAction
        || (btn.dataset.replyVersions !== undefined ? 'reply-versions' : '')
        || btn.dataset.uxAdvAction
        || ''
    ));
}

test('助手回复操作按钮统一为纯图标，历史消息与流式补插均保持删除在更多之前', () => {
    const { context, documentStub } = loadChatUiModules();

    // 1. 历史加载的助手消息（带历史回答版本）
    const historyContent = context.appendMessage('assistant', '测试回答内容', 101, { replyRevision: 2 });
    documentStub.dispatchEvent('pivot:chat-session-updated');
    const historyActions = historyContent.querySelector('.message-actions');
    const historyVersionBtn = historyActions.querySelector('[data-reply-versions]');
    assert.ok(historyVersionBtn, '历史回答存在修订时应渲染回答版本按钮');
    assert.ok(historyVersionBtn.classList.contains('action-btn'), '回答版本按钮应复用统一的 action-btn 样式');
    assert.equal(historyVersionBtn.classList.contains('btn-xs'), false, '回答版本按钮不应再带 btn-xs 文字胶囊样式');
    assert.equal(historyVersionBtn.getAttribute('aria-label'), '回答版本');
    assert.equal(historyVersionBtn.getAttribute('title'), '回答版本');
    assert.match(historyVersionBtn._innerHTML, /^<svg\b[\s\S]*<\/svg>$/, '回答版本按钮应为纯图标');
    assert.deepEqual(
        actionKeys(historyActions),
        ['copy', 'handoff-apps', 'fork', 'regenerate', 'reply-versions', 'tts', 'delete', 'more'],
        '历史消息挂载朗读和更多按钮后，删除按钮应位于朗读之后、更多之前'
    );

    // 2. 流式新消息：先渲染无 id 消息 -> 注入朗读与更多 -> 落库后执行 setMessageActionId
    const streamEnv = loadChatUiModules();
    const streamContent = streamEnv.context.appendMessage('assistant', '流式回答', null, {});
    streamEnv.documentStub.dispatchEvent('pivot:chat-session-updated');
    const streamActions = streamContent.querySelector('.message-actions');
    streamEnv.context.setMessageActionId(streamContent, 305);
    assert.deepEqual(
        actionKeys(streamActions),
        ['copy', 'handoff-apps', 'fork', 'regenerate', 'tts', 'delete', 'more'],
        '流式消息补齐操作按钮后，删除按钮应稳定位于朗读之后、更多按钮之前'
    );
});

test('用户气泡超长文本自动折叠，支持展开/收起、编辑暂停与搜索自动展开', () => {
    const { documentStub, messageContainer, MockElement, pivot } = loadChatUiModules();
    const ux = pivot.moduleApi('chat.uxAdvanced');

    function createUserBubble({ withAttachment = false, scrollHeight = 420 } = {}) {
        const msg = new MockElement('div');
        msg.className = 'message user';
        msg.dataset.messageId = '11';
        const content = new MockElement('div');
        content.className = 'message-content';
        const textBody = new MockElement('div');
        textBody.className = 'text-body';
        const actions = new MockElement('div');
        actions.className = 'message-actions';

        let measureTarget = textBody;
        if (withAttachment) {
            const userBody = new MockElement('div');
            userBody.className = 'message-user-body';
            const files = new MockElement('div');
            files.className = 'message-attachments-group';
            const textWrap = new MockElement('div');
            textWrap.className = 'message-user-text';
            const inner = new MockElement('div');
            inner.className = 'user-message-text-body';
            inner.scrollHeight = scrollHeight;
            textWrap.appendChild(inner);
            userBody.append(files, textWrap);
            textBody.appendChild(userBody);
            measureTarget = inner;
        } else {
            textBody.scrollHeight = scrollHeight;
        }

        content.append(textBody, actions);
        msg.appendChild(content);
        messageContainer.appendChild(msg);
        return { msg, content, textBody, measureTarget };
    }

    // 1. 短消息不折叠
    const shortMsg = createUserBubble({ scrollHeight: 180 });
    ux.syncUserMessageCollapse(shortMsg.msg);
    assert.equal(shortMsg.measureTarget.classList.contains('is-collapsed'), false);
    assert.equal(shortMsg.msg.querySelector('[data-user-collapse-toggle]'), null);

    // 2. 纯文本超长消息默认折叠，可点击展开/收起，重复同步保持用户选择
    const longPlain = createUserBubble({ scrollHeight: 460 });
    ux.syncUserMessageCollapse(longPlain.msg);
    assert.equal(longPlain.measureTarget.classList.contains('is-collapsed'), true);
    const toggleBtn = longPlain.content.querySelector(':scope > [data-user-collapse-toggle]');
    assert.ok(toggleBtn, '纯文本超长气泡应在操作栏之前生成展开按钮');
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false');
    assert.match(toggleBtn._innerHTML, /展开全部/);

    documentStub.dispatchClick(toggleBtn);
    assert.equal(longPlain.measureTarget.classList.contains('is-collapsed'), false);
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true');
    assert.match(toggleBtn._innerHTML, /收起/);

    ux.syncUserMessageCollapse(longPlain.msg);
    assert.equal(longPlain.measureTarget.classList.contains('is-collapsed'), false, '重复同步不应重置用户手动展开状态');

    // 3. 编辑时暂停折叠，退出编辑后恢复；搜索定位时自动展开
    documentStub.dispatchClick(toggleBtn);
    assert.equal(longPlain.measureTarget.classList.contains('is-collapsed'), true);
    ux.suspendUserMessageCollapse(longPlain.msg);
    assert.equal(longPlain.measureTarget.classList.contains('is-collapsed'), false);
    assert.equal(longPlain.msg.querySelector('[data-user-collapse-toggle]'), null);

    ux.syncUserMessageCollapse(longPlain.msg);
    assert.equal(longPlain.measureTarget.classList.contains('is-collapsed'), true);
    ux.expandUserMessage(longPlain.msg);
    assert.equal(longPlain.measureTarget.classList.contains('is-collapsed'), false);

    // 4. 带附件消息只折叠文本气泡内部，不影响附件区
    const longAttach = createUserBubble({ withAttachment: true, scrollHeight: 500 });
    ux.syncUserMessageCollapse(longAttach.msg);
    assert.equal(longAttach.textBody.classList.contains('is-collapsed'), false, '带附件消息不应折叠包含附件的外层 text-body');
    assert.equal(longAttach.measureTarget.classList.contains('is-collapsed'), true, '带附件消息应折叠文本气泡正文');
    const attachToggle = longAttach.msg.querySelector('.message-user-text').querySelector(':scope > [data-user-collapse-toggle]');
    assert.ok(attachToggle, '展开按钮应位于文本气泡内部');
});

test('仅思考无正文的助手回复保留折叠思考过程、展示原因提示并支持一键重答或降档重答', async () => {
    const { context, documentStub, MockElement, pivot } = loadChatUiModules();

    // 流式思考过程中不提前显示无正文提示
    const streamingHtml = context.renderAiMessage('<thought>正在分析需求', true);
    assert.match(streamingHtml, /thought-block/);
    assert.doesNotMatch(streamingHtml, /chat-thought-only-notice/);

    // 正常带正文的回复不显示无正文提示
    const normalHtml = context.renderAiMessage('<thought>分析完成</thought>\n\n这是正式回答。', false);
    assert.match(normalHtml, /thought-block/);
    assert.doesNotMatch(normalHtml, /chat-thought-only-notice/);

    // 已闭合但无正文的历史回复：保留思考块 + 提示 + 两个快捷按钮
    const closedOnlyHtml = context.renderAiMessage('<thought>思考了很多内容</thought>', false);
    assert.match(closedOnlyHtml, /thought-block/);
    assert.match(closedOnlyHtml, /模型仅输出了思考过程，尚未生成正式回答/);
    assert.match(closedOnlyHtml, /data-thought-retry="regenerate"/);
    assert.match(closedOnlyHtml, /data-thought-retry="lower-effort"/);

    // 未闭合中断：显示思考中断文案
    const unclosedHtml = context.renderAiMessage('<thought>推理到一半中断', false);
    assert.match(unclosedHtml, /模型思考内容（未完成）/);
    assert.match(unclosedHtml, /模型在思考阶段中断，尚未生成正式回答/);

    // 达到输出上限与策略停止的精准文案及按钮可见性
    const lengthHtml = context.renderAiMessage('<thought>长推理</thought>', false, [], {
        thoughtOnlyNotice: { code: 'MODEL_STREAM_INCOMPLETE', retryable: true }
    });
    assert.match(lengthHtml, /达到最大输出长度/);
    assert.match(lengthHtml, /data-thought-retry="lower-effort"/);

    const filteredHtml = context.renderAiMessage('<thought>推理</thought>', false, [], {
        thoughtOnlyNotice: { code: 'CONTENT_FILTERED', retryable: false }
    });
    assert.match(filteredHtml, /按内容策略停止生成/);
    assert.doesNotMatch(filteredHtml, /data-thought-retry=/);

    // 验证点击“重新回答”和“调低思考档位重答”的参数传递、连续逐级降档与状态提示
    const calls = [];
    const syncedEfforts = [];
    let selectedEffort = 'xhigh';
    const labels = { off: '无', low: '低', high: '高', xhigh: '极高' };
    pivot.exposeModule('chat.thinkingEffort', {
        getSelected: () => selectedEffort,
        setSelected: value => {
            selectedEffort = value;
            syncedEfforts.push(value);
            return value;
        },
        getLabel: value => labels[value] || ''
    });
    pivot.legacy.regenerateMsg = (id, btn, options = {}) => { calls.push({ id, btn, options }); };

    const msg = new MockElement('div');
    msg.className = 'message assistant';
    msg.dataset.messageId = '88';
    const retryBtn = new MockElement('button');
    retryBtn.dataset.thoughtRetry = 'regenerate';
    const lowerBtn = new MockElement('button');
    lowerBtn.dataset.thoughtRetry = 'lower-effort';
    msg.append(retryBtn, lowerBtn);

    documentStub.dispatchClick(retryBtn);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].id, 88);
    assert.equal(calls[0].options.overrideThinkingEffort, undefined);
    assert.equal(calls[0].options.statusHint, '正在重新生成回答…');
    assert.deepEqual(syncedEfforts, []);

    // 连续点击“调低思考档位重答”应同步输入区档位并逐级降档：xhigh -> high -> low -> off
    documentStub.dispatchClick(lowerBtn);
    assert.equal(calls[1].options.overrideThinkingEffort, 'high');
    assert.match(calls[1].options.statusHint, /调低至「高」/);

    documentStub.dispatchClick(lowerBtn);
    assert.equal(calls[2].options.overrideThinkingEffort, 'low');
    assert.match(calls[2].options.statusHint, /调低至「低」/);

    documentStub.dispatchClick(lowerBtn);
    assert.equal(calls[3].options.overrideThinkingEffort, 'off');
    assert.match(calls[3].options.statusHint, /已关闭思考/);
    assert.deepEqual(syncedEfforts, ['high', 'low', 'off']);

    // 未落库回复的兜底重试也应传递降档参数与状态提示
    selectedEffort = 'xhigh';
    const unsavedMsg = new MockElement('div');
    unsavedMsg.className = 'message assistant';
    const unsavedLowerBtn = new MockElement('button');
    unsavedLowerBtn.dataset.thoughtRetry = 'lower-effort';
    const fallbackCalls = [];
    unsavedLowerBtn._retryChatRequest = opts => { fallbackCalls.push(opts); };
    unsavedMsg.append(unsavedLowerBtn);
    documentStub.dispatchClick(unsavedLowerBtn);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fallbackCalls.length, 1);
    assert.equal(fallbackCalls[0].overrideThinkingEffort, 'high');
    assert.match(fallbackCalls[0].statusHint, /调低至「高」/);
});

test('代码块顶栏统一为纯图标，HTML 预览渲染为紧凑文件卡片，表格采用悬停悬浮图标胶囊', () => {
    const { context, pivot } = loadChatUiModules();
    pivot.exposeModule('chat.codeFormats', {
        extensionForLanguage: lang => (String(lang || '').toLowerCase() === 'html' ? 'html' : '')
    });
    pivot.exposeModule('chat.codePreview', {
        cardMarkup: (source, { pending = false } = {}) => `<section class="code-block code-preview-block chat-preview-file-card" data-code-preview data-code-language="html" data-code-pending="${pending ? 'true' : 'false'}"><button type="button" class="btn-secondary chat-preview-file-trigger" data-code-preview-open="1"><span class="chat-preview-file-name">预览.html</span><span class="chat-preview-file-badge">HTML</span></button><pre class="code-preview-source hidden"><code>${source}</code></pre></section>`,
        markup: () => '<div class="code-preview-panel"><div class="code-preview-header"><p class="code-preview-status"></p><div class="code-preview-actions"></div></div></div>'
    });

    // 1. 普通代码块：顶栏仅保留纯图标复制与更多按钮，低频项收纳在 code-more-menu 中
    const jsHtml = context.renderMarkdown('```js\nconst a = 1;\nconst b = 2;\n```');
    const jsToolbarMatch = jsHtml.match(/<div class="code-toolbar">([\s\S]*?)<\/div>\s*<div class="code-more-menu"/);
    assert.ok(jsToolbarMatch, '普通代码块应输出独立工具栏与同级更多操作菜单');
    assert.match(jsToolbarMatch[1], /code-icon-btn code-copy-btn[^>]*title="复制代码"[^>]*aria-label="复制代码"/);
    assert.match(jsToolbarMatch[1], /code-icon-btn code-more-btn[^>]*data-code-more="1"[^>]*aria-label="更多操作"/);
    assert.doesNotMatch(jsToolbarMatch[1], /code-download-btn|code-save-local-btn|data-code-ux="wrap"/);
    assert.match(jsHtml, /class="code-more-menu"[^>]*hidden/);
    assert.match(jsHtml, /data-code-ux="wrap"[^>]*><span>自动换行<\/span>/);
    assert.match(jsHtml, /code-download-btn[^>]*><span>下载文件<\/span>/);
    assert.doesNotMatch(jsHtml, /code-save-local-btn/);

    // 2. HTML 预览卡片：对话内输出紧凑文件卡片，点击后再于右侧抽屉展开预览与源码操作
    const htmlCard = context.renderMarkdown('```html\n<!doctype html><h1>预览</h1>\n```');
    assert.match(htmlCard, /class="code-block code-preview-block chat-preview-file-card"/);
    assert.match(htmlCard, /data-code-preview-open="1"/);
    assert.match(htmlCard, /class="chat-preview-file-name">预览\.html<\/span>/);
    assert.match(htmlCard, /class="code-preview-source hidden"/);
    assert.doesNotMatch(htmlCard, /class="code-preview-panel"/);

    // 3. 表格工具条：取消文本按钮，输出纯图标复制按钮，样式改为悬停悬浮胶囊且表头吸顶 top: 0
    const tableHtml = context.renderMarkdown('| 列A | 列B |\n| --- | --- |\n| 1 | 2 |');
    assert.match(tableHtml, /class="table-toolbar"[^>]*role="toolbar"/);
    assert.match(tableHtml, /table-icon-btn table-copy-btn[^>]*title="复制表格"[^>]*aria-label="复制表格"/);
    assert.doesNotMatch(tableHtml, /<span>复制表格<\/span>/);

    const css = fs.readFileSync(path.resolve(__dirname, '..', 'client/chat/styles/base/chat-ux-enhancements.css'), 'utf8');
    assert.match(css, /\.table-toolbar[\s\S]*?opacity:\s*0;/, '表格悬浮胶囊桌面默认应隐藏');
    assert.match(css, /\.table-wrapper:hover \.table-toolbar[\s\S]*?opacity:\s*1;/, '表格悬停时应显示悬浮胶囊');
    assert.match(css, /table thead th[\s\S]*?top:\s*0;/, '取消表格空白顶栏后吸顶表头应紧贴顶部 top: 0');
});
