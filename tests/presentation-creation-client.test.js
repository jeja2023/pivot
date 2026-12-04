'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function loadCreationModule() {
    const nodes = new Map();
    const all = [];
    const makeNode = tag => {
        const classes = new Set();
        const listeners = new Map();
        const node = {
            tagName: String(tag).toUpperCase(),
            dataset: {}, children: [], value: '', textContent: '', disabled: false,
            classList: { add: (...names) => names.forEach(name => classes.add(name)), remove: (...names) => names.forEach(name => classes.delete(name)), toggle(name, force) { if (force) classes.add(name); else classes.delete(name); }, contains: name => classes.has(name) },
            append(...items) { this.children.push(...items); },
            appendChild(item) { this.children.push(item); return item; },
            replaceChildren(...items) { this.children = [...items]; },
            addEventListener(type, handler) { (listeners.get(type) || listeners.set(type, []).get(type)).push(handler); },
            click() { (listeners.get('click') || []).forEach(fn => fn()); },
            setAttribute() {}, focus() {}
        };
        Object.defineProperty(node, 'id', {
            get: () => node._id || '',
            set: value => { node._id = value; if (value) nodes.set(value, node); }
        });
        all.push(node);
        return node;
    };
    const document = {
        createElement: makeNode,
        getElementById: id => nodes.get(id) || null,
        querySelectorAll: selector => selector === '[data-outline-field]' ? all.filter(node => node.dataset.outlineField) : []
    };
    const put = (id, value = '') => { const node = makeNode('div'); node.id = id; node.value = value; return node; };
    [
        ['presentation-create-topic', '经营复盘'], ['presentation-create-template', 'executive-clean'], ['presentation-create-pages', '3'],
        ['presentation-create-audience', '管理层'], ['presentation-create-purpose', '确认行动'], ['presentation-create-duration', '15'],
        ['presentation-create-language', 'zh-CN'], ['presentation-create-style', '专业'], ['presentation-create-must-include', '关键数据'],
        ['presentation-create-prohibited-content', '未经核实数据'], ['presentation-create-material', '收入增长 10%'], ['presentation-create-needs-charts'], ['presentation-create-retain-sources'],
        ['presentation-create-submit-btn', '生成大纲'], ['presentation-create-stop-btn'], ['presentation-create-fields'],
        ['presentation-outline-review'], ['presentation-outline-confirm-btn'], ['presentation-create-back-to-form-btn'],
        ['presentation-create-title'], ['presentation-create-subtitle'], ['presentation-create-actions-tip-text'],
        ['presentation-outline-review-body'], ['presentation-create-modal'], ['presentation-create-design-note']
    ].forEach(([id, value]) => put(id, value));
    nodes.get('presentation-create-needs-charts').checked = true;
    nodes.get('presentation-create-retain-sources').checked = true;
    let api;
    const window = {
        setTimeout: callback => callback(),
        Pivot: {
            moduleApi: name => name === 'apps.presentations.goals' ? { read: () => ({ audience: '管理层' }) } : null,
            exposeModule: (_name, value) => { api = value; }
        }
    };
    vm.runInNewContext(fs.readFileSync('client/chat/apps-workbench-presentation-creation.js', 'utf8'), {
        window, document, FormData: globalThis.FormData, AbortController, console
    });
    return { api, nodes, all };
}

test('标准 AI 创建先展示可编辑大纲，确认后才请求页面生成', async () => {
    const { api, nodes, all } = loadCreationModule();
    const state = {};
    const calls = [];
    const outline = { title: '经营复盘', outline: [{ section: '结论', slides: [{ title: '经营结论', purpose: '明确行动', keyPoints: ['收入增长', '保留现金流'], layoutHint: 'summary' }] }] };
    const creation = api.create(state, {
        requestJson: async (url, options) => {
            calls.push({ url, body: options.body });
            assert.equal(url, '/api/apps/presentations/ai/outline');
            return { outline };
        },
        beginAiRequest: () => new AbortController(), endAiRequest() {}, aiJsonOptions: (body, controller) => ({ body, controller }),
        isAiAbort: () => false, toast() {}, populateTemplateSelect() {}, templateById: () => ({ version: 2 }),
        defaultTemplateId: () => 'executive-clean', getModelId: () => 'model-1', requireModel: () => 'model-1', refreshModels: async () => {},
        generation: { generateSlides: async (approvedOutline, options) => calls.push({ url: 'generateSlides', outline: approvedOutline, pending: state.pendingCreate, options }) }
    });

    await creation.requestOutline();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.templateId, 'executive-clean');
    assert.equal(calls[0].body.templateVersion, 2);
    assert.equal(nodes.get('presentation-outline-confirm-btn').classList.contains('hidden'), false);
    assert.equal(calls.some(call => call.url === 'generateSlides'), false);

    const titleInput = all.find(node => node.dataset.outlineField === 'title');
    titleInput.value = '调整后的经营结论';
    await creation.confirmOutline();
    const generated = calls.find(call => call.url === 'generateSlides');
    assert.ok(generated);
    assert.equal(generated.outline.outline[0].slides[0].title, '调整后的经营结论');
    assert.equal(generated.pending.draftFirst, false);
});

test('大纲确认默认单页切换，支持顶部页码胶囊、左右翻页、展开全部与校验自动定位', async () => {
    const { api, all } = loadCreationModule();
    const state = {};
    const toasts = [];
    const outline = {
        title: '离线部署测试',
        outline: [{
            section: '主线',
            slides: [
                { title: '第一页封面', purpose: '开场', keyPoints: ['要点一'], layoutHint: 'cover' },
                { title: '第二页正文', purpose: '说明现状', keyPoints: ['要点二'], layoutHint: 'design-content' },
                { title: '第三页结论', purpose: '收口', keyPoints: ['要点三'], layoutHint: 'summary' }
            ]
        }]
    };
    const creation = api.create(state, {
        requestJson: async () => ({ outline }),
        beginAiRequest: () => new AbortController(), endAiRequest() {}, aiJsonOptions: (body, controller) => ({ body, controller }),
        isAiAbort: () => false, toast: msg => toasts.push(msg), populateTemplateSelect() {},
        templateById: () => ({ version: 1, definition: { layouts: ['cover', 'design-title-content', 'summary'].map(id => ({ id })) } }),
        defaultTemplateId: () => 'executive-clean', getModelId: () => 'model-1', requireModel: () => 'model-1', refreshModels: async () => {},
        generation: { generateSlides: async () => {} }
    });

    await creation.requestOutline();
    const cards = all.filter(node => node.className === 'presentation-outline-review-slide');
    const tabs = all.filter(node => node.dataset.outlinePageTab !== undefined);
    const nextBtn = all.find(node => node.textContent === '下一页 ›');
    const prevBtn = all.find(node => node.textContent === '‹ 上一页');
    const toggleBtn = all.find(node => node.dataset.outlineViewToggle === 'true');

    assert.equal(cards.length, 3);
    assert.deepEqual(all.filter(node => node.dataset.outlineField === 'layoutHint').map(node => node.value),
        ['cover', 'design-title-content', 'summary']);
    assert.equal(tabs.length, 3);
    assert.equal(cards[0].classList.contains('is-collapsed-page'), false);
    assert.equal(cards[1].classList.contains('is-collapsed-page'), true);
    assert.equal(prevBtn.disabled, true);
    assert.equal(nextBtn.disabled, false);

    // 点击下一页按钮切换到第 2 页
    nextBtn.click();
    assert.equal(cards[0].classList.contains('is-collapsed-page'), true);
    assert.equal(cards[1].classList.contains('is-collapsed-page'), false);
    assert.equal(tabs[1].classList.contains('is-active'), true);

    // 点击第 3 页胶囊直接跳转
    tabs[2].click();
    assert.equal(cards[2].classList.contains('is-collapsed-page'), false);
    assert.equal(nextBtn.disabled, true);

    // 切换展开全部后三页均可见
    toggleBtn.click();
    assert.equal(cards.every(card => !card.classList.contains('is-collapsed-page')), true);
    assert.equal(toggleBtn.textContent, '单页切换');

    // 切回单页模式，清空第 2 页标题后确认应自动定位到第 2 页
    toggleBtn.click();
    tabs[0].click();
    const titleInputs = all.filter(node => node.dataset.outlineField === 'title');
    titleInputs[1].value = '   ';
    await creation.confirmOutline();
    assert.equal(cards[1].classList.contains('is-collapsed-page'), false);
    assert.ok(toasts.some(msg => msg.includes('填写页面标题')));
});

test('大纲确认支持切换制作模型并传递 modelId，逐页检查显式展示 AI 精排与保底降级原因', async () => {
    const nodes = new Map();
    const makeNode = tag => {
        const classes = new Set();
        const node = {
            tagName: String(tag).toUpperCase(),
            className: '',
            dataset: {},
            children: [],
            options: [],
            value: '',
            textContent: '',
            classList: {
                add: (...names) => names.forEach(name => classes.add(name)),
                remove: (...names) => names.forEach(name => classes.delete(name)),
                toggle(name, force) { if (force) classes.add(name); else classes.delete(name); },
                contains: name => classes.has(name)
            },
            append(...items) { this.children.push(...items); },
            appendChild(item) { this.children.push(item); return item; },
            replaceChildren(...items) {
                this.children = [...items];
                this.options = [...items];
            },
            addEventListener() {},
            setAttribute() {}
        };
        Object.defineProperty(node, 'id', {
            get: () => node._id || '',
            set: value => { node._id = value; if (value) nodes.set(value, node); }
        });
        return node;
    };
    const modelSelect = makeNode('select');
    modelSelect.id = 'presentation-outline-master-model';
    const templateSelect = makeNode('select');
    templateSelect.id = 'presentation-create-master-template';
    const document = { createElement: makeNode, getElementById: id => nodes.get(id) || null };
    let outlineProdApi, usageApi;
    const window = {
        Pivot: {
            legacy: {
                loadSelectableModels: async () => ({
                    models: [{ id: 18, name: 'gpt-5.6-terra' }, { id: 21, name: 'GLM5' }],
                    defaultModelId: 18
                })
            },
            exposeModule: (name, value) => {
                if (name === 'apps.presentations.outlineProduction') outlineProdApi = value;
                if (name === 'apps.presentations.masterUsage') usageApi = value;
            }
        }
    };
    const Option = function Option(text, value) { return { textContent: text, value: String(value) }; };
    vm.runInNewContext(fs.readFileSync('client/chat/apps-workbench-presentation-outline-production.js', 'utf8'), { window, document, Option, console });
    vm.runInNewContext(fs.readFileSync('client/chat/apps-workbench-presentation-master-usage.js', 'utf8'), { window, document, console });

    const requests = [];
    const prod = outlineProdApi.create(async (url, opts) => {
        requests.push({ url, body: opts?.body ? JSON.parse(opts.body) : null });
        return { task: { id: 'task-1' } };
    });
    await prod.mountModels('18');
    assert.equal(modelSelect.options.length, 2);
    assert.equal(modelSelect.value, '18');
    // 用户切换为健康的 GLM5（21）后发起制作
    modelSelect.value = '21';
    assert.equal(prod.selectedModel(), '21');
    await prod.start({ id: 'plan-1', revision: 1, digest: 'a'.repeat(64) }, { id: 'master-style-narrative-keynote', version: 'v1' }, null, prod.selectedModel());
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/apps/presentations/master/outlines/plan-1/produce');
    assert.equal(requests[0].body.modelId, '21');
    assert.equal(requests[0].body.templateId, 'master-style-narrative-keynote');

    // 验证逐页检查面板展示 AI 模板精排 / 保底版式徽标与降级原因
    const panel = makeNode('div');
    const flattenText = el => [el.textContent || '', ...(el.children || []).map(flattenText)].join(' ');
    const findByClass = (el, cls) => [
        ...(String(el.className || '').includes(cls) ? [el] : []),
        ...(el.children || []).flatMap(child => findByClass(child, cls))
    ];
    usageApi.mountOutlineControls(panel, {
        status: 'completed',
        outlinePlanId: 'plan-1',
        outlinePages: [
            { page: 1, title: '封面', status: 'passed', renderMode: 'ai' },
            { page: 2, title: '架构', status: 'passed', renderMode: 'ai' },
            { page: 3, title: '结论', status: 'passed', renderMode: 'fallback', fallbackReason: '模型服务暂不可用（HTTP 502）' }
        ]
    }, {
        openPages: new Set(),
        openList: true,
        node: (tag, cls, text) => Object.assign(makeNode(tag), { className: cls || '', textContent: text || '' }),
        retry: null,
        openOutline() {}
    });
    const text = flattenText(panel);
    assert.match(text, /AI 精排 2 页 · 保底 1 页/u);
    assert.equal(findByClass(panel, 'is-ai').length, 2);
    assert.equal(findByClass(panel, 'is-fallback').length, 1);
    assert.match(text, /降级原因：模型服务暂不可用（HTTP 502）/u);
});
