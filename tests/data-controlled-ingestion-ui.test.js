/* global window, document, getComputedStyle -- 浏览器回归验证上下文 */
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright');

async function launchBrowser() {
    for (const options of [{ headless: true }, { headless: true, channel: 'chrome' }, { headless: true, channel: 'msedge' }]) {
        try {
            return await chromium.launch(options);
        } catch (_) { /* 尝试下一个可用浏览器通道 */ }
    }
    return chromium.launch({ headless: true });
}

let browser;
test.before(async () => {
    browser = await launchBrowser();
});
test.after(async () => {
    await browser?.close();
});

async function openIngestionHarness({ width = 1440, height = 1000, colorScheme = 'light', rows = [] } = {}) {
    const page = await browser.newPage({
        viewport: { width, height },
        colorScheme,
        reducedMotion: 'reduce'
    });
    await page.setContent('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body data-active-workspace="apps"><div id="data-analysis-view"><div class="data-analysis-toolbar-actions" data-toolbar-tab="overview"></div><div id="data-analysis-modeling-panel"></div></div></body></html>');
    for (const css of ['client/common/styles/theme.css', 'client/chat/chat.shell.css', 'client/chat/chat.workspace.apps.css']) {
        await page.addStyleTag({ path: path.resolve(__dirname, '..', css) });
    }
    await page.evaluate(scheme => {
        document.body.classList.toggle('dark-mode', scheme === 'dark');
    }, colorScheme);
    for (const js of ['client/common/vendor/purify.min.js', 'client/chat/pivot-core.js', 'client/chat/safe-html.js']) {
        await page.addScriptTag({ path: path.resolve(__dirname, '..', js) });
    }
    await page.evaluate(mockRows => {
        const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
        window.Pivot.legacy.PivotDataAnalysis = {
            esc,
            state: { datasets: [] },
            toast: () => {},
            openModal: id => document.getElementById(id)?.classList.remove('hidden'),
            renderHeader: () => {},
            modeling: {
                state: { requests: new Map(), models: [], selected: null, draft: null },
                owner: () => 'u_1',
                capture: () => () => true,
                html: (el, markup) => { if (el) window.PivotSafeHtml.setHtml(el, markup); },
                table: (headers, tableRows, empty = '暂无数据') => {
                    const head = headers.map(h => `<th>${esc(h)}</th>`).join('');
                    return `<div class="table-container"><table class="data-table compact-table"><thead><tr>${head}</tr></thead><tbody>${tableRows.length ? tableRows.join('') : `<tr><td colspan="${headers.length}">${esc(empty)}</td></tr>`}</tbody></table></div>`;
                },
                request: async url => url === '/ingestions' ? { ingestions: mockRows } : {},
                json: body => ({ method: 'POST', body: JSON.stringify(body) }),
                key: () => 'req_1'
            }
        };
    }, rows);
    for (const js of [
        'client/chat/data-analysis/modeling-view.js',
        'client/chat/data-analysis/modeling-forms.js',
        'client/chat/data-analysis/source-metadata.js',
        'client/chat/data-analysis/controlled-ingestion.js'
    ]) {
        await page.addScriptTag({ path: path.resolve(__dirname, '..', js) });
    }
    await page.evaluate(() => {
        window.Pivot.legacy.PivotDataAnalysis.renderHeader();
        document.getElementById('data-analysis-controlled-ingestion').click();
    });
    await page.waitForSelector('#ingestion-task-table table');
    return page;
}

test('后台分批导入 CSV 弹窗：桌面分组布局、深色表格对比度与移动端无横向溢出', async () => {
    const mockRows = [
        { id: 'ing_1', name: '2026Q3_订单明细', originalName: 'orders.csv', receivedBytes: 1024, expectedBytes: 1024, status: 'succeeded', datasetId: 'ds_1', lastError: '' },
        { id: 'ing_2', name: '失败样例', originalName: 'bad.csv', receivedBytes: 512, expectedBytes: 1024, status: 'failed', datasetId: null, lastError: '编码异常' }
    ];

    const desktopPage = await openIngestionHarness({ width: 1440, height: 800, colorScheme: 'light', rows: mockRows });
    try {
        const layout = await desktopPage.evaluate(() => {
            const dialog = document.querySelector('.modeling-dialog');
            const body = document.getElementById('modeling-dialog-body');
            const rect = dialog.getBoundingClientRect();
            const inputs = Array.from(dialog.querySelectorAll('.form-input'));
            const headerCloseBtn = dialog.querySelector('.modeling-dialog-close');
            const cancelBtn = dialog.querySelector('.modeling-dialog-footer [data-modeling-action="close-dialog"]');
            const submitBtn = dialog.querySelector('.modeling-dialog-footer [type="submit"]');
            return {
                isWide: dialog.classList.contains('is-wide'),
                isIngestion: dialog.classList.contains('is-ingestion'),
                overflowX: dialog.scrollWidth - dialog.clientWidth,
                bodyOverflowY: body.scrollHeight - body.clientHeight,
                headerCloseHidden: headerCloseBtn.classList.contains('hidden') && !headerCloseBtn.hasAttribute('data-modeling-action'),
                sectionCount: dialog.querySelectorAll('fieldset.da-ingestion-section').length,
                specChipCount: dialog.querySelectorAll('.da-ingestion-spec-chip').length,
                taskCountText: document.getElementById('ingestion-task-count')?.textContent?.trim(),
                statusPillCount: dialog.querySelectorAll('.da-ingestion-status-pill').length,
                allInputsBordered: inputs.every(el => parseFloat(getComputedStyle(el).borderTopWidth) >= 1),
                cancelBordered: parseFloat(getComputedStyle(cancelBtn).borderTopWidth) >= 1,
                submitText: submitBtn.textContent.trim(),
                footerHeightDelta: Math.abs(cancelBtn.getBoundingClientRect().height - submitBtn.getBoundingClientRect().height),
                dialogWidth: rect.width,
                dialogHeight: rect.height
            };
        });
        assert.equal(layout.isWide, true, '后台分批导入弹窗应启用宽版对话框');
        assert.equal(layout.isIngestion, true, '后台分批导入弹窗应启用专属放大变体');
        assert.ok(layout.dialogWidth >= 940, `弹窗桌面端应放大展示，当前宽度 ${layout.dialogWidth}px`);
        assert.equal(layout.overflowX, 0, '桌面端弹窗不应出现横向滚动溢出');
        assert.ok(layout.bodyOverflowY <= 1, `1440×800 桌面端弹窗不应出现垂直滚动条，溢出 ${layout.bodyOverflowY}px`);
        assert.equal(layout.headerCloseHidden, true, '后台分批导入弹窗应隐藏右上角重复关闭按钮');
        assert.equal(layout.sectionCount, 2, '应清晰拆分为两个字段分组卡片');
        assert.equal(layout.specChipCount, 4, '顶部规格条应展示 4 个核心限制徽标');
        assert.equal(layout.taskCountText, '2 条任务');
        assert.equal(layout.statusPillCount, 2, '任务表状态列应渲染语义状态胶囊');
        assert.equal(layout.allInputsBordered, true, '所有表单控件都应具备可见边框');
        assert.equal(layout.cancelBordered, true, '底部取消按钮应具备清晰边框');
        assert.equal(layout.submitText, '上传并开始导入');
        assert.ok(layout.footerHeightDelta <= 1, '底部取消与主操作按钮高度应一致');

        // 打开普通建模弹窗后，右上角关闭按钮应正常恢复且不残留 is-ingestion 类
        const restored = await desktopPage.evaluate(() => {
            window.Pivot.legacy.PivotDataAnalysis.modeling.dialog('普通弹窗', '<p>正文</p>', null);
            const dialog = document.querySelector('.modeling-dialog');
            const headerCloseBtn = dialog.querySelector('.modeling-dialog-close');
            return {
                isIngestion: dialog.classList.contains('is-ingestion'),
                headerCloseVisible: !headerCloseBtn.classList.contains('hidden') && headerCloseBtn.getAttribute('data-modeling-action') === 'close-dialog'
            };
        });
        assert.equal(restored.isIngestion, false, '切换到普通弹窗后应清除 is-ingestion 样式类');
        assert.equal(restored.headerCloseVisible, true, '切换到普通弹窗后应恢复右上角关闭按钮');
    } finally {
        await desktopPage.close();
    }

    const darkPage = await openIngestionHarness({ width: 1440, height: 1000, colorScheme: 'dark', rows: mockRows });
    try {
        const darkTable = await darkPage.evaluate(() => {
            const tr = document.querySelector('#ingestion-task-table tbody tr');
            return {
                rowBg: getComputedStyle(tr).backgroundColor,
                surfaceBg: getComputedStyle(document.querySelector('.modeling-dialog')).backgroundColor
            };
        });
        assert.equal(darkTable.rowBg, darkTable.surfaceBg, '深色模式下最近任务表行背景应跟随暗色卡片底色，不应发白');
    } finally {
        await darkPage.close();
    }

    const mobilePage = await openIngestionHarness({ width: 390, height: 844, colorScheme: 'light', rows: [] });
    try {
        const mobileLayout = await mobilePage.evaluate(() => {
            const dialog = document.querySelector('.modeling-dialog');
            const rect = dialog.getBoundingClientRect();
            return {
                left: rect.left,
                right: rect.right,
                viewportWidth: window.innerWidth,
                overflowX: dialog.scrollWidth - dialog.clientWidth
            };
        });
        assert.ok(mobileLayout.left >= 0 && mobileLayout.right <= mobileLayout.viewportWidth + 1, '移动端弹窗不应超出视口');
        assert.equal(mobileLayout.overflowX, 0, '移动端弹窗不应产生横向滚动');
    } finally {
        await mobilePage.close();
    }
});
