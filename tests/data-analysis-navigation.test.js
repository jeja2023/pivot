const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function createSessionStorage() {
    const values = new Map();
    return {
        getItem(key) { return values.get(key) || null; },
        setItem(key, value) { values.set(key, String(value)); }
    };
}

function createElement(id, tab) {
    const classes = new Set(id === 'data-analysis-overview-panel' || tab === 'overview' ? ['active'] : []);
    return {
        id,
        dataset: tab ? { dataAnalysisTab: tab } : {},
        value: '',
        classList: {
            add(name) { classes.add(name); },
            remove(name) { classes.delete(name); },
            toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); },
            contains(name) { return classes.has(name); }
        }
    };
}

function createNavigationHarness() {
    const sessionStorage = createSessionStorage();
    const window = { sessionStorage, Pivot: { legacy: {} } };
    const context = { window, String, Number, Set };
    vm.runInNewContext(read('client/chat/data-analysis/context.js'), context, {
        filename: 'client/chat/data-analysis/context.js'
    });

    const tabs = ['overview', 'cleaning', 'chart', 'compare', 'query', 'pivot', 'ai', 'history']
        .map(tab => createElement('', tab));
    const panels = tabs.map(tab => createElement(`data-analysis-${tab}-panel`));
    const elements = new Map([
        ['data-analysis-query-sql', createElement('data-analysis-query-sql')],
        ['data-analysis-query-mode-visual', createElement('data-analysis-query-mode-visual')],
        ['data-analysis-query-mode-sql', createElement('data-analysis-query-mode-sql')],
        ['data-analysis-query-visual-box', createElement('data-analysis-query-visual-box')],
        ['data-analysis-query-sql-box', createElement('data-analysis-query-sql-box')]
    ]);
    const document = {
        querySelector(selector) {
            if (selector === '.data-analysis-tab.active') return tabs.find(tab => tab.classList.contains('active')) || null;
            return null;
        },
        querySelectorAll(selector) {
            if (selector === '.data-analysis-tab') return tabs;
            if (selector === '.data-analysis-tab-panel') return panels;
            return [];
        },
        getElementById(id) { return elements.get(id) || null; }
    };
    context.document = document;
    const app = context.window.Pivot.legacy.PivotDataAnalysis;
    app.updateToolbarHeader = () => {};
    app.renderVisualQueryControls = () => {};
    app.renderQuery = () => {};
    app.renderChart = () => {};
    app.renderCompare = () => {};
    app.renderCompareKeyOptions = () => {};
    app.renderPivot = () => {};
    app.renderHistory = () => {};
    app.resetAiWorkspace = () => {};
    app.resumeAiWorkspace = () => {};
    vm.runInNewContext(read('client/chat/data-analysis/events.js'), context, {
        filename: 'client/chat/data-analysis/events.js'
    });
    return { app, sessionStorage };
}

test('数据分析页签刷新时恢复当前页，并在切换后清空上一页的临时查询结果', () => {
    const { app, sessionStorage } = createNavigationHarness();
    const { state } = app;

    app.activateTab('query');
    assert.equal(sessionStorage.getItem('pivot_data_analysis_active_tab'), 'query');
    assert.equal(app.getStoredActiveTab(), 'query');

    state.query = { rows: [{ id: 1 }] };
    state.queryPage = 3;
    state.queryMode = 'sql';
    state.visualQuery.filters[0].value = '旧条件';
    app.activateTab('chart');

    assert.equal(state.query, null);
    assert.equal(state.queryPage, 1);
    assert.equal(state.queryMode, 'visual');
    assert.equal(state.visualQuery.filters.length, 1);
    assert.equal(state.visualQuery.filters[0].field, '');
    assert.equal(state.visualQuery.filters[0].operator, 'eq');
    assert.equal(state.visualQuery.filters[0].value, '');
    assert.equal(sessionStorage.getItem('pivot_data_analysis_active_tab'), 'chart');

    state.chart = { title: '旧图表' };
    app.activateTab('pivot');
    assert.equal(state.chart, null);

    state.pivot = { rows: [{ label: '旧透视结果' }] };
    app.activateTab('ai');
    assert.equal(state.pivot, null);

    let resetAiCalls = 0;
    app.resetAiWorkspace = () => { resetAiCalls += 1; };
    app.activateTab('history');
    assert.equal(resetAiCalls, 1);

    state.artifacts = [{ id: 'old-artifact' }];
    app.activateTab('overview');
    assert.equal(state.artifacts.length, 0);
});

test('无效的已存页签安全回退到数据总览', () => {
    const { app, sessionStorage } = createNavigationHarness();
    sessionStorage.setItem('pivot_data_analysis_active_tab', 'unknown-tab');

    assert.equal(app.getStoredActiveTab(), 'overview');
});

test('数据清洗页签可被保存恢复，离开时会清理临时规则与预览', () => {
    const { app, sessionStorage } = createNavigationHarness();
    let resetCalls = 0;
    app.resetCleaningWorkspace = () => { resetCalls += 1; };

    app.activateTab('cleaning');
    assert.equal(sessionStorage.getItem('pivot_data_analysis_active_tab'), 'cleaning');
    assert.equal(app.getStoredActiveTab(), 'cleaning');

    app.activateTab('chart');
    assert.equal(resetCalls, 1);
});

test('数据分析入口未指定页签时使用已保存的页签', () => {
    const core = read('client/chat/data-analysis/core.js');

    assert.match(core, /let requestedTab = normalizeTab\(explicitTab \|\| getStoredActiveTab\(\)\);/);
});

test('数据分析侧边菜单统一采用导航样式，不混入通用操作按钮样式', () => {
    const view = read('client/chat/data-analysis/view.js');
    const navMeta = read('client/chat/data-analysis/navigation-metadata.js');

    assert.match(view, /\$\{app\.analysisNavigationMarkup\}/);
    for (const tab of ['governance', 'assets', 'dashboards']) {
        assert.match(navMeta, new RegExp(`<button class="data-analysis-tab" type="button" data-data-analysis-tab="${tab}"`));
        assert.doesNotMatch(navMeta, new RegExp(`<button class="[^\"]*btn-secondary[^\"]*" type="button" data-data-analysis-tab="${tab}"`));
    }

    const overviewCss = read('client/chat/styles/workspaces/apps/data-analysis-overview.css');
    const resultsCss = read('client/chat/styles/workspaces/apps/data-analysis-results.css');
    const transactionsJs = read('client/chat/data-analysis/transactions.js');
    assert.match(overviewCss, /grid-template-columns:\s*216px minmax\(0, 1fr\);/);
    assert.match(overviewCss, /\.data-analysis-nav-group \+ \.data-analysis-nav-group\s*\{[\s\S]*?border-top:\s*1px dashed/);
    for (const tab of ['overview', 'governance', 'cleaning', 'query', 'compare', 'pivot', 'chart', 'ai', 'transactions', 'assets', 'dashboards', 'history', 'modeling']) {
        assert.match(overviewCss, new RegExp(`\\.data-analysis-tab\\[data-data-analysis-tab='${tab}'\\]::before`));
    }
    assert.match(resultsCss, /@media \(max-width: 820px\)[\s\S]*?\.data-analysis-tabs\s*\{[\s\S]*?flex-direction:\s*row;/);
    assert.match(transactionsJs, /\.data-analysis-nav-group\[aria-label="分析"\]/);
});

test('字段治理、分析资产和仪表盘拥有独立的工作台标题与说明', () => {
    const app = {}, title = {}, meta = {};
    const context = { window: { Pivot: { legacy: { PivotDataAnalysis: app } } }, document: {
        getElementById(id) { return id === 'data-analysis-title' ? title : id === 'data-analysis-meta' ? meta : null; },
        querySelector() { return null; }
    } };
    vm.runInNewContext(read('client/chat/data-analysis/navigation-metadata.js'), context);
    vm.runInNewContext(read('client/chat/data-analysis/view.js'), context);
    for (const [tab, expectedTitle, description] of [['governance', '字段治理', /^统一维护字段定义/], ['assets', '分析资产', /^保存、共享和复跑当前图表/], ['dashboards', '仪表盘', /^组合分析资产形成协作看板/]]) {
        app.updateToolbarHeader(tab);
        assert.equal(title.textContent, expectedTitle); assert.match(meta.textContent, description);
    }
    app.updateToolbarHeader('unknown-tab'); assert.equal(title.textContent, '数据总览');
    const loader = read('client/chat/apps-workbench-data-analysis.js');
    const metadataIndex = loader.indexOf('/chat/data-analysis/navigation-metadata.js'), viewIndex = loader.indexOf('/chat/data-analysis/view.js');
    assert.ok(metadataIndex >= 0 && viewIndex > metadataIndex);
});

test('数据建模注册为应用中心独立并列应用，且激活时自动进入全宽沉浸布局并支持一键互跳恢复', () => {
    const appsCore = read('client/chat/apps-workbench-core.js');
    assert.match(appsCore, /id:\s*'data-modeling'[\s\S]*?name:\s*'数据建模'/);
    assert.match(appsCore, /showDataModelingAppFromRegistry/);

    const sessionStorage = createSessionStorage();
    const panel = createElement('data-analysis-panel-root');
    const titles = [];
    const availableApps = new Set(['data-analysis', 'data-modeling']);
    const window = {
        sessionStorage,
        Pivot: {
            legacy: {},
            moduleApi(name) {
                if (name === 'apps.availability') return { isEnabled: id => availableApps.has(id) };
                if (name === 'workspaces.apps') {
                    return { setAppsTitle(title, subtitle) { titles.push({ title, subtitle }); } };
                }
                return null;
            }
        }
    };
    const context = { window, String, Number, Set };
    vm.runInNewContext(read('client/chat/data-analysis/context.js'), context, {
        filename: 'client/chat/data-analysis/context.js'
    });
    const tabs = ['overview', 'modeling', 'chart'].map(tab => createElement('', tab));
    const panels = tabs.map(tab => createElement(`data-analysis-${tab}-panel`));
    context.document = {
        querySelector(selector) {
            if (selector === '.data-analysis-panel') return panel;
            if (selector === '.data-analysis-tab.active') return tabs.find(tab => tab.classList.contains('active')) || null;
            return null;
        },
        querySelectorAll(selector) {
            if (selector === '.data-analysis-tab') return tabs;
            if (selector === '.data-analysis-tab-panel') return panels;
            return [];
        },
        getElementById() { return null; }
    };
    const app = context.window.Pivot.legacy.PivotDataAnalysis;
    app.toast = () => {};
    app.updateToolbarHeader = () => {};
    app.renderChart = () => {};
    let activatedModelingCount = 0;
    app.onDataAnalysisTabActivated = tab => { if (tab === 'modeling') activatedModelingCount += 1; };
    vm.runInNewContext(read('client/chat/data-analysis/events.js'), context, {
        filename: 'client/chat/data-analysis/events.js'
    });

    app.activateTab('chart');
    assert.equal(app.state.lastAnalysisTab, 'chart');
    assert.equal(panel.classList.contains('is-modeling-immersive'), false);

    app.activateTab('modeling');
    assert.equal(panel.classList.contains('is-modeling-immersive'), true);
    assert.equal(activatedModelingCount, 1);
    assert.equal(titles.at(-1)?.title, '数据建模');

    sessionStorage.setItem('pivot_apps_active_app', 'data-modeling');
    app.activateTab(app.state.lastAnalysisTab);
    assert.equal(panel.classList.contains('is-modeling-immersive'), false);
    assert.equal(sessionStorage.getItem('pivot_apps_active_app'), 'data-analysis');
    assert.equal(titles.at(-1)?.title, '数据分析');
    availableApps.delete('data-modeling');
    app.activateTab('modeling');
    assert.equal(panel.classList.contains('is-modeling-immersive'), false);
    assert.equal(activatedModelingCount, 1);
    availableApps.add('data-modeling');
    availableApps.delete('data-analysis');
    app.activateTab('modeling');
    app.activateTab('chart');
    assert.equal(panel.classList.contains('is-modeling-immersive'), true);
    assert.equal(titles.at(-1)?.title, '数据建模');
});

test('打开数据建模不污染数据分析页签，从应用中心打开数据分析不误入数据建模', async () => {
    const sessionStorage = createSessionStorage();
    sessionStorage.setItem('pivot_data_analysis_active_tab', 'modeling');
    const activated = [];
    const viewEl = createElement('data-analysis-view');
    const window = {
        sessionStorage,
        Pivot: {
            legacy: { setAppsSessionValue(k, v) { sessionStorage.setItem(k, v); } },
            moduleApi(name) {
                if (name === 'apps.availability') {
                    return {
                        ensureEnabled: async () => {},
                        isEnabled: () => true,
                        syncRelatedEntrances() {}
                    };
                }
                return {};
            }
        }
    };
    const context = {
        window,
        document: {
            getElementById: () => null,
            querySelector: () => null,
            querySelectorAll: () => []
        },
        apiFetch: async () => ({ ok: true, status: 200, json: async () => ({ datasets: [] }) }),
        API_BASE: '/api',
        String, Number, Set, URLSearchParams, Promise
    };
    vm.runInNewContext(read('client/chat/data-analysis/context.js'), context, { filename: 'client/chat/data-analysis/context.js' });
    vm.runInNewContext(read('client/chat/data-analysis/core.js'), context, { filename: 'client/chat/data-analysis/core.js' });
    const app = context.window.Pivot.legacy.PivotDataAnalysis;
    app.ensureView = () => viewEl;
    ['renderHeader', 'renderOverview', 'renderControls', 'renderSummary', 'renderQuery', 'renderQueryFields', 'renderPivot', 'renderPivotControls', 'renderChart', 'renderCompare', 'renderHistory'].forEach(fn => {
        app[fn] = () => {};
    });
    app.activateTab = tab => { activated.push(tab); };

    // 即使 sessionStorage 残留 modeling，应用中心打开数据分析必须回退到数据分析页签而非数据建模。
    await app.showDataAnalysisApp();
    assert.ok(activated.length > 0);
    assert.ok(activated.every(tab => tab === 'overview'), `预期全部激活 overview，实际：${activated.join(', ')}`);
    assert.equal(sessionStorage.getItem('pivot_data_analysis_active_tab'), 'overview');

    // 验证切换到 modeling 不会污染已保存的数据分析页签。
    const { app: navApp, sessionStorage: navStorage } = createNavigationHarness();
    navApp.activateTab('chart');
    assert.equal(navStorage.getItem('pivot_data_analysis_active_tab'), 'chart');
    navApp.activateTab('modeling');
    assert.equal(navStorage.getItem('pivot_data_analysis_active_tab'), 'chart');
});
