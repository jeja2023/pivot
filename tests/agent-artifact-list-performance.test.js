'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { queryOne, execute } = require('../server/db/client');
const { getPgPool } = require('../server/db/pg-connection');
const { runWithRequestContext } = require('../server/services/request-context');
const { listAgentArtifacts, listAgentArtifactVersions, createAgentArtifactVersion, rollbackAgentArtifactVersion } = require('../server/services/agent-artifacts');
const { getPersonalWorkbench } = require('../server/services/personal-workbench');

test('产物列表和工作台分批复核非重叠运行，版本摘要不携带历史正文，保留独立产物与旧格式', async t => {
    assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
    const prefix = randomUUID();
    const user = await queryOne("INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','user','active') RETURNING id,role", [prefix]);
    const pool = getPgPool(), original = pool.query;
    t.after(async () => {
        pool.query = original;
        await execute('DELETE FROM agent_artifacts WHERE user_id=?', [user.id]);
        await execute('DELETE FROM agent_runs WHERE user_id=?', [user.id]);
        await execute('DELETE FROM users WHERE id=?', [user.id]);
    });
    await execute(`INSERT INTO agent_runs(id,user_id,title,goal,status,metadata,updated_at)
        SELECT ?||i,?,'task-'||i,'目标','completed','{}'::jsonb,NOW()-i * INTERVAL '1 minute' FROM generate_series(1,124) i`, [prefix, user.id]);
    await execute(`INSERT INTO agent_artifacts(user_id,run_id,type,title,content,status,created_at,updated_at)
        SELECT ?,?||(24+i),'document','doc-'||i,repeat('a',65536),'active',NOW(),NOW() FROM generate_series(1,100) i`, [user.id, prefix]);
    const calls = [];
    pool.query = function (sql, ...args) { calls.push(String(sql)); return original.call(this, sql, ...args); };
    async function sample(callback, batches) {
        calls.length = 0;
        const data = await runWithRequestContext({ requestId: randomUUID() }, callback);
        assert.equal(calls.filter(s => s.includes('FROM agent_runs r LEFT JOIN LATERAL')).length, batches);
        assert.equal(calls.filter(s => s.includes('SELECT id,user_id,metadata,context_config,deleted_at FROM agent_runs')).length, 0);
        return data;
    }
    const list = await sample(() => listAgentArtifacts(user, 100, 'selector'), 5);
    assert.equal(calls.length, 7);
    assert.equal(list.length, 100);
    assert.ok(list.every(row => !('content' in row)));
    assert.ok(Buffer.byteLength(JSON.stringify(list)) < 12000);
    const dashboard = await sample(() => getPersonalWorkbench(user, { includeLegacy: false }), 2);
    assert.equal(dashboard.recentWork.filter(item => item.kind === 'artifact').length, 8);
    t.diagnostic('首页有 100 个非重叠产物时查询次数 ' + calls.length);
    const [full] = await listAgentArtifacts(user, 1);
    assert.equal(full.content.length, 65536);
    await execute("INSERT INTO agent_artifact_versions(artifact_id,version,content,note,created_by,created_at) SELECT ?,i,repeat('a',65536),'备注',?,NOW() FROM generate_series(1,50) i", [full.id, user.id]);
    await execute('UPDATE agent_artifacts SET current_version_id=(SELECT id FROM agent_artifact_versions WHERE artifact_id=? AND version=50), version=50 WHERE id=?', [full.id, full.id]);
    const first = await listAgentArtifactVersions(full.id, user, { view: 'summary' });
    assert.equal(first.total, 50);
    assert.equal(first.versions.length, 20);
    assert.equal(first.artifact.content, full.content);
    assert.ok(first.versions.every(row => !('content' in row)));
    const { listGenericVersionSummaries } = require('../server/services/agent-artifacts');
    const compact = await listGenericVersionSummaries(full.id, user, { page: 3 });
    assert.equal(compact.total, 50);
    assert.equal(compact.data.length, 10);
    assert.equal(compact.data[0].version, 10);
    assert.ok(compact.data.every(item => !('content' in item) && !('note' in item)));
    await assert.rejects(listGenericVersionSummaries(full.id, { id: -1 }), { status: 404 });
    const last = await listAgentArtifactVersions(full.id, user, { view: 'history', page: 3 });
    assert.equal(last.currentVersionId, first.artifact.current_version_id);
    assert.equal(last.artifact, undefined);
    assert.equal(last.versions.length, 10);
    assert.equal(last.versions[0].version, 10);
    assert.equal((await listAgentArtifactVersions(full.id, user)).versions[49].content.length, 65536);
    assert.equal(await listAgentArtifactVersions(full.id, { id: -1 }, { view: 'history' }), null);
    await createAgentArtifactVersion(full.id, user, { content: '新版', expectedVersion: 50 });
    await assert.rejects(rollbackAgentArtifactVersion(full.id, user, 1, '', 50), { code: 'ARTIFACT_VERSION_CONFLICT' });
    await execute('UPDATE agent_runs SET deleted_at=NOW() WHERE id=?', [full.run_id]);
    assert.ok(!(await listAgentArtifacts(user, 100, 'selector')).some(row => row.id === full.id));
    assert.equal(await listAgentArtifactVersions(full.id, user, { view: 'history' }), null);
    await assert.rejects(listGenericVersionSummaries(full.id, user), { status: 403 });
    const standalone = await queryOne("INSERT INTO agent_artifacts(user_id,type,title,content,status,updated_at) VALUES (?,'document','独立文稿','正文','active',NOW()) RETURNING id", [user.id]);
    assert.equal((await listAgentArtifacts(user, 1, 'summary'))[0].id, standalone.id);
});
