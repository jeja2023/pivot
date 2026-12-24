'use strict';

const scene = require('../../client/common/sandbox-model-scene');
const { validateModelParameters } = require('./local-blender-tools');
const { resolveAccessibleAnswerModelAsync } = require('./models');
const { callModelTextWithBudget } = require('./model-text-call');
const { currentRequestText, isPlanOnlyRequest } = require('./chat-request-constraints');
const { stillDevices } = require('./blender-still');
const incremental = require('./modeling-3d-assistant');

function stillEnabled() {
    return require('../config/env-registry').readTypedEnv('PIVOT_MODEL_LONG_RENDER');
}

function invalid(message, status = 400) {
    return Object.assign(new Error(message), { status, expose: true, code: 'MODELING_3D_INVALID' });
}

async function assertEnabled() {
    return require('./chat-application-intent').assertChatApplicationEnabled('modeling-3d');
}

async function readScene(user, runId) {
    if (!/^[\w-]{1,128}$/.test(runId)) throw invalid('无效的建模记录，请刷新对话。');
    const row = await require('../repositories/agent-runs').getRunForUser(runId, user.id);
    if (!row?.session_id) throw invalid('未找到可访问的建模记录。', 404);
    await require('./knowledge-run-access').assertRunKnowledgeAccess(runId, user);
    const model = await require('./chat-blender').previousModel(row.session_id, user.id, runId);
    if (!model) throw invalid('没有可打开的参数模型，请核对原对话和本机回执。', 404);
    // 只将已核验的几何带到工作台，单次输出使用的视角和灯光不写入项目。
    const { view: _view, lighting: _lighting, parts = [], ...first } = validateModelParameters(model.parameters);
    return { parameters: scene.create([first, ...parts]), sessionId: row.session_id };
}

async function capabilities(user) {
    const devices = await require('./agent-local-connector').listConnectorDevices(user);
    const online = devices.filter(device => device.grants.local_blender?.authorized);
    const enabled = require('./chat-route-config').getChatExecutionPolicy().agentExecutionEnabled;
    const renders = enabled && stillEnabled() ? stillDevices(online) : [];
    return { online: online.length, booleanTools: online.some(device => device.grants.local_blender.booleanVersion === 1),
        enabled, longRender: enabled && stillEnabled(), renderCaps: renders.length === 1 ? renders[0].renderCaps : null,
        ...(require('./modeling-3d-assets').enabled() ? { assets: true } : {}),
        ...(require('./modeling-3d-renders').enabled() ? { renderQueue: true } : {}),
        multiple: renders.length > 1 };
}

async function assist(user, input, signal, deps = {}) {
    const { messages, source } = await incremental.prepare(user, input);
    if (input.planner === 'film') {
        const plan = require('./modeling-3d-film').describeFilm(input.instruction);
        return incremental.suggestion(source, input, { operations: [{ op: 'buildFilm', plan }] },
            { answer: '已规划布景、人物与镜头，成片需要对照参考图复核。' });
    }
    if (input.planner === 'builtin') {
        const world = require('./modeling-3d-world');
        const plan = world.describe(input.instruction);
        return incremental.suggestion(source, input, { operations: [{ op: 'buildWorld', plan }] },
            { answer: '已规划六个地块及漫游路线，创建后可预览并导出。' });
    }
    const modelCfg = await (deps.model || resolveAccessibleAnswerModelAsync)(input.modelId, user);
    if (!modelCfg || modelCfg.secret_error) throw invalid('当前模型不可用，请在对话中选择可用模型后重试。', 403);
    const thinkingEffort = ['off', 'low', 'high', 'xhigh'].includes(String(input.thinkingEffort || '').trim().toLowerCase())
        ? String(input.thinkingEffort).trim().toLowerCase()
        : '';
    const result = await (deps.call || callModelTextWithBudget)({ modelCfg, messages, user, signal, source: 'modeling_3d',
        maxTokens: 4096, temperature: 0.1, jsonObject: true, thinkingEffort });
    let value;
    try { value = JSON.parse(result.content); } catch { value = null; }
    if (!value || result.truncated || typeof value.answer !== 'string' || !value.answer.trim()) throw invalid('建模建议不完整，请简化要求后重试。', 422);
    const reply = { answer: value.answer.trim().slice(0, 2500) };
    const text = currentRequestText(input.instruction).replace(/^(?:请问|麻烦问一下)[，,\s]*/u, '');
    if (isPlanOnlyRequest(input.instruction) || /(?:不要|先别|禁止|无需|不用)(?:实际|直接)?(?:操作|改|执行|生成|导出|保存|创建|动手)|^(?:如何|怎样|怎么|为什么|解释|能否解释|是否支持|支持哪些)|(?:可行吗|能实现吗|可以吗|支持吗|是多少)[?？]?$/u.test(text)) return reply;
    if (!input.create) await require('./modeling-3d-projects').currentScene(user, input.projectId, input.baseRevision);
    return incremental.suggestion(source, input, value, reply);
}

module.exports = { assertEnabled, capabilities, readScene, assist, stillEnabled };
