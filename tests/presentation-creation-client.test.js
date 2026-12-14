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
        ['presentation-outline-fallback-btn'], ['presentation-create-recent-plan'], ['presentation-create-recent-plan-field'],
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
    creation.open();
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
    const oldFallbackReason = ' 页面包含已确认大纲之外的文字, 请请仅使用确认后的标题和要点！\n';
    const flattenText = el => [el.textContent || '', ...(el.children || []).map(flattenText)].join(' ');
    const findByClass = (el, cls) => [
        ...(String(el.className || '').includes(cls) ? [el] : []),
        ...(el.children || []).flatMap(child => findByClass(child, cls))
    ];
    usageApi.mountOutlineControls(panel, {
        status: 'completed',
        outlinePlanId: 'plan-1',
        visualTheme: {
            themeName: '深海暗夜科技系',
            palette: { bg: '#0B1220', surface: '#131F36', surfaceAlt: '#1B2A47', text: '#F1F5F9', muted: '#94A3B8', primary: '#38BDF8', accent: '#F5A623', border: '#243B5E' }
        },
        outlinePages: [
            { page: 1, title: '封面', status: 'passed', renderMode: 'ai', canRetry: false, failures: [
                { message: '页面包含已确认大纲之外的文字，请请仅使用确认后的标题和要点。', unexpectedItems: ['机密 · 内部资料'] }
            ] },
            { page: 2, title: '架构', status: 'passed', renderMode: 'ai', canRetry: false },
            { page: 3, title: '结论', status: 'passed', renderMode: 'fallback', fallbackReason: '模型服务暂不可用（HTTP 502）', canRetry: true },
            { page: 4, title: '后续安排', status: 'passed', renderMode: 'fallback', fallbackReason: oldFallbackReason, failures: [
                { message: oldFallbackReason, unexpectedItems: ['模板附加标签'] }
            ] }
        ]
    }, {
        openPages: new Set(),
        openList: true,
        node: (tag, cls, text) => Object.assign(makeNode(tag), { className: cls || '', textContent: text || '', style: {} }),
        retry: () => {},
        openOutline() {}
    });
    const text = flattenText(panel);
    assert.match(text, /AI 精排 2 页 · 保底 2 页/u);
    assert.match(text, /视觉系统：深海暗夜科技系/u);
    assert.equal(findByClass(panel, 'presentation-master-visual-swatch').filter(el => el.className === 'presentation-master-visual-swatch').length, 8);
    assert.match(text, /重新 AI 精排第 3 页/u);
    assert.equal(findByClass(panel, 'is-ai').length, 2);
    assert.equal(findByClass(panel, 'is-fallback').length, 2);
    const [outageHistory] = findByClass(panel, 'presentation-master-outline-page-meta').filter(el => el.dataset?.outlineReviewHistory === '3');
    assert.equal(outageHistory.open, false);
    assert.match(flattenText(outageHistory), /查看保底原因.*模型服务暂不可用（HTTP 502）/u);
    const [fallbackHistory] = findByClass(panel, 'presentation-master-outline-page-meta').filter(el => el.dataset?.outlineReviewHistory === '4');
    assert.equal(fallbackHistory.open, false);
    assert.equal(flattenText(fallbackHistory).match(/AI 候选稿包含未确认的文字/gu)?.length, 1);
    assert.match(text, /本页已按确认大纲排版并通过检查/u);
    assert.doesNotMatch(text, /降级原因：|请请/u);
    const [records] = findByClass(panel, 'presentation-master-outline-page-meta').filter(el => el.dataset?.outlineReviewHistory === '1');
    assert.equal(records.open, false);
    assert.match(flattenText(records), /查看检查历史（1 条）.*未确认的候选文字.*机密 · 内部资料/u);
    assert.doesNotMatch(flattenText(records), /请请/u);
    assert.equal(findByClass(panel, 'presentation-master-outline-page-failure').length, 0);

    const failed = makeNode('div');
    usageApi.mountOutlineControls(failed, {
        status: 'failed', outlinePlanId: 'plan-1', recoverable: true,
        outlinePages: [{ page: 1, title: '封面', status: 'needs_attention', canRetry: true, failures: [
            { message: '候选稿混入了未确认的文字。', unexpectedItems: ['机密 · 内部资料'] }
        ] }]
    }, {
        openPages: new Set(['1']),
        node: (tag, cls, text) => Object.assign(makeNode(tag), { className: cls || '', textContent: text || '' }),
        retry() {},
        openOutline() {}
    });
    assert.equal(findByClass(failed, 'presentation-master-outline-page-failure').length, 1);
    assert.match(flattenText(failed), /需处理.*未确认的候选文字.*机密 · 内部资料.*重试第 1 页/u);
    const masterCss = fs.readFileSync(require.resolve('../client/chat/styles/workspaces/apps/presentation-master.css'), 'utf8');
    assert.match(masterCss, /\.presentation-master-outline-retry-btn\s*\{[^}]*align-self:\s*flex-end;/u);
});

test('重开已确认大纲后直接点击生成可编辑初稿不会误判为有新修改，修改标题后才要求重新确认', async () => {
    const editableCalls = [];
    const openedDrafts = [];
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
            selectedModel: () => 'model-1',
            readChart: () => null,
            renderEvidence() {},
            read: async () => ({ plan }),
            preview: async () => ({
                title: plan.title,
                pages: plan.pages.map(({ id, title, points }) => ({ id, title, points })),
                issues: [],
                evidenceDigest: plan.digest
            }),
            editableDraft: async approved => {
                editableCalls.push(approved.id);
                return { draftId: 'draft-reopened-1', warnings: [] };
            }
        })
    };
    const { api, nodes, all } = loadCreationModule({ outlineProduction });
    const creation = api.create({}, {
        requestJson: async () => ({}),
        beginAiRequest: () => new AbortController(),
        endAiRequest() {},
        aiJsonOptions: (body, controller) => ({ body, controller }),
        isAiAbort: () => false,
        toast: (msg, type) => toasts.push({ msg, type }),
        populateTemplateSelect() {},
        templateById: () => ({ version: 1, definition: { layouts: [{ id: 'design-cover' }, { id: 'design-title-content' }] } }),
        defaultTemplateId: () => 'executive-clean',
        getModelId: () => 'model-1',
        requireModel: () => 'model-1',
        refreshModels: async () => {},
        generation: {
            generateSlides: async () => {},
            openDraft: async id => { openedDrafts.push(id); }
        }
    });

    creation.open({ guided: true });
    await nodes.get('presentation-create-recent-plan').dispatch('change', { target: { value: plan.id } });
    // 等待异步 reopenConfirmed 完成并展示“生成可编辑初稿”按钮
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(nodes.get('presentation-outline-fallback-btn').classList.contains('hidden'), false);

    // 未作任何修改直接点击“生成可编辑初稿”：应直接调用 editableDraft 并打开初稿
    creation.handleClick({ target: { closest: () => ({ id: 'presentation-outline-fallback-btn' }) } });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(editableCalls, [plan.id]);
    assert.deepEqual(openedDrafts, ['draft-reopened-1']);
    assert.equal(toasts.some(item => item.msg.includes('大纲有新修改')), false);

    // 修改任意页标题后再次点击：应拦截并提示重新确认
    const titleInputs = all.filter(node => node.dataset.outlineField === 'title');
    titleInputs[0].value = '修改后的封面页';
    creation.handleClick({ target: { closest: () => ({ id: 'presentation-outline-fallback-btn' }) } });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(editableCalls, [plan.id]);
    assert.ok(toasts.some(item => item.msg.includes('大纲有新修改')));

    // 确认页直接切换配色明暗与最小字号应同步回表单并触发重新确认保护
    titleInputs[0].value = '封面页';
    nodes.get('presentation-outline-color-tone').value = 'dark';
    nodes.get('presentation-outline-minimum-body-font').value = '20';
    toasts.length = 0;
    creation.handleClick({ target: { closest: () => ({ id: 'presentation-outline-fallback-btn' }) } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(nodes.get('presentation-create-color-tone').value, 'dark');
    assert.equal(nodes.get('presentation-create-minimum-body-font').value, '20');
    assert.ok(toasts.some(item => item.msg.includes('大纲有新修改')));
});
