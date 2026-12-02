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
        const node = {
            tagName: String(tag).toUpperCase(),
            dataset: {}, children: [], value: '', textContent: '', disabled: false,
            classList: { add: (...names) => names.forEach(name => classes.add(name)), remove: (...names) => names.forEach(name => classes.delete(name)), toggle(name, force) { if (force) classes.add(name); else classes.delete(name); }, contains: name => classes.has(name) },
            append(...items) { this.children.push(...items); },
            appendChild(item) { this.children.push(item); return item; },
            replaceChildren(...items) { this.children = [...items]; }, addEventListener() {},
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
        generateSlides: async (approvedOutline, options) => calls.push({ url: 'generateSlides', outline: approvedOutline, pending: state.pendingCreate, options })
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
