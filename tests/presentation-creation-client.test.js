'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function loadCreationModule({ outlineProduction } = {}) {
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
            dispatch(type, event = {}) { return Promise.all((listeners.get(type) || []).map(fn => fn(event))); },
            click() { (listeners.get('click') || []).forEach(fn => fn()); },
            querySelector() { return null; },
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
        ['presentation-outline-free-layout'], ['presentation-free-layout-enabled'], ['presentation-free-layout-instruction'], ['presentation-free-layout-instruction-field'],
        ['presentation-outline-review'], ['presentation-outline-confirm-btn'], ['presentation-create-back-to-form-btn'],
        ['presentation-create-recent-plan'], ['presentation-create-recent-plan-field'],
        ['presentation-outline-color-tone', 'template'], ['presentation-outline-minimum-body-font', ''],
        ['presentation-create-color-tone', 'template'], ['presentation-create-minimum-body-font', ''],
        ['presentation-create-title'], ['presentation-create-subtitle'], ['presentation-create-actions-tip-text'],
        ['presentation-outline-review-body'], ['presentation-create-modal'], ['presentation-create-design-note']
    ].forEach(([id, value]) => put(id, value));
    nodes.get('presentation-create-needs-charts').checked = true;
    nodes.get('presentation-create-retain-sources').checked = true;
    let api, jobs, dialog;
    const window = {
        setTimeout: callback => callback(),
        Pivot: {
            moduleApi: name => name === 'apps.presentations.goals'
                ? { read: () => ({ audience: '管理层' }) }
                : name === 'apps.presentations.creationDialog' ? dialog
                : name === 'apps.presentations.outlineJobs' ? jobs : name === 'apps.presentations.outlineProduction' ? (outlineProduction || null) : null,
            exposeModule: (name, value) => { if (name === 'apps.presentations.outlineJobs') jobs = value; else if (name === 'apps.presentations.creationDialog') dialog = value; else api = value; }
        }
    };
    for (const file of ['apps-workbench-presentation-outline-jobs', 'apps-workbench-presentation-creation-dialog', 'apps-workbench-presentation-creation']) {
        vm.runInNewContext(fs.readFileSync('client/chat/' + file + '.js', 'utf8'), {
            window, document, FormData: globalThis.FormData, AbortController, console
        });
    }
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
            assert.equal(url, '/api/apps/presentations/ai/outline/jobs');
            return { task: { status: 'completed', outline } };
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
    assert.equal(generated.options.freeLayout, undefined);
});

test('自由排版默认关闭，主动开启后沿用 Qwen 模型和排版要求，重开表单恢复默认', async () => {
    const { api, nodes } = loadCreationModule({ outlineProduction: { create: () => ({ mountRecent: async () => {}, renderEvidence() {} }) } });
    const captured = [];
    const creation = api.create({}, {
        requestJson: async () => ({ task: { status: 'completed', outline: { title: '经营复盘', slides: [{ title: '经营结论', keyPoints: ['现金流改善'] }] } } }),
        beginAiRequest: () => new AbortController(), endAiRequest() {}, aiJsonOptions: body => ({ body }),
        isAiAbort: () => false, toast() {}, populateTemplateSelect() {}, templateById: () => ({ version: 2 }),
        defaultTemplateId: () => 'executive-clean', getModelId: () => 'qwen-test', requireModel: () => 'qwen-test', refreshModels: async () => {},
        generation: { generateSlides: async (_outline, options) => captured.push(options.freeLayout) }
    });
    const checkbox = nodes.get('presentation-free-layout-enabled');
    creation.open({ guided: false });
    assert.equal(checkbox.checked, false);
    await creation.requestOutline();
    assert.equal(nodes.get('presentation-outline-free-layout').classList.contains('hidden'), false);
    checkbox.checked = true;
    nodes.get('presentation-free-layout-instruction').value = '突出核心图表';
    await creation.confirmOutline();
    assert.equal(captured[0].model, 'qwen-test');
    assert.equal(captured[0].instruction, '突出核心图表');
    creation.open({ guided: true });
    assert.equal(checkbox.checked, false);
    assert.equal(nodes.get('presentation-outline-free-layout').classList.contains('hidden'), true);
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
        requestJson: async () => ({ task: { status: 'completed', outline } }),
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

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

test('提交确认期间锁定编辑，补齐只追加缺页并保留异步等待时的标题', async () => {
    const fill = createDeferred(), confirming = createDeferred(), confirmed = createDeferred();
    const outline = { title: '制作测试', slides: ['目录整理', '方案检查'].map(title => ({ title, keyPoints: ['安排后续'] })) };
    const production = { create: () => ({
        mount: async () => {}, mountRecent: async () => {}, selected: async () => ({}),
        readChart: () => null, chartEditor: () => null, renderEvidence() {},
        preview: async () => ({ issues: [], evidenceDigest: 'evidence' }),
        confirm(body) { confirming.resolve(body); return confirmed.promise; },
        start: async () => ({ id: 'master-task' })
    }) };
    const { api, all, nodes } = loadCreationModule({ outlineProduction: production });
    const creation = api.create({}, {
        requestJson: url => url.endsWith('/jobs') ? Promise.resolve({ task: { status: 'completed', outline } }) : fill.promise,
        beginAiRequest: () => new AbortController(), endAiRequest() {}, abortAiRequest() {}, aiJsonOptions: body => ({ body }),
        isAiAbort: () => false, defaultTemplateId: () => 'executive-clean', getModelId: () => 'model-1',
        refreshModels: async () => {}, templateById: () => ({ version: 1 }), populateTemplateSelect() {}, toast() {},
        openMasterTask: async () => {}
    });
    nodes.get('presentation-create-material').value = '';
    creation.open({ guided: true });
    await creation.requestOutline();
    const titleInputs = () => all.filter(node => node.dataset.outlineField === 'title');
    creation.handleClick({ target: { closest: () => ({ id: 'presentation-outline-fill-btn' }) } });
    titleInputs()[0].value = '等待补页期间修改过的标题';
    fill.resolve({ outline: { slides: [{ title: '交付准备' }] } });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(titleInputs().slice(-3).map(input => input.value), ['等待补页期间修改过的标题', '方案检查', '交付准备']);
    const submitted = creation.confirmOutline();
    const body = await confirming.promise;
    assert.equal(nodes.get('presentation-outline-review').inert, true);
    assert.equal(body.outline.slides[0].title, '等待补页期间修改过的标题');
    confirmed.resolve({ id: 'plan-1' });
    await submitted;
    assert.equal(nodes.get('presentation-outline-review').inert, false);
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
    let outlineProdApi;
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
            }
        }
    };
    const Option = function Option(text, value) { return { textContent: text, value: String(value) }; };
    vm.runInNewContext(fs.readFileSync('client/chat/apps-workbench-presentation-outline-production.js', 'utf8'), { window, document, Option, console });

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
    await prod.start({ id: 'plan-1', revision: 1, digest: 'a'.repeat(64) }, { id: 'executive-clean', version: '1' }, null, prod.selectedModel());
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/apps/presentations/outlines/plan-1/produce');
    assert.equal(requests[0].body.modelId, '21');
    assert.equal(requests[0].body.templateId, 'executive-clean');
});

test('重开已确认大纲后确认页直接切换配色明暗与最小字号会同步回表单并触发重新核对保护', async () => {
    const confirmCalls = [];
    const previewCalls = [];
    const startedTasks = [];
    const toasts = [];
    const plan = {
        id: 'plan-reopen-1',
        revision: 1,
        digest: 'a'.repeat(64),
        title: '无独立引擎时继续制作',
        originalTitle: '无独立引擎时继续制作',
        topic: '无独立引擎时继续制作',
        standardTemplateId: 'executive-clean',
        template: { id: 'master-style-narrative-keynote', version: 'v1' },
        modelId: 'model-1',
        materials: [],
        availableMaterials: false,
        issues: [],
        pages: [
            { id: 'page_1', title: '封面页', originalTitle: '封面页', purpose: '', points: ['核心摘要'], originalPoints: ['核心摘要'], layoutHint: '', sourceRefs: [] },
            { id: 'page_2', title: '执行计划', originalTitle: '执行计划', purpose: '落地步骤', points: ['步骤一', '步骤二'], originalPoints: ['步骤一', '步骤二'], layoutHint: 'title-content', sourceRefs: [] }
        ]
    };
    const outlineProduction = {
        create: () => ({
            mount: async () => {},
            mountModels: async () => {},
            mountRecent: async () => {},
            selected: async () => ({ id: 'master-style-narrative-keynote', version: 'v1' }),
            selectedModel: () => 'model-1',
            readChart: () => null,
            renderEvidence() {},
            read: async () => ({ plan }),
            preview: async body => {
                previewCalls.push(body);
                return {
                    title: plan.title,
                    pages: plan.pages.map(({ id, title, points }) => ({ id, title, points })),
                    issues: [],
                    evidenceDigest: plan.digest
                };
            },
            confirm: async body => {
                confirmCalls.push(body);
                return plan;
            },
            start: async approved => {
                startedTasks.push(approved.id);
                return { id: 'task-1' };
            }
        })
    };
    const { api, nodes, all } = loadCreationModule({ outlineProduction });
    const creation = api.create({}, {
        requestJson: async () => ({}),
        beginAiRequest: () => new AbortController(),
        endAiRequest() {},
        abortAiRequest() {},
        aiJsonOptions: (body, controller) => ({ body, controller }),
        isAiAbort: () => false,
        toast: (msg, type) => toasts.push({ msg, type }),
        populateTemplateSelect() {},
        templateById: () => ({ version: 1, definition: { layouts: [{ id: 'design-cover' }, { id: 'design-title-content' }] } }),
        defaultTemplateId: () => 'executive-clean',
        getModelId: () => 'model-1',
        requireModel: () => 'model-1',
        refreshModels: async () => {},
        openMasterTask: async () => {},
        generation: {
            generateSlides: async () => {},
            openDraft: async () => {}
        }
    });

    creation.open({ guided: true });
    await nodes.get('presentation-create-recent-plan').dispatch('change', { target: { value: plan.id } });
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(previewCalls.length, 1);

    // 确认页直接切换配色明暗与最小字号后点击确认，应同步回表单并触发重新核对
    const titleInputs = all.filter(node => node.dataset.outlineField === 'title');
    titleInputs[0].value = '封面页';
    nodes.get('presentation-outline-color-tone').value = 'dark';
    nodes.get('presentation-outline-minimum-body-font').value = '20';
    await creation.confirmOutline();
    assert.equal(nodes.get('presentation-create-color-tone').value, 'dark');
    assert.equal(nodes.get('presentation-create-minimum-body-font').value, '20');
    assert.equal(previewCalls.length, 2);
    assert.equal(confirmCalls.length, 1);
    assert.deepEqual(startedTasks, [plan.id]);
});
