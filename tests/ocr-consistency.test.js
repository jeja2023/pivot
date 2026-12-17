'use strict';
const { test, assert, fs, path, uploadRoot } = require('./security-helpers');
const http = require('node:http');
const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { PDFDocument, degrees } = require('pdf-lib');
const XLSX = require('@e965/xlsx');
const service = require('../server/services/document-processing');
const { extractPdfTextByPage } = require('../server/document-text');
const { execute, queryOne, query, transaction } = require('../server/db/client');
const { normalizeTables } = require('../server/services/document-processing/ocr/adapters/shared');
const { withDocumentJobLock } = require('../server/repositories/document-job-lock');
const { createDocumentDistributionService } = require('../server/services/document-processing/distribution');
const { createZip } = require('../server/services/document-processing/exporters');
const { refreshAppSettingsCache } = require('../server/services/app-settings');
const { DOCUMENT_PROCESSING_SETTING_KEYS } = require('../server/services/document-processing/constants');

const sourceModule = 'ocr_app';
let owner, first, second, server, calls, respond, oldSetting;
const directory = path.join(uploadRoot, 'ocr-consistency-' + crypto.randomUUID());
const key = DOCUMENT_PROCESSING_SETTING_KEYS.serviceUrl;
const params = jobId => ({ userId: owner, jobId, sourceModule });
const detail = jobId => service.getJobDetail(params(jobId));
const save = (page, revision, revisedText, confirmed = true, userId = owner) => service.savePageReview({
    userId, sourceModule, pageId: page.id, expectedRevision: revision, revisedText, lowConfidenceConfirmed: confirmed
});

test.before(async () => {
    await fs.promises.mkdir(directory, { recursive: true });
    oldSetting = await queryOne('SELECT * FROM app_settings WHERE key = ?', [key]);
    const ids = [];
    for (let i = 0; i < 3; i++) {
        const row = await queryOne(`INSERT INTO users (username, password_hash, nickname, unit, role, status, created_at)
            VALUES (?, 'hash', '复核', 'OCR QA', 'user', 'active', now()) RETURNING id`, ['ocr_' + crypto.randomUUID()]);
        ids.push(row.id);
    }
    [owner, first, second] = ids;
    server = http.createServer(async (req, res) => {
        for await (const _chunk of req) { /* 接收本地测试材料 */ }
        const body = await respond(++calls);
        res.writeHead(body ? 200 : 503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body || { error: '本页失败' }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    await service.updateDocumentProcessingSettings({ patch: { serviceUrl: 'http://127.0.0.1:' + server.address().port }, userId: 1 });
});

test.after(async () => {
    server?.closeAllConnections();
    server?.close();
    if (oldSetting) await execute('UPDATE app_settings SET value = ?, updated_at = ?, updated_by = ? WHERE key = ?', [oldSetting.value, oldSetting.updated_at, oldSetting.updated_by, key]);
    else await execute('DELETE FROM app_settings WHERE key = ?', [key]);
    await refreshAppSettingsCache();
    for (const row of await query('SELECT id FROM document_jobs WHERE user_id = ? ORDER BY id DESC', [owner])) {
        await service.deleteJob(params(row.id));
    }
    await execute('DELETE FROM document_ocr_feedback WHERE user_id = ?', [owner]);
    await execute('DELETE FROM document_files WHERE user_id = ?', [owner]);
    await execute('DELETE FROM users WHERE id = ANY(?)', [[owner, first, second]]);
});

async function upload(bytes, ext, mime) {
    const originalname = crypto.randomUUID() + '.' + ext;
    const filePath = path.join(directory, originalname);
    await fs.promises.writeFile(filePath, bytes);
    return { originalname, path: filePath, size: bytes.length, mimetype: mime };
}

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

async function start(count = 2, native = [], rotated = false) {
    const pdf = await PDFDocument.create();
    for (let i = 1; i <= count; i++) {
        const page = pdf.addPage([420, 280]);
        if (rotated) page.setRotation(degrees(90));
        if (native.includes(i)) page.drawText('Native ' + i, { x: 30, y: 100 });
    }
    const file = await upload(await pdf.save(), 'pdf', 'application/pdf');
    calls = 0;
    const data = await service.createJobFromUpload({ user: { id: owner }, sourceModule, file, jobType: 'ocr', config: { dpi: 90 } });
    return data.job.id;
}

async function wait(jobId) {
    for (let i = 0; i < 500; i++) {
        const d = await detail(jobId);
        if (!['processing', 'queued'].includes(d.job.status) && !service.getQueueStatus().running) return d;
        await delay(30);
    }
    throw new Error('等待识别终态超时。');
}

async function exported(jobId, format) {
    let task = await service.requestJobExport({ ...params(jobId), format });
    for (let i = 0; i < 300 && ['queued', 'processing'].includes(task.status); i++) {
        await delay(30);
        task = await service.getExportRequest({ userId: owner, exportId: task.id, sourceModule });
    }
    assert.equal(task.status, 'ready', task.errorMessage);
    const download = await service.getOutputDownload({ userId: owner, sourceModule, outputId: task.outputId });
    return { ...task, file: download.filePath, bytes: await fs.promises.readFile(download.filePath) };
}

test('原生页不调用识别服务，待补页取消、续跑和再次处理不清除原件修订', async () => {
    respond = () => null;
    const id = await start(2, [1]);
    const partial = await wait(id);
    assert.equal(calls, 1);
    assert.equal(partial.job.status, 'partial_success');
    assert.match(partial.pages[0].text, /Native 1/);
    await save(partial.pages[0], 1, '已修订');
    const gate = deferred();
    const started = deferred();
    respond = () => { started.resolve(); return gate.promise; };
    try {
        await service.retryJob({ ...params(id), retryFailedPages: true });
        await started.promise;
        await service.cancelJob(params(id));
    } finally { gate.resolve({ text: '迟到响应', confidence: 1 }); }
    const cancelled = await wait(id);
    assert.equal(cancelled.pages[0].text, '已修订');
    assert.equal(cancelled.reviews.length, 1);
    assert.equal(cancelled.pages[1].processingState, 'failed');
    respond = () => ({ text: '补跑成功', confidence: 0.4 });
    await service.retryJob({ ...params(id), retryFailedPages: true });
    const retry = await wait(id);
    assert.equal(retry.job.status, 'needs_review', retry.job.errorMessage);
    assert.deepEqual(retry.pages.map(p => p.text), ['已修订', '补跑成功']);
    assert.equal(retry.job.config.pages, '');
    const next = await service.retryJob(params(id));
    assert.notEqual(next.job.id, id);
    assert.equal((await wait(next.job.id)).pages.length, 2);
    await service.deleteJob(params(next.job.id));
    assert.equal((await detail(id)).pages[0].text, '已修订');
    assert.ok(await service.getPageImage({ userId: owner, pageId: partial.pages[0].id, sourceModule }));
});

test('在途任务拒绝复核和分发，失败页手工补录重算覆盖，冲突不产生部分写入', async () => {
    const gate = deferred();
    const started = deferred();
    respond = n => n === 1 ? { text: '甲', confidence: 0.99 } : (started.resolve(), gate.promise);
    const id = await start();
    const share = target => service.shareJobResult({ user: { id: owner }, sourceModule, jobId: id, target });
    try {
        await started.promise;
        const current = await detail(id);
        await assert.rejects(save(current.pages[0], 1, '不应保存'), { status: 409 });
        await assert.rejects(share('knowledge'), { status: 409 });
    } finally { gate.resolve(null); }
    const d = await wait(id);
    assert.equal(d.job.failedPageCount, 1);
    await assert.rejects(share('regulations'), { status: 409 });
    await assert.rejects(save(d.pages[1], 1, '', true), { status: 400 });
    await assert.rejects(save(d.pages[1], 1, '乙', false), { code: 'REVIEW_CONFIRMATION_REQUIRED' });
    const manual = await save(d.pages[1], 1, '乙');
    assert.equal(manual.job.status, 'succeeded');
    assert.equal(manual.job.coverageComplete, true);
    assert.equal(manual.job.failedPageCount, 0);
    assert.equal(manual.job.processedPageCount, 2);
    assert.equal(manual.pages[1].result.manualEntry, true);
    for (const pages of [[d.pages[0], d.pages[0]], d.pages]) {
        const rev = (await detail(id)).job.contentRevision;
        const results = await Promise.allSettled(pages.map((page, index) => save(page, rev, '并发' + index)));
        const success = results.findIndex(result => result.status === 'fulfilled');
        assert.notEqual(success, -1);
        assert.equal(results[1 - success].reason.status, 409);
        const updated = await detail(id);
        const rows = await query('SELECT effective_text FROM document_page_revisions WHERE job_id = ? AND revision = ?', [id, rev + 1]);
        assert.deepEqual(rows.map(row => row.effective_text), ['并发' + success]);
        assert.equal(updated.pages[success && pages[0] !== pages[1] ? 1 : 0].text, rows[0].effective_text);
    }
});

test('分派收件箱仅展示待办，未确认的低置信度页阻止结案，单人与双人确认区分', async () => {
    respond = n => ({ text: '低置信度' + n, confidence: 0.4 });
    const id = await start();
    const d = await wait(id);
    await assert.rejects(save(d.pages[0], 1, d.pages[0].text, false), { code: 'REVIEW_CONFIRMATION_REQUIRED' });
    await service.assignReviewers({ jobId: id, ownerUserId: owner, reviewerUserIds: [first] });
    const inbox = userId => service.listJobs({ userId, assigned: true, sourceModule, jobType: 'ocr' });
    assert.equal((await inbox(first)).data[0].id, id);
    assert.equal((await inbox(second)).total, 0);
    await save(d.pages[0], 1, '已核甲', true, first);
    await assert.rejects(service.completeReview({ userId: first, jobId: id }), { code: 'OCR_REVIEW_INCOMPLETE' });
    await save(d.pages[1], 2, '已核乙', true, first);
    assert.equal((await service.completeReview({ userId: first, jobId: id, expectedRevision: 3 })).status, 'reviewed');
    assert.equal((await inbox(first)).total, 0);
    assert.equal((await detail(id)).job.status, 'succeeded');
});

test('表格坐标为零时保留原列，复核后 Excel、JSON 与 HTML 不再使用旧块', async () => {
    const tables = normalizeTables([{ columnCount: 2, rowCount: 2, cells: [
        { rowIndex: 0, columnIndex: 1, text: 'B1' }, { rowIndex: 1, columnIndex: 0, text: '100.00' }
    ] }]);
    assert.equal(tables[0].cells[1].columnIndex, 0);
    respond = () => ({ blocks: [{ text: '100.00', confidence: 0.98, bbox: [[5, 10], [50, 30]] }], tables });
    const id = await start(1);
    const d = await wait(id);
    const download = await service.getOutputDownload({ userId: owner, sourceModule, outputId: d.outputs.find(o => o.outputType === 'json').id });
    assert.equal(JSON.parse(await fs.promises.readFile(download.filePath, 'utf8')).job.status, 'succeeded');
    const xlsx = async () => {
        const book = XLSX.read((await exported(id, 'xlsx')).bytes);
        return book.Sheets[book.SheetNames[0]];
    };
    assert.equal((await xlsx()).A2.v, '100.00');
    await save(d.pages[0], 1, '120.00');
    assert.equal((await xlsx()).B2.v, '120.00');
    const json = JSON.parse((await exported(id, 'json')).bytes.toString());
    assert.equal(json.pages[0].text, '120.00');
    assert.equal(json.blocks[0].text, '');
    assert.equal(json.blocks[0].rawText, '100.00');
    const html = (await exported(id, 'html')).bytes.toString();
    assert.match(html, /第 1 页/);
    assert.doesNotMatch(html, /100\.00/);
});

test('旋转页按可见方向导出，长文字层回读保留尾部标记，拒绝空白页', async () => {
    respond = () => ({ text: 'A'.repeat(1002) + 'ENDMARKER', confidence: 1 });
    const id = await start(1, [], true);
    await wait(id);
    const out = await exported(id, 'searchable_pdf');
    assert.deepEqual((await PDFDocument.load(out.bytes)).getPage(0).getSize(), { width: 280, height: 420 });
    assert.match((await extractPdfTextByPage(out.file))[0].text.replace(/\s/g, ''), /ENDMARKER/);
    respond = () => ({ text: '' });
    const empty = await start(1);
    await wait(empty);
    await assert.rejects(service.createJobExport({ ...params(empty), format: 'searchable_pdf' }), { code: 'SEARCHABLE_TEXT_INCOMPLETE' });
});

test('恢复扫描不抢占活动导出，过期重建，删除同步清理快照、选区和分派', async () => {
    respond = () => ({ text: '正文', confidence: 0.99 });
    const id = await start(1);
    const d = await wait(id);
    const firstExport = await exported(id, 'html');
    await execute("UPDATE document_outputs SET expires_at = now() - interval '2 days' WHERE id = ?", [firstExport.outputId]);
    await service.cleanupExpiredDocumentProcessingFiles();
    const fresh = await exported(id, 'html');
    assert.notEqual(fresh.outputId, firstExport.outputId);
    await withDocumentJobLock(fresh.id, async () => {
        await execute("UPDATE document_exports SET status = 'processing' WHERE id = ?", [fresh.id]);
        await service.recoverDocumentProcessingJobs();
        await delay(200);
        assert.equal((await queryOne('SELECT status FROM document_exports WHERE id = ?', [fresh.id])).status, 'processing');
        await execute("UPDATE document_exports SET status = 'ready' WHERE id = ?", [fresh.id]);
    }, 'pivot_document_export');
    await service.createOcrRegionCandidate({ userId: owner, pageId: d.pages[0].id, region: { x: 0.1, y: 0.1, width: 0.4, height: 0.4 } });
    await service.assignReviewers({ ownerUserId: owner, jobId: id, reviewerUserIds: [first] });
    await service.deleteJob(params(id));
    for (const table of ['document_exports', 'document_review_assignments', 'document_ocr_region_candidates']) {
        assert.equal(await queryOne('SELECT id FROM ' + table + ' WHERE job_id = ?', [id]), null);
    }
});

test('同一修订并发分发只创建一份，提交后中断使用回执恢复', async () => {
    respond = () => ({ text: '一致的正文', confidence: 1 });
    const id = await start(1);
    await wait(id);
    const entered = deferred(), gate = deferred();
    let created = 0, scheduled = 0;
    const dist = createDocumentDistributionService({
        getJobDetail: service.getJobDetail,
        createKnowledgeDocumentFromUpload: async ({ recordDelivery, file }) => {
            created++;
            assert.match(await fs.promises.readFile(file.path, 'utf8'), /一致的正文/);
            await transaction(trx => recordDelivery(trx, { documentId: 9999 }));
            entered.resolve();
            await gate.promise;
            return { docId: 9999 };
        },
        scheduleKnowledgeDocumentIndexing: async () => {
            if (!scheduled++) throw new Error('模拟提交后中断');
            return { started: true };
        }
    });
    const share = () => dist.shareJobResult({ user: { id: owner }, jobId: id, target: 'knowledge', sourceModule });
    const inFlight = share();
    try {
        await Promise.race([entered.promise, inFlight]);
        await assert.rejects(share(), { code: 'DISTRIBUTION_IN_PROGRESS' });
    } finally { gate.resolve(); }
    await assert.rejects(inFlight, /模拟提交后中断/);
    const recovered = await share();
    assert.equal(recovered.documentId, 9999);
    assert.equal(recovered.idempotent, true);
    assert.equal((await share()).distributionId, recovered.distributionId);
    assert.equal(created, 1);
});

test('文本型 OFD、BMP 与不支持文件在同一批预检中逐项判断', async () => {
    const ofd = await upload(createZip([
        { name: 'OFD.xml', data: '<ofd:OFD xmlns:ofd="urn:ofd"><ofd:DocBody/></ofd:OFD>' },
        { name: 'Doc_0/Pages/Page_0/Content.xml', data: '<ofd:TextCode>OFD 正文</ofd:TextCode>' }
    ]), 'ofd', 'application/ofd');
    const bitmap = Buffer.alloc(70);
    bitmap.write('BM');
    for (const [offset, value] of [[2, 70], [10, 54], [14, 40], [18, 2], [22, 2], [34, 16]]) bitmap.writeUInt32LE(value, offset);
    bitmap.writeUInt16LE(1, 26);
    bitmap.writeUInt16LE(24, 28);
    const bmp = await upload(bitmap, 'bmp', 'image/bmp');
    const check = await service.preflightOcrUploads({ userId: owner, files: [ofd, bmp, { originalname: '损坏.bin' }] });
    assert.deepEqual(check.files.map(f => f.supported), [true, true, false]);
    respond = () => ({ text: '图片内容', confidence: 0.97 });
    const created = await service.createJobFromUpload({ user: { id: owner }, file: bmp, sourceModule, jobType: 'ocr' });
    const final = await wait(created.job.id);
    assert.equal(final.pages[0].text, '图片内容');
    const item = await service.submitOcrFeedback({ userId: owner, pageId: final.pages[0].id, correctedText: '图片内容 13800138000', consented: true });
    const comparison = await service.getOcrFeedbackComparison(item.id);
    assert.doesNotMatch(comparison.after, /13800138000/);
    assert.match(comparison.after, /号码/);
    await service.reviewOcrFeedback({ reviewerUserId: first, feedbackId: item.id, status: 'rejected' });
    assert.equal(await service.getOcrFeedbackComparison(item.id), null);
});

test('加密 PDF 校验缺失和错误密码，正确密码通过预检，重试需重新输入且不会公开保存', async () => {
    const bytes = await fs.promises.readFile(path.join(__dirname, 'fixtures', 'ocr-password.pdf'));
    const file = await upload(bytes, 'pdf', 'application/pdf');
    const password = 'pivot-test';
    const check = pass => service.preflightOcrUploads({ userId: owner, files: [file], config: { password: pass } });
    assert.equal((await check('')).files[0].code, 'PDF_PASSWORD_REQUIRED');
    assert.equal((await check('invalid')).files[0].code, 'PDF_PASSWORD_INVALID');
    assert.equal((await check(password)).accepted, 1);
    respond = () => null;
    const created = await service.createJobFromUpload({ user: { id: owner }, file, sourceModule, jobType: 'ocr', config: { dpi: 90, password } });
    const jobId = created.job.id;
    const failed = await wait(jobId);
    assert.equal(failed.job.failedPageCount, 1, failed.job.errorMessage);
    assert.equal(JSON.stringify(failed).includes(password), false);
    await assert.rejects(service.retryJob({ ...params(jobId), retryFailedPages: true }), { code: 'PDF_PASSWORD_REQUIRED' });
    respond = () => ({ text: '识别成功', confidence: 0.98 });
    await service.retryJob({ ...params(jobId), retryFailedPages: true, password });
    const done = await wait(jobId);
    assert.equal(done.job.status, 'succeeded', done.job.errorMessage);
    assert.equal(done.pages[0].text, '识别成功');
    assert.equal(JSON.stringify(done).includes(password), false);
    assert.equal(await service.getJobPassword({ userId: owner, jobId }), '');
});

test('向法规库交付完整修订，保存真实来源页码并按回执去重', async () => {
    respond = n => ({ text: n === 1 ? '第一条 规范资料管理。' : '第二条 明确复核程序。', confidence: 0.99 });
    const id = await start();
    const d = await wait(id);
    await save(d.pages[1], 1, '第二条 复核通过后归档。');
    const share = () => service.shareJobResult({ user: { id: owner }, jobId: id, target: 'regulations', sourceModule });
    const receipt = await share();
    try {
        assert.equal(receipt.source.contentRevision, 2);
        assert.equal(receipt.source.pages.length, 2);
        const version = await queryOne('SELECT extracted_text, extraction_coverage_json FROM regulation_versions WHERE id = ?', [receipt.versionId]);
        assert.match(version.extracted_text, /复核通过后归档/);
        assert.equal(version.extraction_coverage_json.sourcePageCount, 2);
        assert.equal(version.extraction_coverage_json.pageSpans[1].page, 2);
        const again = await share();
        assert.equal(again.documentId, receipt.documentId);
        assert.equal(again.idempotent, true);
    } finally { await execute('DELETE FROM regulation_documents WHERE id = ?', [receipt.documentId]); }
});
