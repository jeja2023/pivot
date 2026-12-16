const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const { createPdfToolsRouter } = require('../server/routes/apps/pdf-tools');

test('PDF 工具路由提供能力、预检、版本处理、分发与受控资源端点', () => {
    const passthrough = (_req, _res, next) => next?.();
    const router = createPdfToolsRouter({
        authMiddleware: passthrough,
        uploadLimiter: passthrough,
        upload: { array: () => passthrough },
        logAction: () => {}
    });
    const routes = router.stack.filter(layer => layer.route).map(layer => `${Object.keys(layer.route.methods).join(',')}:${layer.route.path}`);
    [
        'get:/capabilities',
        'get:/jobs',
        'post:/jobs',
        'get:/jobs/:id',
        'get:/jobs/:id/preflight',
        'post:/jobs/:id/retry',
        'post:/jobs/:id/reprocess',
        'post:/jobs/:id/dispatch',
        'post:/jobs/:id/cancel',
        'delete:/jobs/:id',
        'get:/jobs/:id/outputs/download',
        'get:/outputs/:id/download',
        'get:/outputs/:id/preview',
        'get:/pages/:id/image'
    ].forEach(expected => assert.ok(routes.includes(expected), `缺少 ${expected}`));
});

test('PDF 产品升级包含隔离凭据、严格校验和工作区接线', () => {
    const jobs = fs.readFileSync(path.join(root, 'server/services/document-processing/jobs.js'), 'utf8');
    const validation = fs.readFileSync(path.join(root, 'server/services/document-processing/pdf/validation.js'), 'utf8');
    const client = fs.readFileSync(path.join(root, 'client/chat/apps-workbench-pdf-tools.js'), 'utf8');
    const appsRouter = fs.readFileSync(path.join(root, 'server/routes/apps/index.js'), 'utf8');
    const migration = fs.readFileSync(path.join(root, 'server/db/migrations/pdf-tool-product-upgrade.js'), 'utf8');
    assert.match(jobs, /storeJobPassword/);
    assert.match(jobs, /dispatchPdfJobResult/);
    assert.match(jobs, /document_job_items/);
    assert.match(validation, /INVALID_PAGE_ORDER/);
    assert.match(validation, /UNSUPPORTED_INPUT_COUNT/);
    assert.match(validation, /PAGE_PLAN/);
    assert.match(validation, /PDFA_VALIDATE/);
    assert.match(client, /pdf-quick-presets/);
    assert.match(client, /data-pdf-quick-preset/);
    assert.doesNotMatch(client, /pdf-preset-select/);
    assert.match(client, /pdf-page-preview-panel/);
    assert.match(client, /pdf-page-plan-panel/);
    assert.match(client, /pdf-redact-regions/);
    assert.match(client, /data-pdf-output-dispatch/);
    assert.match(client, /function appendOptionalFormValue/);
    assert.match(client, /const selectedOperation = currentOperation\(\);/);
    assert.match(appsRouter, /const pdfToolsUpload = createSafeUpload\(\{[\s\S]*?maxFields: 32/);
    assert.match(appsRouter, /upload: securePdfToolsUpload/);
    ['document_job_items', 'document_job_secrets', 'document_artifact_refs'].forEach(table => assert.match(migration, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`)));
});

test('PDF 工具支持输出产物在线预览及提取文本的页码/OCR 兜底接线', () => {
    const client = fs.readFileSync(path.join(root, 'client/chat/apps-workbench-pdf-tools.js'), 'utf8');
    const preview = fs.readFileSync(path.join(root, 'client/chat/apps-workbench-pdf-preview.js'), 'utf8');
    const route = fs.readFileSync(path.join(root, 'server/routes/apps/pdf-tools.js'), 'utf8');
    const { PDF_OPERATION_META, PDF_TOOL_OPERATIONS } = require('../server/services/document-processing/pdf/validation');

    assert.equal(PDF_OPERATION_META[PDF_TOOL_OPERATIONS.EXTRACT_TEXT].supportsPages, true);
    assert.equal(PDF_OPERATION_META[PDF_TOOL_OPERATIONS.EXTRACT_TEXT].supportsOcrFallback, true);
    assert.match(route, /ocrFallback:/);
    assert.match(client, /id="pdf-ocr-fallback"/);
    assert.match(preview, /panelId = 'pdf-output-preview-panel'/);
    assert.match(client, /data-pdf-output-preview=/);
    assert.match(client, /pdf-overview-warn-banner/);
    assert.match(preview, /function detectOutputPreviewKind/);
    assert.match(preview, /function createOutputPreviewer/);
    assert.match(preview, /function renderExcelPreview/);
    assert.match(preview, /kind === 'word' \|\| kind === 'excel'/);
    assert.match(preview, /kind === 'markdown'/);
});

test('extractPdfTextWithPageFallback 透传页码范围并仅对无文本页执行 OCR 兜底', async () => {
    const { extractPdfTextWithPageFallback } = require('../server/services/document-processing/text-extraction');
    const receivedOptions = [];
    const ocrPagesCalled = [];
    const result = await extractPdfTextWithPageFallback('dummy.pdf', {
        password: 'secret',
        pageNumbers: [2, 3],
        extractPdfTextByPage: async (_filePath, opts) => {
            receivedOptions.push(opts);
            return [
                { pageNumber: 2, text: '第二页原生文本' },
                { pageNumber: 3, text: '' }
            ];
        },
        renderPdfPages: async (_filePath, opts) => {
            ocrPagesCalled.push(opts.first);
            return [{ page: opts.first, data: Buffer.from('fake-png') }];
        },
        ocrImageFile: async () => '第三页 OCR 识别文字'
    });

    assert.deepEqual(receivedOptions, [{ password: 'secret', pageNumbers: [2, 3] }]);
    assert.deepEqual(ocrPagesCalled, [3]);
    assert.equal(result.coverageComplete, true);
    assert.deepEqual(
        result.pages.map(p => ({ pageNumber: p.pageNumber, source: p.source, text: p.text })),
        [
            { pageNumber: 2, source: 'native', text: '第二页原生文本' },
            { pageNumber: 3, source: 'ocr', text: '第三页 OCR 识别文字' }
        ]
    );
});
