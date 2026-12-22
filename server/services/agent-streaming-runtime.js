const { getBeijingTimestamp } = require('../time');
const { callModelStreamingWithTools, recordAgentModelUsage, resolveAgentPlanningThinking } = require('./agent-model');
const { buildAgentToolSchemas } = require('./agent-tool-catalog');
const { normalizeMaxSteps } = require('./agent-validators');
const { runOperation, checkOperationApproval } = require('./agent-runtime/run-operation');
const { buildAssistantToolMessage, buildToolResultMessage } = require('./streaming-tools');
const { agentToolStepId } = require('./agent-tool-call-identity');
const { compactToolOutputForModel, executeToolByName, findAgentToolByName } = require('./agent-tool-runtime');
const { recordAgentToolCall } = require('./agent-tool-audit');
const { buildAgentAuditFields, buildWorldStatePrompt } = require('./agent-step-context');
const { executeToolCallsInOrder } = require('./agent-tool-scheduler');
const { fitMessagesToContextBudget } = require('./context-budget');
const { sanitizeUserVisibleText } = require('../llm');
const {
    classifyNativeToolCallError,
    recordNativeToolCallCapability,
    shouldUseNativeToolCalls
} = require('./model-tool-call-capabilities');
const { finalizeDelivery, finishLimitedDelivery } = require('./agent-runtime/run-delivery');
const { recordPlannerModelEvent } = require('./agent-runtime/planning-lifecycle');
const { observationMessages } = require('./agent-runtime/planner');
const { createAgentEventBatchWriter } = require('./agent-event-batch-writer');
const { createSnapshotWriter } = require('./realtime-stream-snapshot');
const { getDeploymentProfile } = require('./deployment-profile');
const { publishHint } = require('./realtime-hints');

const MAX_STREAM_AUDIT_SNAPSHOTS = Math.min(
    Math.max(Number.parseInt(process.env.AGENT_EVENT_MAX_SNAPSHOTS || '64', 10) || 64, 8),
    256
);
const STREAM_UI_SAMPLE_INTERVAL_MS = 100;
const STREAM_AUDIT_SAMPLE_INTERVAL_MS = 400;
const STREAM_AUDIT_MIN_GROWTH = 800;

function createStreamingSnapshotSampler({
    maxAuditSnapshots = MAX_STREAM_AUDIT_SNAPSHOTS,
    uiIntervalMs = STREAM_UI_SAMPLE_INTERVAL_MS,
    auditIntervalMs = STREAM_AUDIT_SAMPLE_INTERVAL_MS,
    auditMinGrowth = STREAM_AUDIT_MIN_GROWTH
} = {}) {
    let lastUiAt = null;
    let lastUiLength = 0;
    let lastAuditAt = null;
    let lastAuditLength = 0;
    let lastAuditSignature = '';
    let auditCount = 0;
    let auditOverflow = false;

    const signatureOf = snapshot => JSON.stringify({
        content: String(snapshot?.content || ''),
        partialToolCalls: Array.isArray(snapshot?.partialToolCalls) ? snapshot.partialToolCalls : [],
        finishReason: snapshot?.finishReason || ''
    });

    function sampleUi(snapshot, now = Date.now()) {
        if (!snapshot) return false;
        const contentLength = String(snapshot.content || '').length;
        const changedEnough = Math.abs(contentLength - lastUiLength) >= 120;
        if (lastUiAt !== null && now - lastUiAt < uiIntervalMs && !changedEnough) return false;
        lastUiAt = now;
        lastUiLength = contentLength;
        return true;
    }

    function sampleAudit(snapshot, { completed = false, now = Date.now() } = {}) {
        if (!snapshot) return null;
        const signature = signatureOf(snapshot);
        if (!completed && signature === lastAuditSignature) return null;
        const contentLength = String(snapshot.content || '').length;
        const toolCount = Array.isArray(snapshot.partialToolCalls) ? snapshot.partialToolCalls.length : 0;
        const changedEnough = Math.abs(contentLength - lastAuditLength) >= auditMinGrowth;
        const toolChanged = signature !== lastAuditSignature && toolCount > 0;
        const timeReached = lastAuditAt === null || now - lastAuditAt >= auditIntervalMs;
        const isKeySnapshot = completed || auditCount === 0 || changedEnough || toolChanged || Boolean(snapshot.finishReason) || timeReached;
        if (!isKeySnapshot) return null;
        // Reserve the final slot so every step has a durable terminal snapshot.
        if (!completed && auditCount >= Math.max(Number(maxAuditSnapshots) - 1, 1)) {
            auditOverflow = true;
            return null;
        }
        if (completed && auditCount >= Number(maxAuditSnapshots)) {
            auditOverflow = true;
            return { replaceLast: true, overflow: true };
        }
        lastAuditSignature = signature;
        lastAuditAt = now;
        lastAuditLength = contentLength;
        auditCount += 1;
        return { replaceLast: false, overflow: auditOverflow, index: auditCount };
    }

    return {
        sampleUi,
        sampleAudit,
        getAuditCount: () => auditCount,
        didOverflow: () => auditOverflow
    };
}

// v0.0.49 开始支持 Agent 运行中的流式工具调用。
function isStreamingToolsEnabled(modelCfg = {}, env = process.env) {
    const legacySwitch = String(env.AGENT_STREAMING_TOOLS || '').trim().toLowerCase();
    if (['0', 'false', 'disabled', 'off'].includes(legacySwitch)) return false;
    return shouldUseNativeToolCalls(modelCfg, env);
}

// 流式模式会把 Agent 工具转换成 OpenAI tools 格式，供 tool_calls 直接调用。
// 如果流式调用没有完成整次运行，返回 { completed: false }，交给 JSON 规划器兜底。
async function tryRunAgentStreaming({ run, user, modelCfg, toolList, plannerToolList = toolList, toolDiscoveryState = null, plannerToolNames = null, runId, deadline, planningDeadline = deadline, assertRunWithinBudget, assertRunNotCancelled, observations, taskTransactionId = '', chatContext = {}, escalateAnswer = null }, deps) {
    let roundsUsed = 0;
    let finalizingAnswer = false;
    try {
        const callStreamingModel = deps.callModelStreamingWithTools || callModelStreamingWithTools;
        const executeTool = deps.executeToolByName || executeToolByName;
        const compactToolOutput = deps.compactToolOutputForModel || compactToolOutputForModel;
        const recordToolCall = deps.recordAgentToolCall || recordAgentToolCall;
        const recordUsage = deps.recordAgentModelUsage || recordAgentModelUsage;
        const recordToolCallCapability = deps.recordNativeToolCallCapability || recordNativeToolCallCapability;
        const taskBudget = deps.taskBudget || null;
        const tools = buildAgentToolSchemas(plannerToolList);
        const workspaceGuidance = require('./local-workspace-connector-tools').workspacePlanningGuidance(toolList);
        const project = require('./agent-runtime/metadata').getRunMetadata(run);
        const systemPrompt = project.workspaceTurn ? require('./workspace-turn-policy').guidance(project) +
            '\n需要时使用 tool_calls 直接调用工具，其他情况直接答复。' : `你是 Pivot Agent。目标：${run.goal || ''}

需要时使用 tool_calls 调用工具；否则提供最终答案。返回结构化的工具输入 JSON。

工具采用渐进式发现：先 tools.search 找候选；再对选中的 toolRef 调 tools.describe 阅读完整 Schema、风险和权限；最后才可 tools.execute。不得猜测工具名或跳过 describe。

文档生成 PPT 必须完整读取来源、规划整份逐页内容，再搜索 presentation.create 生成可编辑 PPTX；presentation.export 导出已有 PPT 或单页 SVG/PNG。正文 IR 的 artifact.render 不能生成 PPTX 或把段落直接转图片，单独 SVG 源码使用 diagram.render_svg。不得把大纲、单页示例或 SVG 代替完整 PPTX 宣告完成，先检查返回页数、版式和文件登记结果。

本轮若已提供知识库检索结果，先判断现有证据是否足够；足够时直接回答，仅在缺少依据时补充检索。资料未覆盖的部分明确说明缺少依据，不得反复规划或重复检索同一问题来填补缺口。

【重要语言规则】你的思考、推理和所有输出必须使用中文。禁止使用英文提纲或英文推理过程。
${workspaceGuidance || '不得声称已经把文件写入用户电脑；只有用户明确点击保存并收到交付结果后，才能说明文件已保存。生成代码时请输出代码，并提示用户使用代码块中的“保存到本机”。'}`;

        const history = Array.isArray(chatContext.chatHistory)
            ? chatContext.chatHistory
                .filter(message => ['user', 'assistant'].includes(String(message?.role || '').toLowerCase()))
                .map(message => ({ role: String(message.role).toLowerCase(), content: message.content }))
            : [];
        const chatAgent = chatContext.chatAgent && typeof chatContext.chatAgent === 'object' ? chatContext.chatAgent : null;
        const sessionSystemPrompt = chatAgent?.systemPrompt
            ? `${systemPrompt}\n\n当前会话系统提示词：${String(chatAgent.systemPrompt).slice(0, 12000)}`
            : systemPrompt;
        const systemWithGuidance = guidance => sessionSystemPrompt + (guidance ? '\n\n' + guidance : '') + (chatContext.skillInstructions
            ? `\n\n当前技能工作要求：\n${String(chatContext.skillInstructions)}` : '');
        let effectiveSystemPrompt = systemWithGuidance(chatContext.executionGuidance);
        const contextMessages = [
            chatContext?.taskWorkingState ? { role: 'user', content: require('./agent-working-state').buildWorkingStatePrompt(chatContext.taskWorkingState, { coveredGoal: run.goal }) } : null,
            chatContext?.longTermMemoryContext ? { role: 'user', content: typeof chatContext.longTermMemoryContext === 'object' ? String(chatContext.longTermMemoryContext.content || '') : String(chatContext.longTermMemoryContext) } : null,
            !chatContext?.longTermMemoryContext && chatAgent?.memoryContext ? { role: 'user', content: typeof chatAgent.memoryContext === 'object' ? String(chatAgent.memoryContext.content || '') : String(chatAgent.memoryContext) } : null,
            chatAgent?.ragContext ? { role: 'user', content: typeof chatAgent.ragContext === 'object' ? String(chatAgent.ragContext.content || '') : String(chatAgent.ragContext) } : null
        ].filter(Boolean);
        let workingStateMessage = chatContext?.taskWorkingState ? contextMessages[0] : null;
        const resumeContext = deps.getRunMetadata?.(run)?.resumeContext;
        if (resumeContext?.previousError || resumeContext?.previousAnswer) {
            contextMessages.push({ role: 'user', content: `PIVOT_PREVIOUS_RESULT_BEGIN\n以下为上次执行结果和验收反馈，仅作续跑参考。结合本轮新指令修复缺口，不要重复已经完成的工作。\n${JSON.stringify({ answer: resumeContext.previousAnswer || '', error: resumeContext.previousError || '' })}\nPIVOT_PREVIOUS_RESULT_END` });
        }
        contextMessages.push(...require('./agent-goal-context').goalContextMessages(chatContext.goalContext));
        if (chatContext.skillInputMessage) contextMessages.push(chatContext.skillInputMessage);
        const currentMessageParts = Array.isArray(chatAgent?.currentMessage?.content)
            ? chatAgent.currentMessage.content.filter(part => part && typeof part === 'object')
            : [];
        const currentMediaParts = currentMessageParts.filter(part => part.type === 'image_url' || part.type === 'input_image');
        const currentContent = currentMessageParts.length
            ? [
                { type: 'text', text: run.goal || '' },
                ...(currentMediaParts.length ? currentMediaParts : currentMessageParts)
            ]
            : run.goal || '';
        const workspaceOutputs = new Map(), workspaceInstructions = new Map();
        const conversation = [
            { role: 'system', content: effectiveSystemPrompt },
            ...history,
            ...contextMessages,
            // 流式续跑也必须看到检查点中的既有结果和控制要求，避免恢复后重新从头检索。
            ...observationMessages(observations, project.workspaceTurn),
            { role: 'user', content: currentContent }
        ];
        // step_index also belongs to tool/control records; use the explicit
        // resume cursor instead of counting persisted rows as planning rounds.
        const lastStep = Math.max(Number(run.resume_from_step || 0) || 0, 0);
        let previousWorldState = null;
        const maxSteps = normalizeMaxSteps(run.max_steps, run.run_mode);
        const sliceEndStep = lastStep + (taskBudget?.remainingSegmentRounds?.() ?? maxSteps);
        roundsUsed = lastStep;
        let capabilityRecorded = false;
        let budgetHint = null;
        let planningKnowledgeRevision = 0;
        for (let step = lastStep + 1; step <= sliceEndStep; step += 1) {
            const currentMetadata = require('./agent-validators').parseJsonObject(run.metadata) || {};
            if (currentMetadata.workspaceTarget) await require('./workspace-project-bindings').requireTarget(user, currentMetadata.workspaceTarget);
            if (currentMetadata.workspaceTurn) await deps.updateRun(runId, { status: 'planning', updated_at: getBeijingTimestamp() });
            await require('./agent-runtime/execution-budget').beginPlanningRound(taskBudget);
            roundsUsed = step;
            assertRunWithinBudget();
            await assertRunNotCancelled(runId);
            await require('./agent-knowledge-boundary').assertAgentKnowledgeCurrent({ run, user, observations }, deps);
            const plannedKnowledgeRevision = require('./chat-knowledge-revision').knowledgeScopeRevision(run);
            if (plannedKnowledgeRevision !== planningKnowledgeRevision) {
                const metadata = require('./agent-validators').parseJsonObject(run.metadata) || {};
                workingStateMessage = { role: 'user', content: require('./agent-working-state').buildWorkingStatePrompt(metadata.workingState || {}, { coveredGoal: run.goal }) };
                conversation.splice(1, conversation.length - 1, workingStateMessage, ...observationMessages(observations),
                    { role: 'user', content: `资料范围已更新，仅使用当前范围重新检索并完成任务。${JSON.stringify(metadata.chatKnowledgeScope.scope)}` });
                budgetHint = null;
                planningKnowledgeRevision = plannedKnowledgeRevision;
            }
            const controlMessages = await deps.pollAgentControlMessages?.(runId, user, { limit: 20 });
            if (taskBudget?.planningHint) {
                if (budgetHint) budgetHint.content = taskBudget.planningHint();
                else { budgetHint = { role: 'system', content: taskBudget.planningHint() }; conversation.push(budgetHint); }
            }
            if (Array.isArray(controlMessages)) {
                const observedIds = new Set(observations.filter(item => item.type === 'agent_control').map(item => item.messageId));
                observations.push(...controlMessages.filter(message => !observedIds.has(message.message_id)).map(message => ({
                    type: 'agent_control', messageId: message.message_id, messageType: message.message_type,
                    fromRunId: message.from_run_id || '', payload: message.payload
                })));
                controlMessages.forEach(message => conversation.push({
                    role: 'user',
                    content: `PIVOT_AGENT_CONTROL_BEGIN\n${JSON.stringify({
                        messageId: message.message_id,
                        messageType: message.message_type,
                        fromRunId: message.from_run_id || '',
                        payload: message.payload || {}
                    })}\nPIVOT_AGENT_CONTROL_END`
                }));
                if (controlMessages.length) {
                    if (currentMetadata.verificationPolicy) {
                        run.metadata = (await deps.getRunForUser(runId, user)).metadata;
                        const latest = require('./agent-runtime/metadata').getRunMetadata(run);
                        chatContext.executionGuidance = require('./agent-verification-policy').executionGuidance(latest);
                        effectiveSystemPrompt = systemWithGuidance(chatContext.executionGuidance);
                    }
                    if (currentMetadata.workspaceTurn) {
                        const metadata = require('./agent-runtime/metadata').getRunMetadata(run);
                        const policy = require('./workspace-turn-policy');
                        effectiveSystemPrompt = policy.guidance(metadata) + '\n需要时使用 tool_calls 直接调用工具，其他情况直接答复。';
                        for (let index = tools.length - 1; index >= 0; index--) {
                            if (!policy.permitted(metadata, tools[index].name, {}, true)) tools.splice(index, 1);
                        }
                    }
                    deps.publishUserEvent(user.id, 'agent.streaming', {
                        runId,
                        step,
                        content: '',
                        partialToolCalls: [],
                        controlMessage: '已接收你的新指令，正在调整后续执行。'
                    });
                }
            }
            const stepContext = await deps.captureStepContext?.({
                run,
                user,
                turnId: `${runId}:turn:${step}`,
                stepIndex: step,
                modelCfg,
                toolList: plannerToolList,
                previousWorldState,
                contextConfig: run.context_config || {},
                policy: { toolPolicy: run.tool_policy, toolAllowlist: run.tool_allowlist, approvalPolicy: run.approval_policy, networkPolicy: run.network_policy },
                deadline,
                signal: deps.signal
            });
            previousWorldState = stepContext?.worldState || previousWorldState;
            await deps.recordAgentEvent?.({
                runId,
                userId: user.id,
                turnId: stepContext?.turnId || `${runId}:turn:${step}`,
                stepIndex: step,
                type: 'step.context_captured',
                payload: buildAgentAuditFields(stepContext || {}, { entrypoint: 'agent', purpose: 'agent_streaming_context_captured' }),
                eventKey: stepContext?.contextHash || ''
            });
            conversation[0] = {
                role: 'system',
                content: `${effectiveSystemPrompt}\n\n${buildWorldStatePrompt(stepContext?.worldState || {}, { injection: stepContext?.worldStateInjection })}`
            };
            await deps.updateRun(runId, { last_heartbeat_at: getBeijingTimestamp(), updated_at: getBeijingTimestamp() });
            const stepStart = Date.now();
            let lastStreamingHeartbeatAt = stepStart;
            const touchStreamingHeartbeat = () => {
                const now = Date.now();
                if (now - lastStreamingHeartbeatAt < 10_000) return;
                lastStreamingHeartbeatAt = now;
                Promise.resolve(deps.updateRun(runId, {
                    last_heartbeat_at: getBeijingTimestamp(),
                    updated_at: getBeijingTimestamp()
                })).catch(() => {});
            };
            const modelSpanId = await deps.startAgentTraceSpan?.(runId, {
                type: 'model',
                name: `流式规划模型调用 #${step}`,
                input: { messageCount: conversation.length, toolCount: tools.length, model: modelCfg.name || modelCfg.model_name || modelCfg.id },
                details: { purpose: 'agent_planner_streaming', step },
                contextHash: stepContext?.contextHash || ''
            });
            let persistedContentLength = 0;
            const snapshotSampler = createStreamingSnapshotSampler();
            const sharedSnapshots = createSnapshotWriter({ runId, userId: user.id, leaseOwner: run.realtimeLeaseOwner, leaseEpoch: run.realtimeLeaseEpoch,
                enabled: getDeploymentProfile().requestedMode === 'multi_node', notify: publishHint, publishLocal: deps.publishUserEvent });
            const deltaEvents = createAgentEventBatchWriter({
                recordBatch: deps.recordAgentEventBatch,
                recordOne: deps.recordAgentEvent,
                onFailure: ({ failed, attempted }) => deps.logger?.warn({ runId, failed, attempted }, 'Agent 流式审计事件写入失败')
            });
            const recordDelta = (snapshot, { completed = false } = {}) => {
                if (currentMetadata.verificationPolicy || require('./knowledge-output-guard').holdKnowledgeOutput(run, observations)) return;
                const content = String(snapshot?.content || '');
                const partialToolCalls = Array.isArray(snapshot?.partialToolCalls) ? snapshot.partialToolCalls : [];
                const sampled = snapshotSampler.sampleAudit(snapshot, { completed });
                if (!sampled) return;
                const contentDelta = content.slice(persistedContentLength);
                persistedContentLength = content.length;
                const eventDeltaIndex = sampled.index || snapshotSampler.getAuditCount();
                const eventDeltaOverflow = sampled.overflow;
                const eventKey = `model:${stepContext?.contextHash || step}:delta:${eventDeltaIndex}`;
                deltaEvents.push({
                            runId,
                            userId: user.id,
                            turnId: stepContext?.turnId || `${runId}:turn:${step}`,
                            stepIndex: step,
                            type: 'model.delta',
                            stepContext,
                            entrypoint: 'agent',
                            payload: {
                                purpose: 'agent_planner_streaming',
                                deltaIndex: eventDeltaIndex,
                                contentDelta,
                                partialToolCalls,
                                finishReason: snapshot?.finishReason || null,
                                completed,
                                deltaOverflow: eventDeltaOverflow,
                                contextHash: stepContext?.contextHash || ''
                            },
                            eventKey
                });
            };
            const emitDelta = (snapshot) => {
                if (!snapshot) return;
                touchStreamingHeartbeat();
                if (currentMetadata.verificationPolicy || require('./knowledge-output-guard').holdKnowledgeOutput(run, observations)) return;
                if (!snapshotSampler.sampleUi(snapshot)) return;
                recordDelta(snapshot);
                const visibleSnapshot = {
                    runId,
                    step,
                    content: sanitizeUserVisibleText(snapshot.content || ''),
                    partialToolCalls: snapshot.partialToolCalls || [],
                    finishReason: snapshot.finishReason || null
                };
                sharedSnapshots.push(visibleSnapshot);
                if (!sharedSnapshots.publishesLocally()) deps.publishUserEvent(user.id, 'agent.streaming', visibleSnapshot, { crossNode: false });
            };
            let result;
            const streamingUsageRef = {};
            let usageResult = null;
            if (currentMetadata.workspaceTurn && conversation.length > 36) {
                conversation.splice(1, conversation.length - 1, ...observationMessages(observations, currentMetadata.workspaceTurn),
                    { role: 'user', content: currentContent }, ...[budgetHint].filter(Boolean));
                workspaceOutputs.clear();
                workspaceInstructions.clear();
            }
            let conversationForModel = fitMessagesToContextBudget(conversation, modelCfg);
            if (conversationForModel.metadata?.unbounded) {
                const fallbackContextWindow = Math.max(Number.parseInt(process.env.AGENT_CONTEXT_WINDOW_TOKENS || process.env.AGENT_STREAM_CONTEXT_WINDOW_TOKENS || '32768', 10) || 32768, 8192);
                conversationForModel = fitMessagesToContextBudget(conversation, modelCfg, { contextWindowTokens: fallbackContextWindow });
            }
            conversationForModel = conversationForModel.messages;
            require('./agent-skill-contract').assertSkillContextPreserved(chatContext, conversationForModel);
            require('./agent-goal-context').assertGoalContextPreserved(conversation, conversationForModel);
            const providerEvents = [];
            const modelRequestTimeoutMs = Math.max(planningDeadline - Date.now(), 1_000);
            try {
                try {
                    await deps.recordAgentEvent?.({
                        runId,
                        userId: user.id,
                        turnId: stepContext?.turnId || `${runId}:turn:${step}`,
                        stepIndex: step,
                        type: 'model.requested',
                        payload: { ...buildAgentAuditFields(stepContext || {}, { entrypoint: 'agent', purpose: 'agent_streaming_requested' }), messageCount: conversationForModel.length, toolCount: tools.length },
                        eventKey: `model:${stepContext?.contextHash || step}:requested`
                    });
                } catch (_) {}
                await recordPlannerModelEvent('requested', {
                    runId, user, turnId: stepContext?.turnId || `${runId}:turn:${step}`, step, stepContext, model: modelCfg,
                    purpose: 'agent_streaming_requested', messageCount: conversationForModel.length,
                    recordEvent: async () => {}, buildAuditFields: deps.buildAgentAuditFields || buildAgentAuditFields
                });
                result = await deps.withTimeout(
                    signal => callStreamingModel(modelCfg, conversationForModel, tools, {
                        budget: taskBudget, usageRef: streamingUsageRef, source: 'agent_planner_streaming', taskId: runId,
                        onProviderMessages: deps.recordPlannerMemoryUsage,
                        refreshMemoryMessages: deps.refreshMemoryMessages,
                        temperature: 0.2,
                        enableThinking: resolveAgentPlanningThinking(modelCfg),
                        timeoutMs: modelRequestTimeoutMs,
                        onProgress: ({ phase, timing }) => {
                            Promise.resolve(deps.recordAgentEvent?.({
                                runId,
                                userId: user.id,
                                turnId: stepContext?.turnId || `${runId}:turn:${step}`,
                                stepIndex: step,
                                type: 'model.progress',
                                payload: {
                                    ...buildAgentAuditFields(stepContext || {}, { entrypoint: 'agent', purpose: 'agent_streaming_progress' }),
                                    phase,
                                    timing
                                },
                                eventKey: `model:${stepContext?.contextHash || step}:progress:${phase}`
                            })).catch(() => {});
                        },
                        onDelta: emitDelta,
                        onProviderEvent: event => {
                            if (providerEvents.length < 256) providerEvents.push(event);
                        },
                        user,
                        signal
                    }),
                    modelRequestTimeoutMs,
                    '流式工具规划',
                    { signal: deps.signal || null }
                );
                recordDelta({
                    content: result?.content || '',
                    partialToolCalls: (result?.toolCalls || []).map(c => ({ id: c.id, name: c.name, argumentsRaw: c.argumentsRaw })),
                    finishReason: result?.finishReason || null
                }, { completed: true });
                await deltaEvents.finish();
                if (!capabilityRecorded) {
                    capabilityRecorded = true;
                    try {
                        await recordToolCallCapability(modelCfg, {
                            status: 'supported',
                            protocol: result?.provider?.protocol || 'chat_completions'
                        });
                    } catch (_) {
                        // Capability telemetry must never invalidate a successful task.
                    }
                }
                try {
                    const providerAuditEvents = providerEvents.map(providerEvent => ({
                            runId,
                            userId: user.id,
                            turnId: stepContext?.turnId || `${runId}:turn:${step}`,
                            stepIndex: step,
                            type: 'model.provider_event',
                            payload: currentMetadata.verificationPolicy ? { sequence: providerEvent.sequence, type: providerEvent.type } : providerEvent,
                            eventKey: `model:${stepContext?.contextHash || step}:provider:${providerEvent.sequence}`
                        }));
                    if (deps.recordAgentEventBatch) await deps.recordAgentEventBatch(providerAuditEvents);
                    else for (const event of providerAuditEvents) await deps.recordAgentEvent?.(event);
                    await deps.recordAgentEvent?.({
                        runId,
                        userId: user.id,
                        turnId: stepContext?.turnId || `${runId}:turn:${step}`,
                        stepIndex: step,
                        type: 'model.completed',
                        payload: {
                            ...buildAgentAuditFields(stepContext || {}, { entrypoint: 'agent', purpose: 'agent_streaming_completed' }),
                            responseLength: String(result?.content || '').length,
                            toolCallCount: result?.toolCalls?.length || 0,
                            contextHash: stepContext?.contextHash || '',
                             provider: result?.provider ? {
                                 status: result.provider.status,
                                 protocol: result.provider.protocol,
                                 responseId: result.provider.responseId,
                                 eventCount: result.provider.eventCount,
                                 finishReason: result.provider.finishReason,
                                 usage: result.provider.usage
                             } : null,
                             timing: result?.timing || null
                         },
                        eventKey: `model:${stepContext?.contextHash || step}:completed`
                    });
                } catch (_) {}
                await recordPlannerModelEvent('completed', {
                    runId, user, turnId: stepContext?.turnId || `${runId}:turn:${step}`, step, stepContext, model: modelCfg,
                    purpose: 'agent_streaming_completed', responseLength: String(result?.content || '').length,
                    recordEvent: async () => {}, buildAuditFields: deps.buildAgentAuditFields || buildAgentAuditFields
                });
                await deps.finishAgentTraceSpan?.(modelSpanId, {
                    output: {
                        responseLength: String(result?.content || '').length,
                        toolCallCount: result?.toolCalls?.length || 0,
                        finishReason: result?.finishReason || '',
                        timing: result?.timing || null
                    },
                    durationMs: Date.now() - stepStart,
                    contextHash: stepContext?.contextHash || ''
                });
            } catch (modelError) {
                await deltaEvents.finish();
                await sharedSnapshots.finish();
                try {
                    await deps.recordAgentEvent?.({
                        runId,
                        userId: user.id,
                        turnId: stepContext?.turnId || `${runId}:turn:${step}`,
                        stepIndex: step,
                        type: 'model.failed',
                        payload: {
                            ...buildAgentAuditFields(stepContext || {}, { entrypoint: 'agent', purpose: 'agent_streaming_failed' }),
                            errorCode: modelError.code || '',
                            errorMessage: modelError.message,
                            timing: modelError.agentModelTiming || null
                        },
                        eventKey: `model:${stepContext?.contextHash || step}:failed`
                    });
                } catch (_) {}
                await recordPlannerModelEvent('failed', {
                    runId, user, turnId: stepContext?.turnId || `${runId}:turn:${step}`, step, stepContext, model: modelCfg,
                    purpose: 'agent_streaming_failed', error: modelError,
                    recordEvent: async () => {}, buildAuditFields: deps.buildAgentAuditFields || buildAgentAuditFields
                });
                await deps.finishAgentTraceSpan?.(modelSpanId, {
                    status: 'error',
                    errorMessage: modelError.message,
                    durationMs: Date.now() - stepStart,
                    contextHash: stepContext?.contextHash || '',
                    output: { timing: modelError.agentModelTiming || null }
                });
                throw modelError;
            }
            // 推送最后一次流式快照，便于界面标记当前步骤已完成。
            const completedSnapshot = {
                runId,
                step,
                content: currentMetadata.verificationPolicy || require('./knowledge-output-guard').holdKnowledgeOutput(run, observations) ? '' : sanitizeUserVisibleText(result?.content || ''),
                partialToolCalls: (result?.toolCalls || []).map(c => ({ id: c.id, name: c.name, argumentsRaw: c.argumentsRaw })),
                finishReason: result?.finishReason || null,
                completed: true
            };
            sharedSnapshots.push(completedSnapshot);
            await sharedSnapshots.finish();
            if (!sharedSnapshots.publishesLocally()) deps.publishUserEvent(user.id, 'agent.streaming', completedSnapshot, { crossNode: false });
                usageResult = await recordUsage(user, modelCfg, conversationForModel, result?.content || '', 'agent_planner_streaming', runId, {
                    budget: deps.taskBudget,
                    usageRef: streamingUsageRef,
                    usage: result?.usage || result?.provider?.usage?.raw || null,
                    allowBudgetExceeded: true
                });
            roundsUsed = step;
            await deps.insertStep(runId, step, {
                type: 'plan',
                title: result?.hasToolCalls ? `流式工具计划：${result.toolCalls.map(c => c.name).filter(Boolean).join(', ') || '工具'}` : (currentMetadata.workspaceTurn || currentMetadata.verificationPolicy) && !result?.content?.trim() ? '未收到有效答复，切换兼容规划' : '流式最终答案',
                input: { goal: run.goal },
                output: {
                    content: currentMetadata.verificationPolicy || require('./knowledge-output-guard').holdKnowledgeOutput(run, observations) ? '' : sanitizeUserVisibleText(result?.content || ''),
                    toolCalls: (result?.toolCalls || []).map(c => ({ id: c.id, name: c.name, arguments: c.arguments || c.argumentsRaw })),
                    finishReason: result?.finishReason || ''
                },
                durationMs: Date.now() - stepStart,
                contextHash: stepContext?.contextHash || ''
            });

            await require('./agent-knowledge-boundary').assertAgentKnowledgeCurrent({ run, user, observations }, deps);
            if (require('./chat-knowledge-revision').knowledgeScopeRevision(run) !== plannedKnowledgeRevision) continue;
            if (currentMetadata.workspaceTurn && !usageResult?.budgetExceeded && await require('./workspace-turn-policy').pendingInput(run, user)) continue;
            if (usageResult?.budgetExceeded && currentMetadata.verificationPolicy) {
                finalizingAnswer = true;
                await finishLimitedDelivery({ run, user, observations,
                    answer: result.hasToolCalls ? '' : sanitizeUserVisibleText(result.content),
                    warning: '已达到总 Token 预算，任务已停止继续调用工具。', signal: deps.signal, budget: taskBudget, protocol: 'native'
                }, { ...deps, assertRunNotCancelled });
                return { completed: true, roundsUsed, partial: true };
            }
            if (currentMetadata.verificationPolicy && (['length','max_tokens'].includes(result?.finishReason) || result?.errors?.length)) {
                return { completed: false, roundsUsed, stepLimitReached: roundsUsed >= sliceEndStep };
            }
            if (!result?.hasToolCalls) {
                // 原生端点偶尔只返回结束帧。不能用缺少源码的通用总结替代尚未完成的项目调查。
                if ((currentMetadata.workspaceTurn || currentMetadata.verificationPolicy) && !sanitizeUserVisibleText(result?.content || '').trim()) {
                    // 审批后会重建执行器。本轮继续兼容规划，下一轮再按端点能力选择协议。
                    await deps.setRunMetadata?.(runId, currentMetadata.workspaceTurn
                        ? { workspaceProtocolFallback: 'empty_native' } : { agentProtocolFallback: 'empty_native' });
                    return { completed: false, roundsUsed, stepLimitReached: roundsUsed >= sliceEndStep };
                }
                finalizingAnswer = true;
                if (taskBudget) taskBudget.phase = 'finalization';
                let answer = sanitizeUserVisibleText(result?.content || '') || (usageResult?.budgetExceeded ? '当前额度已用完，本次尚未生成可用答案。' : await deps.synthesizeFinalAnswer(modelCfg, run.goal, observations, user, runId, {
                    budget: deps.taskBudget, signal: deps.signal,
                    allowBudgetExceeded: true
                }));
                const budgetWarning = usageResult?.budgetExceeded ? '已达到总 Token 预算，以下为当前已生成结果。' : '';
                await assertRunNotCancelled(runId);
                await deps.updateRun(runId, { status: 'verifying', updated_at: getBeijingTimestamp() });
                const upgraded = budgetWarning ? null : await escalateAnswer?.({ answer, finishReason: result?.finishReason,
                    modelCfg, observations, context: chatContext, plannedKnowledgeRevision });
                answer = upgraded?.answer || answer;
                const delivery = await finalizeDelivery({ run, user, answer, observations, step, remainingSteps: sliceEndStep - step,
                    model: upgraded?.model, warning: budgetWarning, protocol: 'native', signal: deps.signal, budget: taskBudget, plannedKnowledgeRevision }, { ...deps, assertRunNotCancelled });
                if (delivery.retry) {
                    if (delivery.message) conversation.push({ role: 'assistant', content: answer }, { role: 'user', content: delivery.message });
                    finalizingAnswer = false;
                    if (taskBudget) taskBudget.phase = 'execution';
                    await deps.updateRun(runId, { status: 'planning', updated_at: getBeijingTimestamp() });
                    continue;
                }
                return { completed: true, roundsUsed };
            }

            // The model response is already paid for. Do not execute another
            // tool after the response itself crossed the token ceiling.
            if (usageResult?.budgetExceeded) {
                const answer = observations.length
                    ? `已保留 ${observations.length} 项工具执行记录，可在任务详情查看；当前额度不足以继续生成总结。`
                    : '当前额度已用完，本次尚未生成可用答案。';
                await deps.updateRun(runId, {
                    status: 'completed_with_errors',
                    final_answer: `注意：已达到总 Token 预算，任务已停止继续调用工具。\n\n${answer}`,
                    error_message: '已达到总 Token 预算，任务已停止继续调用工具。',
                    completed_at: getBeijingTimestamp(),
                    last_heartbeat_at: getBeijingTimestamp(),
                    updated_at: getBeijingTimestamp()
                });
                await deps.createAgentNotification(user.id, runId, 'warning', '任务已生成部分结果', '已达到总 Token 预算，任务已停止继续调用工具。');
                return { completed: true, roundsUsed, partial: true };
            }

            // 先保存助手发起工具调用的消息，再追加工具结果。
            conversation.push(buildAssistantToolMessage(result));

            // First validate/approve every call in model order. Only then can adjacent
            // read-only calls run together without letting a side effect race ahead.
            if (currentMetadata.workspaceTurn && result.toolCalls.length !== 1) {
                // 同一回合的多个调用无法依据前一项的回执调整，转到兼容规划并保留已执行观察。
                return { completed: false, roundsUsed, stepLimitReached: roundsUsed >= sliceEndStep };
            }
            const preparedCalls = [];
            for (const call of result.toolCalls) {
                assertRunWithinBudget();
                await assertRunNotCancelled(runId);
                const selectedTool = findAgentToolByName(call.name, plannerToolList);
                if (!selectedTool) {
                    const message = `工具不可用或无权访问：${call.name || '-'}`;
                    preparedCalls.push({ call, tool: null, input: call.arguments || {}, unavailable: message });
                    continue;
                }
                if (currentMetadata.verificationPolicy && (call.parseError || Array.isArray(call.arguments)
                    || (call.arguments != null && typeof call.arguments !== 'object'))) {
                    preparedCalls.push({ call, tool: selectedTool, input: {}, unavailable: '工具参数格式无效，请按契约提交完整的 JSON 对象。' });
                    continue;
                }
                let args = call.arguments || {};
                let progressive;
                try {
                    const { resolveProgressiveExecution } = require('./agent-progressive-execution');
                    progressive = await resolveProgressiveExecution({
                        toolName: call.name, input: args, user, toolList, state: toolDiscoveryState, run, modelCfg
                    });
                    args = progressive.normalizedInput;
                } catch (error) {
                    if (require('./agent-execution-control').isExecutionControlError(error)) throw error;
                    error = require('./tool-input-validation').inputErrorForNormalization(error, selectedTool);
                    preparedCalls.push({ call, tool: selectedTool, input: args, unavailable: error.message, error });
                    continue;
                }
                const approvalKey = await checkOperationApproval(run, progressive, deps);
                if (!approvalKey) {
                    // 保持运行处于待审批状态；审批通过后由恢复流程继续。
                    return { completed: true, roundsUsed };
                }
                preparedCalls.push({ ...progressive, call, tool: progressive.approvalTool, input: args, approvalKey });
            }

            if (currentMetadata.workspaceTurn) await deps.updateRun(runId, { status: 'executing', updated_at: getBeijingTimestamp() });
            const executedCalls = await executeToolCallsInOrder(preparedCalls, async prepared => {
                if (prepared.unavailable) {
                    if (taskBudget) taskBudget.consumeTool({ name: prepared.call?.name || '' });
                    await taskBudget?.persistUsageSnapshot?.();
                    return { ...prepared, status: 'unavailable', durationMs: 0 };
                }
                const { call, input: args } = prepared;
                // 排程可能先准备多个同名调用。前一个调用消耗单次审批后，后一个
                // 必须重新暂停，不能沿用准备阶段的旧授权或只抛错误而遗留 running。
                if (deps.isApprovalGranted && !prepared.discoveryRequired) {
                    prepared.approvalKey = await checkOperationApproval(run, prepared, deps, prepared.approvalKey);
                    if (!prepared.approvalKey) {
                        throw Object.assign(new Error('等待当前操作审批。'), { code: 'AGENT_APPROVAL_REQUIRED' });
                    }
                }
                const delegatedBudget = Boolean(currentMetadata.verificationPolicy) || (call.name === 'tools.execute' && !prepared.discoveryRequired);
                if (taskBudget && !delegatedBudget) taskBudget.consumeTool(prepared.approvalTool || prepared.tool || { name: call?.name || '' });
                await taskBudget?.persistUsageSnapshot?.();
                const callStart = Date.now();
                const toolSpanId = await deps.startAgentTraceSpan?.(runId, {
                    type: 'tool',
                    name: `工具调用：${call.name}`,
                    input: args,
                    details: { step, toolName: prepared.approvalToolName || call.name, source: 'streaming_tool_call', concurrency: (prepared.approvalTool || prepared.tool).concurrency || '' },
                    contextHash: stepContext?.contextHash || ''
                });
                try {
                    const output = await runOperation({ run, user, modelCfg, toolList, toolDiscoveryState, plannerToolNames,
                        taskTransactionId, step, stepId: agentToolStepId(runId, step, call.id || call.name), stepContext,
                        resolved: prepared, name: call.name, input: args, approvalKey: prepared.approvalKey, observations, plannedKnowledgeRevision,
                        deadline, assertRunWithinBudget, budget: taskBudget, signal: deps.signal, execute: executeTool, budgetAlreadyConsumed: !delegatedBudget,
                        delayKey: call.name === 'workflow.delay' ? `${call.name}:stream:${step}:${call.id || 'call'}` : ''
                    }, { ...deps, assertRunNotCancelled });
                    return { ...prepared, status: 'success', output, toolSpanId, durationMs: Date.now() - callStart };
                } catch (toolErr) {
                    if (require('./agent-execution-control').isExecutionControlError(toolErr)) throw toolErr;
                    return { ...prepared, status: 'error', error: toolErr, toolSpanId, durationMs: Date.now() - callStart };
                }
            }, { signal: deps.signal, maxReadConcurrency: deps.streamingReadConcurrency });

            // Persist results and return them to the model in exactly the original tool-call order.
            for (const executed of executedCalls) {
                const { call, input: args } = executed;
                if (executed.status === 'unavailable') {
                    const message = executed.unavailable;
                    const inputFeedback = require('./tool-input-validation').toolInputFeedback(executed.error);
                    const failureOutput = { error: message, ...(inputFeedback || {}) };
                    if (inputFeedback) observations.push({ step, tool: call.name, input: args, error: message, output: inputFeedback });
                    await deps.insertStep(runId, step, {
                        type: 'tool',
                        title: `工具不可用：${call.name || '-'}`,
                        toolName: call.name || '',
                        input: args,
                        output: failureOutput,
                        errorMessage: message,
                        status: 'error',
                        durationMs: 0,
                        contextHash: stepContext?.contextHash || '',
                        stepContext,
                        entrypoint: 'agent'
                    });
                    await recordToolCall({
                        runId,
                        stepId: agentToolStepId(runId, step, call.id || call.name),
                        operationKey: `${runId}:${step}:${call.id || call.name}`,
                        toolName: call.name,
                        input: args,
                        output: failureOutput,
                        policyDecision: 'allow',
                        status: 'error',
                        errorCategory: inputFeedback ? 'schema' : 'permission',
                        errorMessage: message,
                        durationMs: 0,
                        contextHash: stepContext?.contextHash || '',
                        stepContext,
                        entrypoint: 'agent'
                    });
                    if (currentMetadata.verificationPolicy) taskBudget?.recordOperationFailure?.(call.name, args, executed.error || { message });
                    if (taskBudget && !inputFeedback) taskBudget.recordError();
                    conversation.push(buildToolResultMessage(call.id, failureOutput));
                    continue;
                }
                if (executed.status === 'success') {
                    const compactOutput = await require('./agent-tool-observation').prepareToolObservation({ run, user,
                        tool: executed.approvalToolName || call.name, output: executed.output, modelCfg, compact: compactToolOutput });
                    if (workingStateMessage && run.metadata?.workingState) workingStateMessage.content = require('./agent-working-state').buildWorkingStatePrompt(run.metadata.workingState, { coveredGoal: run.goal });
                    const knowledgeEvidence = require('./knowledge-tool-results').knowledgeEvidenceManifest(executed.output);
                    observations.push({ step, tool: call.name, input: args, output: compactOutput, ...(knowledgeEvidence ? { knowledgeEvidence } : {}) });
                    await deps.insertStep(runId, step, {
                        type: 'tool', title: `工具执行完成：${call.name}`, toolName: call.name,
                        input: args, output: knowledgeEvidence ? { ...compactOutput, knowledgeEvidence } : compactOutput, durationMs: executed.durationMs,
                        contextHash: stepContext?.contextHash || ''
                    });
                    await recordToolCall({
                        runId, stepId: agentToolStepId(runId, step, call.id || call.name),
                        operationKey: `${runId}:${step}:${call.id || call.name}`, toolName: call.name,
                        input: args, output: compactOutput, policyDecision: 'allow', status: 'success',
                        executedTool: require('./agent-learning-tool-evidence').executedToolEvidence(executed.approvalTool, executed.output),
                        durationMs: executed.durationMs, contextHash: stepContext?.contextHash || ''
                        ,stepContext, entrypoint: 'agent'
                    });
                    const modelOutput = currentMetadata.workspaceTurn
                        ? require('./agent-verification-context').workspaceEvidence(compactOutput, Math.max(0, observations.length - 1), workspaceOutputs, workspaceInstructions) : compactOutput;
                    conversation.push(buildToolResultMessage(call.id, modelOutput));
                    conversation.push(...require('./agent-tool-vision').toolVisionMessages(compactOutput));
                    await deps.finishAgentTraceSpan?.(executed.toolSpanId, {
                        output: compactOutput, durationMs: executed.durationMs, contextHash: stepContext?.contextHash || ''
                    });
                    if (taskBudget) taskBudget.recordSuccess();
                    taskBudget?.recordProgress?.(executed.approvalToolName || call.name, executed.approvalInput || args, executed.output);
                    await taskBudget?.persistUsageSnapshot?.();
                    continue;
                }
                const toolErr = executed.error || new Error('工具执行失败');
                if (toolErr.code === 'CHAT_KNOWLEDGE_SCOPE_CHANGED') {
                    conversation.push(buildToolResultMessage(call.id, { executed: false, message: toolErr.message }));
                    continue;
                }
                const inputFeedback = require('./tool-input-validation').toolInputFeedback(toolErr);
                const failureOutput = { error: toolErr.message, code: toolErr.code, reasonCodes: toolErr.details?.reasonCodes, ...(inputFeedback || {}) };
                observations.push({ step, tool: call.name, input: args, error: toolErr.message, ...(inputFeedback ? { output: inputFeedback } : {}) });
                await deps.insertStep(runId, step, {
                    type: 'tool', title: `工具执行失败：${call.name}`, toolName: call.name,
                    input: args, output: failureOutput, errorMessage: toolErr.message,
                    status: 'error', durationMs: executed.durationMs, contextHash: stepContext?.contextHash || ''
                });
                await recordToolCall({
                    runId, stepId: agentToolStepId(runId, step, call.id || call.name),
                    operationKey: `${runId}:${step}:${call.id || call.name}`, toolName: call.name,
                    input: args, output: failureOutput,
                    policyDecision: ['AGENT_POLICY_DENIED', 'TOOL_POLICY_DENIED'].includes(toolErr.code) ? 'denied' : 'allow',
                    status: 'error', errorCategory: toolErr.category || 'unknown', errorMessage: toolErr.message,
                    durationMs: executed.durationMs, contextHash: stepContext?.contextHash || ''
                    ,stepContext, entrypoint: 'agent'
                });
                conversation.push(buildToolResultMessage(call.id, failureOutput));
                await deps.finishAgentTraceSpan?.(executed.toolSpanId, {
                    status: 'error', errorMessage: toolErr.message,
                    durationMs: executed.durationMs, contextHash: stepContext?.contextHash || ''
                });
                if (currentMetadata.verificationPolicy) taskBudget?.recordOperationFailure?.(call.name, args, toolErr);
                if (taskBudget && !inputFeedback) taskBudget.recordError();
                if (currentMetadata.workspaceTarget && require('./workspace-project-bindings').workspaceInterrupted(toolErr)) {
                    throw toolErr;
                }
                if (toolErr.code === 'TOOL_DISCOVERY_NO_PROGRESS') {
                    throw toolErr;
                }
            }
            // 同轮工具已全部执行；先持久化全部结果，再让等待中的父任务释放执行槽。
            const waitingCall = executedCalls.findLast(executed => executed.status === 'success'
                && ['agent.wait', 'agent.join'].includes(executed.approvalToolName || executed.call.name));
            if (waitingCall && await require('./agent-child-wait').deferAfterChildTool({ run, user, budget: taskBudget,
                toolName: waitingCall.approvalToolName || waitingCall.call.name, output: waitingCall.output }, deps)) {
                return { completed: true, roundsUsed, waitingChildren: true };
            }
        }
        // 流式模式没有产出最终答案时，回退到 JSON 规划器。
        return { completed: false, roundsUsed, stepLimitReached: roundsUsed >= sliceEndStep };
    } catch (streamErr) {
        // 答案生成后的验收或落库失败属于收尾故障，不能误判为原生工具不兼容再规划一遍。
        if (['CHAT_SOURCE_REVOKED','CHAT_VISION_UNSUPPORTED','WORKSPACE_CONTEXT_LIMIT','WORKSPACE_ATTACHMENT_TYPE','WORKSPACE_IMAGE_LIMIT'].includes(streamErr.code)) throw streamErr;
        if (finalizingAnswer || streamErr.code === 'MODEL_ADMIN_STOPPED') throw streamErr;
        if (streamErr.code === 'INSUFFICIENT_QUOTA' || require('./agent-execution-control').isExecutionControlError(streamErr)) throw streamErr;
        if (require('./workspace-project-bindings').workspaceInterrupted(streamErr)) throw streamErr;
        if (['SKILL_RESOURCE_UNAVAILABLE', 'AGENT_GOAL_CONTEXT_LIMIT', 'CONTEXT_LENGTH_EXCEEDED', 'KNOWLEDGE_SOURCE_UNAVAILABLE', 'KNOWLEDGE_SCOPE_DENIED', 'AGENT_APPROVAL_REQUIRED', 'AGENT_RUN_CANCELLED', 'AGENT_RUN_PAUSED', 'AGENT_RUN_LEASE_LOST', 'AGENT_TIMEOUT', 'AGENT_BUDGET_EXCEEDED', 'AGENT_FINALIZATION_REQUIRED', 'AGENT_NO_PROGRESS', 'TOOL_DISCOVERY_NO_PROGRESS', 'AGENT_BUDGET_PERSIST_FAILED', 'AGENT_MODEL_FIRST_RESPONSE_TIMEOUT', 'AGENT_MODEL_STREAM_IDLE'].includes(streamErr.code)) throw streamErr;
        const fallback = classifyNativeToolCallError(streamErr);
        try {
            await (deps.recordNativeToolCallCapability || recordNativeToolCallCapability)(modelCfg, fallback);
        } catch (_) {
            // Fallback remains safe when the capability record cannot be persisted.
        }
        try {
            await deps.recordAgentEvent?.({
                runId,
                userId: user?.id || null,
                type: 'model.native_tool_calls_fallback',
                payload: {
                    purpose: 'agent_native_tool_calls_fallback',
                    capabilityStatus: fallback.status,
                    httpStatus: fallback.httpStatus,
                    reason: fallback.reason
                },
                eventKey: `native-tool-calls:${modelCfg?.id || modelCfg?.model_name || 'unknown'}:${fallback.status}`
            });
        } catch (_) {}
        // 流式调用异常时记录控制步骤，并继续使用 JSON 规划。
        deps.logger.warn({ runId, err: streamErr.message, capabilityStatus: fallback.status }, '原生工具调用失败，已回退到 JSON 规划器');
        await deps.insertStep(runId, (await deps.listSteps(runId)).length + 1, {
            type: 'control',
            title: '流式工具调用兜底',
            output: { error: streamErr.message, fallbackReason: fallback.reason, capabilityStatus: fallback.status }
        });
        return { completed: false, roundsUsed };
    }
}

module.exports = {
    createStreamingSnapshotSampler,
    isStreamingToolsEnabled,
    tryRunAgentStreaming
};
