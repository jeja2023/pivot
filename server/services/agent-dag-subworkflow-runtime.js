const crypto = require('crypto');
const { queryOne, execute } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { assertWorkflowLlmNodesConfigured, normalizeDagRunInputs, resolveAgentWorkflowVersion } = require('./agent-workflows');
const { resolveAgentWorkflowDependencyBindings } = require('./agent-workflow-dependencies');
const { normalizeDagNodePolicy, resolveDagInputValue, resolveDagNodeInput, evaluateDagWhen, dagJoinConditionSatisfied, getDagNodeRouteState } = require('./agent-dag-utils');
const { listDagNodes } = require('./agent-runs');
const { clampText, findAgentToolByName } = require('./agent-tool-runtime');
const { normalizeToolInput } = require('./agent-policy');
const { assertPreviewToolAllowed, toolHasSideEffectsOrApproval } = require('./agent-dag-execution-guard');
const { inspectDagTopology, normalizeDagSpec } = require('./agent-validators');
const { normalizeJsonSchema, outputValueForContract, schemaHasRules, validateJsonSchemaDefinition, validateValueAgainstSchema } = require('./agent-dag-contracts');
const { recordWorkflowInvocationResult, recordWorkflowIterationItemResult } = require('./agent-governance-metrics');
const { assertDagKnowledgeCurrent, assertKnowledgeNodeOutput } = require('./agent-dag-knowledge');
const { inheritDagEvidence, mergeKnowledgeEvidence, packKnowledgeOutput, unpackKnowledgeOutput } = require('./knowledge-evidence-lineage');

function buildInvocationId(runId, invocationPath) {
    return crypto.createHash('sha256').update(`${String(runId || '')}\u0000${String(invocationPath || '')}`).digest('hex').slice(0, 64);
}

function compactInvocationOutput(value, maxChars = 120000) {
    let serialized = '';
    try { serialized = JSON.stringify(value); } catch (_) { serialized = JSON.stringify({ text: clampText(value, maxChars) }); }
    if (serialized.length <= maxChars) return value;
    return { __partial: true, originalChars: serialized.length, text: serialized.slice(0, maxChars), warning: '子工作流完整输出已由节点输出持久化，调用实例仅保存受限预览。' };
}

async function writeInvocation(deps, payload) {
    if (typeof deps?.upsertSubworkflowInvocation === 'function') return await deps.upsertSubworkflowInvocation(payload);
    const now = getBeijingTimestamp();
    return await execute(`
        INSERT INTO agent_workflow_invocations (
            invocation_id, run_id, parent_invocation_id, caller_node_key, workflow_id, workflow_version_id, workflow_version,
            invocation_path, status, input_json, output_json, error_message, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(invocation_id) DO UPDATE SET
            status = excluded.status, output_json = excluded.output_json, error_message = excluded.error_message,
            updated_at = excluded.updated_at, completed_at = excluded.completed_at
    `, [
        payload.invocationId, payload.runId, payload.parentInvocationId || null, payload.callerNodeId || '',
        payload.workflowId, payload.workflowVersionId || null, payload.workflowVersion || null, payload.executionPath,
        payload.status, JSON.stringify(payload.input || {}), payload.output === undefined ? null : JSON.stringify(compactInvocationOutput(payload.output)),
        String(payload.error || '').slice(0, 4000), now, now, payload.completedAt ? now : null
    ]);
}

async function readInvocation(deps, runId, executionPath) {
    if (typeof deps?.getSubworkflowInvocation === 'function') return await deps.getSubworkflowInvocation(runId, executionPath);
    return await queryOne('SELECT * FROM agent_workflow_invocations WHERE run_id = ? AND invocation_path = ?', [runId, executionPath]);
}

function normalizeIterationInput(input = {}) {
    const items = Array.isArray(input.items) ? input.items : null;
    if (!items) throw new Error('逐项调用子工作流需要数组输入。');
    const workflowId = Number.parseInt(input.workflowId ?? input.workflow_id, 10);
    if (!workflowId) throw new Error('逐项调用子工作流需要选择有效的工作流。');
    const maxItems = Math.max(1, Math.min(Number.parseInt(input.maxItems ?? input.max_items, 10) || 1000, 1000));
    if (items.length > maxItems) throw new Error(`逐项调用子工作流最多处理 ${maxItems} 项，当前输入为 ${items.length} 项。`);
    return {
        items, workflowId, version: String(input.version || 'published').trim() || 'published', goal: input.goal,
        inputs: input.inputs && typeof input.inputs === 'object' && !Array.isArray(input.inputs) ? input.inputs : { item: '{{item}}', itemIndex: '{{itemIndex}}' },
        concurrency: Math.max(1, Math.min(Number.parseInt(input.concurrency, 10) || 1, 10)),
        onItemError: ['stop', 'continue', 'drop'].includes(String(input.onItemError || input.on_item_error || 'stop')) ? String(input.onItemError || input.on_item_error || 'stop') : 'stop'
    };
}

function stableIterationJson(value) {
    if (value === null || value === undefined) return 'null';
    if (typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableIterationJson).join(',')}]`;
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableIterationJson(value[key])}`).join(',')}}`;
}

function iterationItemIdentity({ item, childInputs, childGoal, workflowId, version }) {
    const inputDigest = crypto.createHash('sha256').update(stableIterationJson({ item, childInputs, childGoal, workflowId, version })).digest('hex');
    return { inputDigest, itemId: inputDigest.slice(0, 24) };
}

function compactIterationValue(value, maxChars = 120000) {
    let serialized = '';
    try { serialized = JSON.stringify(value); } catch (_) { serialized = JSON.stringify({ text: clampText(value, maxChars) }); }
    if (serialized.length <= maxChars) return value;
    return { __partial: true, originalChars: serialized.length, text: serialized.slice(0, maxChars), warning: '迭代项完整结果已由调用实例与节点输出持久化，本记录仅保存受限预览。' };
}

async function listIterationItems(deps, runId, iterationKey) {
    if (typeof deps?.listWorkflowIterationItems === 'function') return await deps.listWorkflowIterationItems(runId, iterationKey);
    const rows = await queryOne(`
        SELECT COALESCE(json_agg(item ORDER BY input_index), '[]'::json) AS items
        FROM (
            SELECT i.input_index, i.item_id, i.input_digest, i.workflow_id,
                   COALESCE(i.workflow_version_id, a.workflow_version_id) AS workflow_version_id,
                   v.version AS workflow_version, i.invocation_id, i.status, i.result_json
            FROM agent_workflow_iteration_items i
            LEFT JOIN agent_workflow_invocations a ON a.run_id = i.run_id AND a.invocation_id = i.invocation_id
            LEFT JOIN agent_workflow_versions v ON v.workflow_id = i.workflow_id
                AND v.id = COALESCE(i.workflow_version_id, a.workflow_version_id)
            WHERE i.run_id = ? AND i.iteration_key = ?
        ) item
    `, [runId, iterationKey]);
    return Array.isArray(rows?.items) ? rows.items : [];
}

async function writeIterationItem(deps, payload) {
    if (typeof deps?.upsertWorkflowIterationItem === 'function') return await deps.upsertWorkflowIterationItem(payload);
    const now = getBeijingTimestamp();
    return await execute(`
        INSERT INTO agent_workflow_iteration_items (
            run_id, iteration_key, input_index, item_id, input_digest, workflow_id, workflow_version_id,
            invocation_id, status, input_json, result_json, error_message, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, iteration_key, input_index) DO UPDATE SET
            item_id = excluded.item_id, input_digest = excluded.input_digest, workflow_id = excluded.workflow_id,
            workflow_version_id = excluded.workflow_version_id, invocation_id = excluded.invocation_id,
            status = excluded.status, input_json = excluded.input_json, result_json = excluded.result_json,
            error_message = excluded.error_message, updated_at = excluded.updated_at, completed_at = excluded.completed_at
    `, [
        payload.runId, payload.iterationKey, payload.inputIndex, payload.itemId, payload.inputDigest,
        payload.workflowId, payload.workflowVersionId || null, payload.invocationId || null, payload.status,
        JSON.stringify(compactIterationValue(payload.input || {})),
        payload.result === undefined ? null : JSON.stringify(compactIterationValue(payload.result)),
        String(payload.error || '').slice(0, 4000), now, now, payload.completedAt ? now : null
    ]);
}

function createSubworkflowRuntime({ executeDagNodeWithPolicy, buildDagErrorInfo, prepareDagFallbackOutput, buildDagFallbackFinalAnswer, extractReadableDagOutput, upsertDagNode }) {
    async function executeWorkflowIteration({ input, run, user, modelCfg, toolList, deadline, deps, parentContext = {}, invocation = {} }) {
        const config = normalizeIterationInput(input);
        const results = new Array(config.items.length), errors = [];
        let cursor = 0, stoppedOnError = false;
        const baseExecutionPath = String(invocation.executionPath || parentContext.executionPath || '').trim();
        const parentInvocationId = String(invocation.parentInvocationId || parentContext.invocationId || '').trim();
        const callerNodeId = String(invocation.callerNodeId || parentContext.callerNodeId || 'iteration').trim() || 'iteration';
        const iterationKey = [...baseExecutionPath.split('/').filter(Boolean), `iteration:${callerNodeId}:${config.workflowId}`].join('/');
        const persistedItems = new Map((await listIterationItems(deps, run.id, iterationKey))
            .map(row => [Number(row.input_index ?? row.inputIndex), row]));
        // 第一个条目开始前固定已发布版本。中断恢复从已持久化的条目找回同一版本。
        const savedIds = new Set([...persistedItems.values()].map(item =>
            Number(item.workflow_version_id || item.workflowVersionId || item.result_json?.versionId)).filter(Boolean));
        const saved = [...persistedItems.values()].find(item => item.workflow_version || item.result_json?.version);
        const version = String(saved?.workflow_version || saved?.result_json?.version || config.version);
        const resolveVersion = deps.resolveAgentWorkflowVersion || resolveAgentWorkflowVersion;
        const pinned = await resolveVersion(config.workflowId, user, version, { publishedOnly: true });
        if (!pinned || savedIds.size > 1 || (savedIds.size && !savedIds.has(Number(pinned.version_id)))) {
            throw new Error('逐项调用的原发布版本不一致或已失效，请检查子工作流后重新运行。');
        }
        const bind = deps.resolveAgentWorkflowDependencyBindings || resolveAgentWorkflowDependencyBindings;
        const batchWorkflow = await bind(pinned, user);
        const workerCount = config.onItemError === 'stop' ? 1 : Math.min(config.concurrency, config.items.length || 1);
        const executeItem = async index => {
            const item = config.items[index];
            const variableContext = { strictReferences: true, goal: run.goal, inputs: parentContext.dagInputs || {}, states: parentContext.states || new Map(), nodeMap: parentContext.nodeMap || new Map(), item, itemIndex: index };
            let mappingError;
            let childInputs;
            try {
                childInputs = resolveDagNodeInput({ input: config.inputs }, variableContext);
            } catch (error) {
                // 单条映射缺字段也要遵守本节点的停止、继续或丢弃策略。
                mappingError = error;
            }
            const childGoal = typeof config.goal === 'string' ? resolveDagInputValue(config.goal, variableContext) : (run.goal || '');
            const identity = iterationItemIdentity({ item, childInputs, childGoal, workflowId: config.workflowId, version: String(pinned.version) });
            const persisted = persistedItems.get(index);
            const reused = typeof persisted?.result_json === 'string' ? JSON.parse(persisted.result_json) : persisted?.result_json;
            const sameInput = persisted?.input_digest === identity.inputDigest;
            // 预览不能用于下游计算。按固定的调用路径恢复已完成的只读节点，缺失的项重新计算。
            if (!mappingError && persisted?.status === 'completed' && sameInput && reused && !reused.__partial &&
                Number(reused.versionId) === Number(pinned.version_id) && Object.hasOwn(reused, 'value')) {
                await assertKnowledgeNodeOutput({ tool: 'workflow.iteration', output: reused }, user, run, deps);
                results[index] = { ...reused, itemId: reused.itemId || identity.itemId, inputIndex: index, status: 'completed', reused: true };
                recordWorkflowIterationItemResult({ status: 'reused' });
                return;
            }
            await writeIterationItem(deps, {
                runId: run.id, iterationKey, inputIndex: index, itemId: identity.itemId, inputDigest: identity.inputDigest,
                workflowId: config.workflowId, workflowVersionId: pinned.version_id, status: 'running', input: { item, childInputs, childGoal }
            });
            try {
                if (mappingError) throw mappingError;
                const child = await executeSubworkflowDag({
                    input: { workflowId: config.workflowId, version: config.version, goal: childGoal, inputs: childInputs }, run, user, modelCfg, toolList, deadline, deps,
                    taskTransactionId: parentContext.taskTransactionId, signal: parentContext.signal,
                    stack: parentContext.stack || [], invocation: { parentInvocationId, callerNodeId: `${callerNodeId}:item:${index}`, executionPath: baseExecutionPath,
                        iterationMode: true, itemId: identity.itemId, batchWorkflow, changedInput: Boolean(persisted && !sameInput) }
                });
                results[index] = { itemId: identity.itemId, inputIndex: index, status: 'completed', value: child.output, outputs: child.outputs, invocationId: child.invocationId, workflowId: child.workflowId, version: child.version, versionId: child.versionId, ...(child.knowledgeEvidence ? { knowledgeEvidence: child.knowledgeEvidence } : {}) };
                await writeIterationItem(deps, {
                    runId: run.id, iterationKey, inputIndex: index, itemId: identity.itemId, inputDigest: identity.inputDigest,
                    workflowId: child.workflowId, workflowVersionId: child.versionId, invocationId: child.invocationId,
                    status: 'completed', input: { item, childInputs, childGoal }, result: results[index], completedAt: true
                });
                recordWorkflowIterationItemResult({ status: 'completed' });
            } catch (error) {
                if (['KNOWLEDGE_SOURCE_UNAVAILABLE', 'AGENT_RUN_CANCELLED', 'AGENT_RUN_PAUSED', 'AGENT_TIMEOUT',
                    'AGENT_APPROVAL_REQUIRED', 'AGENT_RUN_LEASE_LOST'].includes(error.code)) throw error;
                const entry = { itemId: identity.itemId, inputIndex: index, status: 'error', error: String(error?.message || error || '逐项子工作流执行失败').slice(0, 4000) };
                results[index] = entry; errors.push(entry); recordWorkflowIterationItemResult({ status: 'error' });
                await writeIterationItem(deps, {
                    runId: run.id, iterationKey, inputIndex: index, itemId: identity.itemId, inputDigest: identity.inputDigest,
                    workflowId: config.workflowId, workflowVersionId: pinned.version_id, status: 'error', input: { item, childInputs, childGoal }, error: entry.error, completedAt: true
                }).catch(() => {});
                if (config.onItemError === 'stop') stoppedOnError = true;
            }
        };
        const worker = async () => {
            while (!stoppedOnError) {
                const index = cursor; cursor += 1;
                if (index >= config.items.length) return;
                await executeItem(index);
            }
        };
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
        errors.sort((a, b) => a.inputIndex - b.inputIndex);
        const collected = config.onItemError === 'drop' ? results.filter(item => item?.status === 'completed') : results.slice(0, cursor).map(item => item || null);
        const knowledgeEvidence = mergeKnowledgeEvidence(collected);
        return { items: collected, count: collected.length, inputCount: config.items.length, processedCount: results.filter(Boolean).length, errors, stoppedOnError, workflowId: config.workflowId, version: pinned.version, ...(knowledgeEvidence ? { knowledgeEvidence } : {}) };
    }

    async function executeSubworkflowDag({ input, run, user, modelCfg, toolList, deadline, deps, stack = [], invocation = {}, taskTransactionId = '', signal = null }) {
        const workflowId = Number.parseInt(input.workflowId ?? input.workflow_id, 10);
        if (!workflowId) throw new Error('子工作流节点需要选择有效的工作流。');
        if (stack.includes(workflowId)) throw new Error(`检测到子工作流循环调用：${[...stack, workflowId].join(' -> ')}`);
        if (stack.length >= 3) throw new Error('子工作流最多允许嵌套 3 层。');
        const callerNodeId = String(invocation.callerNodeId || 'root').trim() || 'root';
        const executionPath = [...String(invocation.executionPath || '').split('/').filter(Boolean), `subworkflow:${callerNodeId}:${workflowId}`].join('/');
        const existingInvocation = await readInvocation(deps, run.id, executionPath);
        const fixedVersion = Number.parseInt(existingInvocation?.workflow_version, 10) || null;
        const resolveWorkflowVersion = deps.resolveAgentWorkflowVersion || resolveAgentWorkflowVersion;
        const resolveWorkflowBindings = deps.resolveAgentWorkflowDependencyBindings || resolveAgentWorkflowDependencyBindings;
        if (invocation.batchWorkflow && fixedVersion && fixedVersion !== Number(invocation.batchWorkflow.version)) {
            throw new Error('子工作流的历史调用版本与本批次不一致，请重新运行。');
        }
        const sourceWorkflow = invocation.batchWorkflow || await resolveWorkflowVersion(workflowId, user, fixedVersion ? String(fixedVersion) : (input.version || 'published'), { allowPinnedVersion: Boolean(fixedVersion) });
        if (!sourceWorkflow) throw new Error(`子工作流不存在或无权访问：${workflowId}`);
        const resolved = invocation.batchWorkflow || await resolveWorkflowBindings(sourceWorkflow, user);
        const dagSpec = normalizeDagSpec(resolved.dagSpec), topology = inspectDagTopology(dagSpec);
        require('./workflow-tool-scope').assertWorkflowTools(dagSpec);
        if (topology.blockers.length) throw new Error(`子工作流结构无效：${topology.blockers[0]}`);
        assertWorkflowLlmNodesConfigured(dagSpec);
        if (invocation.iterationMode === true) {
            const blocked = dagSpec.nodes.find(node => {
                const tool = findAgentToolByName(node.tool, toolList);
                return !tool || toolHasSideEffectsOrApproval(tool) || ['workflow.approval', 'workflow.delay', 'workflow.foreach', 'workflow.iteration'].includes(String(node.tool || ''));
            });
            if (blocked) {
                const error = new Error(`逐项调用子工作流暂不支持副作用、审批、延时或循环节点：${blocked.title || blocked.id}`);
                error.code = 'AGENT_ITERATION_SUBWORKFLOW_UNSAFE'; error.nodeId = blocked.id; throw error;
            }
        }
        const dagInputs = normalizeDagRunInputs(input.inputs || {}), childRun = { ...run, goal: String(input.goal || run.goal || '') };
        const nodeMap = new Map(dagSpec.nodes.map(node => [node.id, node])), states = new Map(dagSpec.nodes.map(node => [node.id, { status: 'pending' }]));
        const childStack = [...stack, workflowId], invocationId = buildInvocationId(run.id, executionPath);
        const invocationState = {
            invocationId, runId: run.id, parentInvocationId: invocation.parentInvocationId || '', callerNodeId, workflowId,
            workflowVersionId: sourceWorkflow.version_id, workflowVersion: sourceWorkflow.version, executionPath,
            input: { goal: childRun.goal, inputs: dagInputs, workflowDigest: crypto.createHash('sha256').update(JSON.stringify(dagSpec)).digest('hex') }, status: 'running'
        };
        await writeInvocation(deps, invocationState);
        try {
            const invocationNodeKey = node => `${executionPath}:${node.tool}:${node.id}`;
            const readNodes = deps.listDagNodes || listDagNodes, writeNode = deps.upsertDagNode || upsertDagNode;
            const persisted = new Map((invocation.changedInput ? [] : await readNodes(run.id)).filter(item => String(item.node_key || '').startsWith(`${executionPath}:`)).map(item => [String(item.node_key || '').split(':').at(-1), item]));
            const terminal = new Set(['completed', 'continued_error', 'error', 'skipped']);
            for (const node of dagSpec.nodes) {
                const existing = persisted.get(node.id);
                if (!existing || !terminal.has(existing.status)) await writeNode(run.id, node, { nodeKey: invocationNodeKey(node), status: 'pending' });
            }
            for (const node of dagSpec.nodes) {
                const existing = persisted.get(node.id);
                if (!existing || !terminal.has(existing.status)) continue;
                const full = await require('./agent-dag-output').resolvePersistedDagOutput(existing.output, { user });
                if (!full.complete) throw new Error('子工作流完整结果已不可用，请重新运行。');
                const unpacked = unpackKnowledgeOutput(full.value);
                states.set(node.id, { status: existing.status, input: existing.input || {}, output: unpacked.value,
                    knowledgeEvidence: existing.knowledge_evidence || unpacked.knowledgeEvidence,
                    error: existing.error_message || '', compactOutput: clampText(full.value, 12000) });
            }
            await assertDagKnowledgeCurrent(dagSpec.nodes, states, user, childRun, deps);
            while ([...states.values()].some(state => state.status === 'pending')) {
                await deps.assertRunNotCancelled(run.id);
                const ready = dagSpec.nodes.filter(node => states.get(node.id)?.status === 'pending' && node.dependsOn.every(dep => ['completed', 'continued_error', 'error', 'skipped'].includes(states.get(dep)?.status)));
                if (!ready.length) throw new Error(`子工作流“${resolved.workflow.name}”执行停滞。`);
                for (const node of ready) {
                    await assertDagKnowledgeCurrent(dagSpec.nodes, states, user, childRun, deps);
                    const depStates = node.dependsOn.map(dep => states.get(dep)?.status), routeState = getDagNodeRouteState(node, dagSpec, states);
                    if (!dagJoinConditionSatisfied(node, depStates, routeState, states)) {
                        const skipReason = node.joinMode === 'any_active' && routeState.routed && !routeState.active ? 'route_not_matched' : 'dependency_not_satisfied';
                        states.set(node.id, { status: 'skipped', skipReason });
                        await writeNode(run.id, node, { nodeKey: invocationNodeKey(node), status: 'skipped', output: { status: 'skipped', reason: skipReason }, completedAt: getBeijingTimestamp() });
                        continue;
                    }
                    const when = evaluateDagWhen(node.when, { goal: childRun.goal, inputs: dagInputs, states, nodeMap });
                    if (when.skipped || (routeState.routed && !routeState.active)) {
                        const reason = when.skipped ? when.reason : 'route_not_matched';
                        states.set(node.id, { status: 'skipped', skipReason: reason });
                        await writeNode(run.id, node, { nodeKey: invocationNodeKey(node), status: 'skipped', output: { status: 'skipped', reason }, completedAt: getBeijingTimestamp() });
                        continue;
                    }
                    const selectedTool = findAgentToolByName(node.tool, toolList);
                    if (!selectedTool) throw new Error(`子工作流节点工具不可用：${node.tool || '-'}`);
                    require('./workflow-delivery').assertCompleteInputs(node, dagSpec, states);
                    assertPreviewToolAllowed(run, selectedTool);
                    let resolvedInput;
                    try {
                        resolvedInput = normalizeToolInput(node.tool, resolveDagNodeInput(node, {
                            strictReferences: true, goal: childRun.goal, inputs: dagInputs, states, nodeMap
                        }), { ...childRun, model_id: childRun.model_id ?? modelCfg?.id,
                            chosen_model_id: childRun.chosen_model_id ?? modelCfg?.id });
                    } catch (error) {
                        await writeNode(run.id, node, { nodeKey: invocationNodeKey(node), status: 'error',
                            errorMessage: error.message, contractStatus: 'invalid', completedAt: getBeijingTimestamp() });
                        throw error;
                    }
                    const approvalKey = invocationNodeKey(node);
                    const policy = normalizeDagNodePolicy(node, childRun, deps.agentToolTimeoutMs, selectedTool);
                    const explicitInputSchema = normalizeJsonSchema(node.inputSchema || node.input_schema || {});
                    const inputSchema = schemaHasRules(explicitInputSchema) ? explicitInputSchema : normalizeJsonSchema(selectedTool?.input_schema || selectedTool?.inputSchema || selectedTool?.parameters || {});
                    const explicitOutputSchema = normalizeJsonSchema(node.outputSchema || node.output_schema || {});
                    const outputSchema = schemaHasRules(explicitOutputSchema) ? explicitOutputSchema : normalizeJsonSchema(selectedTool?.output_schema || selectedTool?.outputSchema || {});
                    const issues = validateJsonSchemaDefinition(inputSchema, `${node.title || node.id} 输入契约`, []);
                    validateValueAgainstSchema(resolvedInput, inputSchema, {}, `${node.title || node.id} 输入`, issues);
                    validateJsonSchemaDefinition(outputSchema, `${node.title || node.id} 输出契约`, issues);
                    let result;
                    if (issues.length) {
                        const error = new Error(`子工作流节点契约校验失败：${issues[0]}`);
                        error.code = 'AGENT_DAG_CONTRACT_INVALID'; error.contractIssues = issues;
                        result = { ok: false, error, attempt: 0, durationMs: 0 };
                    } else {
                        const workflowApprovalResult = node.tool === 'workflow.approval' ? await deps.waitForWorkflowApproval({ run, user, node, input: resolvedInput, key: approvalKey }) : null;
                        const workflowDelayResult = node.tool === 'workflow.delay' ? await deps.waitForWorkflowDelay({ run, node, input: resolvedInput, key: approvalKey }) : null;
                        if (node.tool !== 'workflow.approval' && await deps.maybePauseForApproval(run, selectedTool, resolvedInput, approvalKey)) {
                            const error = new Error('子工作流节点需要工具审批。'); error.code = 'AGENT_APPROVAL_REQUIRED'; throw error;
                        }
                        const executionContext = {
                            dagInputs, workflowApprovalResult, workflowDelayResult, budget: deps.taskBudget, approvalKey, taskTransactionId, signal,
                            approvalGranted: deps.isApprovalGranted(run, selectedTool.name, approvalKey, resolvedInput), allowApproval: deps.isApprovalGranted(run, selectedTool.name, approvalKey, resolvedInput), invocationId, executionPath, itemId: invocation.itemId || null,
                            executeSubworkflow: childInput => executeSubworkflowDag({ input: childInput, run, user, modelCfg, toolList, deadline, deps, stack: childStack, taskTransactionId, signal, invocation: { parentInvocationId: invocationId, callerNodeId: node.id, executionPath, iterationMode: invocation.iterationMode === true, itemId: invocation.itemId || null } }),
                            executeIteration: iterationInput => executeWorkflowIteration({ input: iterationInput, run, user, modelCfg, toolList, deadline, deps, parentContext: { dagInputs, states, nodeMap, stack: childStack, executionPath, invocationId, callerNodeId: node.id, taskTransactionId, signal } })
                        };
                        result = await executeDagNodeWithPolicy({ run: childRun, user, modelCfg, node, resolvedInput, toolList, deadline, policy, stepIndex: 0, executionContext }, deps);
                        if (result.ok) {
                            const outputIssues = validateValueAgainstSchema(outputValueForContract(result.output, node), outputSchema, {}, `${node.title || node.id} 输出`, []);
                            if (outputIssues.length) {
                                const error = new Error(`子工作流节点输出不符合契约：${outputIssues[0]}`);
                                error.code = 'AGENT_DAG_OUTPUT_CONTRACT'; error.contractIssues = outputIssues;
                                result = { ...result, ok: false, error };
                            }
                        }
                    }
                    if (result.ok) {
                        const knowledgeEvidence = inheritDagEvidence(node, states, result.output);
                        await assertKnowledgeNodeOutput({ tool: node.tool, input: resolvedInput, output: result.output, knowledgeEvidence }, user, childRun, deps);
                        states.set(node.id, { status: 'completed', input: resolvedInput, output: result.output, knowledgeEvidence, compactOutput: clampText(result.output, 12000) });
                        await writeNode(run.id, node, { nodeKey: invocationNodeKey(node), status: 'completed', input: resolvedInput, output: packKnowledgeOutput(result.output, knowledgeEvidence), contractStatus: 'valid', contractIssues: [], attemptCount: result.attempt, durationMs: result.durationMs, completedAt: getBeijingTimestamp() });
                        continue;
                    }
                    if (result.error?.code === 'KNOWLEDGE_SOURCE_UNAVAILABLE') throw result.error;
                    const errorInfo = buildDagErrorInfo(result.error, node, { attempt: result.attempt });
                    const fallback = policy.onError === 'fallback' ? prepareDagFallbackOutput(node, outputSchema, errorInfo) : null;
                    if (fallback && !fallback.usable) { errorInfo.fallbackRejected = true; errorInfo.fallbackIssues = fallback.issues; }
                    const fallbackApplied = Boolean(fallback?.usable), continued = policy.onError === 'continue' || fallbackApplied;
                    const output = fallbackApplied ? fallback.output : { error: result.error.message, continued: true, errorInfo };
                    const status = continued ? 'continued_error' : 'error';
                    states.set(node.id, { status, input: resolvedInput, error: result.error.message, errorInfo: fallbackApplied ? fallback.errorInfo : errorInfo, fallbackApplied, ...(continued ? { output } : {}) });
                    await writeNode(run.id, node, { nodeKey: invocationNodeKey(node), status, input: resolvedInput, ...(continued ? { output } : {}), errorMessage: result.error.message, errorInfo: fallbackApplied ? fallback.errorInfo : errorInfo, contractStatus: result.error.contractIssues?.length ? 'invalid' : 'error', contractIssues: [...(result.error.contractIssues || []), ...(fallback && !fallback.usable ? fallback.issues : [])], attemptCount: result.attempt, durationMs: result.durationMs, completedAt: getBeijingTimestamp() });
                    if (policy.onError === 'stop') throw result.error;
                }
            }
            const outputs = {};
            dagSpec.nodes.filter(node => node.tool === 'workflow.output').forEach(node => {
                const value = states.get(node.id)?.output;
                if (value?.name) outputs[value.name] = value.presentation === 'table' ? { value: value.value, format: value.format, presentation: value.presentation, table: value.table, text: value.text } : value.presentation === 'file' ? { value: value.value, format: value.format, presentation: value.presentation, file: value.file, text: value.text } : value.value;
            });
            const failedNodes = dagSpec.nodes.filter(node => states.get(node.id)?.status === 'error');
            if (failedNodes.length) {
                const failed = failedNodes[0], error = new Error(`子工作流“${resolved.workflow.name}”节点失败：${failed.title || failed.id}；${states.get(failed.id)?.error || '未知错误'}`);
                error.code = 'AGENT_SUBWORKFLOW_NODE_FAILED'; error.nodeId = failed.id;
                error.failedNodes = failedNodes.map(node => ({ id: node.id, title: node.title || node.id, error: states.get(node.id)?.error || '' }));
                throw error;
            }
            // 无显式输出时同样核对实际末端，防止将截断摘要作为完整子流程结果。
            if (!Object.keys(outputs).length) {
                const upstream = new Set(dagSpec.nodes.flatMap(node => node.dependsOn || []));
                const terminalIds = dagSpec.nodes.filter(node => !upstream.has(node.id) && states.get(node.id)?.status === 'completed').map(node => node.id);
                require('./workflow-delivery').assertCompleteInputs({ tool: 'workflow.output', dependsOn: terminalIds }, dagSpec, states);
            }
            const fallback = buildDagFallbackFinalAnswer(dagSpec, states), outputNames = Object.keys(outputs);
            const output = outputNames.length === 1 ? outputs[outputNames[0]] : (outputNames.length ? outputs : fallback);
            await assertDagKnowledgeCurrent(dagSpec.nodes, states, user, childRun, deps);
            const knowledgeEvidence = mergeKnowledgeEvidence([...states.values()].map(state => state.knowledgeEvidence || state.output));
            const result = { workflowId, workflowName: resolved.workflow.name, version: resolved.version, versionId: resolved.version_id, invocationId, executionPath, output, outputs, text: extractReadableDagOutput(output) || fallback, ...(knowledgeEvidence ? { knowledgeEvidence } : {}) };
            await writeInvocation(deps, { ...invocationState, status: 'completed', output: result, completedAt: true });
            recordWorkflowInvocationResult({ status: 'completed' });
            return result;
        } catch (error) {
            if (error.code === 'AGENT_APPROVAL_REQUIRED') throw error;
            await writeInvocation(deps, { ...invocationState, status: 'error', error: error.message, completedAt: true }).catch(() => {});
            recordWorkflowInvocationResult({ status: 'error' });
            throw error;
        }
    }
    return { executeSubworkflowDag, executeWorkflowIteration, writeSubworkflowInvocation: writeInvocation };
}

module.exports = { createSubworkflowRuntime, normalizeIterationInput };
