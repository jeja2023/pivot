/* global window, document, URL, Blob */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium, expect } = require('@playwright/test');
const { createPage } = require('./helpers/regulations-browser');

async function installFixture(page) {
    await page.evaluate(() => {
        const article = id => ({ id, article_label: '第' + id + '条', content: '示例正文' + id + (id === 51 ? ' 备案，备案。' : ''), page_start: id });
        document.querySelector('.apps-workspace-body').classList.add('apps-workspace-modal');
        window.saved = [];
        window.regulationFixture = async (url, options) => {
            const params = new URL(url, 'http://pivot.test').searchParams;
            if (url.endsWith('/saved-searches')) {
                if (options.method === 'POST') {
                    const { name, query, category, jurisdiction, ...filters_json } = JSON.parse(options.body);
                    window.saved.push({ id: window.saved.length + 1, name, query, category, jurisdiction, filters_json });
                }
                return { searches: window.saved };
            }
            if (url.includes('/documents/search?') || url.includes('/search/hybrid?')) {
                window.testSearchRequest = url;
                if (params.get('query') === '失败') throw new Error('请稍后重试');
                const offset = Number(params.get('offset'));
                const matches = Array.from({ length: 35 }, (_, i) => ({
                    document_id: 2, version_id: 102, article_id: i + 31, article_label: '第' + (i + 31) + '条', excerpt: '直接定位',
                    document_title: '测试法规 2', version_label: '复核版本', effect_status: 'effective', review_status: 'approved', effective_from: '2025-01-01'
                }));
                return { matches: matches.slice(offset, offset + 20), hasMore: offset === 0, limit: 20, offset };
            }
            if (url.includes('/reader?')) return { entries: [{ id: 51, label: '第二章' }] };
            if (url.includes('/documents/2?')) {
                const offset = params.get('targetArticleId') === '51' ? 50 : Number(params.get('articleOffset'));
                const version = { id: 102, version_label: '复核版本', source_format: 'pdf' };
                return { detail: { document: window.testDocuments[1], currentVersion: version, versions: [version], articleOffset: offset,
                    articles: Array.from({ length: offset ? 15 : 50 }, (_, i) => article(i + offset + 1)), articlesTruncated: !offset } };
            }
        };
        window.Pivot.moduleApi = () => ({
            load: async () => ({ numPages: 65 }),
            renderPage: async (_pdf, number) => {
                const canvas = document.createElement('canvas');
                canvas.setAttribute('aria-label', '第' + number + '页');
                return canvas;
            }
        });
        window.apiFetch = async url => {
            window.pdfRequest = url;
            return { ok: true, blob: async () => new Blob([]) };
        };
    });
}

test('法规高级预设、分页、后半段定位、原文查找与同版并排阅读', { timeout: 90000 }, async () => {
    const browser = await chromium.launch();
    try {
        const page = await createPage(browser, { includeAdvanced: true });
        const el = selector => page.locator(selector);
        await installFixture(page);
        await el('#regulations-open-search-btn').click();
        await el('#regulations-issuing-body-filter').fill('示例机构');
        await el('#regulations-status-filter').selectOption('active');
        await el('#regulations-search-mode').selectOption('keyword');
        await el('#regulations-advanced-search summary').click();
        await el('#regulations-title-filter').fill('测试法规 2');
        await el('#regulations-effectiveAt-filter').fill('2025-12-31');
        await el('#regulations-save-search-btn').click();
        await el('#regulations-reset-search-btn').click();
        await el('[data-regulation-saved-search="1"]').click();
        await expect(el('#regulations-issuing-body-filter')).toHaveValue('示例机构');
        await expect(el('#regulations-effectiveAt-filter')).toHaveValue('2025-12-31');
        await expect(el('#regulations-search-mode')).toHaveValue('keyword');
        await expect(el('#regulations-status-filter')).toHaveValue('active');
        await expect(el('#regulations-title-filter')).toHaveValue('测试法规 2');
        await expect(el('.regulations-match-version').first()).toContainText('复核版本');
        await page.setViewportSize({ width: 390, height: 850 });
        assert.ok(await page.evaluate(() => {
            const sidebar = document.querySelector('.regulations-search-sidebar').getBoundingClientRect();
            const results = document.querySelector('.regulations-search-content').getBoundingClientRect();
            return sidebar.bottom <= results.top + 1;
        }));
        await page.setViewportSize({ width: 1280, height: 850 });
        await el('[data-regulation-search-offset="20"]').click();
        await expect(el('#regulations-modal-search-results .regulations-match')).toHaveCount(15);
        await el('[data-regulation-match-article="51"]').first().click();
        await expect(el('#regulation-article-51')).toHaveClass(/focused/);
        await el('[data-reader-offset="0"]').click();
        await expect(el('#regulation-article-1')).toBeVisible();
        await el('#regulations-find').fill('备案');
        await el('#regulations-find').press('Enter');
        await expect(el('[data-reader-hit]')).toHaveText('备案');
        await el('[data-reader-step="1"]').click();
        await expect(el('#regulations-find-count')).toContainText('2/2');
        await el('[data-reader-step="-1"]').click();
        await expect(el('#regulations-find-count')).toContainText('1/2');
        await el('#regulations-chapter').selectOption('51');
        await el('#regulations-pdf-toggle').click();
        await expect(el('#regulations-pdf-page canvas')).toHaveAttribute('aria-label', '第51页');
        assert.match(await page.evaluate(() => window.pdfRequest), /documents\/2\/versions\/102\/source-preview$/);
        for (const width of [1280, 390]) {
            await page.setViewportSize({ width, height: 850 });
            const layout = await page.evaluate(() => {
                const rect = id => document.getElementById('regulations-' + id).getBoundingClientRect();
                const body = rect('detail-body'), pdf = rect('pdf-aside');
                return { width: document.documentElement.scrollWidth, visible: body.height > 0 && pdf.height > 0, separate: body.right <= pdf.left + 1 || body.bottom <= pdf.top + 1 };
            });
            assert.ok(layout.width <= width && layout.visible && layout.separate, JSON.stringify(layout));
        }
        await el('[data-regulations-close-detail]').click();
        await expect(el('#regulations-pdf-page canvas')).toHaveCount(0);
        await el('#regulations-query').fill('失败');
        await el('#regulations-search-btn').click();
        await expect(el('#regulations-modal-search-results')).toContainText('检索未完成');
        await expect(el('#regulations-modal-search-results')).not.toContainText('未找到匹配');
    } finally { await browser.close(); }
});

test('法规提问切换为全库后清除条文限定，引用编号可打开原文', { timeout: 60000 }, async () => {
    const browser = await chromium.launch();
    try {
        const page = await createPage(browser, { includeAdvanced: true });
        await installFixture(page);
        await page.evaluate(() => window.Pivot.legacy.PivotRegulationsInternal.loadDetail(2, 102));
        await page.locator('[data-article-ask="1"]').click();
        await expect(page.locator('#regulations-fixed-scope')).toContainText('仅使用已保留的 1 条');
        await page.locator('#regulations-ai-scope').selectOption('library');
        await page.locator('#regulations-ai-btn').click();
        const request = await page.evaluate(() => window.testAiRequest);
        assert.deepEqual(request.articleIds, []);
        assert.equal(request.restrictToSelected, false);
        await page.evaluate(() => {
            const ns = window.Pivot.legacy.PivotRegulationsInternal;
            ns.state.aiTurns = [{ question: '如何备案？', answer: '申请备案。[3]', grounding: { status: 'verified',
                claims: [{ quote: '示例原文中的备案规定', sourceIds: [3] }] },
                sources: [{ index: 3, label: '测试法规 2 / 第五十一条', articleId: 51, documentId: 2, versionId: 102, pageStart: 51 }] }];
            ns.renderAiAnswer();
        });
        await expect(page.locator('.regulations-claim-quote')).toContainText('示例原文中的备案规定');
        await page.locator('.regulations-inline-reference').first().click();
        await expect(page.locator('#regulation-article-51')).toHaveClass(/focused/);
    } finally { await browser.close(); }
});
test('法规治理新增队列可从概览进入并带入正确的处理动作', { timeout: 60000 }, async () => {
    const browser = await chromium.launch();
    try {
        const page = await createPage(browser, { includeAdvanced: true });
        await page.evaluate(() => {
            window.regulationFixture = async url => {
                if (url.includes('quality-summary')) {
                    return { summary: { versions: { expired: 1, conflict: 1 }, documents: { missingOfficialSourceUrl: 1 }, locations: { unreliable: 1 } } };
                }
                if (url.includes('governanceScope=')) {
                    window.worklist = new URL(url, 'http://pivot.test').searchParams.get('governanceScope');
                    return { data: [window.testDocuments[1]], total: 1, limit: 15 };
                }
            };
        });
        for (const [scope, label] of Object.entries({ expired: '复核效力', conflict: '核对版本', source: '补齐来源', unreliable: '重建定位' })) {
            await page.locator('#regulations-quality-btn').click();
            await page.locator('[data-regulation-governance-worklist="' + scope + '"]').click();
            await expect(page.locator('#regulations-folder-index')).toContainText('治理队列');
            assert.equal(await page.evaluate(() => window.worklist), scope);
            await expect(page.locator('#regulations-doc-list')).toContainText(label);
        }
    } finally { await browser.close(); }
});
