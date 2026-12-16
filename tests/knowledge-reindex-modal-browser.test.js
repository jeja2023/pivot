'use strict';
/* global window, document */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('@playwright/test');

test('知识库重建任务通过弹窗展示与操作，不嵌入摘要栏且适配窄屏布局', async t => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    const root = path.join(__dirname, '../client');
    const html = fs.readFileSync(path.join(root, 'chat/partials/workspaces/knowledge.html'), 'utf8');
    await page.setContent(`<!doctype html><html lang="zh-CN"><body data-active-workspace="knowledge">${html}</body></html>`);
    for (const file of ['common/styles/theme.css', 'chat/chat.shell.css', 'chat/chat.workspace.knowledge.css']) {
        await page.addStyleTag({ path: path.join(root, file) });
    }
    await page.evaluate(() => {
        document.getElementById('knowledge-workbench-modal')?.classList.remove('hidden');
        document.getElementById('knowledge-workbench-modal')?.setAttribute('aria-hidden', 'false');
        document.getElementById('rag-docs-body').innerHTML = '<tr><td><input type="checkbox" class="rag-doc-check" value="11" checked></td></tr>';
        const retryFailedBtn = document.getElementById('rag-retry-failed-btn');
        retryFailedBtn.disabled = false;
        retryFailedBtn.textContent = '批量重建失败 (3)';
        retryFailedBtn.dataset.retryableCount = '3';
        retryFailedBtn.dataset.totalErrorCount = '5';
        window.API_BASE = '/api';
        window.authHeaders = () => ({});
        window.isSuperAdminUser = () => true;
        window.ragActionLocks = new Set();
        window.toasts = [];
        window.showToast = (message, type = 'info') => { window.toasts.push({ message, type }); };
        window.ragConfirm = async () => true;
        window.controlCalls = [];
        window.batchSelectedCalls = 0;
        window.runsState = [
            { id: 41, kind: 'full', status: 'indexing', total: 100, scanned: 100, scheduled: 100, succeeded: 40, running: 2, failed: 1 },
            { id: 42, kind: 'error', status: 'indexing', scheduled: 5, succeeded: 2, running: 1 }
        ];
        window.apiFetch = async (url, options = {}) => {
            if (url.endsWith('/api/rag/admin/docs/reindex-all') && (!options.method || options.method === 'GET')) {
                return window.Response.json({ run: window.runsState[0], runs: window.runsState });
            }
            if (url.endsWith('/api/rag/docs/reindex-runs/cancel-all') && options.method === 'POST') {
                window.cancelAllCalls = (window.cancelAllCalls || 0) + 1;
                const active = window.runsState.filter(item => ['queued', 'running', 'indexing', 'paused'].includes(item.status));
                window.runsState = window.runsState.map(item => (['queued', 'running', 'indexing', 'paused'].includes(item.status)
                    ? { ...item, status: 'cancelled' } : item));
                return window.Response.json({
                    success: true,
                    cancelledRuns: active.length,
                    cancelledJobs: active.length,
                    runs: window.runsState
                });
            }
            if (url.includes('/api/rag/docs/reindex-runs/')) {
                const [id, action] = url.split('/').slice(-2);
                window.controlCalls.push([id, action]);
                const target = window.runsState.find(item => String(item.id) === id);
                target.status = { pause: 'paused', resume: 'indexing', cancel: 'cancelled' }[action];
                return window.Response.json({ run: target });
            }
            if (url.endsWith('/api/rag/docs/retry-failed')) {
                const next = { id: 43, kind: 'error', status: 'indexing', scheduled: 3, succeeded: 0, running: 1 };
                window.runsState = [next, ...window.runsState];
                return window.Response.json({ run: next, scheduled: 3 });
            }
            return window.Response.json({ data: [] });
        };
    });
    for (const file of ['chat/pivot-core.js', 'chat/knowledge-retrieval-summary.js']) {
        await page.addScriptTag({ path: path.join(root, file) });
    }
    await page.evaluate(() => {
        window.Pivot.legacy.currentUser = { id: 1, role: 'admin' };
        window.Pivot.legacy.batchReindexKnowledgeDocs = async () => { window.batchSelectedCalls += 1; };
    });

    // 1. 摘要栏内不再嵌入重建任务区域，重建任务入口收敛在「批量治理」菜单内，进度面板位于独立弹窗内。
    assert.equal(await page.locator('.knowledge-summary-bar #rag-system-reindex-progress').count(), 0);
    assert.equal(await page.locator('.knowledge-toolbar-actions > #rag-reindex-tasks-btn').count(), 0);
    assert.equal(await page.locator('.knowledge-action-menu-panel[aria-label="批量治理"] #rag-reindex-tasks-btn').count(), 1);
    assert.equal(await page.locator('#knowledge-reindex-modal #rag-system-reindex-progress').count(), 1);

    // 2. 加载重建进度后，「批量治理」与菜单内「重建任务」同步展示活动任务数，点击菜单项打开弹窗。
    await page.evaluate(() => window.Pivot.getModule('knowledge.retrievalSummary').loadReindexProgress());
    const groupSummary = page.locator('#rag-batch-governance-summary');
    const trigger = page.locator('#rag-reindex-tasks-btn');
    assert.equal(await groupSummary.textContent(), '批量治理 (2)');
    assert.equal(await trigger.textContent(), '重建进度管理 (2)');
    assert.equal(await page.locator('#knowledge-reindex-modal').isVisible(), false);

    await groupSummary.click();
    await trigger.click();
    const modal = page.locator('#knowledge-reindex-modal');
    assert.equal(await modal.isVisible(), true);
    assert.equal(await page.locator('#rag-reindex-modal-selected-btn').textContent(), '批量重建勾选 (1)');
    assert.equal(await page.locator('#rag-reindex-modal-failed-btn').textContent(), '批量重建失败 (3)');
    assert.equal(await page.locator('#rag-reindex-modal-all-btn').isVisible(), true);
    assert.equal(await page.locator('#rag-reindex-modal-all-btn').isDisabled(), true);
    assert.match(await page.locator('#rag-reindex-modal-hint').textContent(), /另有 2 份失败文档缺少原文件/);
    const disabledStyle = await page.locator('#rag-reindex-modal-partial-btn').evaluate(el => {
        const style = window.getComputedStyle(el);
        return { cursor: style.cursor, opacity: Number.parseFloat(style.opacity) };
    });
    assert.equal(disabledStyle.cursor, 'not-allowed');
    assert.ok(disabledStyle.opacity < 0.6);

    // 3. 桌面与窄屏下任务卡片紧凑展示、不横向溢出且文本与操作按钮不重叠。
    const panel = page.locator('#rag-system-reindex-progress');
    const activeList = panel.locator('.knowledge-reindex-active-list');
    const fullBar = activeList.getByRole('progressbar', { name: '全库重建 #41处理进度' });
    assert.equal(await fullBar.textContent(), '41%');
    assert.equal(await fullBar.getAttribute('aria-valuenow'), '41');
    assert.equal(await fullBar.locator('.knowledge-reindex-bar-fill').evaluate(el => el.style.width), '41%');
    assert.equal(await activeList.getByRole('progressbar', { name: '失败文档重建 #42处理进度' }).textContent(), '40%');
    await page.evaluate(async () => {
        window.runsState[0].inProgressPercentSum = 50;
        await window.Pivot.getModule('knowledge.retrievalSummary').loadReindexProgress();
    });
    assert.equal(await fullBar.textContent(), '41.5%');
    assert.equal(await fullBar.getAttribute('aria-valuenow'), '41.5');
    await page.setViewportSize({ width: 1366, height: 844 });
    const firstCardBox = await activeList.locator('.knowledge-reindex-progress').first().boundingBox();
    assert.ok(firstCardBox.height <= 56, `紧凑模式下单条任务卡片高度应 <= 56px，实际 ${firstCardBox.height}px`);
    assert.equal(await page.locator('#rag-reindex-modal-cancel-all-btn').isVisible(), true);
    assert.equal(await page.locator('#rag-reindex-modal-cancel-all-btn').textContent(), '一键终止全部 (2)');
    for (const width of [1366, 390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        const layoutOk = await activeList.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && [...el.children].every(row => {
            const info = row.firstChild.getBoundingClientRect();
            const actions = row.lastChild.getBoundingClientRect();
            const track = row.querySelector('.knowledge-reindex-track').getBoundingClientRect();
            const value = row.querySelector('.knowledge-reindex-percent').getBoundingClientRect();
            return track.width > 0 && track.right <= value.left && value.width > 0 && value.right <= info.right + 1
                && row.scrollWidth <= row.clientWidth + 1 && (info.right <= actions.left + 1 || info.bottom <= actions.top + 1);
        }));
        assert.equal(layoutOk, true, `宽度 ${width}px 下弹窗任务卡片布局不应溢出或重叠`);
    }

    // 4. 在弹窗内直接暂停、继续、终止任务，以及快捷发起勾选重建与失败重试。
    const fullCard = activeList.getByRole('group', { name: '全库重建 #41' });
    const failedCard = activeList.getByRole('group', { name: '失败文档重建 #42' });
    await fullCard.getByRole('button', { name: '暂停' }).click();
    await fullCard.getByRole('button', { name: '继续' }).waitFor();
    assert.match(await fullCard.textContent(), /已暂停/);
    assert.equal(await fullBar.textContent(), '41.5%');
    await fullCard.getByRole('button', { name: '继续' }).click();
    await fullCard.getByRole('button', { name: '暂停' }).waitFor();
    assert.match(await fullCard.textContent(), /正在索引/);
    await failedCard.getByRole('button', { name: '终止' }).click();
    await page.waitForFunction(() => document.querySelector('.knowledge-reindex-history [aria-label="失败文档重建 #42"]')?.dataset?.status === 'cancelled');
    assert.equal(await activeList.locator('[aria-label="失败文档重建 #42"]').count(), 0, '已终止任务应从进行中列表移出');
    const historyBox = panel.locator('.knowledge-reindex-history');
    assert.equal(await historyBox.evaluate(el => el.open), false, '最近完成/终止记录默认收起');
    await historyBox.locator('summary').click();
    const cancelledCard = historyBox.getByRole('group', { name: '失败文档重建 #42' });
    assert.match(await cancelledCard.textContent(), /已终止/);
    assert.equal(await cancelledCard.getByRole('button').count(), 0);
    assert.equal(await cancelledCard.locator('.knowledge-reindex-bar').count(), 0, '历史记录卡片不再显示进度条');

    await page.locator('#rag-reindex-modal-selected-btn').click();
    await page.waitForFunction(() => window.batchSelectedCalls === 1);
    assert.equal(await page.evaluate(() => window.batchSelectedCalls), 1);

    await page.locator('#rag-reindex-modal-close').click();
    assert.equal(await modal.isVisible(), false);

    // 5. 从批量治理菜单发起失败文档重试时，自动弹出重建任务弹窗展示新任务。
    await page.evaluate(() => window.Pivot.getModule('knowledge.retrievalSummary').retryFailedKnowledgeDocs({ mode: 'error' }));
    await modal.waitFor({ state: 'visible' });
    assert.match(await panel.textContent(), /失败文档重建 #43/);
    assert.deepEqual(await page.evaluate(() => window.controlCalls), [['41', 'pause'], ['41', 'resume'], ['42', 'cancel']]);

    // 6. 点击「一键终止全部」可一次性终止全部活动任务、释放队列并恢复全库重建按钮可用。
    const cancelAllBtn = page.locator('#rag-reindex-modal-cancel-all-btn');
    assert.equal(await cancelAllBtn.isVisible(), true);
    assert.equal(await cancelAllBtn.textContent(), '一键终止全部 (2)');
    await cancelAllBtn.click();
    await cancelAllBtn.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.cancelAllCalls), 1);
    assert.equal(await cancelAllBtn.isVisible(), false, '无活动任务后应隐藏一键终止全部按钮');
    assert.equal(await page.locator('#rag-reindex-modal-all-btn').isDisabled(), false, '全部终止后应可立即重新发起全库重建');
    assert.equal(await groupSummary.textContent(), '批量治理');
    assert.equal(await groupSummary.getAttribute('data-state'), null);
    assert.equal(await trigger.textContent(), '重建进度管理');
    assert.equal(await trigger.getAttribute('data-state'), null);
    assert.match(await activeList.textContent(), /当前没有进行中或已暂停的重建任务/);

    // 单份文档使用分块进度，勾选重建排除跳过项，全库调度预留未检查的文档。
    await page.evaluate(async () => {
        window.runsState = [
            { id: 51, kind: 'single', docId: 18, status: 'indexing', scheduled: 1, succeeded: 0, inProgressPercentSum: 65 },
            { id: 52, kind: 'selected', status: 'indexing', total: 3, scheduled: 2, succeeded: 1 },
            { id: 53, kind: 'full', status: 'running', total: 100, scanned: 20, scheduled: 20, succeeded: 10 },
            { id: 54, kind: 'full', status: 'queued', total: 0, scanned: 0, scheduled: 0, succeeded: 0 }
        ];
        await window.Pivot.getModule('knowledge.retrievalSummary').loadReindexProgress();
    });
    assert.deepEqual(await activeList.getByRole('progressbar').allTextContents(), ['65%', '50%', '10%', '0%']);
    await page.evaluate(async () => {
        Object.assign(window.runsState[0], { status: 'completed', succeeded: 1, inProgressPercentSum: 0 });
        await window.Pivot.getModule('knowledge.retrievalSummary').loadReindexProgress();
    });
    assert.match(await historyBox.textContent(), /文档 #18 重建 已完成.*100%/);
    assert.equal(await historyBox.locator('.knowledge-reindex-bar').count(), 0);
});
