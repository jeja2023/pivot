'use strict';

const { currentRequestText, currentUserText, isPlanOnlyRequest } = require('./chat-request-constraints');
const { buildChatAgentMetadata } = require('./chat-agent-bridge');
const { resolveModelTaskTokenBudget } = require('./agent-token-policy');
const { MAX_CHAT_AGENT_GOAL_LENGTH } = require('./agent-validators');
const { blenderDefinitions } = require('./local-blender-tools');

const command = /^(?:\/task\s+)?@blender(?=\s|$)/i;
const toolNames = new Set(blenderDefinitions().map(tool => 'mcp.0.' + tool.name));

function isBlenderCommand(content) {
    return typeof content === 'string' && command.test(content.trim());
}

function isBlenderChat(bridge) {
    return bridge?.source === 'chat_blender' && bridge.application === 'blender';
}

function isBlenderTool(tool) {
    return tool.source === 'mcp' && tool.serverType === 'blender' && toolNames.has(tool.name);
}

// 只从本轮显式指令收窄可选操作。尺寸、材质等参数由模型按实时契约填写，仍需本人批准。
function requestedOutputs(text, previous) {
    const outputs = new Set();
    const inspect = /检查|查看|读取|列出|分析|inspect/i.test(text);
    const edit = /修改|调整|改成|改为|更改|替换|换成|revise/i.test(text);
    const revise = edit && (!previous || inspect || /场景|副本|网格|\.blend\b/i.test(text));
    if (inspect || revise) outputs.add('inspect');
    if (revise) outputs.add('revise');
    if (/预览|渲染|\b(?:png|render)\b/i.test(text)) outputs.add('png');
    for (const match of text.matchAll(/\b(glb|obj|stl)\b/gi)) outputs.add(match[1].toLowerCase());
    if (!revise && /(?:生成|创建|新建|另存|保存|输出|导出).{0,16}\bblend\b/i.test(text)) outputs.add('blend');
    if (!outputs.size && edit && previous) outputs.add(previous.output);
    if (!outputs.size && /新建|生成|创建|制作|建模|画|搭建|做|create|build/i.test(text)) outputs.add('blend');
    return [...outputs];
}

async function previousModel(sessionId, userId, expectedId) {
    const turns = require('../repositories/chat-conversation-turns');
    const run = expectedId
        ? await require('../repositories/agent-runs').getRunForUser(expectedId, userId)
        : (await turns.listSessionTasks(sessionId, userId)).find(item => isBlenderChat(item.metadata?.chatBridge));
    if (run?.status !== 'completed' || run.session_id !== sessionId || !isBlenderChat(run.metadata?.chatBridge)) return null;
    const { blenderRecipe, taskVerification, chatBridge } = run.metadata;
    if (!blenderRecipe?.parameters?.shape || taskVerification?.outcomeStatus !== 'verified'
        || taskVerification.semanticVerification?.verifier !== 'blender_receipts' || !taskVerification.semanticVerification.passed
        || !await turns.readTaskSource(run.id, userId)) return null;
    const output = chatBridge.blenderOutputs.at(-1);
    return { id: run.id, output: output === 'exr' ? 'png' : output, parameters: blenderRecipe.parameters };
}

function outputTool(output) {
    const action = { blend: 'create', png: 'render', exr: 'render', inspect: 'inspect', revise: 'revise' }[output] || 'export';
    return 'mcp.0.blender.' + action;
}

async function resolveBlenderTurn(state, user, enabled) {
    const { modelContent, visibleContent, routeOverrides, mcpToolAllowlist } = state;
    const clarify = question => ({ action: 'clarify', reasonCode: 'blender_input_required', question });
    if (modelContent !== visibleContent || currentUserText(modelContent) !== modelContent) {
        return clarify('请单独发送 Blender 文字要求。检查或修改 .blend 文件时，请在本机选择原文件。');
    }
    const objective = modelContent.replace(command, '').trim();
    const text = currentRequestText(objective);
    if (!text) return clarify('请在 @blender 后说明要检查的场景或建模要求，例如“生成蓝色长方体，尺寸 2、3、4，导出 GLB”。');
    if (modelContent.length > MAX_CHAT_AGENT_GOAL_LENGTH) return clarify('建模要求过长，请拆分后重试。');
    const advice = /怎么|怎样|如何|为什么|什么是|是什么|解释|说明一下|介绍|请问|教程|能否|是否|区别|哪个|[?？]$|[吗呢]。?$|\b(?:how|why|explain)\b/i;
    const prohibited = /(?:不要|不用|无需|别|禁止|暂不|不必|不允许|不能)(?:实际|直接)?(?:执行|操作|启动|调用|建模|生成|渲染|导出|保存|修改|写入)|\b(?:do not|don't|without)\b/i;
    if (isPlanOnlyRequest(objective) || advice.test(text) || prohibited.test(text)) {
        return { action: 'plan_only', reasonCode: 'blender_advice' };
    }
    let workspace;
    if (state.modelingScene !== undefined) {
        try {
            await require('./modeling-3d').assertEnabled();
            const { parameters, selected, output, still, includeBlend, ...extra } = state.modelingScene;
            if (Object.keys(extra).length) throw new Error();
            require('./local-blender-tools').validateModelParameters(parameters, !still);
            if (!Number.isInteger(selected) || selected < 0 || selected > (parameters.parts?.length || 0)) throw new Error();
            if (still !== undefined) {
                if (!require('./modeling-3d').stillEnabled()) return clarify('本机静帧已关闭，请改用 PNG 预览或联系管理员。');
                if (!['png', 'exr'].includes(output) || still.format !== output || typeof includeBlend !== 'boolean') throw new Error();
            } else if (includeBlend !== undefined || output !== undefined && !['png', 'blend', 'glb', 'stl', 'obj'].includes(output)) throw new Error();
            if (output !== undefined && objective !== '三维建模 · 输出 ' + output.toUpperCase() + (includeBlend ? ' + BLEND' : '')) throw new Error();
            workspace = { parameters, selected, output, ...(still ? { still, includeBlend } : {}) };
        } catch (error) {
            return clarify(error.code === 'APP_DISABLED' ? '三维建模已关闭，请联系管理员。' : '场景或输出参数无效，请返回三维建模检查。');
        }
    }
    const reuse = /^(?:请|帮我|再|继续|然后|把它|将它|\s)*(?:导出|另存|保存|渲染|预览|输出)(?:为|成|一份|一下|模型|预览图?|文件|格式|并|和|及|再|导出|[。.,，、\s]|glb|obj|stl|png|blend)*$/i.test(text);
    const followUp = reuse || /改成|改为|修改|调整|换成|上一个|刚才|之前的|这个模型|这个物体/.test(text);
    const previous = workspace ? { output: 'blend' } : enabled && state.blenderMode && followUp ? await previousModel(state.sessionId, user.id) : null;
    if (enabled && state.blenderMode && reuse && !previous) {
        return clarify('当前对话没有可复用的已完成模型，请先说明形状、尺寸和颜色。');
    }
    if (!workspace?.still && /\bexr\b|静帧|\b4k\b/i.test(text)) return clarify('请在三维建模工作台选择静帧档位，并核对当前机位后提交。');
    const outputs = workspace?.output ? [workspace.output, ...(workspace.includeBlend ? ['blend'] : [])] : requestedOutputs(text, previous);
    if (outputs.includes('inspect') && outputs.some(output => !['inspect', 'revise'].includes(output))) {
        return clarify('现有场景仅支持检查和修改网格副本。渲染或导出会新建模型，请单独发送建模参数。');
    }
    if (/(?:导出|export)/i.test(text) && !outputs.some(output => ['glb', 'obj', 'stl', 'blend', 'png'].includes(output))) {
        return clarify('请说明导出格式，模型支持 GLB、OBJ 或 STL，工程文件为 .blend，预览为 PNG。');
    }
    if (!outputs.length) return state.blenderMode ? { action: 'plan_only', reasonCode: 'blender_advice' }
        : clarify('请说明要检查场景、新建模型、修改副本、渲染预览，还是导出 GLB、OBJ 或 STL。');
    if (!enabled) return clarify('聊天受控任务已关闭，请联系管理员在全局参数中开启“允许聊天启动受控任务”。');
    const tools = [...new Set(outputs.map(outputTool))];
    if (routeOverrides.excludeTools || tools.some(name => routeOverrides.excludedTools.includes(name)
        || (routeOverrides.tools.length && !routeOverrides.tools.includes(name))
        || (mcpToolAllowlist && !mcpToolAllowlist.includes(name)))) {
        return clarify('本轮工具选择未允许所需的 Blender 操作，请检查工具范围后重试。');
    }
    let catalog;
    try {
        catalog = await require('./agent-tool-catalog').formatToolList(user, { toolPolicy: 'all', toolAllowlist: tools });
    } catch (_) {
        return clarify('读取 Blender 工具失败，请刷新本机工具后重试。');
    }
    if (!tools.every(name => catalog.some(tool => isBlenderTool(tool) && tool.name === name))) {
        return clarify('当前账号没有可用的对应 Blender 工具。请确认桌面端在线，在本机授权中心授权 Blender 并刷新工具。');
    }
    if (workspace?.still) {
        const devices = catalog.find(tool => tool.name === outputTool(workspace.output)).input_schema?.renderDevices || [];
        const candidates = require('./blender-still').suitableDevices(devices, workspace.still, workspace.parameters);
        if (candidates.length !== 1 || devices.length !== 1) return clarify('静帧参数或设备能力不匹配，请只保留一台已授权的静帧设备在线，刷新连接后重新取景。');
        workspace.deviceId = candidates[0].deviceId;
    }
    return { action: 'agent_run', application: 'blender', reasonCode: 'explicit_blender', objective, tools, outputs,
        ...(workspace && !outputs.includes('inspect') ? { workspace, reuseParameters: !!workspace.output || reuse }
            : previous?.id && !outputs.includes('inspect') ? { previousModelId: previous.id, reuseParameters: reuse } : {}) };
}

async function createBlenderHandoff({ user, sessionId, userMessageId, visibleContent, modelCfg, sessionMessages,
    sessionSystemPrompt, agentRunFactory, automaticExecution: decision, turn }) {
    if (!userMessageId) throw Object.assign(new Error('原始消息尚未保存，请重试。'), { code: 'CHAT_SOURCE_REQUIRED' });
    const maxTokenBudget = resolveModelTaskTokenBudget(modelCfg);
    const maxSteps = decision.outputs.length + 1;
    const metadata = buildChatAgentMetadata({
        source: 'chat_blender', userMessageId, sessionId, visibleContent, currentContent: decision.objective,
        history: sessionMessages.filter(message => Number(message.id) !== Number(userMessageId)),
        systemPrompt: sessionSystemPrompt, mcpEnabled: true, mcpToolAllowlist: decision.tools
    });
    metadata.chatBridge.application = 'blender';
    metadata.chatBridge.blenderOutputs = decision.outputs;
    if (decision.workspace) {
        metadata.chatBridge.modelingScene = decision.workspace;
        metadata.chatBridge.reuseParameters = decision.reuseParameters;
    }
    if (decision.previousModelId) {
        metadata.chatBridge.previousModelId = decision.previousModelId;
        metadata.chatBridge.reuseParameters = decision.reuseParameters;
    }
    const run = await agentRunFactory({
        user, sessionId, chatAgent: true, title: 'Blender · ' + decision.objective, goal: 'Blender ' + decision.objective,
        modelId: modelCfg.id, dedupeKey: 'chat:' + sessionId + ':' + userMessageId,
        maxSteps, maxTokenBudget, retryLimit: 0, budgetConfig: { max_steps: maxSteps, max_tokens_total: maxTokenBudget },
        ...(decision.workspace?.still ? { toolTimeoutMs: 600000 } : {}),
        toolPolicy: 'all', toolAllowlist: decision.tools, approvalPolicy: 'approve_all_mcp',
        networkPolicy: { enabled: false }, contextConfig: { mode: 'recent' },
        metadata: {
            ...metadata, autoPersonalSkill: false, conversationTaskId: turn?.id, conversationMessageIds: [userMessageId],
            capabilityConstraints: { excludeWeb: true, excludeKnowledge: true, excludeData: true, sourceMessageId: userMessageId },
            taskContract: { source: 'chat_blender', authorizationRef: 'user_message:' + userMessageId,
                deliverables: decision.outputs, acceptance: { requireSemanticVerification: true } }
        }
    });
    return { run, agentContext: {} };
}

module.exports = { isBlenderCommand, isBlenderChat, isBlenderTool, resolveBlenderTurn, createBlenderHandoff, outputTool, previousModel };
