'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { PDFDocument } = require('pdf-lib');
const { execute, queryOne } = require('../server/db/client');
const { resolveUploadUrlPath } = require('../server/security');
const { getChatTaskFeed } = require('../server/services/chat-task-feed');
const { executeBuiltInTool, getBuiltInToolDefinitions } = require('../server/services/agent-tools');
const { inferChatApplication, selectedApplicationDecision } = require('../server/services/chat-application-intent');
const { officialFontsOrSkip } = require('./helpers/official-writing-rendering');

async function fixture(application, files = []) {
    const user = await queryOne('SELECT * FROM users ORDER BY id LIMIT 1');
    const sessionId = crypto.randomUUID();
    const id = 'chat-app-' + crypto.randomUUID();
    await execute("INSERT INTO sessions(id,user_id,title) VALUES (?,?,'对话应用验证')", [sessionId, user.id]);
    const links = [];
    for (const [index, buffer] of files.entries()) {
        const stored = `uploads/${user.id}/${sessionId}/sample-${index}.pdf`;
        const target = resolveUploadUrlPath('/' + stored);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, buffer);
        await execute('INSERT INTO attachments(user_id,session_id,file_name,file_path,file_type,file_size) VALUES (?,?,?,?,?,?)',
            [user.id, sessionId, `资料-${index}.pdf`, stored, 'application/pdf', buffer.length]);
        links.push(`[附件: 资料-${index}.pdf](/${stored})`);
    }
    const message = await queryOne("INSERT INTO messages(session_id,user_id,role,content) VALUES (?,?,'user',?) RETURNING id",
        [sessionId, user.id, ['处理本轮已提供的项目资料。', ...links].join('\n')]);
    const metadata = { chatBridge: { version: 1, sessionId, userMessageId: Number(message.id), application } };
    await execute("INSERT INTO agent_runs(id,user_id,session_id,title,goal,status,metadata) VALUES (?,?,?,'对话应用验证','处理项目资料','running',?)",
        [id, user.id, sessionId, JSON.stringify(metadata)]);
    return { user, links, context: { run: { id, session_id: sessionId, metadata }, stepId: `${id}:step` } };
}

async function waitJob(task, id) {
    for (let attempt = 0; attempt < 80; attempt += 1) {
        const feed = await getChatTaskFeed(task.context.run.id, task.user);
        const job = feed.applicationJobs.find(item => item.id === id);
        if (job && !['queued', 'processing'].includes(job.status)) return job;
        await delay(250);
    }
    assert.fail(`文档作业 ${id} 未在测试时限内结束`);
}

test('应用路由识别实际交付，解释请求与引用内容保持普通对话', () => {
    assert.equal(inferChatApplication('把附件整理成思维导图'), 'mindmaps');
    assert.equal(inferChatApplication('如何制作思维导图？'), '');
    assert.equal(inferChatApplication('请解释“生成思维导图”'), '');
    assert.equal(inferChatApplication('把附件制作成 PPT，并生成思维导图'), '');
    assert.equal(inferChatApplication('合并这两个 PDF\n[附件: a.pdf](/uploads/1/a.pdf)'), 'pdf-tools');
    assert.equal(inferChatApplication('合并这两份附件\n[附件: a.pdf](/uploads/1/a.pdf)'), 'pdf-tools');
    assert.equal(inferChatApplication('合并这两份附件\n[附件: a.docx](/uploads/1/a.docx)'), '');
    assert.equal(selectedApplicationDecision('ocr', '输出可搜索 PDF').application, 'pdf-tools');
    assert.equal(selectedApplicationDecision('mindmaps', '先给方案').action, 'plan_only');
    const tools = getBuiltInToolDefinitions();
    assert.ok(tools.some(tool => tool.name === 'official_writing.create'));
    assert.ok(tools.some(tool => tool.name === 'chat_document.ocr'));
});

test('思维导图和公文生成真实文件并保留同一工作台原稿', async t => {
    await t.test('思维导图生成真实 SVG 并保留同一工作台原稿', async () => {
        const map = await fixture('mindmaps');
        const renderedMap = await executeBuiltInTool('viz.mindmap', { tree: { id: 'root', text: '项目部署', children: [{ id: 'review', text: '复核目标' }] } }, map.user, map.context);
        const mapFeed = await getChatTaskFeed(map.context.run.id, map.user);
        assert.ok(mapFeed.artifacts.some(artifact => artifact.type === 'mindmap' && artifact.rendition?.format === 'svg' && artifact.rendition.ready));
        assert.equal((await require('../server/services/mindmaps/documents').get(map.user, renderedMap.mindmapArtifactId)).title, '项目部署');
    });

    await t.test('公文生成真实普通版式 DOCX 并保留同一工作台原稿', async sub => {
        // 严格公文版式依赖已授权方正/宋体/Times New Roman 字体，未安装字体环境按项目约定跳过 DOCX 导出断言。
        if (!await officialFontsOrSkip(sub)) return;
        const writing = await fixture('official-writing');
        const input = { title: '项目会议通知', docType: '通知', draft: '各部门：\n会议安排待确认，请提前准备项目材料。' };
        const first = await executeBuiltInTool('official_writing.create', input, writing.user, writing.context);
        const second = await executeBuiltInTool('official_writing.create', input, writing.user, writing.context);
        assert.equal(first.documentId, second.documentId);
        assert.equal(String(first.renditionId), String(second.renditionId));
        const writingFeed = await getChatTaskFeed(writing.context.run.id, writing.user);
        assert.ok(writingFeed.artifacts.some(artifact => artifact.officialDocumentId === first.documentId && artifact.rendition?.format === 'docx' && artifact.rendition.ready));
        const saved = await require('../server/services/official-writing-documents').getOfficialWritingDocument(writing.user, first.documentId);
        assert.equal(saved.state.draft, input.draft);
        assert.equal(saved.state.meta.documentTitle, input.title);
    });
});

test('OCR 与 PDF 复用真实作业，PDF 按原顺序合并，重复提交只建一次且文件有归属', { timeout: 45000 }, async () => {
    const document = await PDFDocument.create();
    document.addPage().drawText('First material');
    const one = Buffer.from(await document.save());
    const next = await PDFDocument.create();
    next.addPage([310, 410]).drawText('Second material');
    const two = Buffer.from(await next.save());
    const pdf = await fixture('pdf-tools', [one, two]);
    const submit = () => executeBuiltInTool('chat_document.pdf', { operation: 'merge' }, pdf.user, pdf.context);
    const [first, repeated] = await Promise.all([submit(), submit()]);
    assert.equal(first.jobId, repeated.jobId);
    const job = await waitJob(pdf, first.jobId);
    assert.equal(job.status, 'succeeded', job.error);
    assert.equal((await getChatTaskFeed(pdf.context.run.id, pdf.user)).applicationJobs.length, 1);
    assert.equal(await getChatTaskFeed(pdf.context.run.id, { id: Number(pdf.user.id) + 999999 }), null);
    const output = await require('../server/services/document-processing').getOutputDownload({ userId: pdf.user.id, outputId: job.files[0].id, sourceModule: 'pdf_tools' });
    const merged = await PDFDocument.load(await fs.readFile(output.filePath));
    assert.deepEqual(merged.getPages().map(page => page.getWidth()), [595.28, 310]);

    const changes = [];
    for (const link of pdf.links) {
        const message = await queryOne("INSERT INTO messages(session_id,user_id,role,content) VALUES (?,?,'user',?) RETURNING id",
            [pdf.context.run.session_id, pdf.user.id, `现在处理这份附件\n${link}`]);
        changes.push(Number(message.id));
    }
    const apply = options => executeBuiltInTool('chat_document.pdf', options, pdf.user, pdf.context);
    await assert.rejects(apply({ operation: 'split', sourceMessageId: changes[0] }), { code: 'CHAT_DOCUMENT_INPUT_INVALID' });
    await execute("UPDATE agent_runs SET metadata = jsonb_set(metadata, '{conversationMessageIds}', ?::jsonb) WHERE id = ?",
        [JSON.stringify(changes), pdf.context.run.id]);
    const cut = await apply({ operation: 'split', sourceMessageId: changes[0], pages: '1' });
    assert.notEqual(cut.jobId, first.jobId);
    assert.equal((await apply({ operation: 'split', sourceMessageId: changes[0], pages: '1,1' })).jobId, cut.jobId);
    const otherAttachment = await apply({ operation: 'split', sourceMessageId: changes[1], pages: '1' });
    assert.notEqual(otherAttachment.jobId, cut.jobId);
    const rotated = await apply({ operation: 'rotate', sourceMessageId: changes[0], rotateDegrees: 90, pages: '1' });
    const otherAngle = await apply({ operation: 'rotate', sourceMessageId: changes[0], rotateDegrees: 180, pages: '1' });
    assert.notEqual(rotated.jobId, otherAngle.jobId);
    for (const item of [cut, otherAttachment, rotated, otherAngle]) assert.equal((await waitJob(pdf, item.jobId)).status, 'succeeded');

    await assert.rejects(() => executeBuiltInTool('chat_document.pdf', { operation: 'merge' }, { id: Number(pdf.user.id) + 999999 }, pdf.context),
        { code: 'CHAT_DOCUMENT_INPUT_INVALID' });

    const file = path.join(await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'pivot-doc-ref-test-')), 'source.pdf');
    try {
        await fs.writeFile(file, one);
        const spoofableRef = 'chat-doc:' + crypto.createHash('sha256').update(pdf.context.run.id).digest('hex');
        const standalone = await require('../server/services/document-processing').createPdfToolJobFromUploads({ user: pdf.user,
            files: [{ path: file, originalname: '工作台文件.pdf', mimetype: 'application/pdf' }], operation: 'extract_text', sourceRef: spoofableRef, queueOnly: true });
        const entries = (await getChatTaskFeed(pdf.context.run.id, pdf.user)).applicationJobs;
        assert.deepEqual(entries.map(item => item.operation), ['rotate', 'rotate', 'split', 'split', 'merge']);
        assert.ok(entries.every(item => item.id !== String(standalone.job.id)));
        assert.ok(await require('../server/services/document-processing').getJobDetail({ userId: pdf.user.id, jobId: standalone.job.id, sourceModule: 'pdf_tools' }));
    } finally { await fs.rm(path.dirname(file), { recursive: true, force: true }); }
});

test('多页扫描识别覆盖、低置信度复核与可搜索 PDF 中文文本回读', { timeout: 90000 }, async t => {
    const recognizedText = ['项目验收通知', '附件归档说明'];
    let requests = 0;
    let busyResponses = 0;
    let lowConfidence = true;
    let failSecond = false;
    const server = http.createServer(async (req, res) => {
        assert.equal(req.url, '/ocr');
        for await (const _chunk of req) { /* 等待传输当前页图像。 */ }
        res.setHeader('Content-Type', 'application/json');
        if (!busyResponses && requests === 1) {
            busyResponses += 1;
            res.writeHead(429, { 'Retry-After': '0' });
            return res.end(JSON.stringify({ error: 'OCR 工作线程忙' }));
        }
        const page = ++requests % 2 ? 1 : 2;
        if (failSecond && page === 2) {
            res.statusCode = 503;
            return res.end(JSON.stringify({ error: '模拟第二页暂不可用' }));
        }
        res.end(JSON.stringify({ blocks: [{ text: recognizedText[page - 1], bbox: [[25, 25], [1000, 25], [1000, 115], [25, 115]], confidence: page === 2 && lowConfidence ? 0.35 : 0.98 }] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const previous = process.env.OCR_SERVICE_URL;
    process.env.OCR_SERVICE_URL = `http://127.0.0.1:${server.address().port}`;
    t.after(async () => {
        if (previous === undefined) delete process.env.OCR_SERVICE_URL;
        else process.env.OCR_SERVICE_URL = previous;
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    });
    const imageOnly = await PDFDocument.create();
    for (let i = 0; i < 2; i += 1) imageOnly.addPage([140, 140]).drawRectangle({ x: 22, y: 45, width: 90, height: 25 });
    const bytes = Buffer.from(await imageOnly.save());
    const ocr = await fixture('ocr', [bytes]);
    const scan = await executeBuiltInTool('chat_document.ocr', {}, ocr.user, ocr.context);
    const review = await waitJob(ocr, scan.jobId);
    assert.equal(review.status, 'needs_review', review.error);
    assert.deepEqual([review.sourcePages, review.processedPages, review.failedPages], [2, 2, 0]);
    assert.equal(requests, 2);
    assert.equal(busyResponses, 1);

    lowConfidence = false;
    const pdf = await fixture('pdf-tools', [bytes]);
    const submit = task => executeBuiltInTool('chat_document.pdf', { operation: 'searchable_pdf' }, task.user, task.context);
    const outputJob = await waitJob(pdf, (await submit(pdf)).jobId);
    assert.equal(outputJob.status, 'succeeded', outputJob.error);
    const output = await require('../server/services/document-processing/downloads').getOutputDownload({ userId: pdf.user.id, outputId: outputJob.files[0].id, sourceModule: 'pdf_tools' });
    const pages = await require('../server/document-text').extractPdfTextByPage(output.filePath);
    assert.deepEqual(pages.map(page => page.text.replace(/\s+/gu, '')), recognizedText);

    failSecond = true;
    const faulty = await fixture('pdf-tools', [bytes]);
    const failed = await waitJob(faulty, (await submit(faulty)).jobId);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.failedPages, 1);
    assert.match(failed.error, /第 2 页/u);
    assert.deepEqual(failed.files, []);
    assert.equal(requests, 6);
});
