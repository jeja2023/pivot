'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { PDFDocument, PDFName, degrees, rgb } = require('pdf-lib');
const sharp = require('sharp');
const { queryOne, query, execute } = require('../server/db/client');
const { renderPdfPages, extractPdfTextByPage, extractDocumentText } = require('../server/document-text');
const service = require('../server/services/document-processing');
const { getQpdfHealth } = require('../server/services/document-processing/pdf/engines/qpdf');
const { extractExcelPreviewData } = require('../server/services/excel-preview');

const scope = { sourceModule: 'pdf_tools' };
const key = ({ job }) => ({ ...scope, jobId: job.id });

test.before(async () => {
    assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
    const user = await queryOne("INSERT INTO users(username,password_hash) VALUES (?, 'hash') RETURNING id", ['pdf_qa_' + randomUUID()]);
    scope.userId = user.id;
});

test.after(async () => {
    if (!scope.userId) return;
    await execute('DELETE FROM document_artifact_refs WHERE user_id = ?', [scope.userId]);
    const jobs = await query('SELECT id FROM document_jobs WHERE user_id = ? ORDER BY id DESC', [scope.userId]);
    for (const { id } of jobs) await service.deleteJob({ ...scope, jobId: id });
    await execute('DELETE FROM document_files WHERE user_id = ?', [scope.userId]);
    await execute('DELETE FROM users WHERE id = ?', [scope.userId]);
});

async function sample(labels, customize) {
    const pdf = await PDFDocument.create();
    for (const label of labels) {
        const page = pdf.addPage([320, 200]);
        if (label) page.drawText(label, { x: 40, y: 140, size: 14 });
        else page.drawRectangle({ x: 40, y: 20, width: 100, height: 60, color: rgb(0.2, 0.6, 0.9) });
    }
    customize?.(pdf, pdf.getPage(0));
    return Buffer.from(await pdf.save());
}

async function submit(operation, buffers, config = {}) {
    const files = [];
    for (const bytes of Array.isArray(buffers) ? buffers : [buffers]) {
        const ext = bytes[0] === 137 ? 'png' : 'pdf';
        const file = path.join(os.tmpdir(), randomUUID() + '.' + ext);
        await fs.writeFile(file, bytes);
        files.push({ path: file, originalname: '材料' + files.length + '.' + ext, mimetype: ext === 'pdf' ? 'application/pdf' : 'image/png', size: bytes.length });
    }
    return service.createPdfToolJobFromUploads({ user: { id: scope.userId }, files, operation, config, queueOnly: true });
}

async function finish(task, status = 'succeeded') {
    const params = key(await task);
    const until = Date.now() + 60000;
    while (Date.now() < until) {
        const row = await queryOne('SELECT status FROM document_jobs WHERE id = ?', [params.jobId]);
        if (!['queued', 'processing'].includes(row.status) && !service.getQueueStatus().runningJobIds.includes(params.jobId)) {
            const detail = await service.getJobDetail(params);
            assert.equal(detail.job.status, status, detail.job.errorMessage);
            return detail;
        }
        await delay(60);
    }
    assert.fail('等待 PDF 任务超时');
}

async function fileOf(detail, kind) {
    const out = kind ? detail.outputs.find(item => item.outputType === kind) : detail.outputs[0];
    return (await service.getOutputDownload({ ...scope, outputId: out.id })).filePath;
}

async function reopen(detail) {
    return PDFDocument.load(await fs.readFile(await fileOf(detail)));
}

async function localOcr(t, handler) {
    let calls = 0;
    const previous = process.env.OCR_SERVICE_URL;
    const server = http.createServer(async (req, res) => {
        for await (const _chunk of req) { /* 读完当前页 */ }
        const text = await handler(++calls);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ blocks: text ? [{ text, confidence: 0.99, bbox: [[20, 20], [360, 20], [360, 60], [20, 60]] }] : [] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    process.env.OCR_SERVICE_URL = 'http://127.0.0.1:' + server.address().port;
    t.after(() => {
        if (previous === undefined) delete process.env.OCR_SERVICE_URL;
        else process.env.OCR_SERVICE_URL = previous;
        server.closeAllConnections();
        server.close();
    });
    return () => calls;
}

test('脱敏逐个验证区域，越界不发布，合法遮盖检查画面和文本层', async () => {
    const input = await sample(['VISIBLE']);
    const region = { page: 1, x: 0.05, y: 0.1, width: 0.7, height: 0.3 };
    for (const invalid of [{ page: 0 }, { page: 1.8 }, { width: 0 }, { x: 1 }, { x: 'NaN' }, { height: 1 }]) {
        assert.throws(() => service.normalizeConfig({ redactRegions: [region, { ...region, ...invalid }] }), { status: 400 });
    }
    assert.throws(() => service.normalizeConfig({ redactRegions: Array(101).fill(region) }), { status: 400 });
    for (const redactRegions of [[{ ...region, page: 2 }], [region, { ...region, page: 2 }]]) {
        const failed = await finish(submit('redact', input, { redactRegions }), 'failed');
        assert.equal(failed.outputs.length, 0);
        assert.match(failed.job.errorMessage, /页码/);
    }
    const valid = await finish(submit('redact', input, { redactRegions: [region] }));
    assert.equal(valid.outputs[0].quality.redactedRegions, 1);
    const file = await fileOf(valid);
    assert.equal((await extractPdfTextByPage(file))[0].text, '');
    const [image] = await renderPdfPages(file, { desiredWidth: 320 });
    const pixels = await sharp(image.data).extract({ left: 25, top: 24, width: 190, height: 48 }).removeAlpha().raw().toBuffer();
    assert.ok(pixels.every(value => value < 5));
});

test('逐页抽取保留 160 页清单，OCR 开关经过入队，失败页单独标记', async t => {
    const names = Array.from({ length: 160 }, (_, i) => 'LABEL ' + (i + 1));
    const pages = names.map((_, i) => i + 1).join(',');
    const input = await sample(names);
    const d = await finish(submit('extract_text', input, { pages, maxToolPages: 300 }));
    assert.equal(d.job.result.processedPages, 160);
    assert.match(await fs.readFile(await fileOf(d, 'txt'), 'utf8'), /LABEL 160/);
    assert.equal(service.normalizeConfig({ pageOrder: pages }).pageOrder, pages);
    const calls = await localOcr(t, count => count === 1 ? 'SCANNED' : '');
    const mixed = await sample(['TEXT', null]);
    const plain = await finish(submit('extract_text', mixed));
    assert.deepEqual(plain.job.result.emptyTextPages, [2]);
    assert.equal(calls(), 0);
    const scanned = await finish(submit('extract_text', mixed, { ocrFallback: 'true' }));
    assert.deepEqual(scanned.job.result.ocrPages, [2]);
    assert.equal(calls(), 1);
    assert.match(await fs.readFile(await fileOf(scanned, 'txt'), 'utf8'), /TEXT\s+SCANNED/);
    const partial = await finish(submit('extract_text', [mixed, mixed], { mode: 'batch', ocrFallback: true }), 'partial_success');
    assert.deepEqual(partial.items.map(item => item.emptyTextPages), [[2], [2]]);
    assert.equal(partial.items[0].ocrFailures[0].page, 2);
});

test('页面整理保留字段、字段值和可操作的控件，同名冲突明确失败', async () => {
    const input = await sample(['form', 'end'], (doc, page) => {
        const field = doc.getForm().createTextField('amount');
        field.addToPage(page, { x: 20, y: 40, width: 120, height: 24 });
        field.setText('130.00');
    });
    for (const [operation, config] of [['rotate', { pages: '1' }], ['split', { pages: '1' }], ['reorder', { pageOrder: '2,1' }],
        ['delete_pages', { pages: '2' }], ['merge', {}], ['page_plan', { pagePlan: [{ sourcePage: 1 }, { blank: true }] }]]) {
        const d = await finish(submit(operation, operation === 'merge' ? [input, await sample(['new'])] : input, config));
        const result = await reopen(d);
        const field = result.getForm().getTextField('amount');
        assert.equal(field.getText(), '130.00', operation);
        const widget = field.acroField.getWidgets()[0];
        assert.equal(widget.P(), result.getPage(operation === 'reorder' ? 1 : 0).ref);
        assert.ok(widget.getNormalAppearance());
        field.setText('210.00');
        assert.equal((await PDFDocument.load(await result.save())).getForm().getTextField('amount').getText(), '210.00');
    }
    assert.equal((await reopen(await finish(submit('split', input, { pages: '2' })))).getForm().getFields().length, 0);
    assert.match((await finish(submit('merge', [input, input]), 'failed')).job.errorMessage, /重名/);
});

test('中文批注和单选复选按实际类型回读，拒绝无效参数', async () => {
    const src = await sample(['A'], (doc, page) => {
        const radio = doc.getForm().createRadioGroup('choice');
        radio.addOptionToPage('Y', page, { x: 25, y: 10, width: 16, height: 16 });
        radio.addOptionToPage('N', page, { x: 50, y: 10, width: 16, height: 16 });
        doc.getForm().createCheckBox('mark').addToPage(page, { x: 75, y: 10, width: 16, height: 16 });
    });
    const form = (await reopen(await finish(submit('fill_form', src, { formValues: { choice: 'Y', mark: 1 } })))).getForm();
    assert.equal(form.getRadioGroup('choice').getSelected(), 'Y');
    assert.equal(form.getCheckBox('mark').isChecked(), true);
    assert.match((await finish(submit('fill_form', src, { formValues: { mark: 'invalid' } }), 'failed')).job.errorMessage, /mark/);
    const note = { type: 'note', page: 1, x: 0.1, y: 0.1, width: 0.3, height: 0.1, content: '请复核（金额）' };
    const annotated = await reopen(await finish(submit('annotate', await sample(['A']), { annotations: [note] })));
    assert.equal(annotated.getPage(0).node.Annots().lookup(0).lookup(PDFName.of('Contents')).decodeText(), note.content);
    assert.throws(() => service.normalizeConfig({ pagePlan: [{ sourcePage: 1 }, { sourcePage: 0 }] }), { status: 400 });
    assert.throws(() => service.normalizeConfig({ blankPageCount: 22 }), { status: 400 });
    assert.equal((await finish(submit('crop', src, { cropLeft: 350 }), 'failed')).outputs.length, 0);
    assert.equal((await finish(submit('insert_blank', src, { blankPageAfter: 5 }), 'failed')).outputs.length, 0);
});

test('旋转和裁切后的可见尺寸贯穿脱敏、可搜索文件及 DPI，单图可转 PDF', async t => {
    await localOcr(t, () => 'SCAN');
    const input = await sample([null], (_doc, page) => {
        page.setRotation(degrees(90));
        page.setCropBox(10, 10, 300, 170);
    });
    const redact = await finish(submit('redact', input, { redactRegions: [{ page: 1, x: 0, y: 0, width: 0.1, height: 0.1 }] }));
    const search = await finish(submit('searchable_pdf', input));
    for (const task of [redact, search]) {
        assert.deepEqual((await reopen(task)).getPage(0).getSize(), { width: 170, height: 300 });
    }
    const image = await fileOf(await finish(submit('pdf_to_images', input, { dpi: 144 })));
    const meta = await sharp(image).metadata();
    assert.deepEqual([meta.width, meta.height], [340, 600]);
    assert.equal((await finish(submit('images_to_pdf', await fs.readFile(image)))).outputs[0].pageCount, 1);
});

test('分发后仅重跑失败文件，删除父子版本按全部输入的最后引用清理', async () => {
    const first = await sample(['1']);
    const second = await sample(['1', '2']);
    const parent = await finish(submit('split', [first, second], { pages: '2', mode: 'batch' }), 'partial_success');
    assert.deepEqual(parent.items.map(item => item.originalName), ['材料0.pdf', '材料1.pdf']);
    const original = parent.outputs[0];
    const ids = parent.job.config.sourceFileIds;
    const input = await service.getPdfPlanSource({ ...key(parent), fileId: ids[1] });
    assert.ok(input);
    assert.equal(await service.getPdfPlanSource({ ...key(parent), fileId: ids[1], userId: scope.userId + 1 }), null);
    await execute("INSERT INTO document_artifact_refs(user_id,output_id,ref_type,ref_id) VALUES (?,?,'regulations','qa')", [scope.userId, original.id]);
    await assert.rejects(service.deleteJob(key(parent)), { code: 'ARTIFACT_REFERENCED' });
    const retried = await finish(service.retryJob(key(parent)), 'failed');
    assert.deepEqual(retried.job.config.sourceFileIds, [ids[0]]);
    assert.equal(retried.job.parentJobId, parent.job.id);
    assert.equal((await service.getOutputDownload({ ...scope, outputId: original.id })).fileName, original.fileName);
    await execute('DELETE FROM document_artifact_refs WHERE user_id = ? AND output_id = ?', [scope.userId, original.id]);
    const copy = await finish(service.reprocessJob({ ...key(parent), configPatch: { pages: '1' } }));
    const version = await finish(service.reprocessJob({ ...key(copy), configPatch: {
        operation: 'page_plan', sourceFileId: ids[1], mode: 'single', pagePlan: [{ sourcePage: 2 }]
    } }));
    assert.equal((await extractPdfTextByPage(await fileOf(version)))[0].text, '2');
    await service.deleteJob(key(copy));
    await service.deleteJob(key(parent));
    await fs.access(input);
    const next = await finish(service.reprocessJob(key(version)));
    await service.deleteJob(key(version));
    await fs.access(input);
    await service.deleteJob(key(next));
    await assert.rejects(fs.access(input), { code: 'ENOENT' });
});

test('取消未返回的 OCR 后立即重试，旧轮次不发布，新版本无需恢复扫描', async t => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const requests = await localOcr(t, async n => {
        if (n === 1) { started.resolve(); await release.promise; }
        return 'SCAN';
    });
    const original = await submit('searchable_pdf', await sample([null]));
    let retry;
    try {
        await Promise.race([started.promise, delay(20000, null, { ref: false }).then(() => assert.fail('未发起识别'))]);
        await service.cancelJob(key(original));
        retry = await service.retryJob(key(original));
        assert.notEqual(retry.job.id, original.job.id);
    } finally { release.resolve(); }
    const after = await finish(original, 'cancelled');
    assert.equal(after.outputs.length, 0);
    assert.equal((await finish(retry)).outputs.length, 1);
    assert.equal(requests(), 2);
});

test('纯图形文件无正文不得生成 Office，占位页码不计入文本比较或导出', async () => {
    const scan = await sample([null]);
    for (const operation of ['export_docx', 'export_xlsx']) {
        const result = await finish(submit(operation, scan), 'failed');
        assert.equal(result.outputs.length, 0);
        assert.match(result.job.errorMessage, /OCR/);
    }
    const diff = await finish(submit('compare', [scan, await sample([null, null])]));
    assert.equal(diff.outputs.find(out => out.outputType === 'pdf_compare_report').quality.textDifferent, false);
    const mixed = await sample(['First', null, 'Third']);
    const excel = await finish(submit('export_xlsx', mixed));
    assert.deepEqual(excel.job.result.emptyTextPages, [2]);
    const sheet = extractExcelPreviewData(await fileOf(excel)).sheets[0];
    assert.deepEqual(sheet.rows.slice(1), [['1', '1', 'First'], ['2', '3', 'Third']]);
    const word = await finish(submit('export_docx', mixed));
    const text = await extractDocumentText(await fileOf(word), '', 'report.docx');
    assert.doesNotMatch(text, /-- \d of \d/);
    assert.match(text, /第 3 页[\s\S]*Third/);
});

test('授权的加密输入可转图片，再次处理只接收本次提供的密码', async t => {
    if (!(await getQpdfHealth()).available) return t.skip('当前测试环境没有 qpdf');
    const secrets = { outputPassword: 'sample-test', ownerPassword: 'sample-owner-test' };
    const protectedJob = await finish(submit('protect', await sample(['source']), secrets));
    const input = await fs.readFile(await fileOf(protectedJob));
    const result = await finish(submit('pdf_to_images', input, { password: secrets.outputPassword }));
    assert.equal(result.outputs[0].mimeType, 'image/png');
    await assert.rejects(service.reprocessJob(key(result)), { code: 'PDF_PASSWORD_REQUIRED' });
    const next = await finish(service.reprocessJob({ ...key(result), password: secrets.outputPassword }));
    assert.equal(next.outputs.length, 1);
    assert.doesNotMatch(JSON.stringify(next), /sample-test/);
    assert.equal((await finish(service.reprocessJob({ ...key(protectedJob), ...secrets }))).outputs.length, 1);
});

test('长文档转图与比较按文件复用解析器，重复详情保留预检缓存', async t => {
    const input = await sample(['alpha', 'beta', 'gamma', 'delta']);
    const reads = [];
    const read = fs.readFile;
    t.mock.method(fs, 'readFile', function (filename, ...args) {
        if (String(filename).includes(path.sep + 'originals' + path.sep)) reads.push(String(filename));
        return read.call(this, filename, ...args);
    });
    const images = await finish(submit('pdf_to_images', input, { dpi: 72 }));
    assert.equal(images.outputs.length, 4);
    const before = reads.length;
    assert.ok(before > 0 && before <= 3, '结构检查、渲染和预检各读取一次');
    await service.getJobDetail(key(images));
    await service.getJobDetail(key(images));
    assert.equal(reads.length, before);
    const comparison = await finish(submit('compare', [input, input], { compareDpi: 72 }));
    assert.equal(comparison.outputs[0].quality.visualDifferentPages, 0);
    assert.ok(reads.length - before <= 6);
});
