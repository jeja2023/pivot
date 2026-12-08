'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const { queryOne, execute } = require('../server/db/client');
const { getPgPool } = require('../server/db/pg-connection');
const [originalMigration] = require('../server/db/migrations/agent-projects');
const retirementMigration = require('../server/db/migrations/agent-project-space-retirement');
const { resolveAgentContextPack } = require('../server/services/agent-context-packs');
const { normalizeGoalInput } = require('../server/services/agent-goals');
const { mergeConfirmedGoalDraftOverrides } = require('../server/services/agent-goal-drafts');
const { createAgentSchedule } = require('../server/services/agent-schedules');
const { createAgentTemplate } = require('../server/services/agent-templates');
const { resolveChatProject } = require('../server/services/chat-preference-context');
const { exportAgentPersonalData, deleteAgentPersonalData } = require('../server/services/agent-data');
const { createAgentControlPlaneRouter } = require('../server/routes/agent-control-plane');

const retiredId = 'project_286d4b25-70ce-4106-9a92-770753ce6435';
const retired = { status: 409, code: 'AGENT_PROJECT_RETIRED' };

test('新任务、计划、模板和持续目标拒绝旧项目绑定，会话资料范围继续可用', async () => {
    const user = { id: 1 };
    const goal = { title: '每周检查', goal: '汇总每周检查结果' };
    await assert.rejects(resolveAgentContextPack(user, { projectId: retiredId, collectionIds: [3] }), retired);
    assert.throws(() => normalizeGoalInput({ ...goal, authorizationSpec: { projectId: retiredId } }), retired);
    assert.throws(() => mergeConfirmedGoalDraftOverrides(goal, { authorizationSpec: { project_id: retiredId } }), retired);
    const scheduled = { name: '定时检查', goal: goal.goal, contextConfig: { projectId: retiredId } };
    await assert.rejects(createAgentSchedule(user, scheduled), retired);
    await assert.rejects(createAgentTemplate(user, scheduled), retired);

    const { projectId } = await resolveChatProject(user, 'fixture-session');
    const result = await resolveAgentContextPack(user, { projectId });
    assert.equal(result.contextConfig.projectId, 'session:fixture-session');
    assert.equal(result.pack, null);
    assert.equal(normalizeGoalInput(goal).authorizationSpec.projectId, undefined);
});

test('旧项目管理 API 已下线', async t => {
    const app = express();
    app.use(createAgentControlPlaneRouter({ authMiddleware: (req, _res, next) => {
        req.user = { id: 1 };
        next();
    } }));
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise(resolve => server.close(resolve)));
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const base = `http://127.0.0.1:${server.address().port}/agents/projects`;
    for (const request of [
        fetch(base),
        fetch(base, { method: 'POST' }),
        fetch(`${base}/${retiredId}`),
        fetch(`${base}/${retiredId}`, { method: 'PUT' })
    ]) {
        const response = await request;
        assert.equal(response.status, 404);
        await response.text();
    }
});

test('项目空间退役迁移统一通过 pivot_json_extract(::text) 读取 JSON 字段，兼容存量库 TEXT 与 JSONB 列类型', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'server/db/migrations/agent-project-space-retirement.js'), 'utf8');
    assert.doesNotMatch(source, /->>|#>/);
    assert.match(source, /pivot_json_extract\(context_config::text,\s*'\{projectId\}'\)/);
    assert.match(source, /pivot_json_extract\(metadata::text,\s*'\{projectContextPack,project\}'\)/);
    assert.match(source, /pivot_json_extract\(authorization_spec::text,\s*'\{projectId\}'\)/);
    assert.match(source, /pivot_json_extract\(run_config::text,\s*'\{contextConfig,projectId\}'\)/);
});

test('数据库升级拒绝意外旧绑定，并仅删除项目空间表及专用索引', async () => {
    const client = await getPgPool().connect();
    try {
        const { rows: [admin] } = await client.query("SELECT id FROM users WHERE username = 'admin'");
        const retiredObjects = async () => (await client.query(`
            SELECT to_regclass(current_schema() || '.agent_projects')::text AS table_name,
                   to_regclass(current_schema() || '.idx_agent_runs_project')::text AS index_name
        `)).rows[0];
        assert.deepEqual(await retiredObjects(), { table_name: null, index_name: null });
        await client.query('BEGIN');
        await originalMigration.upPg(client);
        await client.query(
            'INSERT INTO agent_projects (id, user_id, title) VALUES ($1, $2, $3)',
            [retiredId, admin.id, '待清除的项目']
        );
        const fixtures = [
            ['任务', "INSERT INTO agent_runs (id, user_id, goal, context_config) VALUES ('retired-run', $1, '核对资料', $2)",
                { project_id: retiredId }],
            ['持续目标', "INSERT INTO agent_goals (id, user_id, title, goal, authorization_spec) VALUES ('retired-goal', $1, '每周检查', '核对资料', $2)",
                { projectId: retiredId }],
            ['计划任务', "INSERT INTO agent_schedules (user_id, name, goal, run_config) VALUES ($1, '每周检查', '核对资料', $2)",
                { contextConfig: { projectId: retiredId } }],
            ['任务模板', "INSERT INTO agent_templates (user_id, name, goal_template, context_config) VALUES ($1, '检查模板', '核对资料', $2)",
                { projectId: retiredId }]
        ];
        for (const [label, sql, binding] of fixtures) {
            await client.query('SAVEPOINT legacy_binding');
            await client.query(sql, [admin.id, JSON.stringify(binding)]);
            await assert.rejects(retirementMigration.upPg(client), { message: `仍有${label}绑定独立项目空间，请先确认并处理绑定，再执行迁移。` });
            assert.equal((await client.query('SELECT id FROM agent_projects')).rows[0].id, retiredId);
            await client.query('ROLLBACK TO SAVEPOINT legacy_binding');
            await client.query('RELEASE SAVEPOINT legacy_binding');
        }
        const contextConfig = { projectId: 'collections:fixture', collectionIds: [3] };
        await client.query("INSERT INTO agent_runs (id, user_id, goal, context_config) VALUES ('ordinary-run', $1, '普通任务', $2)",
            [admin.id, JSON.stringify(contextConfig)]);
        await retirementMigration.upPg(client);
        await retirementMigration.upPg(client);
        assert.deepEqual(await retiredObjects(), { table_name: null, index_name: null });
        assert.deepEqual((await client.query("SELECT context_config FROM agent_runs WHERE id = 'ordinary-run'")).rows[0].context_config, contextConfig);
        await client.query('SAVEPOINT legacy_text_column');
        await client.query('ALTER TABLE agent_runs ALTER COLUMN context_config TYPE TEXT USING context_config::text');
        await retirementMigration.upPg(client);
        await client.query("INSERT INTO agent_runs (id, user_id, goal, context_config) VALUES ('legacy-text-run', $1, '存量文本列任务', $2)",
            [admin.id, JSON.stringify({ project_id: retiredId })]);
        await assert.rejects(retirementMigration.upPg(client), { message: '仍有任务绑定独立项目空间，请先确认并处理绑定，再执行迁移。' });
        await client.query('ROLLBACK TO SAVEPOINT legacy_text_column');
        await client.query('RELEASE SAVEPOINT legacy_text_column');
    } finally {
        await client.query('ROLLBACK');
        client.release();
    }
});

test('退役后的个人数据导出和擦除仍可处理持续目标', async t => {
    const suffix = `${process.pid}-${Date.now()}`;
    const users = [];
    t.after(async () => {
        for (const user of users) await execute('DELETE FROM users WHERE id=?', [user.id]);
    });
    for (const name of ['owner', 'other']) {
        const user = await queryOne("INSERT INTO users(username,password_hash,status) VALUES (?,'hash','active') RETURNING id", [`retired-project-${name}-${suffix}`]);
        users.push(user);
        await execute('INSERT INTO agent_goals (id, user_id, title, goal) VALUES (?, ?, ?, ?)',
            [`goal-${name}-${suffix}`, user.id, name, '检查业务数据']);
    }
    const [owner, other] = users;
    const exportTitles = async user => {
        const data = await exportAgentPersonalData(user);
        assert.equal(Object.hasOwn(data, 'projects'), false);
        return data.goals.map(item => item.title);
    };
    assert.deepEqual(await exportTitles(owner), ['owner']);
    await deleteAgentPersonalData(owner);
    assert.deepEqual(await exportTitles(owner), []);
    assert.deepEqual(await exportTitles(other), ['other']);
});
