const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { db, runExpressHandlers, stopKnowledgeIngestionWorker } = require('./security-helpers');
const { ragRouter } = require('../server/rag');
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
        db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(userAId, userBId);
    }
});
