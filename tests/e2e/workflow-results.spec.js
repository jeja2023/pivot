/* global window, document */
const { test, expect } = require('@playwright/test');
const path = require('node:path');

async function mountResults(page) {
    await page.setContent('<button id="agent-dag-canvas-view-results" hidden>查看结果</button><section id="workflow-product-results" hidden></section>');
    await page.evaluate(() => {
        const modules = {};
        const html = {
            setHtml: (element, content) => { element.replaceChildren(document.createRange().createContextualFragment(content)); },
            escapeHtml: value => String(value).replaceAll('<', '&lt;')
        };
        window.PivotSafeHtml = html;
        window.Pivot = {
            legacy: { PivotSafeHtml: html, renderMarkdown: text => text },
            moduleApi: key => modules[key], registerModule: (key, api) => { modules[key] = api; }
        };
        const spec = { nodes: [{ id: 'a', tool: 'workflow.input', input: { type: 'number', name: 'qty' } }] };
        let reads = 0;
        const current = { id: 2, name: '月报' };
        modules['agent.workflowBridge'] = {
            spec: () => spec, inputs: () => ({ qty: 2 }), current: () => current, userId: () => 1,
            request: async url => {
                if (url.includes('?')) {
                    const args = new URL(url, 'http://localhost').searchParams;
                    const id = Number(args.get('workflowId'));
                    return { ok: true, json: async () => ({ data: [
                        { id: 'other', title: '运营月报', status: 'completed', metadata: { workflowId: 3, workflowName: '运营月报' } },
                        { id: 'right', title: '月报', status: 'completed', metadata: { workflowId: id } }
                    ] }) };
                }
                return { ok: true, json: async () => ({ run: {
                    id: 'right', status: ++reads === 1 ? 'executing' : 'completed', final_answer: '原流程结果',
                    metadata: { workflowId: 2, dagInputs: { qty: 1 }, dagSpec: spec }
                }, dagNodes: [{ node_key: 'a', status: 'completed', output: { value: 1 } }] }) };
            }
        };
    });
    for (const file of ['dag-definition', 'dag-core', 'workflow-product-results']) {
        await page.addScriptTag({ path: path.resolve(__dirname, '../../client/chat', file + '.js') });
    }
}

test('结果关闭后继续更新但不重开，历史与试算严格匹配当前流程和输入', async ({ page }) => {
    await mountResults(page);
    await page.evaluate(() => window.Pivot.moduleApi('agent.workflowResults').watch({ id: 'right' }));
    const panel = page.locator('#workflow-product-results');
    await expect(panel.locator('option[value="right"]')).toHaveCount(1);
    await expect(panel.locator('option[value="other"]')).toHaveCount(0);
    await panel.getByRole('button', { name: '关闭结果面板' }).click();
    await expect(panel).toBeHidden();
    await expect(panel.locator('.workflow-product-results-source-pill')).toContainText('已完成');
    await expect(panel).toBeHidden();
    await page.evaluate(() => window.Pivot.moduleApi('agent.workflowResults').open());
    await panel.locator('[data-result-reuse]').click();
    expect(await page.evaluate(() => window.Pivot.moduleApi('agent.dagCore').getNodeTestOutputSnapshots().size)).toBe(0);
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await page.evaluate(() => window.Pivot.moduleApi('agent.workflowResults').reset());
    await expect(panel).toBeEmpty();
});

test('历史请求晚到不能在切换编辑器后恢复旧结果', async ({ page }) => {
    await mountResults(page);
    await page.evaluate(async () => {
        const api = window.Pivot.moduleApi('agent.workflowResults');
        const bridge = window.Pivot.moduleApi('agent.workflowBridge');
        let finish;
        bridge.request = () => new Promise(resolve => { finish = resolve; });
        api.render({ title: '原结果', source: '历史', run: { id: 'old', status: 'completed' } });
        api.reset();
        bridge.current().id = 3;
        finish({ ok: true, json: async () => ({ data: [{ id: 'old', metadata: { workflowId: 2 } }] }) });
        await new Promise(resolve => setTimeout(resolve, 0));
        api.open();
    });
    await expect(page.locator('#workflow-product-results')).toBeEmpty();
    await expect(page.locator('#agent-dag-canvas-view-results')).toBeHidden();
});
