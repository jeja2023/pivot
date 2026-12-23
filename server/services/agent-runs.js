const { isSuperAdmin } = require('../permissions');
const { getAgentTraceForUser } = require('./agent-traces');
const { summarizeAgentCheckpoints } = require('./agent-checkpoints');
const { resolvePersistedDagOutput } = require('./agent-dag-output');
const { getTaskVerificationForUser } = require('./agent-verification');
const { listTaskTransactionsForRun } = require('./agent-task-transactions');
const { listAgentEvidenceForUser } = require('./agent-evidence-items');
const { listWorkingMemoryRevisionsForUser } = require('./agent-working-memory-revisions');
const { listPromptInvocationsForUser } = require('./agent-prompt-registry');
const { listBrowserActionEvidenceForRun } = require('./agent-browser-action-evidence');
const { listAgentBrowserSessionsForRun } = require('./agent-browser-sessions');
const runRepository = require('../repositories/agent-runs');
const { taskDisplayTitle } = require('./task-display-title');

function attachRecovery(run) {
    const metadata = require('./agent-runtime/metadata').getRunMetadata(run);
    const recovery = require('./agent-verification-policy').recoveryView(run.status, run.recovery_snapshot || metadata.recovery, metadata.taskTransactionStatus);
    delete run.recovery_snapshot;
    if (recovery) {
        run.recovery = recovery;
        if (run.status === 'awaiting_commit') run.final_answer = '';
    }
}

async function getRunForUser(runId, user, options = {}) {
    const run = await runRepository.getRunForUser(runId, user?.id, {
        includeDeleted: Boolean(options.includeDeleted)
    });
    return run ? { ...run, title: taskDisplayTitle(run.title) } : null;
}

async function listRuns(user, options = {}) {
    const result = await runRepository.listRuns(user?.id, options);
    const rows = Array.isArray(result) ? result : result.runs || result.items || result.data;
    if (Array.isArray(rows) && rows.length) {
        const { batchInspectRunKnowledgeAccess, blockedRunDetail } = require('./knowledge-run-access');
        const checks = await batchInspectRunKnowledgeAccess(rows.map(row => row.id), user);
        for (let index = 0; index < rows.length; index++) {
            const row = rows[index];
            row.title = taskDisplayTitle(row.title);
            attachRecovery(row);
            const access = checks.get(String(row.id));
            if (!access.current) rows[index] = { ...blockedRunDetail(row, access).run, knowledgeAccess: access };
        }
    }
    return result;
}

async function listDeletedRunsForAdmin(user, limit = 15, page = 1) {
    if (!isSuperAdmin(user)) {
        const err = new Error('仅 admin 权限层级可查看智能体任务删除审计。');
        err.status = 403;
        throw err;
    }
    return await runRepository.listDeletedRunsForAdmin(limit, page);
}

async function listSteps(runId) {
    return await runRepository.listSteps(runId);
}

function safeWorkflowNodeId(value, fallback = 'node') {
    const normalized = String(value || fallback)
        .trim()
        .toLowerCase()
        .replace(/[^\w-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 48);
    return normalized || fallback;
}

function uniqueWorkflowNodeId(used, value, fallback) {
    const base = safeWorkflowNodeId(value, fallback);
    let candidate = base;
    let index = 2;
    while (used.has(candidate)) {
        candidate = `${base}_${index}`;
        index += 1;
    }
    used.add(candidate);
    return candidate;
}

function normalizeWorkflowDraftInput(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
    try {
        return JSON.parse(JSON.stringify(input));
    } catch (e) {
        return {};
    }
}

function buildWorkflowDraftLlmPrompt(run, toolNodes) {
    const referencedOutputs = toolNodes
        .map(node => {
            const reference = isDatabaseRecordQueryTool(node.tool)
                ? `{{nodes.${node.id}.output.structuredContent}}`
                : `{{nodes.${node.id}.output}}`;
            return `- ${node.title}：${reference}`;
        })
        .join('\n');
    const upstreamText = referencedOutputs || '- 没有可复用工具节点，请直接围绕原始任务目标形成结果。';
    const originalGoal = String(run?.goal || '').trim().slice(0, 12000);
    return [
        '请基于自由任务目标和上游节点输出，整理为可交付的中文结果。',
        '',
        '原始任务目标：' + (originalGoal || '未提供'),
        '',
        '上游节点输出：',
        upstreamText,
        '',
        '输出要求：',
        '1. 先给结论，再列依据和下一步建议。',
        '2. 明确说明哪些内容来自工具结果，哪些是你的分析。',
        '3. 如果上游结果不足，请指出需要补充的资料或能力。'
    ].join('\n');
}

function isContentReviewGoal(goal) {
    return /(校对|纠错|错别字|病句|文字检查|内容审核|新闻审核|标题审核)/i.test(String(goal || ''));
}

function isDatabaseRecordQueryTool(name) {
    return /(?:^|\.)db\.(?:run_readonly_query|sample_collection|aggregate)$/i.test(String(name || ''));
}

function contentReviewOutputSchema() {
    return {
        type: 'object',
        required: ['type', 'status', 'reviewComplete', 'stats', 'records', 'text'],
        properties: {
            type: { type: 'string' },
            status: { type: 'string', enum: ['completed', 'incomplete'] },
            reviewComplete: { type: 'boolean' },
            stats: {
                type: 'object',
                properties: {
                    sourceRowCount: { type: 'integer' }, processedRecords: { type: 'integer' }, skippedRecords: { type: 'integer' },
                    completedRecords: { type: 'integer' }, passedRecords: { type: 'integer' }, issueRecords: { type: 'integer' },
                    incompleteRecords: { type: 'integer' }, titleIssues: { type: 'integer' }, contentIssues: { type: 'integer' },
                    originalChars: { type: 'integer' }, cleanChars: { type: 'integer' }, modelCallCount: { type: 'integer' },
                    chunkTokens: { type: 'integer' }, overlapTokens: { type: 'integer' }, upstreamPartial: { type: 'boolean' },
                    oversizedRowCount: { type: 'integer' }, inputTruncated: { type: 'boolean' }
                }
            },
            records: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        recordId: {}, title: { type: 'string' }, status: { type: 'string', enum: ['passed', 'issues_found', 'incomplete'] },
                        reviewComplete: { type: 'boolean' }, titleIssueCount: { type: 'integer' }, contentIssueCount: { type: 'integer' },
                        chunkCount: { type: 'integer' }, originalChars: { type: 'integer' }, cleanChars: { type: 'integer' },
                        removedChars: { type: 'integer' }, error: { type: 'string' }, contextAdjusted: { type: 'boolean' },
                        issues: {
                            type: 'array', items: {
                                type: 'object', properties: {
                                    field: { type: 'string' }, category: { type: 'string' }, original: { type: 'string' },
                                    suggestion: { type: 'string' }, context: { type: 'string' }, reason: { type: 'string' },
                                    confidence: { type: 'string' }, chunkIndex: { type: 'integer' }
                                }
                            }
                        }
                    }
                }
            },
            artifact: { type: ['object', 'null'], properties: { id: {}, title: { type: 'string' }, type: { type: 'string' } } },
            warnings: { type: 'array', items: { type: 'string' } },
            text: { type: 'string' },
            markdown: { type: 'string' }
        }
    };
}

function buildWorkflowDraftFromRun(run, steps = []) {
    const used = new Set();
    const { workflowToolIssue } = require('./workflow-tool-scope');
    const toolSteps = steps
        .filter(step => step.type === 'tool' && step.tool_name && step.status !== 'error' && !workflowToolIssue({ tool: step.tool_name }))
        .slice(0, 12);
    const toolNodes = toolSteps.map((step, index) => {
        const id = uniqueWorkflowNodeId(used, step.tool_name || step.title, `tool_${index + 1}`);
        return {
            id,
            title: String(step.title || `执行工具：${step.tool_name}`).replace(/^工具执行完成：/, '').slice(0, 120) || `工具节点 ${index + 1}`,
            tool: step.tool_name,
            input: normalizeWorkflowDraftInput(step.input),
            dependsOn: index === 0 ? [] : [Array.from(used)[index - 1]],
            condition: 'success',
            retryLimit: 1,
            timeoutMs: 0,
            onError: 'skip_dependents'
        };
    });
    const modelId = String(run.model_id || '').trim();
    const recordQueryNode = toolNodes.slice().reverse().find(node => isDatabaseRecordQueryTool(node.tool));
    const buildOutputNode = (sourceNode, valuePath = 'output.text') => ({
        id: uniqueWorkflowNodeId(used, 'workflow_output', 'workflow_output'),
        title: '输出最终结果',
        tool: 'workflow.output',
        input: {
            name: 'result',
            value: '{{nodes.' + sourceNode.id + '.' + valuePath + '}}',
            format: 'markdown',
            presentation: 'default'
        },
        dependsOn: [sourceNode.id],
        condition: 'success',
        retryLimit: 0,
        timeoutMs: 0,
        onError: 'stop'
    });

    if (recordQueryNode && isContentReviewGoal(run.goal)) {
        const reviewId = uniqueWorkflowNodeId(used, 'content_review', 'content_review');
        const reviewNode = {
            id: reviewId,
            title: '清洗并校对新闻内容',
            tool: 'agent.content_review',
            input: {
                records: '{{nodes.' + recordQueryNode.id + '.output.structuredContent}}',
                model: modelId,
                idField: 'id',
                titleField: 'title',
                contentField: 'content',
                instructions: String(run.goal || '').trim().slice(0, 6000),
                maxRecords: 50,
                chunkTokens: 3000,
                overlapTokens: 80,
                maxTokens: 1800,
                concurrency: 2,
                maxSummaryChars: 30000,
                reportTitle: '新闻内容校对报告'
            },
            outputSchema: contentReviewOutputSchema(),
            dependsOn: [recordQueryNode.id],
            condition: 'success',
            retryLimit: 1,
            timeoutMs: 0,
            onError: 'stop'
        };
        const outputNode = buildOutputNode(reviewNode);
        const nodes = [...toolNodes, reviewNode, outputNode];
        const sourceTitle = String(run.title || run.goal || '').trim();
        return {
            name: ('由自由任务生成：' + (sourceTitle || run.id)).slice(0, 100),
            description: ('从自由任务 ' + run.id + ' 生成的富文本内容校对工作流，已保留原任务审核规则。').slice(0, 300),
            dagSpec: { nodes },
            sourceRun: {
                id: run.id,
                title: run.title || '',
                goal: run.goal || '',
                run_mode: run.run_mode || '',
                status: run.status || '',
                model_id: run.model_id || null,
                model_name: run.model_name || ''
            },
            summary: {
                toolNodeCount: toolNodes.length,
                nodeCount: nodes.length,
                contentReviewOptimized: true,
                generatedAt: new Date().toISOString()
            }
        };
    }

    const llmId = uniqueWorkflowNodeId(used, 'llm_summary', 'llm_summary');
    const llmNode = {
        id: llmId,
        title: '汇总自由任务结果',
        tool: 'agent.llm',
        input: {
            prompt: buildWorkflowDraftLlmPrompt(run, toolNodes),
            model: modelId,
            maxSteps: Number(run.max_steps || 20) || 20,
            temperature: 0.2,
            maxTokens: 2400,
            responseFormat: 'markdown'
        },
        dependsOn: toolNodes.length ? [toolNodes[toolNodes.length - 1].id] : [],
        condition: 'success',
        retryLimit: 0,
        timeoutMs: 0,
        onError: 'skip_dependents'
    };
    const outputNode = buildOutputNode(llmNode);
    const sourceTitle = String(run.title || run.goal || '').trim();
    return {
        name: `由自由任务生成：${sourceTitle || run.id}`.slice(0, 100),
        description: `从自由任务 ${run.id} 生成的工作流草稿。请在编排页检查节点、参数和发布策略后再用于生产任务。`.slice(0, 300),
        dagSpec: { nodes: [...toolNodes, llmNode, outputNode] },
        sourceRun: {
            id: run.id,
            title: run.title || '',
            goal: run.goal || '',
            run_mode: run.run_mode || '',
            status: run.status || '',
            model_id: run.model_id || null,
            model_name: run.model_name || ''
        },
        summary: {
            toolNodeCount: toolNodes.length,
            nodeCount: toolNodes.length + 2,
            generatedAt: new Date().toISOString()
        }
    };
}

async function createWorkflowDraftFromRun(runId, user) {
    const run = await runRepository.getRunForUser(runId, user?.id);
    if (!run) return null;
    if (String(run.run_mode || '') === 'dag') {
        const err = new Error('工作流任务已经具备编排结构，请直接在工作流页加载或复制。');
        err.status = 400;
        throw err;
    }
    return buildWorkflowDraftFromRun(run, await listSteps(run.id));
}

function sortDagNodesByDependencies(nodes = []) {
    const entries = nodes.map((node, index) => ({
        node,
        index,
        key: String(node.node_key || node.id || `__node_${index}`),
        uniqueKey: `${String(node.node_key || node.id || '__node')}::${index}`
    }));
    const keys = new Set(entries.map(entry => entry.key));
    const dependencyKeys = (node) => (Array.isArray(node.depends_on) ? node.depends_on : [])
        .map(dep => String(dep || '').trim())
        .filter(dep => dep && keys.has(dep));
    const ordered = [];
    const placed = new Set();
    const placedKeys = new Set();
    while (ordered.length < entries.length) {
        const remaining = entries.filter(entry => !placed.has(entry.uniqueKey));
        const ready = remaining.filter(entry => dependencyKeys(entry.node).every(dep => placedKeys.has(dep)));
        const layer = ready.length ? ready : remaining;
        layer.sort((a, b) => a.index - b.index);
        layer.forEach(entry => {
            if (placed.has(entry.uniqueKey)) return;
            placed.add(entry.uniqueKey);
            placedKeys.add(entry.key);
            ordered.push(entry.node);
        });
    }
    return ordered;
}

async function listDagNodes(runId) {
    const nodes = await runRepository.listDagNodes(runId);
    return sortDagNodesByDependencies(nodes || []);
}

async function listWorkflowInvocationsForUser(runId, user) {
    const run = await getRunForUser(runId, user);
    if (!run || String(run.run_mode || '') !== 'dag') return null;
    return await runRepository.listWorkflowInvocations(run.id);
}

async function listWorkflowIterationItemsForUser(runId, user) {
    const run = await getRunForUser(runId, user);
    if (!run || String(run.run_mode || '') !== 'dag') return null;
    return await runRepository.listWorkflowIterationItems(run.id);
}

async function getDagNodeCompleteOutputForUser(runId, nodeId, user) {
    const run = await getRunForUser(runId, user);
    if (!run || String(run.run_mode || '') !== 'dag') return null;
    const nodeKey = String(nodeId || '').trim();
    if (!nodeKey) return null;
    const node = (await listDagNodes(run.id)).find(item => String(item.node_key || '') === nodeKey);
    if (!node) return null;
    const access = await require('./knowledge-run-access').inspectRunKnowledgeAccess(run.id, user);
    if (!access.current) return { nodeId: node.node_key, status: node.status, complete: false, source: 'unavailable',
        output: { knowledgeSourceVersion: 1, sources: [], retrieval: { status: 'blocked', reasonCode: access.reasonCode } }, outputRef: null };
    const resolved = await resolvePersistedDagOutput(node.output, { user });
    const restored = require('./knowledge-evidence-lineage').unpackKnowledgeOutput(resolved.value);
    const [presented] = await require('./knowledge-tool-results').presentKnowledgeSteps([{ ...node, output: restored.value, knowledge_evidence: node.knowledge_evidence || restored.knowledgeEvidence }], user);
    const available = presented.output === restored.value;
    return {
        nodeId: node.node_key,
        status: node.status,
        complete: available && resolved.complete,
        source: available ? resolved.source : 'unavailable',
        output: presented.output,
        outputRef: available ? String(node.output?.outputRef || '').trim() || null : null
    };
}

function getRunProgress(run, steps = []) {
    return require('./agent-round-progress').buildRunProgress(run, steps);
}

async function getRunDetailForUser(runId, user, options = {}) {
    const progressOnly = options.view === 'progress';
    const run = progressOnly
        ? await require('../repositories/agent-run-overview').readRunProgress(runId, user?.id)
        : await getRunForUser(runId, user);
    if (!run) return null;
    const access = await require('./knowledge-run-access').inspectRunKnowledgeAccess(run.id, user);
    if (!access.current) return require('./knowledge-run-access').blockedRunDetail(run, access);
    const waiting = require('./agent-runtime/state-machine').EXECUTION_LEASE_STATUSES.includes(run.status)
        && require('./model-request-monitor').taskQueueMessage(user, run.id);
    if (waiting) run.modelQueueMessage = waiting;
    if (progressOnly) return { detailLevel: 'progress', run };
    attachRecovery(run);
    const projectMetadata = require('./agent-runtime/metadata').getRunMetadata(run);
    if (projectMetadata.workspaceTurn) {
        const { view } = await require('./workspace-actions').state(user.id, run.session_id, run.workspace_project_binding, projectMetadata.workspaceTarget?.activationId, run.id);
        run.workspaceAction = view;
        if (view.action !== 'review_receipt' || !run.recovery?.checkpointId) run.recovery = view;
    }
    if (options.view === 'overview') return require('./agent-run-overview').getRunOverview(run, user);
    const parts = await require('./agent-run-detail-parts').readRunDetailParts([
        () => listSteps(run.id),
        () => listDagNodes(run.id),
        () => run.run_mode === 'dag' ? runRepository.listWorkflowInvocations(run.id) : [],
        () => run.run_mode === 'dag' ? runRepository.listWorkflowIterationItems(run.id) : [],
        () => getAgentTraceForUser(run.id, user),
        () => summarizeAgentCheckpoints(run.id),
        () => getTaskVerificationForUser(run.id, user),
        () => listAgentEvidenceForUser(run.id, user),
        () => listTaskTransactionsForRun(run.id, user, { limit: 20 }),
        () => listWorkingMemoryRevisionsForUser(run.id, user, { limit: 12 }),
        () => listPromptInvocationsForUser(run.id, user, { limit: 20 }),
        () => listBrowserActionEvidenceForRun(run.id, user, { limit: 50 }),
        () => listAgentBrowserSessionsForRun(run.id, user, { limit: 20 })
    ]);
    const [steps, dagNodes, invocations, iterationItems, trace, checkpoints, verification, evidence, transactions, workingMemoryRevisions, promptInvocations, browserActionEvidence, browserSessions] = parts.values;
    let effectiveDagNodes = dagNodes || [];
    if (String(run.run_mode || '').toLowerCase() === 'dag' && effectiveDagNodes.length === 0) {
        let metadata = run.metadata;
        if (typeof metadata === 'string') {
            try { metadata = JSON.parse(metadata); } catch (e) { metadata = {}; }
        }
        const nodes = Array.isArray(metadata?.dagSpec?.nodes) ? metadata.dagSpec.nodes : [];
        if (nodes.length > 0) {
            effectiveDagNodes = nodes.map(node => ({
                run_id: run.id,
                node_key: node.id,
                title: node.title || node.id,
                tool_name: node.tool,
                status: 'pending',
                input: node.input || {},
                output: null,
                depends_on: node.dependsOn || [],
                condition: node.condition || 'success',
                attempt_count: 0
            }));
        }
    }
    let metadata = run.metadata;
    if (typeof metadata === 'string') {
        try { metadata = JSON.parse(metadata); } catch (_) { metadata = {}; }
    }
    const presented = await require('./knowledge-tool-results').presentKnowledgeSteps(effectiveDagNodes, user);
    if (run.run_mode === 'dag' && ['completed', 'partial'].includes(run.status)) {
        const decisions = await require('./workflow-delivery').inspectDeliveries(run, effectiveDagNodes, user, {
            getTransaction: async id => transactions?.find(item => item.id === id)
        }).catch(() => null);
        for (const node of presented) {
            if (node.tool_name !== 'workflow.output' || node.status !== 'completed') continue;
            const issue = decisions?.get(node.node_key) ?? '暂时无法核对交付条件，请刷新重试。';
            const definition = metadata?.dagSpec?.nodes?.find(item => item.id === node.node_key);
            const format = definition?.input?.deliveryFormat;
            node.delivery = { allowed: !issue, issue, ...(['md', 'docx'].includes(format) ? { formats: [format] } : {}) };
        }
    }
    return {
        run,
        warnings: parts.warnings,
        steps: await require('./knowledge-tool-results').presentKnowledgeSteps(steps, user),
        dagNodes: presented,
        invocations: invocations || [],
        iterationItems: iterationItems || [],
        progress: getRunProgress(run, steps || []),
        trace,
        checkpoints,
        approval: run.status === 'approval_required' ? require('./chat-task-presentation').approvalSummary(metadata?.pendingApproval) : null,
        taskContract: metadata?.taskContract || null,
        verification: verification || metadata?.taskVerification || null,
        evidence: evidence || [],
        transactions: transactions || [],
        workingMemoryRevisions: workingMemoryRevisions || [],
        promptInvocations: promptInvocations || [],
        browserActionEvidence: browserActionEvidence || [],
        browserSessions: browserSessions || []
    };
}

async function updateAgentRunTitleAndGoalForUser(runId, user, payload = {}) {
    const userId = Number(user?.id);
    if (!userId) return null;
    return await runRepository.updateAgentRunTitleAndGoal(runId, userId, payload);
}

module.exports = {
    createWorkflowDraftFromRun,
    getDagNodeCompleteOutputForUser,
    getRunDetailForUser,
    getRunForUser,
    getRunProgress,
    listDagNodes,
    listWorkflowInvocationsForUser,
    listWorkflowIterationItemsForUser,
    listDeletedRunsForAdmin,
    listRuns,
    sortDagNodesByDependencies,
    listSteps,
    updateAgentRunTitleAndGoalForUser
};
