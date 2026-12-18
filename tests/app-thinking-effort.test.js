'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { getScopedThinkingEffort, runWithThinkingEffort, thinkingEffortMiddleware } = require('../server/services/thinking-effort-context');

test('thinking-effort-context 中间件与作用域按请求隔离并规范化合法档位', () => {
    assert.equal(getScopedThinkingEffort(), '');

    let observed = '';
    runWithThinkingEffort('xhigh', () => {
        observed = getScopedThinkingEffort();
    });
    assert.equal(observed, 'xhigh');
    assert.equal(getScopedThinkingEffort(), '');

    let mwObserved = '';
    thinkingEffortMiddleware({ body: { thinkingEffort: 'OFF' } }, {}, () => {
        mwObserved = getScopedThinkingEffort();
    });
    assert.equal(mwObserved, 'off');

    let invalidObserved = 'sentinel';
    thinkingEffortMiddleware({ body: { thinkingEffort: 'turbo-invalid' } }, {}, () => {
        invalidObserved = getScopedThinkingEffort();
    });
    assert.equal(invalidObserved, '');
});

test('apps-model-selector 自动联动思考程度控件、按应用持久化并支持自定义锚点', async () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../client/chat/apps-model-selector.js'), 'utf8');
    const storage = new Map();
    const elementsById = new Map();

    function createClassList(initial = []) {
        const set = new Set(initial);
        return {
            add(...names) { names.forEach(n => set.add(n)); },
            remove(...names) { names.forEach(n => set.delete(n)); },
            toggle(name, force) {
                if (force === undefined) { if (set.has(name)) set.delete(name); else set.add(name); }
                else if (force) set.add(name);
                else set.delete(name);
            },
            contains(name) { return set.has(name); }
        };
    }

    function createEl(tag, id = '') {
        const listeners = new Map();
        const el = {
            tagName: tag.toUpperCase(),
            id,
            value: '',
            textContent: '',
            title: '',
            disabled: false,
            dataset: {},
            style: { setProperty() {} },
            options: [],
            children: [],
            parentNode: null,
            nextElementSibling: null,
            isConnected: true,
            classList: createClassList(),
            get className() { return ''; },
            set className(val) {
                this.classList = createClassList(String(val || '').split(/\s+/).filter(Boolean));
            },
            get selectedOptions() {
                const match = this.options.find(opt => String(opt.value) === String(this.value));
                return match ? [match] : [];
            },
            setAttribute() {},
            replaceChildren(...items) {
                this.children = [...items];
                if (this.tagName === 'SELECT') this.options = [...items];
            },
            append(...items) {
                for (const item of items) this.appendChild(item);
            },
            appendChild(item) {
                item.parentNode = this;
                this.children.push(item);
                if (this.tagName === 'SELECT') this.options.push(item);
                return item;
            },
            insertBefore(node, ref) {
                node.parentNode = this;
                const idx = this.children.indexOf(ref);
                if (idx >= 0) this.children.splice(idx, 0, node);
                else this.children.push(node);
                return node;
            },
            querySelector(sel) {
                const all = this.querySelectorAll(sel);
                return all[0] || null;
            },
            querySelectorAll(sel) {
                const results = [];
                const match = node => {
                    if (sel.startsWith('.')) return node.classList?.contains(sel.slice(1));
                    const attr = sel.match(/^\[data-thinking-effort="([^"]+)"\]$/);
                    if (attr) return node.dataset?.thinkingEffort === attr[1];
                    return false;
                };
                const walk = node => {
                    for (const child of node.children || []) {
                        if (match(child)) results.push(child);
                        walk(child);
                    }
                };
                walk(this);
                return results;
            },
            contains(target) {
                if (target === this) return true;
                return (this.children || []).some(child => child.contains?.(target));
            },
            addEventListener(type, fn) {
                if (!listeners.has(type)) listeners.set(type, []);
                listeners.get(type).push(fn);
            },
            dispatch(type) {
                for (const fn of listeners.get(type) || []) {
                    fn({ target: this, preventDefault() {}, stopPropagation() {} });
                }
            }
        };
        if (id) elementsById.set(id, el);
        return el;
    }

    const body = createEl('body');
    const parent = createEl('div');
    const select = createEl('select', 'data-analysis-ai-model');
    parent.appendChild(select);

    const agentWrap = createEl('div');
    const agentSelect = createEl('select', 'agent-model-select');
    const agentPicker = createEl('div', 'agent-model-picker');
    agentWrap.appendChild(agentSelect);
    agentWrap.appendChild(agentPicker);

    const models = [
        { id: 1, name: 'DeepSeek-R1', supports_reasoning: 1, chat_thinking_enabled: 1, thinking_effort: 'high', thinking_control_mode: 'auto' },
        { id: 2, name: '普通对话模型', supports_reasoning: 0, chat_thinking_enabled: 0, thinking_effort: '' },
        { id: 3, name: '不可调思考模型', supports_reasoning: 1, chat_thinking_enabled: 1, thinking_effort: 'high', thinking_control_mode: 'none' }
    ];

    const sandbox = {
        window: {
            innerWidth: 1280,
            innerHeight: 800,
            addEventListener() {},
            localStorage: {
                getItem: k => (storage.has(k) ? storage.get(k) : null),
                setItem: (k, v) => storage.set(k, String(v)),
                removeItem: k => storage.delete(k)
            },
            Pivot: {
                legacy: {
                    currentUser: { id: 7 },
                    loadSelectableModels: async () => ({ models, defaultModelId: '1' })
                },
                exposeModule() {}
            }
        },
        document: {
            body,
            getElementById: id => elementsById.get(id) || null,
            createElement: tag => createEl(tag),
            createElementNS: (_ns, tag) => createEl(tag),
            querySelectorAll: () => [],
            addEventListener() {}
        },
        console
    };
    vm.runInNewContext(source, sandbox);
    const appModels = sandbox.window.Pivot.legacy.PivotAppModels;

    await appModels.refresh('data-analysis', 'data-analysis-ai-model');
    const combo = select.parentNode;
    assert.equal(combo.classList.contains('app-model-combo'), true, '应将模型下拉框与思考徽章融合为同一控件');
    const chip = combo.querySelector('.app-thinking-chip');
    assert.ok(chip, '应在融合控件内挂载紧凑思考徽章');
    assert.equal(chip.classList.contains('hidden'), false, '支持思考调节的模型应显示思考徽章');
    assert.equal(appModels.getSelectedThinkingEffort('data-analysis', 'data-analysis-ai-model'), 'high');

    // 点击思考徽章弹出四档滑块浮层并切换至极高
    chip.dispatch('click');
    const popover = body.querySelector('.app-thinking-popover');
    assert.ok(popover && !popover.classList.contains('hidden'), '点击思考徽章应弹出四档滑块浮层');
    const xhighBtn = popover.querySelector('[data-thinking-effort="xhigh"]');
    xhighBtn.dispatch('click');
    assert.equal(appModels.getSelectedThinkingEffort('data-analysis', 'data-analysis-ai-model'), 'xhigh');

    // 切换到非推理模型时应隐藏思考徽章并返回空字符串
    select.value = '2';
    select.dispatch('change');
    assert.equal(chip.classList.contains('hidden'), true, '非推理模型应隐藏思考徽章');
    assert.equal(appModels.getSelectedThinkingEffort('data-analysis', 'data-analysis-ai-model'), '');

    // 切换到 thinking_control_mode=none 的模型时也不应显示思考徽章
    select.value = '3';
    select.dispatch('change');
    assert.equal(chip.classList.contains('hidden'), true, '禁用思考控制的模型不应显示思考徽章');
    assert.equal(appModels.getSelectedThinkingEffort('data-analysis', 'data-analysis-ai-model'), '');

    // 切回推理模型时应恢复已记忆的 xhigh
    select.value = '1';
    select.dispatch('change');
    assert.equal(chip.classList.contains('hidden'), false);
    assert.equal(appModels.getSelectedThinkingEffort('data-analysis', 'data-analysis-ai-model'), 'xhigh');

    // 自定义锚点（如智能体模型选择器）直接内嵌到 picker 中
    agentSelect.value = '1';
    appModels.attachThinkingControl('agent', agentSelect, models, { anchor: agentPicker });
    assert.ok(agentPicker.querySelector('.app-thinking-chip'), '自定义锚点内部应直接集成思考徽章');
    assert.equal(appModels.getSelectedThinkingEffort('agent', 'agent-model-select'), 'high');
});
