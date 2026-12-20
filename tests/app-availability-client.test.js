const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function createHarness(fetchCatalog) {
    const modules = {};
    const clicks = [];
    const toasts = [];
    const state = { active: '', returnedHome: 0 };
    const window = { Pivot: {
        legacy: { currentUser: { id: 1 } },
        exposeModule(name, api) { modules[name] = api; }
    } };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../client/chat/apps-workbench-availability.js'), 'utf8'), {
        window,
        document: {
            hidden: false,
            getElementById() { return null; },
            querySelector() { return null; },
            querySelectorAll() { return []; },
            addEventListener(_type, callback) { clicks.push(callback); }
        },
        API_BASE: '/api', apiFetch: fetchCatalog, setInterval() {}, renderAppsGrid() {},
        getStoredAppsActiveApp: () => state.active,
        showAppsHome() { state.active = ''; state.returnedHome += 1; },
        showToast(message) { toasts.push(message); }
    });
    return { api: modules['apps.availability'], window, clicks, state, toasts };
}

const response = (apps, canManage = false) => ({ ok: true, json: async () => ({ apps, canManage }) });

test('应用目录的迟到响应不能恢复上一账号的卡片和管理权限', async () => {
    const requests = [];
    const harness = createHarness(() => new Promise(resolve => requests.push(resolve)));
    const oldRequest = harness.api.refresh();
    harness.window.Pivot.legacy.currentUser = { id: 2 };
    const newRequest = harness.api.refresh();
    requests[1](response([]));
    assert.equal(await newRequest, true);
    requests[0](response([{ id: 'ocr', enabled: false }], true));
    assert.equal(await oldRequest, false);
    assert.equal(harness.api.visibleApps([{ id: 'ocr' }]).length, 0);
    const count = requests.length;
    harness.clicks[0]({ target: { closest: () => ({ dataset: { appToggle: 'ocr' } }) } });
    assert.equal(requests.length, count);
});

test('代码工作区关闭时同步清理状态，其他应用保持可见', async () => {
    const harness = createHarness(async () => response([{ id: 'code-workspace', enabled: false }, { id: 'ocr', enabled: true }]));
    let resets = 0;
    harness.window.Pivot.moduleApi = name => name === 'chat.workspaceStatus' ? { reset() { resets++; } } : null;
    assert.equal(await harness.api.refresh(), true);
    assert.equal(resets, 1);
    assert.equal(harness.api.isEnabled('ocr'), true);
});

test('目录请求失败时隐藏旧卡片，禁止打开，成功重试后恢复', async () => {
    let failing = false;
    const harness = createHarness(async () => {
        if (failing) throw new Error('网络不可用');
        return response([{ id: 'ocr', enabled: true }]);
    });
    await harness.api.refresh();
    assert.equal(harness.api.isEnabled('ocr'), true);
    failing = true;
    assert.equal(await harness.api.refresh(), false);
    assert.equal(harness.api.isEnabled('ocr'), false);
    await assert.rejects(harness.api.ensureEnabled('ocr'), /无法确认应用状态/);
    failing = false;
    assert.equal(await harness.api.refresh(), true);
    await harness.api.ensureEnabled('ocr');
});

test('应用关闭后同步退出正在显示的应用，保留全局开关的读取结果', async () => {
    const harness = createHarness(async () => response([], true));
    harness.state.active = 'ocr';
    assert.equal(await harness.api.refresh(), true);
    assert.equal(harness.state.returnedHome, 1);
    assert.equal(harness.state.active, '');
    assert.equal(harness.api.isEnabled('ocr'), false);
    assert.match(harness.toasts[0], /已关闭/);
});

test('应用卡片不再显示冗余的可用标签，分类按卡片数量设置比例列宽', async () => {
    const elements = new Map([
        ['apps-grid', { html: '', contains: () => false, querySelectorAll: () => [] }],
        ['apps-empty', { html: '', hidden: false, classList: { toggle(_name, flag) { this.hidden = flag; } } }]
    ]);
    const modules = {};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../client/chat/apps-workbench-availability.js'), 'utf8'), {
        window: { Pivot: { legacy: { currentUser: { id: 1 } }, exposeModule(name, api) { modules[name] = api; } } },
        document: {
            hidden: false,
            activeElement: null,
            getElementById: id => elements.get(id) || null,
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener() {}
        },
        PivotSafeHtml: { setHtml(node, html) { node.html = html; } },
        escapeAppsHtml: text => String(text || ''),
        getAppIconSvg: () => '<svg></svg>',
        API_BASE: '/api',
        apiFetch: async () => response([
            { id: 'mindmaps', enabled: true },
            { id: 'presentations', enabled: true },
            { id: 'official-writing', enabled: true },
            { id: 'ocr', enabled: false }
        ], true),
        setInterval() {},
        renderAppsGrid() {},
        getStoredAppsActiveApp: () => '',
        showAppsHome() {},
        showToast() {}
    });
    await modules['apps.availability'].refresh();
    modules['apps.availability'].render([
        { id: 'mindmaps', name: '思维导图', category: '办公创作', description: '梳理思路', icon: 'git-branch', tags: ['脑图'], status: 'available' },
        { id: 'presentations', name: 'PPT 制作', category: '办公创作', description: '制作演示', icon: 'presentation', tags: ['PPT'], status: 'available' },
        { id: 'official-writing', name: '公文写作', category: '办公创作', description: '规范排版', icon: 'file-text', tags: ['公文'], status: 'available' },
        { id: 'ocr', name: '文字识别', category: '文档处理', description: '识别正文', icon: 'scan-text', tags: ['识别'], status: 'available' }
    ]);
    const html = elements.get('apps-grid').html;
    assert.doesNotMatch(html, />可用</);
    assert.match(html, /class="app-card-switch-label sr-only">关闭<\/span>/);
    assert.match(html, /class="app-card-status is-disabled">已关闭<\/em>/);
    assert.match(html, /class="apps-category" data-app-count="3" aria-label="办公创作"/);
    assert.match(html, /class="apps-category" data-app-count="1" aria-label="文档处理"/);

    const gridCss = fs.readFileSync(path.join(__dirname, '../client/chat/styles/workspaces/apps/apps-grid.css'), 'utf8');
    assert.match(gridCss, /\.apps-hub-layout\s*\{[^}]*grid-template-columns:\s*216px\s+minmax\(0,\s*1fr\);/);
    assert.match(gridCss, /\.apps-grid\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\);/);
    assert.match(gridCss, /\.apps-category\s*>\s*h3::before/);
    assert.match(gridCss, /\.app-card-switch-label\s*\{[^}]*clip:\s*rect\(0,\s*0,\s*0,\s*0\);/);
});
