/* global window, Response, FormData -- 浏览器测试执行上下文 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { chromium, expect } = require('@playwright/test');

const root = path.resolve(__dirname, '..');
const script = ['organizer', 'tools'].map(name => fs.readFileSync(path.join(root, 'client/chat/apps-workbench-pdf-' + name + '.js'), 'utf8')).join('\n');

function fixtureDetail() {
    return {
        job: {
            id: 101,
            status: 'partial_success',
            progress: 100,
            config: { operation: 'watermark' },
            result: { requestedPages: 2, processedPages: 2, processedFiles: 1, failedFiles: 1, items: [{ originalName: '失败文件.pdf', status: 'failed', errorMessage: '测试失败原因' }] },
            allowedActions: { view: true, download: true, retry: false, reprocess: true, cancel: false, delete: true }
        },
        file: { originalName: '结果材料.pdf' },
        pages: [{ id: 11, pageNumber: 1, confidence: 0.98 }],
        outputs: [{ id: 301, fileName: '结果材料-水印结果.pdf', fileSize: 1024 }],
        reviews: [],
        preflight: { mode: 'single', totalPages: 2, files: [{ originalName: '结果材料.pdf', pageCount: 2, warnings: [] }] }
    };
}

async function createPdfPage(browser) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent('<main class="apps-workspace-body"></main><div id="apps-home-view"></div><div id="official-writing-view"></div><div id="data-analysis-view"></div><div id="regulations-view"></div><div id="ocr-view"></div><button id="apps-back-btn"></button>');
    await page.evaluate(() => {
        const escape = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
        const modules = {};
        window.Pivot = { moduleApi: key => modules[key], exposeModule: (key, value) => { modules[key] = value; }, legacy: {
            PivotSafeHtml: { escapeHtml: escape, setHtml: (element, value) => { element.innerHTML = String(value || ''); } },
            PivotDataAnalysis: { resetAiWorkspace() {} },
            setAppsSessionValue: (_key, value) => { window.activePdfApp = value; },
            getAppsSessionValue: () => window.activePdfApp,
            renderWorkspacePagination() {},
            showConfirm: async () => true
        }};
        window.setAppsTitle = () => {};
        window.showToast = (message, type) => { window.pdfToasts = [...(window.pdfToasts || []), { message, type }]; };
        window.pdfRequests = [];
        window.apiFetch = async (url, options = {}) => {
            const fields = options.body instanceof FormData
                ? [...options.body.keys()].filter(key => key !== 'files')
                : [];
            window.pdfRequests.push([url, options.method || 'GET', fields]);
            if (url.endsWith('/capabilities')) window.pdfCapabilityTimeoutMs = options.timeoutMs;
            const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
            if (url.endsWith('/capabilities')) return json({
                operations: [
                    { id: 'merge', label: '合并 PDF', inputMode: 'combine' },
                    { id: 'watermark', label: '添加水印', inputMode: 'single-or-batch', supportsPages: true, supportsWatermark: true },
                    { id: 'page_numbers', label: '添加页码', inputMode: 'single-or-batch', supportsPages: true, supportsPageNumbers: true },
                    { id: 'crop', label: '裁切页面', inputMode: 'single-or-batch', supportsPages: true, supportsCrop: true },
                    { id: 'insert_blank', label: '插入空白页', inputMode: 'single-or-batch', supportsBlankPage: true }
                    ,{ id: 'redact', label: '永久脱敏（栅格化）', inputMode: 'single-or-batch', supportsRedaction: true }
                    ,{ id: 'page_plan', label: '页面工作区编排', inputMode: 'single', supportsPagePlan: true }
                ],
                presets: [{ id: 'internal-watermark', label: '内部材料水印', operation: 'watermark', config: { watermarkText: '内部资料', watermarkOpacity: 0.18 } }],
                engines: { cjkFont: { available: true, message: '字体可用' } }
            });
            if (url.includes('/jobs/101') && !url.includes('/outputs/')) return json(window.pdfFixtureDetail);
            if (url.includes('/jobs?')) return json({ data: [{ id: 101, status: 'queued', progress: 0, file: { originalName: '排队材料.pdf' }, config: { operation: 'watermark' } }], total: 1 });
            if (url.includes('/dispatch')) return json({ success: true, dispatch: { target: 'knowledge' } });
            return json({ success: true });
        };
        window.pdfFixtureDetail = null;
    });
    await page.addScriptTag({ content: script });
    await page.evaluate(() => window.Pivot.legacy.PivotPdfTools.showPdfToolsApp());
    return page;
}

test('PDF 工具浏览器工作区呈现排队状态、扩展操作和结果详情', { timeout: 60000 }, async () => {
    const browser = await chromium.launch({ headless: true });
    try {
        const page = await createPdfPage(browser);
        assert.ok(await page.evaluate(() => window.pdfCapabilityTimeoutMs) >= 35000);
        await expect(page.locator('#pdf-job-table-body')).toContainText('排队中');
        await expect(page.locator('[data-pdf-job-cancel="101"]')).toBeVisible();
        const quickPreset = page.locator('[data-pdf-quick-preset="internal-watermark"]');
        await expect(quickPreset).toBeVisible();
        await quickPreset.click();
        await expect(page.locator('#pdf-operation-select')).toHaveValue('watermark');
        await expect(page.locator('#pdf-watermark-text')).toHaveValue('内部资料');
        await expect(quickPreset).toHaveAttribute('aria-pressed', 'true');
        await quickPreset.click();
        await expect(quickPreset).toHaveAttribute('aria-pressed', 'false');
        await expect(page.locator('#pdf-operation-select')).toHaveValue('watermark');
        await expect(page.locator('#pdf-watermark-text')).toHaveValue('内部资料');
        await quickPreset.click();
        await expect(quickPreset).toHaveAttribute('aria-pressed', 'true');
        await expect(page.locator('[data-pdf-option="watermark"]')).toBeVisible();
        await expect(page.locator('[data-pdf-option="pages"]')).toBeVisible();
        await page.locator('#pdf-operation-select').selectOption('crop');
        await expect(quickPreset).toHaveAttribute('aria-pressed', 'false');
        await expect(page.locator('[data-pdf-option="crop"]')).toBeVisible();
        await page.locator('#pdf-operation-select').selectOption('insert_blank');
        await expect(page.locator('[data-pdf-option="blank"]')).toBeVisible();
        await page.locator('#pdf-operation-select').selectOption('redact');
        await expect(page.locator('[data-pdf-option="redaction"]')).toBeVisible();
        await page.evaluate(detail => { window.pdfFixtureDetail = detail; }, fixtureDetail());
        await page.locator('[data-pdf-job-open="101"]').click();
        await expect(page.locator('#pdf-detail-panel')).toBeVisible();
        await expect(page.locator('#pdf-detail')).toContainText('文件预检');
        await expect(page.locator('#pdf-detail')).toContainText('批量结果');
        await expect(page.locator('[data-pdf-output-dispatch="301"]')).toHaveCount(2);
        await page.locator('[data-pdf-open-page-plan]').click();
        await expect(page.locator('#pdf-page-plan-panel')).toBeVisible();
        await expect(page.locator('#pdf-page-plan-list')).toContainText('源页 1');
        await page.locator('[data-pdf-plan-blank]').click();
        await expect(page.locator('#pdf-page-plan-list')).toContainText('空白页');
        await page.locator('[data-pdf-plan-undo]').click();
        await expect(page.locator('#pdf-page-plan-list')).not.toContainText('空白页');
        await page.locator('[data-pdf-page-preview="11"]').click();
        await expect(page.locator('#pdf-page-preview-panel')).toBeVisible();
        assert.equal(await page.locator('#pdf-page-preview-image').getAttribute('src'), '/api/apps/pdf-tools/pages/11/image');
        await page.close();
    } finally {
        await browser.close();
    }
});

test('PDF 工具未选择文件时由应用提示，不触发不可聚焦的浏览器原生表单校验', { timeout: 60000 }, async () => {
    const browser = await chromium.launch({ headless: true });
    try {
        const page = await createPdfPage(browser);
        const form = page.locator('#pdf-tools-form');
        await expect(form).toHaveAttribute('novalidate', '');
        await expect(page.locator('#pdf-files-input')).not.toHaveAttribute('required', '');
        await page.locator('#pdf-submit-btn').click();
        await expect.poll(() => page.evaluate(() => window.pdfToasts?.at(-1)?.message || '')).toBe('请选择需要处理的文件。');
        await expect(page.locator('#pdf-files-input')).toBeFocused();
        assert.equal((await page.evaluate(() => window.pdfRequests.filter(([url, method]) => url.endsWith('/jobs') && method === 'POST'))).length, 0);
        await page.close();
    } finally {
        await browser.close();
    }
});

test('PDF 工具仅提交当前操作的配置字段，避免触发 multipart 字段数量上限', { timeout: 60000 }, async () => {
    const browser = await chromium.launch({ headless: true });
    try {
        const page = await createPdfPage(browser);
        await page.locator('#pdf-operation-select').selectOption('watermark');
        await page.locator('#pdf-files-input').setInputFiles({ name: '样例.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7\n') });
        await page.locator('#pdf-submit-btn').click();
        await expect.poll(() => page.evaluate(() => window.pdfRequests.find(([url, method]) => url.endsWith('/jobs') && method === 'POST')?.[2] || null)).not.toBeNull();
        assert.deepEqual(await page.evaluate(() => window.pdfRequests.find(([url, method]) => url.endsWith('/jobs') && method === 'POST')?.[2]), [
            'operation', 'mode', 'watermarkText', 'watermarkPosition', 'watermarkOpacity'
        ]);
        await page.close();
    } finally {
        await browser.close();
    }
});

test('PDF 列表进度轮询不重复预检，迟到详情不覆盖新任务，批量结果显示文件名和漏页', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
        const page = await createPdfPage(browser);
        await page.evaluate(detail => {
            const originalFetch = window.apiFetch;
            window.apiFetch = async (url, options) => {
                const id = Number(url.match(/jobs\/(\d+)$/)?.[1]);
                if (!id) return originalFetch(url, options);
                if (id === 100) await new Promise(resolve => { window.finishFirstDetail = resolve; });
                return new Response(JSON.stringify({
                    ...detail,
                    job: { ...detail.job, id, status: 'queued', config: { operation: 'extract_text' } },
                    file: { originalName: '结果' + id + '.pdf' },
                    items: [{ originalName: '空白材料.pdf', emptyTextPages: [3], ocrPages: [2], status: 'succeeded' }],
                    outputs: [{ id: 301, fileName: '结果.pdf', quality: { compliant: false, sourceBytes: 1024, outputBytes: 1150 } }]
                }), { headers: { 'Content-Type': 'application/json' } });
            };
            window.pendingDetail = window.Pivot.legacy.PivotPdfTools.loadDetail(100);
        }, fixtureDetail());
        await page.evaluate(() => window.Pivot.legacy.PivotPdfTools.loadDetail(101));
        await page.evaluate(async () => {
            window.finishFirstDetail();
            await window.pendingDetail;
            const previous = window.apiFetch;
            window.additionalDetails = 0;
            window.apiFetch = (url, options) => {
                if (url.endsWith('/jobs/101')) window.additionalDetails++;
                return previous(url, options);
            };
            await window.Pivot.legacy.PivotPdfTools.loadJobs({ polling: true });
        });
        assert.equal(await page.evaluate(() => window.additionalDetails), 0);
        await expect(page.locator('#pdf-detail-title')).toHaveText('结果101.pdf');
        await expect(page.locator('.pdf-batch-row')).toContainText('空白材料.pdf');
        await expect(page.locator('.pdf-batch-row')).toContainText('未提取正文页：3');
        await expect(page.locator('.pdf-batch-row')).toContainText('OCR 识别页：2');
        await expect(page.locator('.pdf-output-summary')).toContainText('未通过 PDF/A 验证');
        await expect(page.locator('.pdf-output-summary')).toContainText('优化前');
    } finally {
        await browser.close();
    }
});

test('PDF 重试按任务收集本次所需密码，取消输入不会发送', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
        const page = await createPdfPage(browser);
        await page.evaluate(detail => {
            detail.job.config = { operation: 'protect', requiresPassword: true };
            detail.job.allowedActions.retry = true;
            window.pdfFixtureDetail = detail;
            const original = window.apiFetch;
            window.retryBodies = [];
            window.apiFetch = (url, options) => {
                if (url.endsWith('/retry')) window.retryBodies.push(JSON.parse(options.body));
                return original(url, options);
            };
            window.prompts = [null, 'one', 'two', 'three'];
            window.Pivot.legacy.showInputPrompt = async options => options.type === 'password' ? window.prompts.shift() : null;
        }, fixtureDetail());
        await page.locator('[data-pdf-job-open="101"]').click();
        const retry = page.locator('#pdf-detail [data-pdf-job-retry]');
        await retry.click();
        assert.equal(await page.evaluate(() => window.retryBodies.length), 0);
        await retry.click();
        await expect.poll(() => page.evaluate(() => window.retryBodies)).toEqual([{ password: 'one', outputPassword: 'two', ownerPassword: 'three' }]);
    } finally {
        await browser.close();
    }
});

test('同一 PDF 快速翻页时过期的第 2 页不能覆盖第 3 页', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
        const page = await browser.newPage();
        await page.route('http://localhost/**', route => {
            if (route.request().url().includes('pdf.mjs')) return route.fulfill({
                contentType: 'text/javascript',
                body: `export const GlobalWorkerOptions = {};
                    export function getDocument() {
                        const doc = { numPages: 3, destroy: async () => {}, async getPage(number) {
                            return {
                                rotate: 0, getViewport: () => ({ width: 120, height: 100 }), cleanup() {},
                                render() {
                                    return { cancel() {}, promise: number === 2
                                        ? new Promise(resolve => { window.finishSecond = resolve; }) : Promise.resolve() };
                                }
                            };
                        }};
                        return { promise: Promise.resolve(doc), destroy: async () => {} };
                    }`
            });
            return route.fulfill({ contentType: 'text/html', body: '<main id="pdf-tools-view"></main>' });
        });
        await page.goto('http://localhost/');
        await page.evaluate(() => {
            window.Pivot = {
                legacy: { PivotSafeHtml: { setHtml: (node, markup) => { node.innerHTML = markup; } } },
                exposeModule: (_name, mod) => { window.preview = mod.createOutputPreviewer(); }
            };
            window.apiFetch = async () => new Response('PDF');
        });
        await page.addScriptTag({ path: path.join(root, 'client/chat/apps-workbench-pdf-preview.js') });
        await page.evaluate(() => window.preview.open({ outputId: 1, fileName: 'demo.pdf', downloadUrl: '/download' }));
        await page.locator('#pdf-output-preview-next').click();
        await page.waitForFunction(() => Boolean(window.finishSecond));
        await page.locator('#pdf-output-preview-next').click();
        const canvas = page.locator('#pdf-output-preview-stage canvas');
        await expect(canvas).toHaveAttribute('aria-label', /第 3 页/);
        await page.evaluate(async () => {
            window.finishSecond();
            await new Promise(resolve => window.requestAnimationFrame(() => resolve()));
        });
        await expect(canvas).toHaveAttribute('aria-label', /第 3 页/);
        await expect(page.locator('#pdf-output-preview-page-indicator')).toHaveText('3 / 3');
    } finally {
        await browser.close();
    }
});
