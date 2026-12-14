'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { execute, queryOne } = require('../server/db/client');
const releases = require('../server/services/agent-releases');
const skills = require('../server/services/agent-skills');
const { searchSkillsForUser, describeSkillForUser } = require('../server/services/agent-skill-discovery');
const { createAgentRunFactory } = require('../server/services/agent-runtime/run-creation');
const { createRunLifecycle } = require('../server/services/agent-runtime/run-lifecycle');
const { preflightAgentRun } = require('../server/services/agent-preflight');
const { runs, schedules } = require('../server/services/agent-runtime');
const { skillPromptContext } = require('../server/services/agent-skill-contract');
const { buildFinalAnswerPrompt, buildPlannerMessages } = require('../server/services/agent-runtime/planner');

const skillInputs = { businessUnit: '业务单元-7859', includeDetails: false, threshold: 0 };
const inputs = { type: 'object', required: ['businessUnit'], properties: {
    businessUnit: { type: 'string' }, includeDetails: { type: 'boolean' }, threshold: { type: 'number' }
} };

test('总结保留结构化参数，参数超出模型预算时规划明确失败', () => {
    const context = skillPromptContext({ skillInputs, skillInstructions: '按指定口径汇总。' });
    const { messages } = buildFinalAnswerPrompt('汇总任务', [], context);
    assert.ok(messages.some(message => message.role === 'user' && message.content.includes(JSON.stringify(skillInputs))));
    const huge = skillPromptContext({ skillInputs: { businessUnit: '资料'.repeat(2000) } });
    assert.throws(() => buildPlannerMessages('汇总任务', [], [], 'standard', huge,
        { context_window_tokens: 1024, max_tokens: 800 }), { code: 'CONTEXT_LENGTH_EXCEEDED' });
});

async function fixture(t) {
    const user = await queryOne("INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','user','active') RETURNING *", ['skill_' + randomUUID()]);
    const history = [];
    const server = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const payload = JSON.parse(Buffer.concat(chunks));
        const verify = JSON.stringify(payload.messages).includes('coveredDeliverables');
        history.push({ verify, ...payload });
        const answer = '已按指定口径汇总。';
        const usage = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 };
        if (payload.stream) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: answer }, finish_reason: null }] }) + '\n\n');
            res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage }) + '\n\n');
            res.end('data: [DONE]\n\n');
        } else {
            const content = JSON.stringify(verify ? { passed: true, coveredDeliverables: [], missing: [] } : { action: 'final', answer });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage }));
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const env = ['AGENT_STREAMING_TOOLS', 'AGENT_NATIVE_TOOL_CALLS', 'ALLOW_SENSITIVE_OUTBOUND_URLS'].map(key => [key, process.env[key]]);
    t.after(async () => {
        for (const [key, value] of env) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await execute('DELETE FROM agent_skill_releases WHERE published_by=?', [user.id]);
        await execute('DELETE FROM agent_skills WHERE user_id=?', [user.id]);
        await execute('DELETE FROM agent_skill_versions WHERE created_by=?', [user.id]);
        await execute('DELETE FROM agent_runs WHERE user_id=?', [user.id]);
        await execute('DELETE FROM models WHERE user_id=?', [user.id]);
        await execute('DELETE FROM users WHERE id=?', [user.id]);
    });
    process.env.ALLOW_SENSITIVE_OUTBOUND_URLS = 'true';
    process.env.AGENT_NATIVE_TOOL_CALLS = 'enabled';
    const name = 'case-' + randomUUID();
    const model = await queryOne(`INSERT INTO models(user_id,name,url,api_key,model_name,status,supports_tool_calls,tool_call_mode)
        VALUES (?,?,?,'',?,'active',TRUE,'enabled') RETURNING id`, [user.id, name, 'http://127.0.0.1:' + server.address().port + '/v1', name]);
    async function publish(label, sourceRunId) {
        const manifest = { schemaVersion: 1, id: 'id-' + label, name: label, version: '1.0.0',
            capabilities: ['knowledge.search'], tools: ['rag.search'], inputs, outputs: {} };
        const version = await releases.createSkillVersion(user, { manifest, sourceRunId, instructions: '按指定口径汇总。', strictSpec: true });
        assert.ok((await releases.validateSkillVersion(version.id, user)).passed);
        const release = await releases.publishSkillVersion(version.id, user);
        return { releaseId: String(release.id), version: version.version, digest: version.digest };
    }
    const skillReference = await publish(name);
    return { user, history, publish, create: createAgentRunFactory(), config: { goal: '按所选部门汇总工作要求。', modelId: model.id, skillId: name, skillReference, skillInputs } };
}

test('两种规划和独立核验收到任务参数，异名技能重跑和续跑保留同一发布', async t => {
    const { user, history, create, config } = await fixture(t);
    const lifecycle = createRunLifecycle({
        ...require('../server/services/agent-validators'), ...require('../server/services/agent-runtime/metadata'),
        ...require('../server/services/agent-runs'), createAgentRun: create,
        isChatAgentRun: require('../server/services/chat-agent-bridge').isChatAgentRun,
        buildAgentResumeContext: require('../server/services/agent-checkpoints').buildAgentResumeContext,
        clampText: require('../server/services/agent-tool-runtime').clampText
    });
    for (const stream of [false, true]) {
        process.env.AGENT_STREAMING_TOOLS = String(stream);
        history.length = 0;
        const run = await create({ ...config, user, retryLimit: 0 });
        await runs.runAgent(run.id, user);
        const final = await queryOne('SELECT status,error_message FROM agent_runs WHERE id=?', [run.id]);
        assert.equal(final.status, 'completed', final.error_message);
        const plan = history.find(item => !item.verify);
        assert.equal(Boolean(plan.stream), stream);
        assert.ok(plan.messages.some(m => m.role === 'user' && m.content.includes(skillInputs.businessUnit)));
        const verification = history.find(item => item.verify);
        const data = JSON.parse(verification.messages.find(m => m.role === 'user').content);
        assert.deepEqual(data.skillInputs, skillInputs);
        const child = await (stream ? lifecycle.resumeAgentRun : lifecycle.rerunAgentRun)(run.id, user);
        assert.equal(child.metadata.skillName, config.skillId);
        assert.equal(child.metadata.skillId, 'id-' + config.skillId);
        assert.equal(String(child.metadata.skillReleaseId), config.skillReference.releaseId);
        assert.deepEqual(child.metadata.skillInputs, skillInputs);
    }
});

test('预检与任务及计划接纳一致，删除来源后目录与搜索同步失效，管理仍可追溯', async t => {
    const { user, create, config, publish } = await fixture(t);
    for (const [patch, code, reason] of [
        [{ skillInputs: {} }, 'AGENT_SKILL_INPUT_INVALID', /必填/],
        [{ skillReference: { ...config.skillReference, digest: '过期' } }, 'SKILL_REFERENCE_STALE', /变化/]
    ]) {
        const body = { ...config, name: '参数检查计划', frequency: 'manual', ...patch };
        for (const schedule of [false, true]) {
            const result = await preflightAgentRun(user, { ...body, schedule });
            assert.equal(result.status, 'blocked');
            assert.match(result.blockers.join(' '), reason);
        }
        await assert.rejects(create({ user, ...body }), { code });
        await assert.rejects(schedules.createAgentSchedule(user, body), { code });
    }
    assert.notEqual((await preflightAgentRun(user, config)).status, 'blocked');
    const source = await create({ user, ...config });
    await execute("UPDATE agent_runs SET status='completed' WHERE id=?", [source.id]);
    const name = 'derived-' + config.skillId;
    const reference = { ...await publish(name, source.id), name };
    assert.equal((await searchSkillsForUser(user, { query: name })).total, 1);
    await runs.softDeleteAgentRun(source.id, user);
    assert.equal((await searchSkillsForUser(user, { query: name })).total, 0);
    await assert.rejects(describeSkillForUser(user, reference), { code: 'SKILL_NOT_AVAILABLE' });
    assert.ok(!(await skills.listAgentSkillsForUser(user)).some(item => item.name === name));
    const row = (await skills.listAgentSkillsForUser(user, { includeDisabled: true })).find(item => item.name === name);
    assert.equal(row.status, 'disabled');
    assert.equal(row.sourceActive, false);
    await assert.rejects(skills.getAgentSkillExecutionContext(user, name, reference), /来源已撤回/);
});
