'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { PDFDocument } = require('pdf-lib');
const { db } = require('../server/db');
const { queryOne } = require('../server/db/client');
const { extractPdfTextWithPageFallback } = require('../server/services/document-processing/text-extraction');
const { planPdfOcr, runPdfOcrBatches } = require('../server/services/document-processing/pdf-ocr-batches');
const { createKnowledgeDocumentFromUpload, processKnowledgeDocument } = require('../server/services/rag-documents');
const { getKnowledgeLimits } = require('../server/services/resource-limits');
const { pagesForChunk } = require('../server/services/knowledge-page-locator');
const { loadPages } = require('../server/repositories/knowledge-ocr-pages');
const { getAppSettingRowAsync, setAppSettingAsync, deleteAppSettingAsync } = require('../server/services/app-settings');

const pageOf = file => Number(path.basename(file).match(/page-(\d+)/)[1]);
function fixture(count, overrides = {}) {
    return {
        maxOcrPages: 2,
        ocrPolicy: { autoContinue: true, concurrency: 2, maxPages: 1000, retries: 0 },
        extractPdfTextByPage: async () => Array.from({ length: count }, (_, index) => ({ pageNumber: index + 1 })),
        renderPdfPages: async () => [{ data: Buffer.from('模拟渲染') }],
        ocrImageFile: async file => '扫描页' + pageOf(file),
        ...overrides
    };
}

test('千页任务按批执行且每页只成功一次，超过总上限的扫描页不进入渲染', async () => {
    const options = fixture(1001);
    const plan = planPdfOcr(await options.extractPdfTextByPage(), options, 10);
    const finished = new Set();
    let active = 0, peak = 0;
    await runPdfOcrBatches(plan, options, 10, async page => {
        assert.equal(Math.floor(finished.size / 10), Math.floor((page - 1) / 10));
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setImmediate(resolve));
        active--;
        finished.add(page);
        return { text: '正文' + page };
    });
    assert.equal(peak, 2);
    assert.equal(finished.size, 1000);
    assert.equal(plan.overLimit, 1);
    assert.equal(plan.pages.at(-1).source, 'omitted');
});

test('先处理新页再重试失败页，按原序组装，临时文件随页释放', async () => {
    const attempts = [], images = [], progress = [];
    const options = fixture(6, {
        ocrPolicy: { autoContinue: true, concurrency: 2, maxPages: 100, retries: 2 },
        onOcrProgress: state => progress.push(state),
        ocrImageFile: async file => {
            const page = pageOf(file);
            if (page === 3) assert.equal(await fs.stat(images[0]).catch(() => null), null);
            images.push(file);
            attempts.push(page);
            if (page === 1) throw new Error('持续故障');
            if (page === 2 && !attempts.includes(6)) return '';
            return '扫描页' + page;
        }
    });
    const result = await extractPdfTextWithPageFallback('材料.pdf', options);
    assert.deepEqual(attempts.slice(0, 6).sort(), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(attempts.slice(6).sort(), [1, 1, 2]);
    assert.deepEqual(result.pages.map(page => page.text), ['', '扫描页2', '扫描页3', '扫描页4', '扫描页5', '扫描页6']);
    assert.equal(result.pages[0].source, 'unavailable');
    assert.equal(result.coverageComplete, false);
    assert.deepEqual(progress.at(-1), { processed: 5, total: 6, retry: 2 });
    await assert.rejects(fs.stat(path.dirname(images[0])), { code: 'ENOENT' });
});

test('扫描页总上限跨缓存和续处理生效，调高后补齐，文字页始终保留', async () => {
    const cache = new Map([[2, '已缓存']]);
    const calls = [];
    const options = fixture(5, {
        cachedOcrPages: cache, failedOcrPages: [1],
        extractPdfTextByPage: async () => [1, 2, 3, 4, 5].map(pageNumber => ({ pageNumber, text: pageNumber === 4 ? '原文' : '' })),
        ocrPolicy: { autoContinue: false, maxPages: 3, concurrency: 1, retries: 0 },
        maxOcrPages: 1,
        onOcrPage: (page, text) => { calls.push(page); cache.set(page, text); }
    });
    const run = () => extractPdfTextWithPageFallback('材料.pdf', options);
    const first = await run();
    assert.deepEqual(calls, [3]);
    assert.equal(first.pages[0].source, 'unavailable');
    assert.equal(first.pages[3].source, 'native');
    assert.deepEqual(first.omittedPages, [5]);
    assert.equal(first.ocrLimitPages, 1);
    await run();
    assert.equal((await run()).coverageComplete, false);
    assert.deepEqual(calls, [3, 1]);
    options.ocrPolicy.maxPages = 4;
    assert.equal((await run()).coverageComplete, true);
    assert.deepEqual(calls, [3, 1, 5]);
});

test('缓存写入失败时停止领取新页，等待在途渲染结束，不能以部分成功发布', async () => {
    let finished = false;
    await assert.rejects(extractPdfTextWithPageFallback('材料.pdf', fixture(5, {
        ocrImageFile: async file => {
            if (pageOf(file) === 2) { await delay(30); finished = true; }
            return '扫描正文';
        },
        onOcrPage: page => { if (page === 1) throw new Error('持久化异常'); }
    })), /持久化异常/);
    assert.equal(finished, true);
});

test('真实 PDF 跨批恢复同一原件，已保存页不重复识别，最终分块可回溯', async t => {
    const policy = getKnowledgeLimits().ocr;
    assert.deepEqual(policy, { autoContinue: true, batchPages: 10, maxPages: 1000, concurrency: 2, retries: 3 });
    const name = 'ocr_batch_' + Date.now();
    const userId = Number(db.prepare("INSERT INTO users (username, password_hash, role, status, created_at) VALUES (?, 'hash', 'user', 'active', NOW())").run(name).lastInsertRowid);
    const pdf = await PDFDocument.create();
    for (let i = 1; i <= 15; i++) {
        const page = pdf.addPage([300, 100]);
        if (i === 15) page.drawText('LAST NATIVE PAGE', { x: 10, y: 50, size: 14 });
        else page.drawRectangle({ x: i, y: 10, width: 10, height: 12 });
    }
    const file = path.join(os.tmpdir(), name + '.pdf');
    await fs.writeFile(file, await pdf.save());
    const { docId } = await createKnowledgeDocumentFromUpload({ userId, file: { path: file, originalname: '批量识别.pdf' } });
    const calls = [];
    let active = 0, peak = 0;
    t.mock.method(require('../server/services/document-processing/ocr/adapters/http'), 'recognizePage', async image => {
        const page = pageOf(image);
        calls.push(page);
        peak = Math.max(peak, ++active);
        await delay(55);
        active--;
        return { text: '扫描正文第' + page + '页', blocks: [] };
    });
    const controller = new AbortController();
    await assert.rejects(processKnowledgeDocument({
        docId, userId, signal: controller.signal,
        onOcrProgress: ({ processed }) => { if (processed >= 3) controller.abort(new Error('中断索引')); }
    }), /中断索引/);
    const row = await queryOne('SELECT source_hash, chunk_count FROM knowledge_docs WHERE id = ?', [docId]);
    assert.equal(Number(row.chunk_count), 0);
    const cached = await loadPages(docId, userId, row.source_hash);
    assert.ok(cached.size >= 2 && cached.size < 4);
    calls.length = 0;
    const progress = [];
    const result = await processKnowledgeDocument({ docId, userId, onOcrProgress: item => progress.push(item) });
    assert.equal(peak, 2);
    assert.equal(calls.length, 14 - cached.size);
    assert.ok(calls.every(page => !cached.has(page)));
    assert.equal(result.extractionCoverage.complete, true);
    assert.equal(progress.at(-1).processed, 15);
    const chunk = await queryOne('SELECT content, char_start, char_end FROM knowledge_chunks WHERE doc_id = ? ORDER BY chunk_index DESC LIMIT 1', [docId]);
    assert.match(chunk.content, /扫描正文第14页\s+LAST NATIVE PAGE/);
    assert.deepEqual(pagesForChunk(result.extractionCoverage.pageSpans, Number(chunk.char_start), Number(chunk.char_end)).slice(-2), [14, 15]);
});

test('关闭自动处理后首批全部失败仍能续处理，调高上限后继续识别未缓存页', async t => {
    for (const [key, value] of Object.entries({
        knowledge_ocr_auto_continue: 0, knowledge_ocr_batch_pages: 1, knowledge_ocr_max_pages: 2, knowledge_ocr_retries: 0
    })) {
        const previous = await getAppSettingRowAsync(key);
        t.after(() => previous ? setAppSettingAsync(key, previous.value) : deleteAppSettingAsync(key));
        await setAppSettingAsync(key, value);
    }
    const name = 'ocr_manual_' + Date.now();
    const userId = Number(db.prepare("INSERT INTO users (username, password_hash) VALUES (?, 'hash')").run(name).lastInsertRowid);
    const pdf = await PDFDocument.create();
    for (let i = 0; i < 3; i++) pdf.addPage([300, 100]);
    const file = path.join(os.tmpdir(), name + '.pdf');
    await fs.writeFile(file, await pdf.save());
    const { docId } = await createKnowledgeDocumentFromUpload({ userId, file: { path: file, originalname: '续处理.pdf' } });
    const calls = [];
    t.mock.method(require('../server/services/document-processing/ocr/adapters/http'), 'recognizePage', async image => {
        calls.push(pageOf(image));
        return { text: calls.length === 1 ? '' : '正文' + pageOf(image), blocks: [] };
    });
    const run = () => processKnowledgeDocument({ docId, userId, force: true, resumeCoverage: true });
    await assert.rejects(run(), /没有可索引的正文/);
    const partial = await run();
    assert.deepEqual(calls, [1, 2]);
    assert.deepEqual(partial.extractionCoverage.failedPages, [1]);
    assert.deepEqual(partial.extractionCoverage.omittedPages, [3]);
    assert.equal(partial.extractionCoverage.ocrMaxPages, 2);
    await setAppSettingAsync('knowledge_ocr_max_pages', 3);
    await run();
    assert.equal((await run()).extractionCoverage.complete, true);
    assert.deepEqual(calls, [1, 2, 3, 1]);
});
