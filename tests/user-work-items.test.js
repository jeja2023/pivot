'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const test = require('node:test');
const { execute, queryOne, transaction } = require('../server/db/client');
const { getPgPool } = require('../server/db/pg-connection');
const { reconcileWorkItems } = require('../server/repositories/user-work-item-reconciliation');
const { updateAppAvailability } = require('../server/services/app-availability');
const { getPersonalWorkbench, updatePersonalWorkbenchShortcuts } = require('../server/services/personal-workbench');
const { batchInspectRunKnowledgeAccess, inspectRunKnowledgeAccess } = require('../server/services/knowledge-run-access');
const { runWithRequestContext } = require('../server/services/request-context');
const { searchWorkItems } = require('../server/services/user-work-items');

function user() {
    return queryOne("INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','user','active') RETURNING id,role", [randomUUID()]);
}

async function removeUsers(...accounts) {
    const ids = accounts.map(account => account.id);
    for (const table of ['document_review_assignments', 'document_outputs', 'document_jobs', 'document_files', 'agent_runs', 'users']) {
        const column = table === 'users' ? 'id' : table === 'document_review_assignments' ? 'owner_user_id' : 'user_id';
        await execute(`DELETE FROM ${table} WHERE ${column} = ANY(?::bigint[])`, [ids]);
    }
}

function file(owner, name) {
    return queryOne('INSERT INTO document_files(user_id,original_name) VALUES (?,?) RETURNING id', [owner.id, name]);
}

async function document(owner, name, status, { parent = null, app = 'ocr_app', config = {} } = {}) {
    const source = await file(owner, name);
    const job = await queryOne(`INSERT INTO document_jobs(user_id,file_id,job_type,source_module,status,chat_run_id,config_json,idempotency_key,updated_at)
        VALUES (?,?,'auto',?,?,?,?,?,'2026-12-12 18:00:00.123456+08') RETURNING id`,
    [owner.id, source.id, app, status, parent, JSON.stringify(config), randomUUID()]);
    return { id: String(job.id), fileId: source.id };
}

async function run(owner, id, metadata = {}) {
    await execute(`INSERT INTO agent_runs(id,user_id,title,goal,status,metadata,updated_at)
        VALUES (?,?,?,'验收目标','completed',?::jsonb,'2026-12-12 18:00:00.123456+08')`, [id, owner.id, id, JSON.stringify(metadata)]);
    return id;
}

function dashboard(owner) {
    return runWithRequestContext({ requestId: randomUUID() }, () => getPersonalWorkbench(owner, { includeLegacy: false }));
}

async function reconcilePass() {
    let changes = 0;
    for (let batch = 0; batch < 20; batch++) {
        const result = await reconcileWorkItems();
        changes += result.changes;
        if (result.completed) return changes;
    }
    assert.fail('工作项回填未完成');
}

test('首页与任务搜索复核作业状态、本人归属、折叠和来源撤销', async t => {
    const owner = await user();
    const other = await user();
    const admin = await queryOne("SELECT id,username,role FROM users WHERE username='admin'");
    t.after(async () => {
        await execute("DELETE FROM app_settings WHERE key IN ('app_enabled:ocr','user_work_items.read_mode')");
        await removeUsers(owner, other);
    });
    const parent = await run(owner, 'phase2-dispatch', { chatBridge: { application: 'ocr' } });
    const first = await document(owner, '验收委托识别.pdf', 'processing', { parent });
    const second = await document(owner, '验收复核识别.pdf', 'needs_review', { parent });
    const pdfSource = await file(owner, '合并来源.pdf');
    const pdf = await document(owner, '验收独立PDF.pdf', 'succeeded', { app: 'pdf_tools', config: { sourceFileIds: [pdfSource.id] } });
    const ocr = await document(owner, '验收独立OCR.pdf', 'queued');
    await document(other, '验收其他账号.pdf', 'failed', { parent });
    await execute(`INSERT INTO document_review_assignments(job_id,owner_user_id,reviewer_user_id,status,assigned_by)
        VALUES (?,?,?,'assigned',?)`, [ocr.id, owner.id, other.id, owner.id]);

    const speech = randomUUID();
    await execute(`INSERT INTO transcription_jobs(id,user_id,filename,extension,bytes,language,status,updated_at)
        VALUES (?,?,'验收录音.wav','.wav',1,'zh-CN','completed','2026-12-12 18:00:00.123456+08')`, [speech, owner.id]);
    await execute(`INSERT INTO transcription_segments(job_id,ordinal,start_ms,end_ms,state,text,review_needed)
        VALUES (?,1,0,1000,'ready','录音文字',TRUE)`, [speech]);
    await execute('UPDATE transcription_jobs SET updated_at=updated_at WHERE id=?', [speech]);
    assert.equal(await reconcilePass(), 0);

    const initial = await dashboard(owner);
    for (const list of [initial.recentWork, initial.automation.recentRuns]) {
        const entry = list.find(item => item.id === parent);
        assert.equal(entry.domainStatus, 'completed');
        assert.equal(entry.status, 'needs_review');
        assert.deepEqual(entry.target, { type: 'job', app: 'ocr', id: second.id });
    }
    assert.equal(initial.recentWork.some(item => item.id === first.id || item.id === second.id), false);
    assert.equal(initial.recentWork.find(item => item.id === pdf.id).status, 'unavailable');
    assert.equal(initial.recentWork.find(item => item.id === speech).status, 'needs_review');
    assert.equal((await dashboard(other)).recentWork.some(item => item.title === '验收独立OCR.pdf'), false);
    const [matched] = (await searchWorkItems(owner, { query: '委托识别' })).data;
    assert.equal(matched.id, parent);
    assert.equal(matched.target.id, first.id);
    assert.equal(matched.status, 'processing');
    assert.deepEqual((await searchWorkItems(owner, { query: '其他账号' })).data, []);

    await execute(`INSERT INTO document_outputs(user_id,file_id,job_id,output_type,file_path,file_name)
        VALUES (?,?,?,'pdf','phase2-test','phase2-test.pdf')`, [owner.id, pdf.fileId, pdf.id]);
    assert.equal((await searchWorkItems(owner, { query: '独立PDF' })).data[0].status, 'completed');
    await execute(`INSERT INTO document_outputs(user_id,file_id,job_id,output_type,file_path,file_name,expires_at)
        VALUES (?,?,?,'pdf','phase2-expired','phase2-expired.pdf',NOW()-interval '1 minute')`, [owner.id, pdf.fileId, pdf.id]);
    assert.equal((await searchWorkItems(owner, { query: '独立PDF' })).data[0].status, 'unavailable');
    await execute('UPDATE document_files SET deleted_at=NOW() WHERE id=?', [pdfSource.id]);
    assert.deepEqual((await searchWorkItems(owner, { query: '独立PDF' })).data, []);

    await execute('UPDATE document_jobs SET status=? WHERE id=?', ['failed', first.id]);
    await execute('DELETE FROM document_jobs WHERE id=?', [second.id]);
    assert.equal((await dashboard(owner)).automation.recentRuns.find(item => item.id === parent).status, 'failed');
    await execute('UPDATE document_jobs SET updated_at=NOW() WHERE id=?', [first.id]);
    const recent = (await searchWorkItems(owner, { limit: 1 })).data[0];
    assert.equal(recent.id, parent);
    assert.equal(recent.target.id, first.id);
    const [refreshed, next] = await Promise.all([dashboard(owner), searchWorkItems(owner, { query: 'phase2-dispatch' })]);
    assert.equal(refreshed.automation.recentRuns[0].target.id, first.id);
    assert.equal(next.data[0].id, parent);

    await updatePersonalWorkbenchShortcuts(owner, ['ocr', 'transcription', 'data-modeling']);
    await updateAppAvailability(admin, 'ocr', false);
    assert.deepEqual((await dashboard(owner)).shortcuts, ['transcription', 'data-modeling']);
    assert.deepEqual((await searchWorkItems(owner, { query: '委托识别' })).data, []);
    assert.equal((await dashboard(owner)).automation.recentRuns.find(item => item.id === parent).status, 'unavailable');
    await updatePersonalWorkbenchShortcuts(owner, ['data-modeling', 'transcription']);
    await updateAppAvailability(admin, 'ocr', true);
    assert.deepEqual((await dashboard(owner)).shortcuts, ['ocr', 'data-modeling', 'transcription']);

    // 清空已缓存的应用开关，确保下方模拟 app_settings 临时读取故障能真实触发降级分支。
    await require('../server/services/app-settings').deleteAppSettingAsync('app_enabled:ocr');
    const pool = getPgPool(), previousQuery = pool.query;
    pool.query = function rejectTemporaryCatalog(sql, ...args) {
        if (String(sql).includes('SELECT key, value FROM app_settings WHERE key IN')) return Promise.reject(new Error('临时目录读取错误'));
        return previousQuery.call(this, sql, ...args);
    };
    try {
        const unavailable = (await dashboard(owner)).automation.recentRuns.find(item => item.id === parent);
        assert.equal(unavailable.status, 'unconfirmed');
        assert.equal(unavailable.target, undefined);
    } finally { pool.query = previousQuery; }

    const projection = await queryOne('SELECT source_revision,deleted_at FROM user_work_items WHERE user_id=? AND item_type=? AND item_id=?', [owner.id, 'ocr', second.id]);
    assert.ok(projection.deleted_at);
    assert.equal(await reconcilePass(), 0);
    assert.deepEqual(await queryOne('SELECT source_revision,deleted_at FROM user_work_items WHERE user_id=? AND item_type=? AND item_id=?', [owner.id, 'ocr', second.id]), projection);

    await execute('DELETE FROM user_work_items WHERE user_id=? AND item_type=? AND item_id=?', [owner.id, 'ocr', ocr.id]);
    assert.deepEqual((await searchWorkItems(owner, { query: '独立OCR' })).data, []);
    await execute("INSERT INTO app_settings(key,value) VALUES ('user_work_items.read_mode','live')");
    const fallback = (await searchWorkItems(owner, { query: '独立OCR' })).data;
    assert.equal(fallback[0].id, ocr.id);
    assert.equal(await reconcilePass(), 1);
    await execute("DELETE FROM app_settings WHERE key='user_work_items.read_mode'");
    assert.deepEqual((await searchWorkItems(owner, { query: '独立OCR' })).data, fallback);
    assert.equal(await reconcilePass(), 0);
});

test('游标按账号与搜索词绑定，跨授权缺口补位并在同一更新时间稳定翻页', async t => {
    const owner = await user();
    const other = await user();
    t.after(async () => removeUsers(owner, other));
    await run(owner, 'phase2-page-run');
    const revoked = await run(owner, 'phase2-page-z-revoked', { resumeContext: { sourceRunId: 'phase2-missing' } });
    await run(owner, 'phase2-page-wait');
    const job = await document(owner, 'phase2-page-pdf.pdf', 'processing', { app: 'pdf_tools' });
    const ids = [];
    let cursor;
    for (let index = 0; index < 3; index++) {
        const page = await searchWorkItems(owner, { query: 'phase2-page', limit: 1, cursor });
        assert.equal(page.data.length, 1);
        ids.push(page.data[0].id);
        cursor = page.nextCursor;
        if (index === 0) {
            await assert.rejects(searchWorkItems(other, { query: 'phase2-page', cursor }), { status: 400 });
            await assert.rejects(searchWorkItems(owner, { query: '另一关键词', cursor }), { status: 400 });
            await assert.rejects(searchWorkItems(owner, { query: 'phase2-page', cursor: (cursor[0] === 'A' ? 'B' : 'A') + cursor.slice(1) }), { status: 400 });
        }
    }
    assert.deepEqual(ids, ['phase2-page-wait', 'phase2-page-run', job.id]);
    assert.equal(cursor, null);
    const inspected = await batchInspectRunKnowledgeAccess([...ids.slice(0, 2), revoked], owner);
    assert.equal(inspected.get(revoked).current, false);
    assert.deepEqual(inspected.get(ids[0]), await inspectRunKnowledgeAccess(ids[0], owner));
});

test('同事务回滚投影，且回填只修复观察到的修订', async t => {
    const owner = await user();
    t.after(async () => removeUsers(owner));
    const { id } = await document(owner, '回填样本.pdf', 'processing');
    await assert.rejects(transaction(async trx => {
        await trx.execute("UPDATE document_jobs SET status='needs_review' WHERE id=?", [id]);
        assert.equal((await trx.queryOne('SELECT domain_status FROM user_work_items WHERE user_id=? AND item_id=?', [owner.id, id])).domain_status, 'needs_review');
        throw new Error('模拟投影事务回滚');
    }), /模拟投影事务回滚/);
    await execute("UPDATE user_work_items SET title='待修复的旧标题' WHERE user_id=? AND item_id=?", [owner.id, id]);
    assert.equal(await reconcilePass(), 1);
    const actual = await queryOne('SELECT title,domain_status FROM user_work_items WHERE user_id=? AND item_id=?', [owner.id, id]);
    assert.deepEqual(actual, { title: '回填样本.pdf', domain_status: 'processing' });
});

test('H04 各档的首页基础证据读取为常数，继承来源分批复核', async t => {
    const owner = await user();
    t.after(async () => removeUsers(owner));
    const pool = getPgPool();
    const original = pool.query;
    let queries = [];
    pool.query = function record(statement, ...args) {
        queries.push(String(statement));
        return original.call(this, statement, ...args);
    };
    t.after(() => { pool.query = original; });
    await dashboard(owner);
    let previous = 0;
    for (const count of [0, 1, 8, 24, 48]) {
        for (let index = previous; index < count; index++) await run(owner, `phase2-h04-${String(index).padStart(2, '0')}`);
        previous = count;
        const samples = [];
        for (let attempt = 0; attempt < 3; attempt++) {
            queries = [];
            const start = performance.now();
            const result = await dashboard(owner);
            const base = queries.filter(sql => sql.includes('SELECT id,role,unit,status,deleted_at FROM users') || sql.includes('FROM agent_runs r LEFT JOIN LATERAL')).length;
            assert.equal(result.recentWork.filter(item => item.kind === 'run').length, Math.min(count, 8));
            assert.equal(base, count === 0 ? 0 : 2);
            samples.push(`${queries.length}/${Math.round(performance.now() - start)}ms`);
        }
        t.diagnostic(`H04 ${count} 条运行，查询次数/耗时 ${samples.join(', ')}`);
    }
    const parent = 'phase2-h04-00';
    const children = ['phase2-h04-46', 'phase2-h04-47'];
    for (const child of children) await execute('UPDATE agent_runs SET metadata=?::jsonb WHERE id=?', [JSON.stringify({ resumeContext: { sourceRunId: parent } }), child]);
    queries = [];
    assert.equal((await batchInspectRunKnowledgeAccess(children, owner)).get(children[0]).current, true);
    assert.equal(queries.filter(sql => sql.includes('FROM agent_runs r LEFT JOIN LATERAL')).length, 2);
    await execute('UPDATE agent_runs SET deleted_at=NOW() WHERE id=?', [parent]);
    const revoked = await batchInspectRunKnowledgeAccess(children, owner);
    assert.equal(revoked.get(children[0]).current, false);
    assert.equal(revoked.get(children[1]).current, false);
});
