const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { db, runExpressHandlers, stopKnowledgeIngestionWorker } = require('./security-helpers');
const { ragRouter } = require('../server/rag');
const { getKnowledgeDocumentAuditList } = require('../server/services/rag-documents');
const {
    buildKnowledgeStatusCondition,
    normalizeKnowledgeStatusFilter
} = require('../server/services/knowledge-access');

function findHandlers(method, routePath) {
    const layer = ragRouter.stack.find(entry => entry.route && entry.route.path === routePath && entry.route.methods[method]);
    assert.ok(layer, `missing ${method.toUpperCase()} ${routePath} route`);
    return layer.route.stack.filter(item => item.name !== 'authMiddleware').map(item => item.handle);
}

async function invokeRoute(method, routePath, { user, query = {}, body = {}, params = {} }) {
    const handlers = findHandlers(method, routePath);
    let statusCode = 200;
    let payload = null;
    const req = { user, query, body, params };
    const res = {
        status(code) {
            statusCode = code;
            return this;
        },
        json(data) {
            payload = data;
            return this;
        }
    };
    await runExpressHandlers(handlers, req, res);
    return { statusCode, body: payload };
}

function invokeGet(routePath, options) {
    return invokeRoute('get', routePath, options);
}

function invokePost(routePath, options) {
    return invokeRoute('post', routePath, options);
}

function invokeDelete(routePath, options) {
    return invokeRoute('delete', routePath, options);
}

test('知识库锁等待和连接超时给出可重试提示，其他错误沿用全局处理', () => {
    const handler = ragRouter.stack.find(layer => !layer.route && layer.handle.length === 4).handle;
    const busy = Object.assign(new Error('模拟数据库错误详情'), { code: '55P03' });
    const normal = new Error('其他错误');
    for (const error of [busy, new Error('timeout exceeded when trying to connect'), new Error('Connection terminated due to connection timeout')]) {
        const mapped = handler(error, {}, {}, value => value);
        assert.equal(mapped.status, 503);
        assert.match(mapped.message, /确认任务状态/);
        assert.doesNotMatch(mapped.message, /数据库错误详情|timeout/);
    }
    assert.equal(handler(normal, {}, {}, value => value), normal);
});

test('知识库状态筛选条件规范化与 SQL 片段边界正确', () => {
    assert.equal(normalizeKnowledgeStatusFilter(' READY '), 'ready');
    assert.equal(normalizeKnowledgeStatusFilter('partial'), 'partial');
    assert.equal(normalizeKnowledgeStatusFilter('lexical_ready'), 'lexical_ready');
    assert.equal(normalizeKnowledgeStatusFilter('processing'), 'processing');
    assert.equal(normalizeKnowledgeStatusFilter('error'), 'error');
    assert.equal(normalizeKnowledgeStatusFilter('unknown'), '');
    assert.equal(buildKnowledgeStatusCondition('unknown', 'd'), '');
    assert.match(buildKnowledgeStatusCondition('partial', 'd'), /extraction_coverage_json/);
    assert.match(buildKnowledgeStatusCondition('ready', 'd'), /NOT/);
});

test('知识库文档列表与统计摘要支持按状态和上传用户筛选，且上传用户筛选仅超级管理员可用', async () => {
    const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const userAInfo = db.prepare(`
        INSERT INTO users (username, password_hash, nickname, unit, role, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now', '+8 hours'))
    `).run(`rag_filter_a_${suffix}`, 'hash', '上传者甲', '研发部', 'user', 'active');
    const userBInfo = db.prepare(`
        INSERT INTO users (username, password_hash, nickname, unit, role, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now', '+8 hours'))
    `).run(`rag_filter_b_${suffix}`, 'hash', '上传者乙', '研发部', 'user', 'active');
    const userAId = Number(userAInfo.lastInsertRowid);
    const userBId = Number(userBInfo.lastInsertRowid);

    const insertDoc = (userId, name, status, { errorMessage = '', coverageJson = {} } = {}) => {
        const res = db.prepare(`
            INSERT INTO knowledge_docs (user_id, name, status, chunk_count, error_message, extraction_coverage_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?::jsonb, datetime('now', '+8 hours'), datetime('now', '+8 hours'))
        `).run(userId, name, status, status === 'ready' || status === 'lexical_ready' ? 3 : 0, errorMessage, JSON.stringify(coverageJson || {}));
        return Number(res.lastInsertRowid);
    };

    const docIds = [];
    try {
        const docReadyA = insertDoc(userAId, `ready-a-${suffix}.txt`, 'ready');
        const docPartialCoverageA = insertDoc(userAId, `partial-cov-a-${suffix}.pdf`, 'ready', {
            coverageJson: { complete: false, processedPages: 2, totalPages: 5 }
        });
        const docPartialMsgA = insertDoc(userAId, `partial-msg-a-${suffix}.pdf`, 'ready', {
            errorMessage: '正文未完整索引：仅处理前 3 页'
        });
        const docLexicalA = insertDoc(userAId, `lexical-a-${suffix}.txt`, 'lexical_ready');
        const docProcessingA = insertDoc(userAId, `processing-a-${suffix}.txt`, 'processing');
        const docErrorA = insertDoc(userAId, `error-a-${suffix}.txt`, 'error', { errorMessage: '解析失败' });
        const docReadyB = insertDoc(userBId, `ready-b-${suffix}.txt`, 'ready');
        const docErrorB = insertDoc(userBId, `error-b-${suffix}.txt`, 'error', { errorMessage: '网络超时' });
        docIds.push(docReadyA, docPartialCoverageA, docPartialMsgA, docLexicalA, docProcessingA, docErrorA, docReadyB, docErrorB);

        const userA = { id: userAId, username: `rag_filter_a_${suffix}`, role: 'user', unit: '研发部' };
        const normalAdmin = { id: userBId, username: `ops_admin_${suffix}`, role: 'admin', unit: '研发部' };
        const superAdmin = { id: 1, username: 'admin', role: 'admin', unit: '管理部' };

        // 1. 普通用户按状态筛选，严格区分 ready 与 partial
        const readyRes = await invokeGet('/docs', { user: userA, query: { status: 'ready', limit: '50' } });
        assert.equal(readyRes.statusCode, 200);
        assert.deepEqual(readyRes.body.data.map(d => Number(d.id)), [docReadyA]);

        const partialRes = await invokeGet('/docs', { user: userA, query: { status: 'partial', limit: '50' } });
        assert.equal(partialRes.statusCode, 200);
        assert.deepEqual(partialRes.body.data.map(d => Number(d.id)).sort((a, b) => a - b), [docPartialCoverageA, docPartialMsgA].sort((a, b) => a - b));

        const lexicalRes = await invokeGet('/docs', { user: userA, query: { status: 'lexical_ready', limit: '50' } });
        assert.deepEqual(lexicalRes.body.data.map(d => Number(d.id)), [docLexicalA]);

        const processingRes = await invokeGet('/docs', { user: userA, query: { status: 'processing', limit: '50' } });
        assert.deepEqual(processingRes.body.data.map(d => Number(d.id)), [docProcessingA]);

        const errorRes = await invokeGet('/docs', { user: userA, query: { status: 'error', limit: '50' } });
        assert.deepEqual(errorRes.body.data.map(d => Number(d.id)), [docErrorA]);

        // 2. 普通用户不能借 uploaderId 参数越权读取他人文档，也不能访问 /uploaders
        const forbiddenUploadersUser = await invokeGet('/uploaders', { user: userA });
        assert.equal(forbiddenUploadersUser.statusCode, 403);
        const forbiddenUploadersAdmin = await invokeGet('/uploaders', { user: normalAdmin });
        assert.equal(forbiddenUploadersAdmin.statusCode, 403);

        const spoofedUploaderRes = await invokeGet('/docs', {
            user: userA,
            query: { uploaderId: String(userBId), limit: '50' }
        });
        assert.equal(spoofedUploaderRes.statusCode, 200);
        assert.equal(spoofedUploaderRes.body.total, 6);
        assert.ok(spoofedUploaderRes.body.data.every(d => Number(d.user_id) === userAId));

        // 3. 超级管理员可读取上传用户列表，并可组合按 uploaderId + status 筛选文档和摘要
        const uploadersRes = await invokeGet('/uploaders', { user: superAdmin });
        assert.equal(uploadersRes.statusCode, 200);
        const uploaderA = uploadersRes.body.data.find(item => Number(item.id) === userAId);
        const uploaderB = uploadersRes.body.data.find(item => Number(item.id) === userBId);
        assert.ok(uploaderA);
        assert.equal(uploaderA.displayName, '上传者甲');
        assert.equal(uploaderA.docCount, 6);
        assert.ok(uploaderB);
        assert.equal(uploaderB.displayName, '上传者乙');
        assert.equal(uploaderB.docCount, 2);

        const adminByUploaderB = await invokeGet('/docs', {
            user: superAdmin,
            query: { uploaderId: String(userBId), limit: '50' }
        });
        assert.equal(adminByUploaderB.statusCode, 200);
        assert.equal(adminByUploaderB.body.total, 2);
        assert.deepEqual(adminByUploaderB.body.data.map(d => Number(d.id)).sort((a, b) => a - b), [docReadyB, docErrorB].sort((a, b) => a - b));

        const adminByUploaderAndStatus = await invokeGet('/docs', {
            user: superAdmin,
            query: { uploaderId: String(userBId), status: 'error', limit: '50' }
        });
        assert.equal(adminByUploaderAndStatus.statusCode, 200);
        assert.deepEqual(adminByUploaderAndStatus.body.data.map(d => Number(d.id)), [docErrorB]);

        const summaryB = await invokeGet('/summary', {
            user: superAdmin,
            query: { uploaderId: String(userBId) }
        });
        assert.equal(summaryB.statusCode, 200);
        assert.equal(summaryB.body.total, 2);
        assert.equal(summaryB.body.ready, 1);
        assert.equal(summaryB.body.error, 1);

        const lightSummary = await invokeGet('/summary', {
            user: superAdmin, query: { uploaderId: String(userBId), view: 'documents' }
        });
        const { feedback, ...documentSummary } = summaryB.body;
        assert.ok(feedback);
        assert.deepEqual(lightSummary.body, documentSummary);
        const active = await invokeGet('/summary', {
            user: superAdmin, query: { uploaderId: String(userBId), view: 'documents', queue: 'active' }
        });
        assert.equal(active.body.queue.pending, documentSummary.queue.pending);
        assert.equal(active.body.queue.running, documentSummary.queue.running);
        assert.equal(Object.hasOwn(active.body.queue, 'completed'), false);
        const report = await invokeGet('/quality-report', { user: userA, query: { view: 'documents' } });
        assert.equal(report.statusCode, 200);
        assert.equal(report.body.overview.total, 6);
        assert.equal(report.body.graph, null);
        assert.equal(report.body.signals.graphEntities, null);
        assert.equal(report.body.signals.graphRelations, null);
        assert.ok(!report.body.recommendations.some(text => text.includes('图谱')));
        for (const path of ['/summary', '/quality-report']) {
            const invalid = await invokeGet(path, { user: userA, query: { view: ['documents', 'full'] } });
            assert.equal(invalid.statusCode, 400);
            assert.equal((await invokeGet(path, { user: userA, query: { queue: 'invalid' } })).statusCode, 400);
        }

        const summaryPartialA = await invokeGet('/summary', {
            user: superAdmin,
            query: { uploaderId: String(userAId), status: 'partial' }
        });
        assert.equal(summaryPartialA.statusCode, 200);
        assert.equal(summaryPartialA.body.total, 2);
        assert.equal(summaryPartialA.body.partial, 2);
        assert.equal(summaryPartialA.body.ready, 0);
    } finally {
        for (const docId of docIds) {
            db.prepare('DELETE FROM knowledge_docs WHERE id = ?').run(docId);
        }
        db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(userAId, userBId);
    }
});

test('扫描页进度只显示当前任务且不暴露内部参数，续处理校验权限和文档总上限', async () => {
    const name = 'ocr_route_' + Date.now();
    const id = Number(db.prepare("INSERT INTO users (username, password_hash, nickname, role, status, created_at) VALUES (?, 'hash', ?, 'user', 'active', NOW())").run(name, name).lastInsertRowid);
    const user = { id, username: name, role: 'user' };
    const coverage = { complete: false, omittedPages: [5001], ocrLimitPages: 1, ocrMaxPages: 5000 };
    const docId = Number(db.prepare(`INSERT INTO knowledge_docs (user_id, name, source_path, status, extraction_coverage_json, created_at, updated_at)
        VALUES (?, '扫描.pdf', '扫描.pdf', 'ready', ?::jsonb, NOW(), NOW())`).run(id, JSON.stringify(coverage)).lastInsertRowid);
    try {
        const params = { id: String(docId) };
        assert.equal((await invokePost('/docs/:id/resume-ocr', { user: { id: id + 1, role: 'user' }, params })).statusCode, 404);
        const limit = await invokePost('/docs/:id/resume-ocr', { user, params });
        assert.equal(limit.statusCode, 409);
        assert.match(limit.body.error, /扫描页上限/);
        const state = { processed: 25, total: 100, retry: 1 };
        db.prepare(`INSERT INTO knowledge_ingestion_jobs (doc_id, user_id, job_type, status, attempts, idempotency_key, payload_json)
            VALUES (?, ?, 'index', 'running', 2, ?, ?)`).run(docId, id, name,
            JSON.stringify({ requestedBy: id, ocrProgress: { ...state, attempt: 2, extra: '内部记录' } }));
        const list = await invokeGet('/docs', { user });
        assert.deepEqual(list.body.data[0].ocr_progress, state);
        assert.equal(list.body.data[0].index_job_status, 'running');
        assert.doesNotMatch(JSON.stringify(list.body), /内部记录|requestedBy/);
        assert.deepEqual((await invokeGet('/docs/:id', { user, params })).body.doc.ocr_progress, state);
        db.prepare('UPDATE knowledge_ingestion_jobs SET attempts = 3 WHERE doc_id = ?').run(docId);
        assert.equal((await invokeGet('/docs/:id', { user, params })).body.doc.ocr_progress, undefined);
    } finally {
        db.prepare('DELETE FROM knowledge_docs WHERE id = ?').run(docId);
        db.prepare('DELETE FROM users WHERE id = ?').run(id);
    }
});

test('知识库前端工具栏包含状态筛选、上传用户筛选与批量重建失败入口', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'client', 'chat', 'partials', 'workspaces', 'knowledge.html'), 'utf8');
    assert.match(html, /id="rag-status-filter"/);
    assert.match(html, /value="ready">就绪</);
    assert.match(html, /value="partial">部分就绪</);
    assert.match(html, /value="lexical_ready">关键词就绪</);
    assert.match(html, /value="processing">处理中</);
    assert.match(html, /value="error">失败</);
    assert.match(html, /id="rag-uploader-filter"[^>]*admin-root-only hidden/);
    assert.match(html, /id="rag-retry-failed-btn"[^>]*>批量重建失败</);
    assert.match(html, /id="rag-retry-partial-btn"[^>]*>批量重建部分就绪</);
});

test('批量重建失败与部分就绪联动筛选范围，超级管理员可跨用户调度且普通用户隔离', async () => {
    const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const userAInfo = db.prepare(`
        INSERT INTO users (username, password_hash, nickname, unit, role, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now', '+8 hours'))
    `).run(`rag_retry_a_${suffix}`, 'hash', '重试甲', '研发部', 'user', 'active');
    const userBInfo = db.prepare(`
        INSERT INTO users (username, password_hash, nickname, unit, role, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now', '+8 hours'))
    `).run(`rag_retry_b_${suffix}`, 'hash', '重试乙', '研发部', 'user', 'active');
    const userAId = Number(userAInfo.lastInsertRowid);
    const userBId = Number(userBInfo.lastInsertRowid);

    const colAInfo = db.prepare(`
        INSERT INTO knowledge_collections (user_id, name, created_at, updated_at)
        VALUES (?, ?, datetime('now', '+8 hours'), datetime('now', '+8 hours'))
    `).run(userAId, `专题甲_${suffix}`);
    const colAId = Number(colAInfo.lastInsertRowid);

    const insertDoc = (userId, name, status, { collectionId = null, sourcePath = 'uploads/fake.txt', errorMessage = '', coverageJson = {} } = {}) => {
        const res = db.prepare(`
            INSERT INTO knowledge_docs (user_id, collection_id, name, status, source_path, chunk_count, error_message, extraction_coverage_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?::jsonb, datetime('now', '+8 hours'), datetime('now', '+8 hours'))
        `).run(userId, collectionId, name, status, sourcePath, status === 'ready' ? 2 : 0, errorMessage, JSON.stringify(coverageJson));
        return Number(res.lastInsertRowid);
    };

    const docIds = [];
    try {
        const errInColA = insertDoc(userAId, `err-col-a-${suffix}.txt`, 'error', { collectionId: colAId, errorMessage: '模型超时' });
        const errNoColA = insertDoc(userAId, `err-other-a-${suffix}.txt`, 'error', { errorMessage: '解析异常' });
        const errMissingFileA = insertDoc(userAId, `err-missing-a-${suffix}.txt`, 'error', { errorMessage: '原始文件不存在，请重新上传' });
        const partialA = insertDoc(userAId, `partial-a-${suffix}.pdf`, 'ready', { coverageJson: { complete: false, processedPages: 1, totalPages: 4 } });
        const errB1 = insertDoc(userBId, `err-b1-${suffix}.txt`, 'error', { errorMessage: '嵌入服务报错' });
        const errB2 = insertDoc(userBId, `err-b2-${suffix}.txt`, 'error', { errorMessage: '嵌入服务超时' });
        docIds.push(errInColA, errNoColA, errMissingFileA, partialA, errB1, errB2);

        const userA = { id: userAId, username: `rag_retry_a_${suffix}`, role: 'user', unit: '研发部' };
        const superAdmin = { id: 1, username: 'admin', role: 'admin', unit: '管理部' };

        // 1. 普通用户按专题库筛选批量重建失败，并尝试伪造 uploaderId=userBId（必须被忽略）
        const userARes = await invokePost('/docs/retry-failed', {
            user: userA,
            body: { collectionId: colAId, uploaderId: userBId, limit: 10 }
        });
        assert.equal(userARes.statusCode, 200);
        assert.equal(userARes.body.totalEligible, 1);
        assert.equal(userARes.body.scheduled, 1);
        assert.equal(userARes.body.remaining, 0);
        const runId = userARes.body.run.id;
        const control = (user, action) => invokePost('/docs/reindex-runs/:id/:action', { user, params: { id: String(runId), action } });
        assert.equal((await control(userA, 'pause')).body.run.status, 'paused');
        const progress = await invokeGet('/docs/reindex-runs', { user: userA });
        assert.equal(progress.body.runs.find(run => run.id === runId).status, 'paused');
        await assert.rejects(control({ id: userBId, role: 'user' }, 'resume'), { status: 403 });
        await assert.rejects(control(userA, 'remove'), { status: 400 });
        assert.equal((await control(userA, 'resume')).body.run.status, 'indexing');
        assert.equal((await control(userA, 'cancel')).body.run.status, 'cancelled');
        await assert.rejects(control(userA, 'resume'), { status: 409 });
        const single = await invokePost('/docs/:id/reindex', { user: userA, params: { id: errInColA } });
        assert.equal(single.body.run.kind, 'single');
        assert.equal(single.body.run.docId, errInColA);

        const jobColA = db.prepare('SELECT user_id, doc_id FROM knowledge_ingestion_jobs WHERE doc_id = ?').get(errInColA);
        assert.ok(jobColA);
        assert.equal(Number(jobColA.user_id), userAId);
        const jobBCheck = db.prepare('SELECT id FROM knowledge_ingestion_jobs WHERE doc_id IN (?, ?)').get(errB1, errB2);
        assert.equal(jobBCheck, undefined);

        // 2. 超级管理员按 uploaderId=userBId 且 limit=1 调度，应正确返回 totalEligible=2、scheduled=1、remaining=1，且任务归属原上传者 userBId
        const adminRetryB = await invokePost('/docs/retry-failed', {
            user: superAdmin,
            body: { uploaderId: userBId, limit: 1 }
        });
        assert.equal(adminRetryB.statusCode, 200);
        assert.equal(adminRetryB.body.totalEligible, 2);
        assert.equal(adminRetryB.body.total, 1);
        assert.equal(adminRetryB.body.scheduled, 1);
        assert.equal(adminRetryB.body.remaining, 1);
        assert.equal(adminRetryB.body.affectedUsers, 1);
        const jobsB = db.prepare('SELECT user_id, doc_id FROM knowledge_ingestion_jobs WHERE doc_id IN (?, ?)').all(errB1, errB2);
        assert.equal(jobsB.length, 1);
        assert.equal(Number(jobsB[0].user_id), userBId);

        // 3. 超级管理员按 mode=partial 批量重建部分就绪文档
        const adminPartial = await invokePost('/docs/retry-failed', {
            user: superAdmin,
            body: { uploaderId: userAId, mode: 'partial', limit: 10 }
        });
        assert.equal(adminPartial.statusCode, 200);
        assert.equal(adminPartial.body.mode, 'partial');
        assert.equal(adminPartial.body.totalEligible, 1);
        assert.equal(adminPartial.body.scheduled, 1);
        assert.equal(adminPartial.body.run.kind, 'partial');
        const jobPartial = db.prepare('SELECT user_id FROM knowledge_ingestion_jobs WHERE doc_id = ?').get(partialA);
        assert.ok(jobPartial);
        assert.equal(Number(jobPartial.user_id), userAId);

        // 4. 勾选批量重建：普通用户无法重建他人文档，超级管理员可重建他人文档并归属原作者
        const userABatchB = await invokePost('/docs/batch-reindex', {
            user: userA,
            body: { docIds: [errB1, errB2] }
        });
        assert.equal(userABatchB.statusCode, 200);
        assert.equal(userABatchB.body.scheduled, 0);
        assert.equal(userABatchB.body.skipped, 2);

        const unqueuedB = [errB1, errB2].find(id => id !== Number(jobsB[0].doc_id));
        const adminBatchB = await invokePost('/docs/batch-reindex', {
            user: superAdmin,
            body: { docIds: [unqueuedB] }
        });
        assert.equal(adminBatchB.statusCode, 200);
        assert.equal(adminBatchB.body.scheduled, 1);
        assert.equal(adminBatchB.body.run.kind, 'selected');
        const jobBatchB = db.prepare('SELECT user_id FROM knowledge_ingestion_jobs WHERE doc_id = ?').get(unqueuedB);
        assert.ok(jobBatchB);
        assert.equal(Number(jobBatchB.user_id), userBId);
    } finally {
        await stopKnowledgeIngestionWorker();
        db.prepare('DELETE FROM knowledge_ingestion_jobs WHERE user_id IN (?, ?)').run(userAId, userBId);
        for (const docId of docIds) {
            db.prepare('DELETE FROM knowledge_docs WHERE id = ?').run(docId);
        }
        db.prepare('DELETE FROM knowledge_collections WHERE id = ?').run(colAId);
        db.prepare('DELETE FROM audit_logs WHERE user_id IN (?, ?)').run(userAId, userBId);
        db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(userAId, userBId);
    }
});

test('超级管理员可单条及批量删除其他用户知识库文档，普通用户与普通管理员不可越权删除', async () => {
    const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const userAInfo = db.prepare(`
        INSERT INTO users (username, password_hash, nickname, unit, role, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now', '+8 hours'))
    `).run(`rag_del_a_${suffix}`, 'hash', '文档作者甲', '研发部', 'user', 'active');
    const userBInfo = db.prepare(`
        INSERT INTO users (username, password_hash, nickname, unit, role, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now', '+8 hours'))
    `).run(`rag_del_b_${suffix}`, 'hash', '普通管理员乙', '研发部', 'admin', 'active');
    const userAId = Number(userAInfo.lastInsertRowid);
    const userBId = Number(userBInfo.lastInsertRowid);
    const adminRow = db.prepare("SELECT id, username, role, unit FROM users WHERE username = 'admin' LIMIT 1").get();
    assert.ok(adminRow, 'missing built-in super admin user');
    const superAdmin = { id: Number(adminRow.id), username: adminRow.username, role: adminRow.role, unit: adminRow.unit || '管理部' };
    const userA = { id: userAId, username: `rag_del_a_${suffix}`, role: 'user', unit: '研发部' };
    const normalAdmin = { id: userBId, username: `rag_del_b_${suffix}`, role: 'admin', unit: '研发部' };

    const insertDoc = (userId, name) => {
        const res = db.prepare(`
            INSERT INTO knowledge_docs (user_id, name, status, is_enabled, chunk_count, indexed_chunks, progress, source_path, created_at, updated_at)
            VALUES (?, ?, 'ready', 1, 2, 2, 100, ?, datetime('now', '+8 hours'), datetime('now', '+8 hours'))
        `).run(userId, name, `uploads/knowledge_docs/${userId}/${name}`);
        return Number(res.lastInsertRowid);
    };

    const docIds = [];
    const productDocIds = [];
    try {
        const docA1 = insertDoc(userAId, `owner-a1-${suffix}.txt`);
        const docA2 = insertDoc(userAId, `owner-a2-${suffix}.txt`);
        const docB1 = insertDoc(userBId, `owner-b1-${suffix}.txt`);
        docIds.push(docA1, docA2, docB1);

        // 为 docA1 关联知识库产品文档与排队中的入库任务，验证跨用户删除时归属人字段不被写错。
        const prodA1 = db.prepare(`
            INSERT INTO knowledge_documents (
                legacy_doc_id, owner_user_id, title, canonical_uri, mime_type,
                visibility_status, lifecycle_status, content_owner_user_id, verified_status, created_at, updated_at
            ) VALUES (?, ?, ?, '', 'text/plain', 'personal', 'published', ?, 'unverified', datetime('now', '+8 hours'), datetime('now', '+8 hours'))
        `).run(docA1, userAId, `owner-a1-${suffix}.txt`, userAId);
        const prodA1Id = Number(prodA1.lastInsertRowid);
        productDocIds.push(prodA1Id);
        db.prepare('UPDATE knowledge_docs SET product_document_id = ? WHERE id = ?').run(prodA1Id, docA1);
        db.prepare(`
            INSERT INTO knowledge_ingestion_jobs (
                doc_id, user_id, job_type, status, stage, priority, attempts, max_attempts, idempotency_key, payload_json, created_at, updated_at
            ) VALUES (?, ?, 'index', 'queued', 'queued', 0, 0, 3, ?, '{}', datetime('now', '+8 hours'), datetime('now', '+8 hours'))
        `).run(docA1, userAId, `test-delete-a1-${suffix}`);
        db.prepare(`
            INSERT INTO knowledge_ingestion_jobs (
                doc_id, user_id, job_type, status, stage, priority, attempts, max_attempts, idempotency_key, payload_json, created_at, updated_at
            ) VALUES (?, ?, 'index', 'queued', 'queued', 0, 0, 3, ?, '{}', datetime('now', '+8 hours'), datetime('now', '+8 hours'))
        `).run(docB1, userBId, `test-delete-b1-${suffix}`);

        // 1. 列表权限标记：super_admin 查看他人文档仅放开 can_delete，保持 can_edit=false / read_only=true
        const adminList = await invokeGet('/docs', { user: superAdmin, query: { uploaderId: String(userAId), limit: '50' } });
        assert.equal(adminList.statusCode, 200);
        const listedA1 = adminList.body.data.find(item => Number(item.id) === docA1);
        assert.ok(listedA1);
        assert.equal(listedA1.can_edit, false);
        assert.equal(listedA1.read_only, true);
        assert.equal(listedA1.can_delete, true);

        const ownerList = await invokeGet('/docs', { user: userA, query: { limit: '50' } });
        const ownerListedA1 = ownerList.body.data.find(item => Number(item.id) === docA1);
        assert.equal(ownerListedA1.can_edit, true);
        assert.equal(ownerListedA1.can_delete, true);
        assert.equal(ownerListedA1.read_only, false);

        // 2. 普通用户与普通管理员（非 super_admin）不能单条或批量删除他人文档
        const userDelOther = await invokeDelete('/docs/:id', { user: userA, params: { id: String(docB1) } });
        assert.equal(userDelOther.statusCode, 404);
        const normalAdminDelOther = await invokeDelete('/docs/:id', { user: normalAdmin, params: { id: String(docA1) } });
        assert.equal(normalAdminDelOther.statusCode, 404);
        const normalAdminBatchOther = await invokePost('/docs/batch-delete', { user: normalAdmin, body: { docIds: [docA1, docA2] } });
        assert.equal(normalAdminBatchOther.statusCode, 200);
        assert.equal(normalAdminBatchOther.body.deleted, 0);
        assert.equal(normalAdminBatchOther.body.skipped, 2);

        // 3. super_admin 单条删除他人文档：记录操作人为 superAdmin，但队列/关联表/生命周期事件按归属人清理
        const superAdminDelA1 = await invokeDelete('/docs/:id', { user: superAdmin, params: { id: String(docA1) } });
        assert.equal(superAdminDelA1.statusCode, 200);
        assert.equal(superAdminDelA1.body.success, true);

        const deletedA1 = db.prepare('SELECT deleted_at, deleted_by_user, is_enabled FROM knowledge_docs WHERE id = ?').get(docA1);
        assert.ok(deletedA1.deleted_at);
        assert.equal(Number(deletedA1.deleted_by_user), superAdmin.id);
        assert.equal(Number(deletedA1.is_enabled), 0);

        const jobA1 = db.prepare('SELECT status FROM knowledge_ingestion_jobs WHERE doc_id = ?').get(docA1);
        assert.equal(jobA1.status, 'cancelled');

        const deletedProdA1 = db.prepare('SELECT deleted_at, lifecycle_status FROM knowledge_documents WHERE id = ?').get(prodA1Id);
        assert.ok(deletedProdA1.deleted_at);
        assert.equal(deletedProdA1.lifecycle_status, 'archived');

        const outboxA1 = db.prepare("SELECT user_id, event_type FROM knowledge_source_lifecycle_outbox WHERE legacy_doc_id = ? AND event_type = 'source_deleted'").get(docA1);
        assert.ok(outboxA1);
        assert.equal(Number(outboxA1.user_id), userAId);

        const audit = await getKnowledgeDocumentAuditList({ limit: 50 });
        const auditRow = audit.data.find(item => Number(item.id) === docA1);
        assert.ok(auditRow);
        assert.equal(auditRow.username, userA.username);
        assert.equal(auditRow.deleted_by_username, superAdmin.username);

        // 4. super_admin 批量删除多用户文档（含已删文档 docA1 应被跳过）
        const superAdminBatch = await invokePost('/docs/batch-delete', {
            user: superAdmin,
            body: { docIds: [docA1, docA2, docB1] }
        });
        assert.equal(superAdminBatch.statusCode, 200);
        assert.equal(superAdminBatch.body.requested, 3);
        assert.equal(superAdminBatch.body.deleted, 2);
        assert.equal(superAdminBatch.body.skipped, 1);

        for (const id of [docA2, docB1]) {
            const row = db.prepare('SELECT deleted_at, deleted_by_user, is_enabled FROM knowledge_docs WHERE id = ?').get(id);
            assert.ok(row.deleted_at);
            assert.equal(Number(row.deleted_by_user), superAdmin.id);
            assert.equal(Number(row.is_enabled), 0);
        }
        const jobB1 = db.prepare('SELECT status FROM knowledge_ingestion_jobs WHERE doc_id = ?').get(docB1);
        assert.equal(jobB1.status, 'cancelled');
    } finally {
        await stopKnowledgeIngestionWorker();
        db.prepare('DELETE FROM knowledge_source_lifecycle_outbox WHERE user_id IN (?, ?)').run(userAId, userBId);
        db.prepare('DELETE FROM knowledge_ingestion_jobs WHERE user_id IN (?, ?)').run(userAId, userBId);
        for (const prodId of productDocIds) {
            db.prepare('DELETE FROM knowledge_documents WHERE id = ?').run(prodId);
        }
        for (const docId of docIds) {
            db.prepare('DELETE FROM knowledge_docs WHERE id = ?').run(docId);
        }
        db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(userAId, userBId);
    }
});

test('筛选范围全选接口遵守权限隔离与截断提示，批量删除超上限返回 400', async () => {
    const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const userAInfo = db.prepare(`
        INSERT INTO users (username, password_hash, nickname, unit, role, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now', '+8 hours'))
    `).run(`rag_sel_a_${suffix}`, 'hash', '筛选用户甲', '研发部', 'user', 'active');
    const userBInfo = db.prepare(`
        INSERT INTO users (username, password_hash, nickname, unit, role, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now', '+8 hours'))
    `).run(`rag_sel_b_${suffix}`, 'hash', '筛选用户乙', '研发部', 'admin', 'active');
    const userAId = Number(userAInfo.lastInsertRowid);
    const userBId = Number(userBInfo.lastInsertRowid);
    const adminRow = db.prepare("SELECT id, username, role, unit FROM users WHERE username = 'admin' LIMIT 1").get();
    const superAdmin = { id: Number(adminRow.id), username: adminRow.username, role: adminRow.role, unit: adminRow.unit || '管理部' };
    const userA = { id: userAId, username: `rag_sel_a_${suffix}`, role: 'user', unit: '研发部' };
    const normalAdmin = { id: userBId, username: `rag_sel_b_${suffix}`, role: 'admin', unit: '研发部' };

    const insertDoc = (userId, name, status = 'ready') => {
        const res = db.prepare(`
            INSERT INTO knowledge_docs (user_id, name, status, is_enabled, chunk_count, indexed_chunks, progress, created_at, updated_at)
            VALUES (?, ?, ?, 1, 1, 1, 100, datetime('now', '+8 hours'), datetime('now', '+8 hours'))
        `).run(userId, name, status);
        return Number(res.lastInsertRowid);
    };

    const docIds = [];
    try {
        const a1 = insertDoc(userAId, `sel-a1-${suffix}.txt`, 'ready');
        const a2 = insertDoc(userAId, `sel-a2-${suffix}.txt`, 'error');
        const a3 = insertDoc(userAId, `sel-a3-${suffix}.txt`, 'ready');
        const b1 = insertDoc(userBId, `sel-b1-${suffix}.txt`, 'ready');
        docIds.push(a1, a2, a3, b1);

        // 1. 普通用户与普通管理员无法通过 uploaderId 越权全选他人文档
        const userSelection = await invokeGet('/docs/selection', {
            user: userA,
            query: { uploaderId: String(userBId), status: 'ready' }
        });
        assert.equal(userSelection.statusCode, 200);
        assert.deepEqual(userSelection.body.data.map(d => d.id).sort((x, y) => x - y), [a1, a3].sort((x, y) => x - y));
        assert.equal(userSelection.body.otherOwnerCount, 0);
        assert.equal(userSelection.body.truncated, false);

        const normalAdminSelection = await invokeGet('/docs/selection', {
            user: normalAdmin,
            query: { uploaderId: String(userAId) }
        });
        assert.equal(normalAdminSelection.statusCode, 200);
        assert.deepEqual(normalAdminSelection.body.data.map(d => d.id), [b1]);

        // 2. super_admin 按 uploaderId 筛选可全选他人文档并感知截断边界
        const adminTruncated = await invokeGet('/docs/selection', {
            user: superAdmin,
            query: { uploaderId: String(userAId), limit: '2' }
        });
        assert.equal(adminTruncated.statusCode, 200);
        assert.equal(adminTruncated.body.truncated, true);
        assert.equal(adminTruncated.body.total, 3);
        assert.equal(adminTruncated.body.data.length, 2);
        assert.equal(adminTruncated.body.otherOwnerCount, 2);
        assert.equal(adminTruncated.body.data.every(item => item.can_delete === true), true);

        // 3. 批量删除超过 500 条单次上限时返回 400（不再静默截断）
        const oversizedIds = Array.from({ length: 501 }, (_, idx) => idx + 1);
        const oversizedRes = await invokePost('/docs/batch-delete', {
            user: superAdmin,
            body: { docIds: oversizedIds }
        });
        assert.equal(oversizedRes.statusCode, 400);
        assert.match(oversizedRes.body.error, /500/);
    } finally {
        for (const docId of docIds) {
            db.prepare('DELETE FROM knowledge_docs WHERE id = ?').run(docId);
        }
        db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(userAId, userBId);
    }
});
