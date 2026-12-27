'use strict';

require('dotenv').config();
process.env.JWT_SECRET = process.env.JWT_SECRET || 'a-secure-test-jwt-secret-with-at-least-32-chars-long-1234567890';
process.env.DATA_ENCRYPTION_KEY = process.env.DATA_ENCRYPTION_KEY || 'a-secure-test-data-encryption-key-with-at-least-32-chars-0123456789';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');
const { WebSocket } = require('ws');

const { queryOne, execute } = require('../server/db/client');
const { readDiagramRequest } = require('../server/services/chat-offline-diagram');
const { requestedToolIdentifier } = require('../server/services/chat-mcp-intent');
const { ArtifactManager } = require('../server/services/agent-runtime/artifact-manager');
const mindmapDocs = require('../server/services/mindmaps/documents');
const mindmapProduct = require('../server/services/mindmaps/product');
const { createMindmapRealtime } = require('../server/services/mindmaps/realtime');
const crdt = require('../client/common/mindmap-crdt');
const { startBackgroundServices } = require('../server/bootstrap');
const { getBeijingTimestamp } = require('../server/time');

async function createTempUser(prefix, role = 'user') {
    const suffix = `${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const row = await queryOne(
        "INSERT INTO users (username, password_hash, nickname, unit, role, status, created_at) VALUES (?, ?, ?, 'QA', ?, 'active', NOW()) RETURNING id, username, role, unit",
        [`${prefix}_${suffix}`, 'hash', `${prefix}_${suffix}`, role]
    );
    return { id: Number(row.id), username: row.username, role: row.role, unit: row.unit };
}

test('P4: 聊天流程图与 MCP 意图识别在大段空白输入下线性时间返回，无 ReDoS 且保留正常识别', () => {
    const hostileSpaces = ' '.repeat(150_000) + '请解释一下系统架构';
    const t0 = performance.now();
    assert.equal(readDiagramRequest(hostileSpaces), null);
    assert.equal(requestedToolIdentifier(hostileSpaces), '');
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 150, `150KB 空白输入应在 150ms 内完成，实际耗时 ${elapsedMs.toFixed(1)}ms`);

    const diagram = readDiagramRequest('请帮我把提交申请、部门审核、归档画成流程图');
    assert.ok(diagram?.input?.source?.includes('提交申请'));
    assert.equal(requestedToolIdentifier('请帮我直接调用本系统中的工具 mcp.1.db_query'), 'mcp.1.db_query');
    assert.equal(requestedToolIdentifier('请帮我用 Node.js 写脚本'), '');
});

test('P1 止血: 关键写队列毒丸隔离至死信区不阻塞同批记录，且按 userId 隔离用量快照版本号', async () => {
    const filename = path.resolve(__dirname, '../server/services/db-write-queue.js');
    const source = fs.readFileSync(filename, 'utf8');
    const moduleObj = { exports: {} };
    const localRequire = Module.createRequire(filename);
    const quarantined = [];
    const inserted = [];
    const alerts = [];

    const fakePool = {
        async query(sql, params) {
            if (!sql.includes('INSERT INTO "model_usage_events"')) return { rowCount: 1, rows: [] };
            const cols = 12;
            for (let i = 0; i < params.length; i += cols) {
                if (params[i + 2] === 'POISON_TRIGGER') {
                    throw Object.assign(new Error('invalid input syntax for type integer'), { code: '22P02' });
                }
            }
            for (let i = 0; i < params.length; i += cols) {
                inserted.push({ userId: params[i], modelId: params[i + 1], source: params[i + 2], tokenCount: params[i + 3] });
            }
            return { rowCount: Math.floor(params.length / cols), rows: [] };
        }
    };

    const sandbox = {
        require(request) {
            if (request === '../db/pg-connection') return { getPgPool: () => fakePool };
            if (request === './critical-write-journal') {
                return {
                    save: async (_kind, item) => item,
                    remove: async () => {},
                    quarantine: async (kind, item, err) => { quarantined.push({ kind, deliveryId: item.deliveryId, code: err?.code }); },
                    recover: async () => true
                };
            }
            if (request === '../repositories/critical-writes') return { exists: async () => false };
            if (request === './audit-health') return { reportAuditAlert: async (...args) => { alerts.push(args); } };
            if (request === '../logger') return { logger: { warn() {}, error() {}, info() {} } };
            return localRequire(request);
        },
        module: moduleObj,
        exports: moduleObj.exports,
        __dirname: path.dirname(filename),
        __filename: filename,
        console,
        process: { env: { ...process.env, PIVOT_DB_WRITE_QUEUE_DISABLED: '', PIVOT_DB_WRITE_FLUSH_MS: '5', PIVOT_DB_WRITE_BATCH_SIZE: '10' }, once() {} },
        Buffer,
        setTimeout: fn => ({ fn, unref() { return this; } }),
        clearTimeout() {},
        setInterval() {},
        clearInterval() {}
    };
    vm.runInNewContext(source, sandbox, { filename });
    const q = moduleObj.exports;

    // 1. 毒丸 + 正常记录同批入队：首次整批回队保护，二次拆条放行正常记录，三次隔离毒丸并告警
    await q.enqueueModelUsageEvent({ userId: 10, modelId: 1, source: 'POISON_TRIGGER', tokenCount: 5 });
    await q.enqueueModelUsageEvent({ userId: 10, modelId: 1, source: 'chat', tokenCount: 12 });
    await q.flushWriteQueue();
    assert.equal(q.getQueueStatus().modelUsageEvents, 2, '首次不可恢复失败整批回队保护');
    await q.flushWriteQueue();
    assert.equal(inserted.length, 1, '二次失败拆条后正常记录应先落库');
    assert.equal(inserted[0].tokenCount, 12);
    assert.equal(q.getQueueStatus().modelUsageEvents, 1, '毒丸记录等待最终复核');
    await q.flushWriteQueue();
    assert.equal(q.getQueueStatus().modelUsageEvents, 0, '确认毒丸后必须移出队列不再阻塞');
    assert.equal(quarantined.length, 1);
    assert.equal(q.getQueueDiagnostics().modelUsageEvents.quarantined, 1);
    assert.ok(alerts.length >= 1, '毒丸隔离必须触发告警');

    // 2. 用户级快照隔离：用户 10 读取快照期间，用户 20 持续并发入队与刷盘不应打断用户 10（不触发 503）
    let user10Reads = 0;
    let resumeUser10;
    const user10Entered = new Promise(resolve => {
        const original = async () => {
            user10Reads += 1;
            resolve();
            await new Promise(done => { resumeUser10 = done; });
            return 42;
        };
        sandbox.__readUser10 = original;
    });
    const snapshotPromise = q.readModelUsageSnapshot(() => sandbox.__readUser10(), { userId: 10 });
    await user10Entered;
    for (let i = 0; i < 12; i += 1) {
        await q.enqueueModelUsageEvent({ userId: 20, modelId: 1, source: 'chat', tokenCount: 1 });
        await q.flushWriteQueue();
    }
    resumeUser10();
    assert.equal(await snapshotPromise, 42);
    assert.equal(user10Reads, 1, '其他用户的并发用量写入不得打断当前用户的快照读取');
});

test('F1: recoverAgentRuns 恢复非幂等任务后构造完整 pendingApproval，支持正常批准与拒绝', async () => {
    const runtime = require('../server/services/agent-runtime');
    const queue = runtime.monitoring.getAgentQueue();
    const prevMax = queue.getStatus().maxConcurrent;
    queue.updateMaxConcurrent(0);
    const user = await createTempUser('f1_rec', 'user');
    const suffix = `${process.pid}_${Date.now()}`;
    const approveRunId = `f1_approve_${suffix}`;
    const rejectRunId = `f1_reject_${suffix}`;
    const staleAt = '2000-01-01 00:00:00';
    try {
        for (const runId of [approveRunId, rejectRunId]) {
            await execute(
                "INSERT INTO agent_runs (id, user_id, title, goal, status, metadata, last_heartbeat_at, created_at, updated_at) VALUES (?, ?, 'F1 Test', 'test', 'running', '{}', ?, ?, ?)",
                [runId, user.id, staleAt, staleAt, staleAt]
            );
            await execute(
                "INSERT INTO agent_run_checkpoints (checkpoint_id, run_id, step_index, checkpoint_type, status, state, operation_key, tool_name, input_hash, idempotent, created_at) VALUES (?, ?, 1, 'tool', 'pending', ?, ?, 'im.send_markdown', 'legacy-hash', FALSE, ?)",
                [`cp_${runId}`, runId, JSON.stringify({ toolName: 'im.send_markdown', input: { target: 'ops', markdown: 'hello' } }), `op_${runId}`, staleAt]
            );
        }

        await runtime.runs.recoverAgentRuns();

        // 1. 验证恢复后的审批对象完整且批准后可转为 queued 并下发匹配 grant
        const row1 = await queryOne('SELECT status, metadata FROM agent_runs WHERE id = ?', [approveRunId]);
        assert.equal(row1.status, 'approval_required');
        const meta1 = typeof row1.metadata === 'string' ? JSON.parse(row1.metadata) : row1.metadata;
        const pending1 = meta1.pendingApproval;
        assert.ok(pending1?.key && pending1?.inputHash && pending1?.requestedAt && pending1?.expiresAt);
        assert.equal(pending1.hashVersion, 2);
        assert.deepEqual(pending1.input, { target: 'ops', markdown: 'hello' });

        const approved = await runtime.runs.approveAgentTool(approveRunId, user, true, {
            key: pending1.key,
            inputHash: pending1.inputHash,
            requestedAt: pending1.requestedAt
        });
        assert.equal(approved.status, 'queued', '恢复后的非幂等任务应可正常批准并重入队列');
        const approvedMeta = typeof approved.metadata === 'string' ? JSON.parse(approved.metadata) : approved.metadata;
        assert.equal(approvedMeta.pendingApproval, null);
        assert.ok(Array.isArray(approvedMeta.approvalGrants) && approvedMeta.approvalGrants.some(g => g.key === pending1.key && g.inputHash === pending1.inputHash));

        // 2. 验证恢复后的任务同样可正常拒绝并转为 cancelled
        const row2 = await queryOne('SELECT status, metadata FROM agent_runs WHERE id = ?', [rejectRunId]);
        const meta2 = typeof row2.metadata === 'string' ? JSON.parse(row2.metadata) : row2.metadata;
        const pending2 = meta2.pendingApproval;
        const rejected = await runtime.runs.approveAgentTool(rejectRunId, user, false, {
            key: pending2.key,
            inputHash: pending2.inputHash,
            requestedAt: pending2.requestedAt
        });
        assert.equal(rejected.status, 'cancelled', '恢复后的非幂等任务应可正常拒绝');
    } finally {
        queue.updateMaxConcurrent(prevMax);
        await execute('DELETE FROM agent_events WHERE run_id = ANY(?::text[])', [[approveRunId, rejectRunId]]);
        await execute('DELETE FROM agent_notifications WHERE run_id = ANY(?::text[])', [[approveRunId, rejectRunId]]);
        await execute('DELETE FROM agent_steps WHERE run_id = ANY(?::text[])', [[approveRunId, rejectRunId]]);
        await execute('DELETE FROM agent_run_checkpoints WHERE run_id = ANY(?::text[])', [[approveRunId, rejectRunId]]);
        await execute('DELETE FROM agent_runs WHERE id = ANY(?::text[])', [[approveRunId, rejectRunId]]);
        await execute('DELETE FROM users WHERE id = ?', [user.id]);
    }
});

test('F2: 公文写作提交 OCR 模式且后端 AUTO 模式对图片自动触发 OCR 识别', async () => {
    const materialsSrc = fs.readFileSync(path.resolve(__dirname, '../client/chat/apps-workbench-materials.js'), 'utf8');
    assert.match(materialsSrc, /form\.append\('jobType',\s*'ocr'\)/);

    // 验证后端 document-processing/jobs.js 对 AUTO + 图片分支接入 processImageOcr 且对 AUTO + 空文本 PDF 接入 recognizePages
    const jobsSrc = fs.readFileSync(path.resolve(__dirname, '../server/services/document-processing/jobs.js'), 'utf8');
    assert.match(jobsSrc, /job\.job_type === JOB_TYPES\.AUTO && config\.disableAutoOcr !== true/);
    assert.match(jobsSrc, /job\.job_type === JOB_TYPES\.AUTO && isImageExtension\(file\.file_ext\)[\s\S]{0,240}ocrProcessor\.processImageOcr/);
});

test('F3: 思维导图历史版本恢复原子轮换协作 epoch，拒绝旧 epoch 覆盖，且并发 sync 不断连', async () => {
    const owner = await createTempUser('f3_owner', 'user');
    const editor = await createTempUser('f3_editor', 'user');
    const key = () => crypto.randomUUID();
    const created = await mindmapDocs.save(owner, {
        tree: { id: 'root', text: '原始版本', children: [{ id: 'n1', text: '章节一', children: [] }] },
        requestKey: key()
    });
    let docId = created.id;
    try {
        const v2 = await mindmapDocs.save(owner, {
            artifactId: docId,
            expectedVersionId: created.versionId,
            tree: { id: 'root', text: '修订版本二', children: [{ id: 'n2', text: '新分支', children: [] }] },
            requestKey: key()
        });
        await mindmapProduct.setSharing(owner, docId, {
            enabled: true,
            expectedRevision: 1,
            expectedVersionId: v2.versionId,
            members: [{ userId: editor.id, role: 'editor' }]
        });
        const beforeRestore = await mindmapDocs.get(editor, docId);
        const oldEpoch = beforeRestore.collaborationEpoch;
        assert.ok(oldEpoch);

        // 所有者恢复到版本 1，必须轮换 collaborationEpoch 并从快照重建 y_state
        const restored = await mindmapDocs.restore(owner, docId, created.versionId, {
            expectedVersionId: v2.versionId,
            requestKey: key()
        });
        assert.notEqual(restored.collaborationEpoch, oldEpoch, '恢复历史版本必须轮换协作 epoch');
        assert.equal(restored.document.tree.text, '原始版本');

        // 协作者持旧 epoch 提交 CRDT 增量必须被 409 拒绝，无法覆盖恢复后的版本 1
        const staleCrdt = crdt.create();
        try {
            crdt.apply(staleCrdt, Buffer.from(beforeRestore.collaborationState, 'base64'));
            const tamperedDoc = { ...beforeRestore.document, tree: { ...beforeRestore.document.tree, text: '过时覆盖' } };
            crdt.write(staleCrdt, tamperedDoc, 'editor');
            const staleUpdate = Buffer.from(crdt.encode(staleCrdt)).toString('base64');
            await assert.rejects(
                mindmapDocs.save(editor, {
                    artifactId: docId,
                    expectedVersionId: beforeRestore.versionId,
                    requestKey: key(),
                    document: tamperedDoc,
                    collaborationEpoch: oldEpoch,
                    collaborationUpdate: staleUpdate
                }),
                err => err.status === 409 && err.code === 'MINDMAP_COLLABORATION_DISABLED'
            );
        } finally {
            staleCrdt.destroy();
        }
        const latest = await mindmapDocs.get(owner, docId);
        assert.equal(latest.document.tree.text, '原始版本', '旧协作增量绝不能覆盖恢复后的版本');

        // 验证并发 sync 帧不会误踢断正常协作连接
        const realtime = createMindmapRealtime({
            authenticate: async () => editor,
            get: async () => mindmapDocs.get(editor, docId),
            heartbeatMs: 30000
        });
        const server = http.createServer();
        const stopRealtime = realtime.attach(server);
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const host = `127.0.0.1:${server.address().port}`;
        const ws = new WebSocket(`ws://${host}/api/apps/mindmaps-stream`, { origin: `http://${host}` });
        try {
            const ticket = await realtime.issueTicket(editor, docId);
            await once(ws, 'open');
            const received = [];
            ws.on('message', raw => received.push(JSON.parse(String(raw))));
            ws.send(JSON.stringify({ ticket: ticket.ticket }));
            for (let i = 0; i < 40 && !received.some(m => m.type === 'ready'); i += 1) {
                await new Promise(resolve => setTimeout(resolve, 25));
            }
            assert.ok(received.some(m => m.type === 'ready'));
            // 连续并发发送多条 sync 帧，连接应保持 OPEN 不被踢断
            ws.send('{"type":"sync"}');
            ws.send('{"type":"sync"}');
            ws.send('{"type":"sync"}');
            await new Promise(resolve => setTimeout(resolve, 150));
            assert.equal(ws.readyState, WebSocket.OPEN, '并发 sync 帧不应导致协作连接被错误踢断');
        } finally {
            ws.terminate();
            stopRealtime();
            await new Promise(resolve => server.close(resolve));
        }
    } finally {
        await execute('DELETE FROM mindmap_requests WHERE artifact_id = ?', [docId]);
        await execute('DELETE FROM mindmap_members WHERE artifact_id = ?', [docId]);
        await execute('DELETE FROM mindmap_workspaces WHERE artifact_id = ?', [docId]);
        await execute('DELETE FROM agent_artifacts WHERE id = ?', [docId]);
        await execute('DELETE FROM users WHERE id = ANY(?::int[])', [[owner.id, editor.id]]);
    }
});

test('F4: 非可恢复对话在进入最终落库窗口断连时不中止 saveClaimedReply，完整回复保留', async t => {
    const express = require('express');
    const axios = require('axios');
    const { PassThrough } = require('node:stream');
    const turns = require('../server/repositories/chat-conversation-turns');
    const { createChatRouter } = require('../server/routes/chat');

    const user = await createTempUser('f4_chat', 'user');
    const sessionId = `sess_f4_${crypto.randomBytes(6).toString('hex')}`;
    const modelRow = await queryOne(
        "INSERT INTO models (user_id, name, model_name, url, api_key, status, created_at) VALUES (?, 'F4 Model', 'f4-chat', 'https://192.0.2.88/v1', '', 'active', NOW()) RETURNING id",
        [user.id]
    );
    const modelId = Number(modelRow.id);
    await execute(
        'INSERT INTO sessions (id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        [sessionId, user.id, 'F4 会话', getBeijingTimestamp(), getBeijingTimestamp()]
    );

    const stream = new PassThrough();
    t.mock.method(axios, 'post', async () => ({ status: 200, headers: {}, data: stream }));

    let enteredSave;
    const saveStarted = new Promise(resolve => { enteredSave = resolve; });
    let releaseSave;
    const origSave = turns.saveClaimedReply;
    t.mock.method(turns, 'saveClaimedReply', async (turn, message, opts) => {
        enteredSave();
        await new Promise(resolve => { releaseSave = resolve; });
        return origSave(turn, message, opts);
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.log = { info() {}, warn() {}, error() {}, debug() {} }; next(); });
    app.use('/api', createChatRouter({
        authMiddleware: (req, _res, next) => { req.user = user; next(); },
        chatLimiter: (_req, _res, next) => next(),
        logAction: () => {},
        retrieveContext: async () => [],
        isRagEnabled: () => false
    }));
    const server = await new Promise(resolve => { const h = app.listen(0, '127.0.0.1', () => resolve(h)); });
    try {
        const req = http.request({
            hostname: '127.0.0.1',
            port: server.address().port,
            path: '/api/chat',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
        });
        req.on('error', () => {});
        req.end(JSON.stringify({
            sessionId,
            modelId,
            content: '请输出完整回答',
            clientRequestId: `f4_req_${crypto.randomBytes(6).toString('hex')}`,
            resumable: false
        }));

        await new Promise(resolve => req.once('response', resolve));
        stream.write('data: {"choices":[{"delta":{"content":"这是完整且珍贵的最终回复。"}}]}\n\n');
        stream.write('data: [DONE]\n\n');
        stream.end();

        // 等待进入最终落库事务后立即断开客户端连接，随后放行落库提交
        await saveStarted;
        req.destroy();
        await new Promise(resolve => setTimeout(resolve, 60));
        releaseSave();
        await new Promise(resolve => setTimeout(resolve, 150));

        const savedMsg = await queryOne(
            "SELECT id, content FROM messages WHERE session_id = ? AND user_id = ? AND role = 'assistant' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1",
            [sessionId, user.id]
        );
        assert.ok(savedMsg, '最终落库窗口内客户端断连不得导致已生成回复丢失');
        assert.match(savedMsg.content, /这是完整且珍贵的最终回复。/);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await execute('DELETE FROM chat_conversation_turns WHERE session_id = ?', [sessionId]);
        await execute('DELETE FROM messages WHERE session_id = ?', [sessionId]);
        await execute('DELETE FROM sessions WHERE id = ?', [sessionId]);
        await execute('DELETE FROM models WHERE id = ?', [modelId]);
        await execute('DELETE FROM users WHERE id = ?', [user.id]);
    }
});

test('A6 & F9: 清理 PPT Master 误导文案、停用旧流式空转心跳、封堵废弃路由加载并阻断通用产物接口越界操作', async () => {
    const modelsHtml = fs.readFileSync(path.resolve(__dirname, '../client/chat/partials/settings/models.html'), 'utf8');
    assert.doesNotMatch(modelsHtml, /PPT Master/i, 'models.html 不应再引用已下线的 PPT Master');

    const appSource = fs.readFileSync(path.resolve(__dirname, '../server/app.js'), 'utf8');
    assert.doesNotMatch(appSource, /require\('\.\/routes\/api\/evaluation'\)/);
    assert.doesNotMatch(appSource, /require\('\.\/routes\/api\/streaming'\)/);
    assert.doesNotMatch(appSource, /require\('\.\/routes\/api\/planning'\)/);

    // bootstrap 不再启动废弃的 startLegacyStreamingRunner
    let legacyStarted = 0;
    const stop = startBackgroundServices({
        logger: { warn() {} },
        setImmediateFn() {},
        agentEventDispatcher: { async stop() {} },
        dependencies: {
            startLegacyStreamingRunner() { legacyStarted += 1; },
            stopLegacyStreamingRunner() {}
        }
    });
    await new Promise(resolve => setImmediate(resolve));
    await stop();
    assert.equal(legacyStarted, 0, 'bootstrap 启动时不应空跑废弃流式心跳');

    // ArtifactManager 阻断通过通用 /api/artifacts 软删/分享/恢复受专业应用托管的文稿产物
    const user = await createTempUser('f9_art', 'user');
    const manager = new ArtifactManager();
    const insertedIds = [];
    try {
        for (const managedType of ['presentation', 'ppt_master', 'official_writing']) {
            const row = await queryOne(
                "INSERT INTO agent_artifacts (user_id, title, type, content, status, created_at, updated_at) VALUES (?, ?, ?, 'body', 'active', NOW(), NOW()) RETURNING id",
                [user.id, `Managed ${managedType}`, managedType]
            );
            insertedIds.push(row.id);
            await assert.rejects(() => manager.delete(row.id, user), err => err.status === 409);
            await assert.rejects(() => manager.share(row.id, user, { visibility: 'public' }), err => err.status === 409);
            await assert.rejects(() => manager.update(row.id, user, { content: 'override' }), err => err.status === 409);
            const stillActive = await queryOne('SELECT status FROM agent_artifacts WHERE id = ?', [row.id]);
            assert.equal(stillActive.status, 'active', `${managedType} 产物不得被通用接口软删`);
        }
    } finally {
        if (insertedIds.length) await execute('DELETE FROM agent_artifacts WHERE id = ANY(?::int[])', [insertedIds]);
        await execute('DELETE FROM users WHERE id = ?', [user.id]);
    }
});

test.after(async () => {
    const { closePgPool } = require('../server/db/pg-connection');
    await closePgPool();
});
