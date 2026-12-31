'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function harness(responseType = 'image/svg+xml', config = null, extraModules = {}) {
    const created = [];
    const revoked = [];
    const requests = [];
    const toasts = [];
    let api;
    const document = { body: { classList: { add() {}, remove() {} }, appendChild: item => { created.push(item); } }, addEventListener() {}, removeEventListener() {}, createElement(tag) {
        const events = {};
        const el = { tag, style: {}, children: [], attributes: {}, setAttribute(name, value) { this.attributes[name] = value; },
            append(...items) { this.children.push(...items); }, appendChild(item) { this.children.push(item); },
            replaceChildren(...items) { this.children = [...items]; },
            addEventListener(name, fn) { events[name] = fn; }, remove() { this.removed = true; }, events };
        let directText = '';
        Object.defineProperty(el, 'textContent', {
            get() { if (directText) return directText; return this.children.map(c => c.textContent || '').join(''); },
            set(v) { directText = v; }
        });
        return el;
    } };
    const tasks = { renderEntry() {}, refresh: async () => {} };
    const modules = { 'chat.tasks': tasks, ...extraModules };
    const context = { document, URL: { createObjectURL: () => 'blob:test', revokeObjectURL: value => revoked.push(value) }, API_BASE: '/api',
        AbortController, setTimeout, clearTimeout, showToast: text => toasts.push(text),
        PivotSafeHtml: { setSrcdoc(frame, html) { frame.srcdoc = html; }, setHtml(el, markup) { el.innerHTML = markup; } },
        apiFetch: async url => { requests.push(url); if (url.endsWith('/onlyoffice-preview')) return { ok: true, json: async () => ({ onlyoffice: config }) };
            if (url.endsWith('/document-preview')) return { ok: true, json: async () => ({ html: '<h1>旅行方案</h1>', imagePlaceholders: false }) };
            return url.endsWith('/download-token')
            ? { ok: true, json: async () => ({ token: 'one-use' }) }
            : { ok: true, blob: async () => ({ type: responseType }) }; },
        window: { Pivot: { legacy: {}, moduleApi: name => (Object.prototype.hasOwnProperty.call(modules, name) ? modules[name] : tasks), exposeModule: (_name, exposed) => { api = exposed; } } } };
    Object.defineProperty(context, 'DocsAPI', {
        get() { return context.window.DocsAPI; },
        set(v) { context.window.DocsAPI = v; },
        configurable: true
    });
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../client/chat/chat-task-actions.js'), 'utf8'), context);
    return { api, created, revoked, requests, toasts, window: context.window, context };
}

test('查看图形读取已授权渲染文件，图片关闭后释放临时地址', async () => {
    const h = harness();
    const entry = { state: { artifacts: [{ id: '106', title: '结构图', rendition: { id: '13', format: 'svg', ready: true } }] } };
    await h.api.perform(entry, 'preview', { dataset: { taskArtifact: '106', taskRendition: '13' } });
    assert.deepEqual(h.requests, ['/api/agents/renditions/13/download-token', '/api/agents/renditions/13/download?token=one-use']);
    const img = h.created[0].children[1].children[1].tag === 'img' ? h.created[0].children[1].children[1] : h.created[0].children[1].children[1].children[0];
    assert.equal(img.src, 'blob:test');
    assert.equal(img.tag, 'img');
    const closeBtn = (h.created[0].children[0].children[1].children || []).find(c => c.tag === 'button' && c.textContent.includes('关闭')) || h.created[0].children[0].children[1];
    closeBtn.events.click();
    assert.deepEqual(h.revoked, ['blob:test']);
});

test('DOCX 未配置 ONLYOFFICE 时展示隔离的文档预览，不显示内部 JSON', async () => {
    const h = harness();
    const entry = { state: { artifacts: [{ id: '106', title: '旅行方案', rendition: { id: '13', format: 'docx', ready: true } }] } };
    await h.api.perform(entry, 'preview', { dataset: { taskArtifact: '106', taskRendition: '13' } });
    assert.deepEqual(h.requests, ['/api/agents/renditions/13/onlyoffice-preview', '/api/agents/renditions/13/document-preview']);
    assert.equal(h.created[0].children[1].children[1].tag, 'iframe');
    assert.equal(h.created[0].children[1].children[1].attributes.sandbox, '');
    assert.match(h.created[0].children[1].children[1].srcdoc, /旅行方案/);
    assert.match(h.created[0].children[1].children[0].textContent, /分页与字体/);
});

test('配置 ONLYOFFICE 时打开只读编辑器，关闭时释放实例', async () => {
    const config = { scriptUrl: '/onlyoffice/web-apps/apps/api/documents/api.js', editor: { editorConfig: { mode: 'view' } } };
    const h = harness('image/svg+xml', config);
    let created;
    let destroyed = false;
    h.window.DocsAPI = { DocEditor: function(id, editor) { created = { id, editor }; this.destroyEditor = () => { destroyed = true; }; } };
    const entry = { state: { artifacts: [{ id: '106', title: '旅行方案', rendition: { id: '13', format: 'docx', ready: true } }] } };
    await h.api.perform(entry, 'preview', { dataset: { taskArtifact: '106', taskRendition: '13' } });
    assert.equal(h.requests.length, 1);
    assert.equal(created.editor.editorConfig.mode, 'view');
    assert.match(created.id, /^onlyoffice-preview-/);
    const closeBtn = (h.created[0].children[0].children[1].children || []).find(c => c.tag === 'button' && c.textContent.includes('关闭')) || h.created[0].children[0].children[1];
    closeBtn.events.click();
    assert.equal(destroyed, true);
});

test('意外的内容类型不展示为图片', async () => {
    const h = harness('text/html');
    const entry = { state: { artifacts: [{ id: '106', rendition: { id: '13', format: 'svg', ready: true } }] } };
    await h.api.perform(entry, 'preview', { dataset: { taskArtifact: '106', taskRendition: '13' } });
    assert.equal(h.created[0].children[1].children[0].textContent, '结果文件不是受支持的图片格式。');
    assert.match(h.toasts[0], /不是受支持的图片/);
});

test('切换到新文件后，旧预览的迟到失败不会覆盖新面板或弹出错误', async () => {
    const h = harness();
    const originalFetch = h.context.apiFetch;
    let rejectOld;
    h.context.apiFetch = url => url.includes('/renditions/11/') ? new Promise((_resolve, reject) => { rejectOld = reject; }) : originalFetch(url);
    const entry = { state: { artifacts: [
        { id: '1', title: '旧图', rendition: { id: '11', format: 'svg', ready: true } },
        { id: '2', title: '新文档', rendition: { id: '13', format: 'docx', ready: true } }
    ] } };
    const old = h.api.perform(entry, 'preview', { dataset: { taskArtifact: '1', taskRendition: '11' } });
    await h.api.perform(entry, 'preview', { dataset: { taskArtifact: '2', taskRendition: '13' } });
    rejectOld(new Error('旧请求失败'));
    await old;
    assert.equal(h.created[0].removed, true);
    const titleEl = (h.created[1].children[0].children[0].children || []).find(c => c.tag === 'strong') || h.created[1].children[0].children[0];
    assert.equal(titleEl.textContent, '新文档');
    assert.deepEqual(h.toasts, []);
});

test('任务结果 PDF 产物优先使用画布分页预览并在关闭时释放 PDF 实例', async () => {
    const renderedPages = [];
    let destroyed = false;
    let loadSignal = null;
    const pdfPreview = {
        load: async (_blob, signal) => {
            loadSignal = signal;
            return { numPages: 2, destroy: async () => { destroyed = true; } };
        },
        renderPage: async (_doc, pageNum, _width, label) => {
            renderedPages.push({ pageNum, label });
            return { tag: 'canvas', pageNum, label };
        }
    };
    const h = harness('application/pdf', null, { 'apps.pdfPreview': pdfPreview, 'chat.codeDelivery': null });
    const entry = { state: { artifacts: [{ id: '201', title: '年度汇总', rendition: { id: '25', format: 'pdf', ready: true } }] } };
    await h.api.perform(entry, 'preview', { dataset: { taskArtifact: '201', taskRendition: '25' } });
    assert.deepEqual(h.requests, ['/api/agents/renditions/25/download-token', '/api/agents/renditions/25/download?token=one-use']);
    assert.equal(renderedPages.length, 1);
    assert.equal(renderedPages[0].pageNum, 1);
    const wrap = h.created[0].children[1].children[1];
    assert.match(wrap.className, /chat-result-preview-pdf/);
    const toolbar = wrap.children[0];
    const nextBtn = toolbar.children[2];
    const pager = toolbar.children[1];
    assert.equal(pager.textContent, '1 / 2');
    nextBtn.events.click();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(renderedPages.length, 2);
    assert.equal(renderedPages[1].pageNum, 2);
    assert.equal(pager.textContent, '2 / 2');
    const closeBtn = (h.created[0].children[0].children[1].children || []).find(c => c.tag === 'button' && c.textContent.includes('关闭'));
    closeBtn.events.click();
    assert.equal(loadSignal.aborted, true);
    assert.equal(destroyed, true);
});

test('任务结果 PDF 在缺少画布组件时回退 iframe 预览并释放临时地址', async () => {
    const h = harness('application/pdf', null, { 'apps.pdfPreview': null, 'chat.codeDelivery': null });
    const entry = { state: { artifacts: [{ id: '202', title: '汇报材料', rendition: { id: '26', format: 'pdf', ready: true } }] } };
    await h.api.perform(entry, 'preview', { dataset: { taskArtifact: '202', taskRendition: '26' } });
    const frame = h.created[0].children[1].children[1];
    assert.equal(frame.tag, 'iframe');
    assert.equal(frame.src, 'blob:test');
    const closeBtn = (h.created[0].children[0].children[1].children || []).find(c => c.tag === 'button' && c.textContent.includes('关闭'));
    closeBtn.events.click();
    assert.deepEqual(h.revoked, ['blob:test']);
});

test('非 PDF MIME 的任务结果不会展示为 PDF 预览', async () => {
    const h = harness('text/html', null, { 'apps.pdfPreview': null, 'chat.codeDelivery': null });
    const entry = { state: { artifacts: [{ id: '203', title: '伪装文档', rendition: { id: '27', format: 'pdf', ready: true } }] } };
    await h.api.perform(entry, 'preview', { dataset: { taskArtifact: '203', taskRendition: '27' } });
    assert.equal(h.created[0].children[1].children[0].textContent, '结果文件不是受支持的 PDF 格式。');
    assert.match(h.toasts[0], /不是受支持的 PDF 格式/);
});
