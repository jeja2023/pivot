'use strict';
/* global window, document, getComputedStyle -- 浏览器回调在页面上下文运行。 */
const { test, expect } = require('@playwright/test');
const { Client } = require('pg');

for (const width of [1366, 390]) test(`知识治理在 ${width} 像素下筛选分页并忽略旧搜索响应`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/chat');
    await page.locator('#username').fill('admin');
    await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
    await page.locator('#auth-submit').click();
    await expect(page.locator('#auth-container')).toBeHidden();
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench());
    await expect(page.locator('#knowledge-workbench-modal')).toBeVisible();
    await page.route('**/api/models?**', route => route.fulfill({ json: { data: [
        { id: 701, name: '默认回答模型', status: 'active' },
        { id: 702, name: '用于检索证据的长名称回答模型', status: 'active' }
    ] } }));
    await page.route('**/api/knowledge/documents?**', async route => {
        const params = new URL(route.request().url()).searchParams;
        const next = params.get('cursor') === 'next';
        await route.fulfill({ json: { data: [{ id: next ? 2 : 1, title: `${params.get('search') || '全部'} ${next ? '第二页资料' : '第一页资料'}`, lifecycle_status: 'published' }], nextCursor: next ? null : 'next' } });
    });
    const createDeferred = () => {
        let resolve, reject;
        const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        return { promise, resolve, reject };
    };
    const firstStarted = createDeferred();
    const releaseFirst = createDeferred();
    let currentFilters, submittedAnswer;
    await page.route('**/api/knowledge/search', async route => {
        const { query, filters } = route.request().postDataJSON();
        if (query === '较早的问题') { firstStarted.resolve(); await releaseFirst.promise; }
        else currentFilters = filters;
        await route.fulfill({ json: { candidateCount: 1, results: [{ selected: true, documentName: query, text: query }] } }).catch(() => {});
    });
    await page.route('**/api/knowledge/ask', route => {
        submittedAnswer = route.request().postDataJSON();
        return route.fulfill({ json: { answer: '基于所选证据的回答' } });
    });
    await page.evaluate(() => window.Pivot.moduleApi('knowledge.product').openKnowledgeProduct());
    const modal = page.locator('#knowledge-product-modal');
    const query = modal.locator('#knowledge-product-query');
    const filterGroup = modal.getByRole('group', { name: '知识检索筛选' });
    const model = filterGroup.getByLabel('回答模型');
    await expect(model).toBeEnabled();
    await expect(modal.locator('#knowledge-product-active-scope')).toContainText('全部标签');
    await expect(modal.locator('#knowledge-product-results')).toBeHidden();
    const filterLayout = () => filterGroup.evaluate(group => {
        const controls = [...group.querySelectorAll('select, input')];
        return {
            rows: new Set(controls.map(control => Math.round(control.getBoundingClientRect().top))).size,
            heights: [...new Set(controls.map(control => getComputedStyle(control).height))],
            fontSizes: [...new Set(controls.map(control => getComputedStyle(control).fontSize))],
            queryFontSize: getComputedStyle(document.getElementById('knowledge-product-query')).fontSize,
            overflow: group.scrollWidth > group.clientWidth
        };
    });
    const layout = await filterLayout();
    expect(layout.rows).toBe(width === 1366 ? 1 : 2);
    expect(layout.heights).toEqual(['40px']);
    expect(layout.fontSizes).toEqual([layout.queryFontSize]);
    expect(layout.overflow).toBe(false);
    if (width === 390) {
        await page.setViewportSize({ width: 320, height: 900 });
        const narrowLayout = await filterLayout();
        expect(narrowLayout.rows).toBe(4);
        expect(narrowLayout.overflow).toBe(false);
        await page.setViewportSize({ width, height: 900 });
    }
    await filterGroup.getByLabel('验证状态').selectOption('verified');
    await filterGroup.getByLabel('资料来源').selectOption('upload');
    await filterGroup.getByLabel('更新起始日期').fill('2026-01-02');
    await query.fill('较早的问题');
    await modal.getByRole('button', { name: '检索证据' }).click();
    await firstStarted.promise;
    await query.fill('当前的问题');
    await modal.getByRole('button', { name: '检索证据' }).click();
    await expect(modal.locator('#knowledge-product-results')).toContainText('当前的问题');
    expect(currentFilters).toEqual({ verifiedStatus: 'verified', sourceKind: 'upload', updatedAfter: '2026-01-02' });
    releaseFirst.resolve();
    await expect(modal.locator('#knowledge-product-results')).not.toContainText('较早的问题');
    await model.selectOption('702');
    await modal.getByRole('button', { name: '生成有据回答' }).click();
    await expect(modal.locator('#knowledge-product-answer')).toContainText('基于所选证据的回答');
    expect(submittedAnswer).toMatchObject({ query: '当前的问题', model: '702', filters: currentFilters });
    await modal.getByRole('tab', { name: '知识内容' }).click();
    const searchForm = modal.getByRole('search', { name: '筛选知识内容' });
    await searchForm.getByRole('searchbox', { name: '资料标题' }).fill('采购');
    await expect(searchForm.getByRole('combobox', { name: '资料状态' })).toHaveCSS('height', '40px');
    await expect(searchForm.getByRole('button', { name: '筛选' })).toHaveCSS('height', '40px');
    await searchForm.getByRole('button', { name: '筛选' }).click();
    await expect(modal.locator('#knowledge-product-documents')).toContainText('采购 第一页资料');
    const pager = modal.getByRole('navigation', { name: '知识内容分页' });
    await expect(pager).toHaveCSS('justify-content', 'center');
    await expect(pager.getByRole('button', { name: '上一页' })).toBeDisabled();
    await expect(pager.locator('[aria-current="page"]')).toHaveText('第 1 页');
    await pager.getByRole('button', { name: '下一页' }).click();
    await expect(modal.locator('#knowledge-product-documents')).toContainText('采购 第二页资料');
    await expect(pager.locator('[aria-current="page"]')).toHaveText('第 2 页');
    await expect(pager.getByRole('button', { name: '下一页' })).toBeDisabled();
    await pager.getByRole('button', { name: '上一页' }).click();
    await expect(modal.locator('#knowledge-product-documents')).toContainText('采购 第一页资料');
    await expect(modal.getByRole('button', { name: '关闭检索与治理' })).toBeVisible();
});

test('知识质量评测的线上问答指标在桌面和窄屏紧凑排列', async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 900 });
    await page.goto('/chat');
    await page.locator('#username').fill('admin');
    await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
    await page.locator('#auth-submit').click();
    await expect(page.locator('#auth-container')).toBeHidden();
    await page.route('**/api/knowledge/evaluations/cases?**', route => route.fulfill({ json: { data: [] } }));
    await page.route('**/api/knowledge/evaluations/runs?**', route => route.fulfill({ json: { data: [] } }));
    await page.route('**/api/knowledge/answers/metrics?**', route => route.fulfill({ json: {
        metrics: { days: 30, total: 8, acceptanceRate: 0.75, averageCandidates: 4.25, averageSources: 1.5 }
    } }));
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench());
    await page.locator('#knowledge-tools-summary').click();
    await page.locator('#knowledge-product-open').click();
    const modal = page.getByRole('dialog', { name: '检索与治理' });
    await modal.getByRole('tab', { name: '质量评测' }).click();
    const evaluation = modal.getByRole('tabpanel', { name: '质量评测' });
    const live = evaluation.getByRole('region', { name: '近 30 天线上问答' });
    await expect(live.locator('dd')).toHaveText(['8 次', '75%', '4.3', '1.5']);
    await expect(evaluation.getByText('暂无黄金问题集。')).toBeVisible();
    await expect(evaluation.getByRole('heading', { name: '评测记录' })).toBeHidden();
    for (const width of [1366, 390]) {
        await page.setViewportSize({ width, height: 900 });
        const layout = await evaluation.evaluate(panel => {
            const toolbar = panel.querySelector('.knowledge-product-toolbar').getBoundingClientRect();
            const summary = panel.querySelector('.knowledge-evaluation-summary').getBoundingClientRect();
            const metrics = [...panel.querySelectorAll('.knowledge-metrics-grid > div')];
            return { rows: new Set(metrics.map(item => Math.round(item.getBoundingClientRect().top))).size,
                gap: Math.round(summary.top - toolbar.bottom), overflow: panel.scrollWidth > panel.clientWidth };
        });
        expect(layout).toEqual({ rows: width === 1366 ? 1 : 2, gap: 12, overflow: false });
    }
});

test('整理文档在窄屏适配长文件名并保存点选的标签', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const name = `${'knowledge-document-'.repeat(6)}.md`;
    await page.route('**/api/rag/docs?**', route => route.fulfill({ json: {
        data: [{ id: 812, name, status: 'ready', can_edit: true, tags: ['原标签'] }], total: 1, page: 1, limit: 15
    } }));
    await page.route('**/api/rag/collections', route => route.fulfill({ json: { data: [{ id: 42, name: '项目资料', can_edit: true }] } }));
    await page.route(url => url.pathname === '/api/rag/tags', route => route.fulfill({ json: { data: [{ tag: '原标签' }, { tag: '新标签' }] } }));
    let collection, tags;
    await page.route('**/api/rag/docs/812/collection', route => {
        collection = route.request().postDataJSON();
        return route.fulfill({ json: { success: true } });
    });
    await page.route('**/api/rag/docs/812/tags', route => {
        tags = route.request().postDataJSON();
        return route.fulfill({ json: { success: true } });
    });
    await page.goto('/chat');
    await page.locator('#username').fill('admin');
    await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
    await page.locator('#auth-submit').click();
    await expect(page.locator('#auth-container')).toBeHidden();
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench());
    await page.locator('#rag-upload-btn').click();
    const upload = page.getByRole('dialog', { name: '上传文档' });
    await expect(upload.getByRole('checkbox', { name: '新标签' })).toBeVisible();
    await upload.getByRole('button', { name: '关闭上传文档弹窗' }).click();

    const trigger = page.getByRole('button', { name: '整理', exact: true });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: '整理文档' });
    const collectionSelect = dialog.getByRole('combobox', { name: '专题库' });
    await expect(collectionSelect).toBeFocused();
    await expect(collectionSelect).toHaveCSS('height', '40px');
    await expect(dialog).toHaveAccessibleDescription(name);
    const filenameFits = await dialog.getByText(name, { exact: true }).evaluate(element => element.scrollWidth <= element.clientWidth);
    expect(filenameFits).toBe(true);
    await expect(dialog.getByRole('checkbox', { name: '原标签' })).toBeChecked();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();

    await trigger.click();
    await collectionSelect.selectOption('42');
    await dialog.getByRole('group', { name: '标签' }).getByText('新标签', { exact: true }).click();
    await expect(dialog.getByRole('checkbox', { name: '新标签' })).toBeChecked();
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toBeHidden();
    expect(collection).toEqual({ collectionId: '42' });
    expect(tags).toEqual({ tags: ['原标签', '新标签'] });
});

test('知识图谱默认显示力导向概览，可拖动节点并聚焦二跳关系', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/chat');
    await page.locator('#username').fill('admin');
    await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
    await page.locator('#auth-submit').click();
    await expect(page.locator('#auth-container')).toBeHidden();
    const nodes = [{ id: 1, name: '采购审批', type: 'process' }, { id: 2, name: '财务部', type: 'department' },
        ...Array.from({ length: 11 }, (_, index) => ({ id: index + 3, name: `采购管理材料 ${index + 1}`, type: index % 2 ? 'policy' : 'concept' }))];
    const relations = [
        { id: 1, source_entity_id: 2, target_entity_id: 1, source_name: '财务部', target_name: '采购审批', relation_type: 'responsible_for', doc_name: '采购管理办法', evidence_text: '财务部负责采购复核。' },
        { id: 2, source_entity_id: 1, target_entity_id: 2, source_name: '采购审批', target_name: '财务部', relation_type: 'depends_on', status: 'pending' },
        ...nodes.slice(2).map(node => ({ id: node.id, source_entity_id: 1, target_entity_id: node.id, source_name: '采购审批', target_name: node.name, relation_type: 'references' }))
    ];
    const outerNodes = Array.from({ length: 40 }, (_, index) => ({ id: 14 + index, name: `二跳材料 ${index + 1}`, type: 'data' }));
    const outerRelations = outerNodes.map((node, index) => ({
        id: node.id, source_entity_id: 3 + index % 5, target_entity_id: node.id,
        source_name: nodes[2 + index % 5].name, target_name: node.name, relation_type: 'references'
    }));
    const overviewRelations = [...relations, ...outerRelations, {
        id: 56, source_entity_id: 54, target_entity_id: 55, source_name: '设备管理', target_name: '设备台账',
        source_type: 'process', target_type: 'data', relation_type: 'references'
    }];
    let focusedRequests = 0;
    let summaryRequests = 0;
    await page.route('**/api/rag/graph/summary**', route => {
        summaryRequests++;
        if (summaryRequests === 1) return route.fulfill({ status: 500, json: { error: '统计超时' } });
        return route.fulfill({ json: { entities: nodes.length, relations: relations.length } });
    });
    await page.route(url => url.pathname === '/api/rag/graph/entities', route => route.fulfill({ json: { data: nodes, total: nodes.length } }));
    await page.route(url => url.pathname === '/api/rag/graph/relations', route => {
        const params = new URL(route.request().url()).searchParams;
        expect(params.get('entityId')).toBeNull();
        expect(params.get('limit')).toBe('100');
        return route.fulfill({ json: { data: overviewRelations, total: 124 } });
    });
    await page.route(/\/api\/rag\/graph\/entities\/\d+\?/, route => {
        focusedRequests++;
        const url = new URL(route.request().url());
        expect(url.searchParams.get('depth')).toBe('2');
        const id = Number(url.pathname.split('/').at(-1));
        return route.fulfill({ json: { center: nodes.find(node => node.id === id),
            nodes: id === 1 ? nodes : [...nodes, ...outerNodes], relations: id === 1 ? relations : [...relations, ...outerRelations] } });
    });
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench());
    expect(summaryRequests).toBe(0);
    await page.locator('summary').filter({ hasText: '知识工具' }).click();
    await page.locator('#rag-graph-open-btn').click();
    const graph = page.getByRole('dialog', { name: '知识图谱' });
    const canvas = graph.locator('#rag-graph-canvas');
    const center = canvas.locator('button[aria-current="true"]');
    const neighbor = canvas.getByRole('button', { name: /^财务部/ });
    await expect(graph.getByText('力导向关系图')).toBeVisible();
    await expect(canvas.getByText('关系概览 · 共 124 条，最多展示 100 条')).toBeVisible();
    await graph.getByRole('button', { name: '重试统计' }).click();
    await expect(graph.locator('#rag-graph-summary')).toContainText(`${nodes.length}实体`);
    expect(summaryRequests).toBe(2);
    await expect(canvas.locator('.rag-graph-link')).toHaveCount(54);
    await expect(center).toHaveCount(0);
    expect(focusedRequests).toBe(0);
    const overviewNode = canvas.getByRole('button', { name: /^设备管理/ });
    const position = await overviewNode.boundingBox();
    const links = () => canvas.locator('.rag-graph-link').evaluateAll(items => items.map(path => path.getAttribute('d')));
    const beforeDrag = await links();
    const mapBounds = await canvas.locator('.rag-graph-map-stage').boundingBox();
    const dx = position.x < mapBounds.x + mapBounds.width / 2 ? 34 : -34;
    const dy = position.y < mapBounds.y + mapBounds.height / 2 ? 22 : -22;
    await page.mouse.move(position.x + position.width / 2, position.y + position.height / 2);
    await page.mouse.down();
    await page.mouse.move(position.x + position.width / 2 + dx, position.y + position.height / 2 + dy, { steps: 6 });
    await expect.poll(links).not.toEqual(beforeDrag);
    await page.mouse.up();
    const moved = await overviewNode.boundingBox();
    expect(Math.abs(moved.x - position.x)).toBeGreaterThan(20);
    expect(focusedRequests).toBe(0);
    await graph.locator('#rag-graph-entities').getByRole('button', { name: /^实体名称：采购审批/ }).click();
    await expect(center).toHaveAccessibleName(/采购审批.*中心实体/);
    await expect(canvas.locator('.rag-graph-link')).toHaveCount(13);
    await expect(canvas.locator('.rag-graph-link.is-pending')).toHaveCount(1);
    await expect(graph.locator('#rag-graph-relations')).toContainText('采购管理办法');
    for (const width of [1440, 1024, 390, 320]) {
        await page.setViewportSize({ width, height: 900 });
        await expect.poll(() => canvas.evaluate(root => {
            const stage = root.querySelector('.rag-graph-map-stage');
            const nodes = [...stage.querySelectorAll('.rag-graph-map-node')];
            const rect = stage.getBoundingClientRect();
            const first = stage.querySelector('.rag-graph-link');
            const end = first.getPointAtLength(first.getTotalLength());
            const center = nodes[0].getBoundingClientRect();
            const distance = Math.hypot(end.x - (center.left - rect.left + center.width / 2), end.y - (center.top - rect.top + center.height / 2));
            const boxes = nodes.map(node => node.getBoundingClientRect());
            const circlesFit = boxes.every((box, index) => Math.abs(box.width - box.height) < 1
                && box.left >= rect.left - 1 && box.right <= rect.right + 1
                && boxes.slice(index + 1).every(other => Math.hypot(box.x + box.width / 2 - other.x - other.width / 2,
                    box.y + box.height / 2 - other.y - other.height / 2) > (box.width + other.width) / 2));
            return nodes.length === 13 && circlesFit && Math.abs(distance - center.width / 2 - 2) < 1;
        }), { message: `${width}px 圆形节点与箭头几何` }).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await neighbor.hover();
    await expect(canvas.locator('.rag-graph-link.is-highlighted')).toHaveCount(2);
    const controlPoints = await canvas.locator('.rag-graph-link.is-highlighted').evaluateAll(paths => paths.map(path =>
        path.getAttribute('d').match(/Q (\S+ \S+)/u)?.[1]));
    expect(controlPoints.every(Boolean)).toBe(true);
    expect(new Set(controlPoints).size).toBe(2);
    await graph.getByRole('button', { name: '放大', exact: true }).click();
    await expect(canvas.locator('#rag-graph-zoom-value')).toHaveText('116%');
    await graph.getByRole('button', { name: '复位', exact: true }).click();
    await neighbor.press('Enter');
    await expect(center).toHaveAccessibleName(/财务部.*中心实体/);
    await expect(center).toBeFocused();
    await expect(canvas.locator('.rag-graph-map-node')).toHaveCount(53);
    await expect(canvas.locator('.rag-graph-link')).toHaveCount(53);
    await expect(canvas.getByRole('button', { name: /^二跳材料 40/ })).toBeVisible();
    await canvas.getByText('图例', { exact: true }).click();
    const legend = canvas.locator('.rag-graph-legend-content');
    await expect(legend).toBeVisible();
    await expect(legend.locator('li').filter({ hasText: /^数据40$/ })).toBeVisible();
    const background = () => canvas.locator('.rag-graph-map').evaluate(element => getComputedStyle(element).backgroundColor);
    const lightBackground = await background();
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => { document.body.classList.remove('light-mode'); document.body.classList.add('dark-mode'); });
    expect(await background()).not.toBe(lightBackground);
    await graph.getByRole('button', { name: '返回关系概览' }).click();
    await expect(canvas.getByRole('button', { name: /^设备管理/ })).toBeVisible();
    await expect(center).toHaveCount(0);
});

test('实体校准对齐冻结选项，关闭可放弃更改，保存按表单提交', async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 900 });
    await page.goto('/chat');
    await page.locator('#username').fill('admin');
    await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
    await page.locator('#auth-submit').click();
    await expect(page.locator('#auth-container')).toBeHidden();
    const entity = { id: 18, name: '流程专员', type: 'role', aliases: ['流程负责人'], frozen: false };
    const writes = [];
    await page.route(url => url.pathname === '/api/rag/graph/entities', route => route.fulfill({ json: { data: [entity], total: 1 } }));
    await page.route(url => url.pathname === '/api/rag/graph/entities/18', route => {
        if (route.request().method() === 'PUT') {
            writes.push(route.request().postDataJSON());
            return route.fulfill({ json: { success: true } });
        }
        return route.fulfill({ json: { center: entity, nodes: [entity], relations: [] } });
    });
    await page.evaluate(async () => {
        await window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench();
        await window.Pivot.legacy.openKnowledgeGraph();
    });
    const graph = page.getByRole('dialog', { name: '知识图谱' });
    await graph.locator('#rag-graph-entities').getByRole('button', { name: /^实体名称：流程专员/ }).click();
    const entry = graph.locator('#rag-graph-edit-entity-btn');
    await entry.click();
    const editor = page.getByRole('dialog', { name: '实体校准' });
    const name = editor.getByRole('textbox', { name: '实体名称' });
    const close = editor.getByRole('button', { name: '关闭', exact: true });
    const save = editor.getByRole('button', { name: '保存实体' });
    const freeze = editor.getByRole('checkbox', { name: /冻结人工校准/ });
    await expect(name).toBeFocused();
    await expect(name).toHaveCSS('height', '40px');
    await expect(editor.getByRole('button', { name: '取消' })).toHaveCount(0);
    for (const width of [1366, 390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        const layout = await freeze.evaluate(input => {
            const checkbox = input.getBoundingClientRect();
            const text = input.nextElementSibling.getBoundingClientRect();
            const body = input.closest('.workspace-modal-body');
            return { inline: checkbox.right < text.left && Math.abs(checkbox.y + checkbox.height / 2 - text.y - text.height / 2) <= 1,
                overflow: body.scrollWidth > body.clientWidth };
        });
        expect(layout).toEqual({ inline: true, overflow: false });
    }
    await editor.getByText('冻结人工校准，后续自动抽取不覆盖', { exact: true }).click();
    await expect(freeze).toBeChecked();
    await close.click();
    await expect(editor).toBeHidden();
    await expect(entry).toBeFocused();
    expect(writes).toHaveLength(0);
    await entry.click();
    await expect(freeze).not.toBeChecked();
    await freeze.check();
    await save.click();
    await expect(editor).toBeHidden();
    expect(writes).toEqual([{ name: '流程专员', type: 'role', description: '', aliases: '流程负责人', frozen: true }]);
});

test('窄屏深色知识治理保持弹窗焦点、可访问名称及退出清理', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto('/chat');
    await page.locator('#username').fill('admin');
    await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
    await page.locator('#auth-submit').click();
    await expect(page.locator('#auth-container')).toBeHidden();
    await page.evaluate(async () => {
        document.body.classList.remove('light-mode');
        document.body.classList.add('dark-mode');
        await window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench();
    });
    await page.locator('#knowledge-tools-summary').click();
    await page.locator('#knowledge-product-open').click();
    const governance = page.getByRole('dialog', { name: '检索与治理' });
    await expect(governance.getByRole('tablist')).toBeVisible();
    const colors = await governance.evaluate(element => {
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d', { willReadFrequently: true });
        const luminance = color => {
            context.fillStyle = '#fff';
            context.clearRect(0, 0, 1, 1);
            context.fillStyle = color;
            context.fillRect(0, 0, 1, 1);
            const pixel = context.getImageData(0, 0, 1, 1).data;
            return [0.2126, 0.7152, 0.0722].reduce((sum, weight, index) => {
                const value = pixel[index] / 255;
                return sum + weight * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
            }, 0);
        };
        return { background: luminance(getComputedStyle(element).backgroundColor), text: luminance(getComputedStyle(element).color) };
    });
    expect(colors.background).toBeLessThan(0.2);
    expect((colors.text + 0.05) / (colors.background + 0.05)).toBeGreaterThanOrEqual(4.5);
    const searchTab = governance.getByRole('tab', { name: '检索证据' });
    const contentTab = governance.getByRole('tab', { name: '知识内容' });
    await contentTab.click();
    await contentTab.press('Home');
    await expect(searchTab).toBeFocused();
    await expect(searchTab).toHaveAttribute('aria-selected', 'true');
    await expect(contentTab).toHaveAttribute('tabindex', '-1');
    const sources = governance.getByRole('tab', { name: '局域网来源' });
    await searchTab.press('ArrowRight');
    await contentTab.press('ArrowRight');
    await expect(sources).toBeFocused();
    const launchSource = governance.getByRole('button', { name: '新建数据源' });
    await launchSource.click();
    const source = page.getByRole('dialog', { name: '新建局域网数据源' });
    await expect(source).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(source).toBeHidden();
    await expect(governance).toBeVisible();
    await expect(launchSource).toBeFocused();
    await launchSource.click();
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').closeKnowledgeWorkbench());
    await expect(source).toBeHidden();
    await expect(governance).toBeHidden();
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench());
    await page.locator('#knowledge-tools-summary').click();
    await page.locator('#knowledge-wiki-open').click();
    const wiki = page.getByRole('dialog', { name: '知识库综合页' });
    await expect(wiki).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(wiki).toBeHidden();
    await expect(page.locator('#knowledge-tools-summary')).toBeFocused();
    await page.evaluate(() => window.Pivot.legacy.openKnowledgeGraph());
    const graph = page.getByRole('dialog', { name: '知识图谱' });
    await expect(graph).toBeVisible();
    await expect(graph.getByRole('button', { name: '关闭知识图谱' })).toBeFocused();
    await page.evaluate(() => window.Pivot.legacy.showKnowledgeGraphEntityEditor({ id: 18, name: '流程专员', type: 'role', aliases: [] }));
    const graphEditor = page.getByRole('dialog', { name: '实体校准' });
    await expect(graphEditor).toBeVisible();
    await expect(graphEditor.locator('#rag-graph-edit-name')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(graphEditor).toBeHidden();
    await expect(graph).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(graph).toBeHidden();
    await page.route('**/api/knowledge/evaluations/cases?**', route => route.fulfill({
        json: { data: [{ id: 101, name: '评测删除确认', query: '如何审批' }] }
    }));
    let deletes = 0;
    await page.route('**/api/knowledge/evaluations/cases/101', async route => {
        if (route.request().method() === 'DELETE') deletes += 1;
        await route.fulfill({ json: { success: true } });
    });
    await page.locator('#knowledge-tools-summary').click();
    await page.locator('#knowledge-product-open').click();
    await governance.getByRole('tab', { name: '质量评测' }).click();
    const remove = governance.getByRole('button', { name: '删除', exact: true });
    await remove.click();
    const confirm = page.getByRole('alertdialog', { name: '删除评测用例' });
    await expect(confirm).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(confirm).toBeHidden();
    await expect(governance).toBeVisible();
    expect(deletes).toBe(0);
    await expect(remove).toBeEnabled();
    await remove.click();
    await confirm.getByRole('button', { name: '确定' }).click();
    await expect.poll(() => deletes).toBe(1);
});

test('共用协作者弹窗批量授权直接保存时保留已有成员，重新打开不会重复回调', async ({ page }) => {
    await page.goto('/chat');
    await page.locator('#username').fill('admin');
    await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
    await page.locator('#auth-submit').click();
    await expect(page.locator('#auth-container')).toBeHidden();
    await page.evaluate(async () => {
        await window.Pivot.loadScriptOnce('/chat/share-collaborators-dialog.js');
        const engine = window.Pivot.moduleApi('share.collaborators');
        const options = {
            modalId: 'fixture-collaborators', owner: { id: 1 },
            users: [
                { id: 1, nickname: '所有者', unit: '研发部' },
                { id: 2, nickname: '已有协作者', unit: '运营部' },
                { id: 3, nickname: '新增协作者', unit: '研发部' }
            ],
            initialCollaborators: [{ id: 2, role: 'viewer' }],
            onSave: payload => window.fixtureCollaborationSaves.push(payload),
            onClose: () => { window.fixtureCollaborationCloses += 1; }
        };
        window.fixtureCollaborationSaves = [];
        window.fixtureCollaborationCloses = 0;
        window.fixtureOpenCollaboration = () => engine.open(options);
        window.fixtureOpenCollaboration();
    });
    const modal = page.locator('#fixture-collaborators');
    await modal.getByRole('tab', { name: '按单位批量授权' }).click();
    await modal.getByRole('checkbox', { name: /研发部/ }).click();
    await modal.locator('#fixture-collaborators-save-btn').click();
    await expect(modal).toBeHidden();
    expect(await page.evaluate(() => window.fixtureCollaborationSaves.map(item => item.collaborators.map(user => user.id).sort()))).toEqual([[2, 3]]);
    await page.evaluate(() => window.fixtureOpenCollaboration());
    const close = modal.locator('.presentation-collab-actions').getByRole('button', { name: '关闭', exact: true });
    await expect(close).toHaveClass(/\bbtn-danger-outline\b/);
    expect(await close.evaluate(button => {
        const style = window.getComputedStyle(button);
        return style.borderTopColor === style.color;
    })).toBe(true);
    await close.click();
    await page.evaluate(() => window.fixtureOpenCollaboration());
    await modal.click({ position: { x: 2, y: 2 } });
    expect(await page.evaluate(() => ({ saves: window.fixtureCollaborationSaves.length, closes: window.fixtureCollaborationCloses }))).toEqual({ saves: 1, closes: 3 });
});

test('资料版本请求迟到时保留当前资料，退出治理后不再打开版本弹窗', async ({ page }) => {
    await page.goto('/chat');
    await page.locator('#username').fill('admin');
    await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
    await page.locator('#auth-submit').click();
    await expect(page.locator('#auth-container')).toBeHidden();
    await page.route('**/api/knowledge/documents?**', route => route.fulfill({ json: { data: [
        { id: 101, title: '复核资料甲', lifecycle_status: 'published' },
        { id: 102, title: '复核资料乙', lifecycle_status: 'published' }
    ] } }));
    const createDeferred = () => {
        let resolve, reject;
        const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        return { promise, resolve, reject };
    };
    const alphaStarted = createDeferred(), releaseAlpha = createDeferred(), alphaFinished = createDeferred();
    let holdAlpha = true;
    const versions = Array.from({ length: 60 }, (_, index) => ({
        id: 600 - index, version_no: 60 - index, status: index === 0 ? 'draft' : 'published',
        updated_at: '2026-01-02T01:30:00Z', change_summary: index === 1 ? '更新审批流程说明' : ''
    }));
    const diffs = [];
    await page.route('**/api/knowledge/documents/102/diff?**', route => {
        const params = new URL(route.request().url()).searchParams;
        diffs.push([params.get('fromVersionId'), params.get('toVersionId')]);
        return route.fulfill({ json: { diff: { changed: 1, changes: [{ type: 'added', line: 1, text: '新版审批条件' }] } } });
    });
    await page.route('**/api/knowledge/documents/*/versions', async route => {
        const alpha = route.request().url().includes('/101/');
        if (alpha && holdAlpha) {
            alphaStarted.resolve();
            await releaseAlpha.promise;
        }
        await route.fulfill({ json: { document: { title: alpha ? '复核资料甲' : '复核资料乙', current_version_id: 599 }, versions: alpha ? [] : versions } }).catch(() => {});
        if (alpha) alphaFinished.resolve();
    });
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench());
    await page.locator('#knowledge-tools-summary').click();
    await page.locator('#knowledge-product-open').click();
    const panel = page.locator('#knowledge-product-modal');
    await panel.getByRole('tab', { name: '知识内容' }).click();
    await panel.locator('[data-knowledge-document="101"]').click();
    await alphaStarted.promise;
    await panel.locator('[data-knowledge-document="102"]').click();
    const version = page.locator('#knowledge-product-version-modal');
    const title = version.locator('#knowledge-version-modal-title');
    await expect(title).toHaveText('复核资料乙');
    releaseAlpha.resolve();
    await alphaFinished.promise;
    await expect(title).toHaveText('复核资料乙');
    const history = version.getByRole('region', { name: '版本历史' });
    const close = version.getByRole('button', { name: '关闭' });
    await expect(version.getByText('共 60 个版本')).toBeVisible();
    await expect(version.locator('.is-current')).toContainText('v59');
    await expect(version.locator('.is-current')).toContainText('当前检索版本');
    await expect(version.getByText('无变更说明')).toHaveCount(0);
    await expect(version.getByRole('button', { name: '提交审核' })).toBeVisible();
    await version.getByRole('button', { name: '查看 v58 与 v59 的差异' }).click();
    const diff = page.getByRole('dialog', { name: /版本差异/ });
    await expect(diff).toContainText('新版审批条件');
    expect(diffs).toEqual([['598', '599']]);
    await diff.getByRole('button', { name: '确定', exact: true }).click();
    await expect(diff).toBeHidden();
    await page.setViewportSize({ width: 390, height: 844 });
    const closeBox = await close.boundingBox();
    await history.evaluate(body => { body.scrollTop = body.scrollHeight; });
    await expect(history.getByText('v1', { exact: true })).toBeInViewport();
    expect(await close.boundingBox()).toEqual(closeBox);
    expect(await history.evaluate(body => body.scrollWidth <= body.clientWidth)).toBe(true);
    await close.click();
    await page.setViewportSize({ width: 1280, height: 900 });
    holdAlpha = false;
    const requested = createDeferred(), resume = createDeferred(), finished = createDeferred();
    await page.route('**/api/knowledge/documents/101/versions', async route => {
        requested.resolve();
        await resume.promise;
        await route.fulfill({ json: { document: { title: '复核资料甲' } } }).catch(() => {});
        finished.resolve();
    });
    await panel.locator('[data-knowledge-document="101"]').click();
    await requested.promise;
    await panel.getByRole('button', { name: '关闭检索与治理' }).click();
    resume.resolve();
    await finished.promise;
    await expect(version).toBeHidden();
});

test('全库重建显示持久任务的调度进度，调度完成后恢复入口', async ({ page }) => {
    await page.goto('/chat');
    await page.locator('#username').fill('admin');
    await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
    await page.locator('#auth-submit').click();
    await expect(page.locator('#auth-container')).toBeHidden();
    let submissions = 0;
    const submitted = { id: 3, status: 'queued', total: 2002, scanned: 0, scheduled: 0, alreadyProcessing: 0 };
    await page.route('**/api/rag/admin/docs/reindex-all', async route => {
        if (route.request().method() === 'POST') {
            submissions += 1;
            return route.fulfill({ json: { run: submitted, deduplicated: false } });
        }
        return route.fulfill({ json: { run: submissions ? {
            ...submitted, status: 'completed', scanned: 2002, scheduled: 2001, alreadyProcessing: 1
        } : null } });
    });
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench());
    const workspace = page.locator('#knowledge-workbench-modal');
    await workspace.getByText('批量治理', { exact: true }).click();
    const reindex = workspace.getByRole('menuitem', { name: '全库重建向量' });
    await reindex.click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确定' }).click();
    const modal = page.locator('#knowledge-reindex-modal');
    await expect(modal).toBeVisible();
    const progress = modal.locator('#rag-system-reindex-progress');
    await expect(progress).toContainText('等待调度');
    await expect(progress).toContainText('2002');
    await expect(progress).toContainText('调度完成');
    await expect(progress).toContainText('已有任务 1 份');
    expect(submissions).toBe(1);
    await expect(workspace.locator('#rag-system-reindex-btn')).toBeEnabled();
    await modal.locator('#rag-reindex-modal-close').click();
    await expect(modal).toBeHidden();
});

test('重建任务支持分批暂停、继续和确认终止，窄屏与重新打开后仍能操作', async ({ page }) => {
    await page.goto('/chat');
    await page.locator('#username').fill('admin');
    await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
    await page.locator('#auth-submit').click();
    await expect(page.locator('#auth-container')).toBeHidden();
    const full = { id: 41, kind: 'full', status: 'indexing', total: 98765, scanned: 98765, scheduled: 98764,
        alreadyProcessing: 1, succeeded: 98750, failed: 2, running: 1 };
    const failed = { id: 42, kind: 'error', status: 'indexing', scheduled: 5, succeeded: 2, running: 1 };
    const actions = [];
    await page.route('**/api/rag/admin/docs/reindex-all', route => route.fulfill({ json: { run: full, runs: [full, failed] } }));
    await page.route('**/api/rag/docs/reindex-runs/*/*', route => {
        const [id, action] = route.request().url().split('/').slice(-2);
        expect(route.request().method()).toBe('POST');
        actions.push([id, action]);
        const run = id === '41' ? full : failed;
        run.status = { pause: 'paused', resume: 'indexing', cancel: 'cancelled' }[action];
        return route.fulfill({ json: { run } });
    });
    const open = () => page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench());
    const openReindexModal = async () => {
        await page.locator('#rag-batch-governance-summary').click();
        await page.locator('#rag-reindex-tasks-btn').click();
        await expect(page.locator('#knowledge-reindex-modal')).toBeVisible();
    };
    await open();
    await expect(page.locator('#rag-batch-governance-summary')).toContainText('批量治理 (2)');
    await openReindexModal();
    const panel = page.getByRole('region', { name: '重建任务' });
    const all = panel.getByRole('group', { name: '全库重建 #41' });
    const batch = panel.getByRole('group', { name: '失败文档重建 #42' });
    await expect(all.getByRole('progressbar')).toHaveText('99.9%');
    await expect(batch.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40');
    for (const width of [1366, 390, 320]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(all.getByRole('button', { name: '暂停' })).toBeVisible();
        await expect(batch.getByRole('button', { name: '终止' })).toBeVisible();
        expect(await panel.locator('.knowledge-reindex-active-list').evaluate(el => el.scrollWidth <= el.clientWidth && [...el.children].every(row => {
            const label = row.firstChild.getBoundingClientRect();
            const buttons = row.lastChild.getBoundingClientRect();
            return row.scrollWidth <= row.clientWidth && (label.right <= buttons.left || label.bottom <= buttons.top);
        }))).toBe(true);
    }
    await all.getByRole('button', { name: '暂停' }).click();
    await expect(all).toContainText('已暂停');
    await expect(batch).toContainText('正在索引');
    await expect(page.locator('#rag-system-reindex-btn')).toBeDisabled();
    await page.locator('#rag-reindex-modal-close').click();
    await page.locator('#knowledge-modal-close').click();
    await open();
    await openReindexModal();
    await all.getByRole('button', { name: '继续' }).click();
    await expect(all).toContainText('正在索引');
    await batch.getByRole('button', { name: '终止' }).click();
    await page.keyboard.press('Escape');
    await expect(batch).toContainText('正在索引');
    await batch.getByRole('button', { name: '终止' }).click();
    await expect(page.getByRole('alertdialog')).toContainText('失败文档重建 #42');
    await page.getByRole('alertdialog').getByRole('button', { name: '确定' }).click();
    await panel.locator('.knowledge-reindex-history > summary').click();
    await expect(batch).toContainText('已终止');
    await expect(batch.getByRole('button')).toHaveCount(0);
    expect(actions).toEqual([['41', 'pause'], ['41', 'resume'], ['42', 'cancel']]);
});

test('行内重建只提交当前就绪文档，完成后保留用户勾选', async ({ page }) => {
    test.setTimeout(60_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离 PostgreSQL 测试库');
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } });
    expect(login.ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
    const file = { name: '行内重建样例.txt', mimeType: 'text/plain', buffer: Buffer.from('知识库行内重建保留资料选择。') };
    const upload = await page.request.post('/api/rag/upload', { headers, multipart: { file } });
    expect(upload.ok()).toBeTruthy();
    const { docId } = await upload.json();
    const chunk = async () => {
        const response = await page.request.get(`/api/rag/docs/${docId}`);
        return response.ok() ? (await response.json()).chunks?.[0]?.id : null;
    };
    await expect.poll(chunk, { timeout: 20_000 }).toBeTruthy();
    const before = await chunk();
    await page.goto('/chat');
    await expect(page.locator('#auth-container')).toBeHidden();
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench());
    const row = page.locator(`tr[data-rag-doc-id="${docId}"]`);
    await row.locator('.rag-doc-check').check();
    const response = page.waitForResponse(res => res.url().endsWith(`/api/rag/docs/${docId}/reindex`) && res.request().method() === 'POST');
    const rebuild = row.getByRole('button', { name: '重建', exact: true });
    await rebuild.click();
    expect(await (await response).json()).toMatchObject({ success: true, run: { kind: 'single', scheduled: 1 } });
    await expect(rebuild).toBeDisabled();
    await expect.poll(async () => {
        const current = await chunk();
        return Boolean(current && current !== before);
    }, { timeout: 20_000 }).toBe(true);
    await expect(row.locator('.rag-doc-check')).toBeChecked();
    await expect(rebuild).toBeEnabled({ timeout: 10_000 });
    await expect(page.locator('#rag-batch-reindex-btn')).toBeVisible();
});

test('全库重建真实入口由后台调度并重新生成文档分块', async ({ page }) => {
    test.setTimeout(60_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离 PostgreSQL 测试库');
    const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } });
    expect(login.ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
    const file = { name: '全库重建后台样例.txt', mimeType: 'text/plain', buffer: Buffer.from('后台重建样例应生成新的证据分块。') };
    const uploaded = await page.request.post('/api/rag/upload', { headers, multipart: { file } });
    expect(uploaded.ok()).toBeTruthy();
    const { docId } = await uploaded.json();
    const chunk = async () => {
        const response = await page.request.get(`/api/rag/docs/${docId}`);
        return response.ok() ? (await response.json()).chunks?.[0]?.id ?? null : null;
    };
    await expect.poll(chunk, { timeout: 20_000 }).not.toBeNull();
    const originalChunk = await chunk();
    const submitted = await page.request.post('/api/rag/admin/docs/reindex-all', { headers });
    expect(submitted.status()).toBe(202);
    const { run } = await submitted.json();
    expect(run.total).toBeGreaterThanOrEqual(1);
    await expect.poll(async () => {
        const response = await page.request.get('/api/rag/admin/docs/reindex-all');
        return response.ok() ? (await response.json()).run : null;
    }, { timeout: 20_000 }).toMatchObject({ id: run.id, status: 'completed', scanned: run.total });
    await expect.poll(async () => {
        const currentChunk = await chunk();
        return currentChunk !== null && currentChunk !== originalChunk;
    }, { timeout: 20_000 }).toBe(true);
});

test('失败文档的批量重试返回实际调度数量并重新建立索引', async ({ page }) => {
    test.setTimeout(60_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离 PostgreSQL 测试库');
    expect((await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } })).ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
    const upload = await page.request.post('/api/rag/upload', { headers, multipart: { file: { name: 'retry.txt', mimeType: 'text/plain', buffer: Buffer.from('重试后应恢复的独立测试内容。', 'utf8') } } });
    expect(upload.ok()).toBeTruthy();
    const docId = (await upload.json()).docId;
    await expect.poll(async () => {
        const response = await page.request.get(`/api/rag/docs/${docId}`);
        return response.ok() && (await response.json()).chunks?.length > 0;
    }, { timeout: 30_000 }).toBe(true);
    const schema = String(process.env.PG_TEST_SCHEMA || '');
    expect(schema).toMatch(/^pivot_e2e_[a-z0-9_]+$/);
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
        await client.query(`SET search_path TO "${schema}", public`);
        await client.query("UPDATE knowledge_docs SET status = 'error' WHERE id = $1", [docId]);
    } finally { await client.end(); }
    const retry = await page.request.post('/api/rag/docs/retry-failed', { headers });
    expect(retry.ok()).toBeTruthy();
    const result = await retry.json();
    expect(result).toMatchObject({ success: true, total: 1, scheduled: 1, alreadyProcessing: 0, run: { kind: 'error' } });
    await expect.poll(async () => {
        const response = await page.request.get(`/api/rag/docs/${docId}`);
        if (!response.ok()) return false;
        const doc = await response.json();
        return ['ready', 'lexical_ready'].includes(doc.doc?.status) && doc.chunks?.some(chunk => chunk.content.includes('重试后应恢复'));
    }, { timeout: 30_000 }).toBe(true);
    const list = await page.request.get('/api/rag/docs/reindex-runs');
    expect((await list.json()).runs).toContainEqual(expect.objectContaining({
        id: result.run.id, status: 'completed', succeeded: 1, unfinished: 0
    }));
    const controlUrl = `/api/rag/docs/reindex-runs/${result.run.id}`;
    expect((await page.request.post(`${controlUrl}/cancel`, { headers })).status()).toBe(409);
    expect((await page.request.post(`${controlUrl}/invalid`, { headers })).status()).toBe(400);
    const debug = await page.request.post('/api/rag/debug-query', { headers, data: { query: '重试后应恢复' } });
    expect(debug.ok()).toBeTruthy();
    const debugBody = await debug.json();
    expect(debugBody.queue).toMatchObject({ pending: expect.any(Number), running: expect.any(Number), maxConcurrent: expect.any(Number) });
    const history = await page.request.get('/api/rag/debug-query/history');
    expect(history.ok()).toBeTruthy();
    const entry = (await history.json()).data.find(item => item.query === '重试后应恢复');
    expect(entry?.queue).toEqual(debugBody.queue);
});

test('重复导入生成独立文档，删除其中一份后不会影响另一份的检索', async ({ page }) => {
    test.setTimeout(60_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离 PostgreSQL 测试库');
    expect((await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } })).ok()).toBeTruthy();
    const headers = { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
    const file = { name: '重复资料.txt', mimeType: 'text/plain', buffer: Buffer.from('紫藤项目唯一验证条款：所有成员应按计划登记检查结果。', 'utf8') };
    const ids = [];
    for (let i = 0; i < 2; i += 1) {
        const response = await page.request.post('/api/rag/upload', { headers, multipart: { file } });
        expect(response.ok()).toBeTruthy();
        ids.push((await response.json()).docId);
    }
    expect(ids[0]).not.toBe(ids[1]);
    const chunks = [];
    for (const id of ids) {
        await expect.poll(async () => {
            const response = await page.request.get(`/api/rag/docs/${id}`);
            if (!response.ok()) return false;
            const detail = await response.json();
            if (detail.chunks?.length) chunks.push(detail.chunks[0].id);
            return detail.chunks?.length > 0;
        }, { timeout: 30_000 }).toBe(true);
    }
    const query = async () => (await (await page.request.post('/api/rag/debug-query', { headers, data: { query: '紫藤项目唯一验证条款' } })).json()).matches.map(item => String(item.chunkId));
    await expect.poll(query, { timeout: 15_000 }).toEqual(expect.arrayContaining(chunks.map(String)));
    expect((await page.request.delete(`/api/rag/docs/${ids[0]}`, { headers })).ok()).toBeTruthy();
    expect((await page.request.get(`/api/rag/docs/${ids[0]}`)).status()).toBe(404);
    expect((await page.request.get(`/api/rag/docs/${ids[1]}`)).ok()).toBeTruthy();
    await expect.poll(async () => {
        const matched = await query();
        return matched.includes(String(chunks[1])) && !matched.includes(String(chunks[0]));
    }, { timeout: 15_000 }).toBe(true);
    const scopedSearch = await page.request.post('/api/knowledge/search', { headers, data: { query: '紫藤项目唯一验证条款', includeWiki: false } });
    expect(scopedSearch.ok()).toBeTruthy();
    const found = await scopedSearch.json();
    expect(found.results).toEqual(expect.arrayContaining([expect.objectContaining({ selected: true, chunkId: chunks[1] })]));
    expect(found.citations).toEqual(expect.arrayContaining([expect.objectContaining({ chunkId: chunks[1] })]));
    expect(found.results.some(result => String(result.chunkId) === String(chunks[0]))).toBe(false);
});
