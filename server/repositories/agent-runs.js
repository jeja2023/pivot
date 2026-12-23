/**
 * server/repositories/agent-runs.js
 * 智能体运行记录 PostgreSQL 数据访问层。
 */
const { query, queryOne, execute } = require('../db/client');
const { likeOperator } = require('../db/dialect');
const { parseJsonObject, normalizeAgentGoal, MAX_CHAT_AGENT_GOAL_LENGTH } = require('../services/agent-validators');
const { TERMINAL_STATUSES } = require('../services/agent-runtime/state-machine');

function normalizeBooleanOption(value) {
    if (value === true) return true;
    return ['1', 'true', 'yes', 'on'].includes(String(value || '').trim().toLowerCase());
}

/**
 * 排除预览运行与评测运行的过滤条件（PostgreSQL）。
 * metadata 是 TEXT 列且历史数据可能非法，PG 统一靠 pivot_json_extract 内建异常捕获。
 */
function previewRunFilterSql(alias = 'r') {
    return `(
        lower(COALESCE(
            pivot_json_extract(${alias}.metadata::text, '{workflowRunSource}'),
            pivot_json_extract(${alias}.metadata::text, '{workflow_run_source}'),
            pivot_json_extract(${alias}.metadata::text, '{runSource}'),
            ''
        )) != 'preview'
        AND pivot_json_extract(${alias}.metadata::text, '{evaluation,evalRunId}') IS NULL
    )`;
}

function normalizeRunTypeFilter(value) {
    const normalized = String(value || '').trim().toLowerCase();
    if (['free', 'standard', 'quick'].includes(normalized)) return 'free';
    if (['workflow', 'dag'].includes(normalized)) return 'workflow';
    if (['scheduled', 'schedule'].includes(normalized)) return 'scheduled';
    return '';
}

async function enrichRunModelNames(runs = []) {
    if (!Array.isArray(runs) || runs.length === 0) return runs;
    const missingRuns = runs.filter(r => !r.model_name || r.run_mode === 'dag');
    if (missingRuns.length === 0) return runs;

    const allModels = await query('SELECT id, name, model_name FROM models').catch(() => []);
    const modelMap = new Map();
    allModels.forEach(m => {
        if (m.id) modelMap.set(String(m.id), m.name);
        if (m.model_name) modelMap.set(m.model_name, m.name);
    });

    for (const run of missingRuns) {
        if (run.run_mode === 'dag') {
            if (run.model_name && run.model_name !== '-') {
                continue;
            }
            const meta = parseJsonObject(run.metadata) || {};
            const nodes = Array.isArray(meta?.dagSpec?.nodes) ? meta.dagSpec.nodes : [];
            const llmNodes = nodes.filter(n => ['agent.llm', 'agent.content_review', 'agent.delegate'].includes(String(n?.tool || '').trim()));
            if (llmNodes.length === 0) {
                run.model_name = '无需模型 (纯工具)';
            } else {
                const rawModels = llmNodes.map(n => String(n.input?.model || n.input?.modelId || n.input?.model_name || '').trim()).filter(Boolean);
                const unique = [...new Set(rawModels)];
                if (unique.length === 0) {
                    run.model_name = '工作流节点配置';
                } else if (unique.length === 1) {
                    run.model_name = modelMap.get(unique[0]) || unique[0];
                } else {
                    const names = unique.map(id => modelMap.get(id) || id);
                    run.model_name = names.length <= 2 ? names.join(' / ') : `多模型 (${names.length}个)`;
                }
            }
        } else if (!run.model_name || run.model_name === '-') {
            if (run.model_id) {
                run.model_name = modelMap.get(String(run.model_id)) || String(run.model_id);
            } else {
                run.model_name = '-';
            }
        }
    }
    return runs;
}

async function getRunById(runId, { includeDeleted = false } = {}) {
    const row = await queryOne(`
        SELECT r.*,
               COALESCE(cm.name, m.name) AS model_name
        FROM agent_runs r
        LEFT JOIN models m ON m.id = r.model_id
        LEFT JOIN models cm ON cm.id = r.chosen_model_id
        WHERE r.id = ? ${includeDeleted ? '' : 'AND r.deleted_at IS NULL'}
    `, [runId]);
    if (!row) return null;
    await enrichRunModelNames([row]);
    return row;
}

async function getRunForUser(runId, userId, { includeDeleted = false } = {}) {
    const row = await queryOne(`
        SELECT r.*, ${require('./agent-delivery-receipts').deliveryRecoverySql} AS recovery_snapshot,
               COALESCE(cm.name, m.name) AS model_name
        FROM agent_runs r
        LEFT JOIN models m ON m.id = r.model_id
        LEFT JOIN models cm ON cm.id = r.chosen_model_id
        WHERE r.id = ? AND r.user_id = ?
          ${includeDeleted ? '' : 'AND r.deleted_at IS NULL'}
    `, [runId, userId]);
    if (!row) return null;
    await enrichRunModelNames([row]);
    return row;
}

function getRunByDedupeKey(userId, dedupeKey, { includeDeleted = false } = {}, db = { queryOne }) {
    return db.queryOne(`
        SELECT * FROM agent_runs WHERE user_id = ? AND dedupe_key = ? AND (?::boolean OR deleted_at IS NULL)
        ORDER BY deleted_at NULLS FIRST, created_at DESC LIMIT 1
    `, [userId, dedupeKey, includeDeleted]);
}

async function listRuns(userId, options = {}) {
    const safeLimit = Math.min(Math.max(Number.parseInt(options.limit, 10) || 15, 1), 100);
    const safePage = Math.max(Number.parseInt(options.page, 10) || 1, 1);
    const offset = (safePage - 1) * safeLimit;
    const status = String(options.status || '').trim();
    const searchText = String(options.query || '').trim();
    const runType = normalizeRunTypeFilter(options.runType || options.run_type || options.type);
    const where = ['r.user_id = ?', 'r.deleted_at IS NULL'];
    const params = [userId];
    const scheduleId = options.scheduleId === undefined || options.scheduleId === null || options.scheduleId === ''
        ? null
        : Number(options.scheduleId);
    if (scheduleId !== null && Number.isInteger(scheduleId) && scheduleId > 0) {
        where.push('r.schedule_id = ?');
        params.push(scheduleId);
    }
    if (!normalizeBooleanOption(options.includePreview)) {
        where.push(previewRunFilterSql('r'));
    }
    if (status) {
        where.push('r.status = ?');
        params.push(status);
    }
    if (runType === 'workflow') {
        where.push("r.run_mode = 'dag' AND r.schedule_id IS NULL");
        if (options.workflowId) {
            where.push("COALESCE(NULLIF(r.metadata->>'workflowId', ''), r.metadata->>'workflowEditorId') = ?");
            params.push(String(options.workflowId));
        } else if (options.workflowDraftKey) {
            where.push("r.metadata->>'workflowDraftKey' = ?");
            params.push(String(options.workflowDraftKey));
        }
    } else if (runType === 'free') {
        where.push("r.run_mode != 'dag' AND r.schedule_id IS NULL");
    } else if (runType === 'scheduled') {
        where.push('r.schedule_id IS NOT NULL');
    }
    if (searchText) {
        const like = likeOperator();
        where.push(`(r.title ${like} ? OR r.goal ${like} ? OR COALESCE(cm.name, m.name) ${like} ?)`);
        const pattern = `%${searchText}%`;
        params.push(pattern, pattern, pattern);
    }
    const whereSql = where.join('\n          AND ');
    const orderBy = options.recentActivity === true ? 'COALESCE(updated_at, created_at) DESC, id DESC' : 'created_at DESC';

    const totalRow = await queryOne(`
        SELECT COUNT(*) AS count
        FROM agent_runs r
        LEFT JOIN models m ON m.id = r.model_id
        LEFT JOIN models cm ON cm.id = r.chosen_model_id
        WHERE ${whereSql}
    `, params);
    const total = Number(totalRow?.count || 0);

    const data = await query(`
        WITH filtered_runs AS (
            SELECT r.id, r.session_id, r.model_id, r.chosen_model_id, r.title, r.goal, r.next_run_goal, r.status, r.final_answer, r.error_message,
                   r.max_steps, r.parent_run_id, r.priority, r.run_mode, r.tool_policy, r.tool_allowlist,
                   r.approval_policy, r.timeout_ms, r.tool_timeout_ms, r.retry_limit, r.retry_count, r.retry_after,
                   r.max_token_budget, r.export_count, r.template_id, r.schedule_id, r.context_config, r.resume_from_step,
                   r.started_at, r.last_heartbeat_at, r.input_tokens, r.output_tokens, r.total_tokens,
                   r.cancelled_at, r.created_at, r.updated_at, r.completed_at, r.metadata,
                   ${require('./agent-delivery-receipts').deliveryRecoverySql} AS recovery_snapshot,
                   COALESCE(cm.name, m.name) AS model_name
            FROM agent_runs r
            LEFT JOIN models m ON m.id = r.model_id
            LEFT JOIN models cm ON cm.id = r.chosen_model_id
            WHERE ${whereSql}
            ORDER BY ${options.recentActivity === true ? 'COALESCE(r.updated_at, r.created_at) DESC, r.id DESC' : 'r.created_at DESC'}
            LIMIT ?
            OFFSET ?
        ),
        step_stats AS (
            SELECT s.run_id,
                   COUNT(*) AS step_count,
                   SUM(CASE WHEN s.type = 'tool' THEN 1 ELSE 0 END) AS tool_count,
                   SUM(CASE WHEN s.status = 'error' THEN 1 ELSE 0 END) AS error_count
            FROM agent_steps s
            JOIN filtered_runs fr ON fr.id = s.run_id
            GROUP BY s.run_id
        )
        SELECT fr.*,
               COALESCE(ss.step_count, 0) AS step_count,
               COALESCE(ss.tool_count, 0) AS tool_count,
               COALESCE(ss.error_count, 0) AS error_count
        FROM filtered_runs fr
        LEFT JOIN step_stats ss ON ss.run_id = fr.id
        ORDER BY ${orderBy}
    `, [...params, safeLimit, offset]);

    await enrichRunModelNames(data);

    return { data, total, page: safePage, limit: safeLimit };
}

async function listDeletedRunsForAdmin(limit = 15, page = 1) {
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 15, 1), 200);
    const safePage = Math.max(Number.parseInt(page, 10) || 1, 1);
    const offset = (safePage - 1) * safeLimit;
    const rows = await query(`
        SELECT r.id, r.user_id, COALESCE(NULLIF(u.deleted_username, ''), u.username) AS username, u.nickname, u.unit, r.session_id, r.model_id, r.chosen_model_id,
               COALESCE(cm.name, m.name) AS model_name, r.title, r.goal, r.status, r.error_message, r.max_steps,
               r.parent_run_id, r.priority, r.run_mode, r.tool_policy, r.approval_policy,
               r.timeout_ms, r.tool_timeout_ms, r.retry_limit, r.retry_count, r.retry_after, r.max_token_budget, r.export_count,
               r.started_at, r.last_heartbeat_at,
               r.input_tokens, r.output_tokens, r.total_tokens,
               r.cancelled_at, r.created_at, r.updated_at, r.completed_at,
               r.deleted_at, r.deleted_by_user, r.delete_reason, r.metadata,
               COALESCE(NULLIF(du.deleted_username, ''), du.username) AS deleted_by_username, du.nickname AS deleted_by_nickname,
               (SELECT COUNT(*) FROM agent_steps s WHERE s.run_id = r.id) AS step_count,
               (SELECT COUNT(*) FROM agent_steps s WHERE s.run_id = r.id AND s.type = 'tool') AS tool_count,
               (SELECT COUNT(*) FROM agent_steps s WHERE s.run_id = r.id AND s.status = 'error') AS error_count,
               COUNT(*) OVER() AS total_count
        FROM agent_runs r
        LEFT JOIN users u ON u.id = r.user_id
        LEFT JOIN users du ON du.id = r.deleted_by_user
        LEFT JOIN models m ON m.id = r.model_id
        LEFT JOIN models cm ON cm.id = r.chosen_model_id
        WHERE r.deleted_at IS NOT NULL
        ORDER BY r.deleted_at DESC, r.id DESC
        LIMIT ? OFFSET ?
    `, [safeLimit, offset]);
    const total = Number(rows[0]?.total_count || 0);
    for (const row of rows) delete row.total_count;
    await enrichRunModelNames(rows);
    return { data: rows, total, page: safePage, limit: safeLimit };
}

async function listSteps(runId) {
    const steps = await query(`
        SELECT id, step_index, type, title, tool_name, input, output, error_message, status, duration_ms, started_at, completed_at, created_at
        FROM agent_steps
        WHERE run_id = ?
        ORDER BY step_index ASC, id ASC
    `, [runId]);
    return steps.map(step => ({
        ...step,
        input: parseJsonObject(step.input) || step.input,
        output: require('../services/knowledge-evidence-lineage').unpackKnowledgeOutput(step.output).value,
        knowledge_evidence: require('../services/knowledge-evidence-lineage').unpackKnowledgeOutput(step.output).knowledgeEvidence
    }));
}

async function listDagNodes(runId) {
    // condition 在 PostgreSQL 中是关键字，必须加引号。
    const nodes = await query(`
        SELECT id, run_id, node_key, title, tool_name, input, input_schema, output_schema, depends_on, "condition", status,
               output, reused_from_run_id, error_message, error_info, contract_status, contract_issues, attempt_count, duration_ms, started_at, completed_at, created_at
        FROM agent_dag_nodes
        WHERE run_id = ?
        ORDER BY id ASC
    `, [runId]);
    return nodes.map(node => ({
        ...node,
        input: parseJsonObject(node.input) || {},
        input_schema: parseJsonObject(node.input_schema) || {},
        output_schema: parseJsonObject(node.output_schema) || {},
        depends_on: parseJsonObject(node.depends_on) || [],
        error_info: parseJsonObject(node.error_info) || {},
        contract_issues: parseJsonObject(node.contract_issues) || [],
        output: require('../services/knowledge-evidence-lineage').unpackKnowledgeOutput(node.output).value,
        knowledge_evidence: require('../services/knowledge-evidence-lineage').unpackKnowledgeOutput(node.output).knowledgeEvidence
    }));
}

async function listWorkflowInvocations(runId) {
    const rows = await query(`
        SELECT invocation_id, run_id, parent_invocation_id, caller_node_key, workflow_id, workflow_version_id, workflow_version,
               invocation_path, status, input_json, output_json, error_message, created_at, updated_at, completed_at
        FROM agent_workflow_invocations
        WHERE run_id = ?
        ORDER BY created_at ASC, invocation_path ASC
    `, [runId]);
    return rows.map(row => ({
        ...row,
        input_json: parseJsonObject(row.input_json) || {},
        output_json: parseJsonObject(row.output_json) || row.output_json || null
    }));
}

async function listWorkflowIterationItems(runId) {
    const rows = await query(`
        SELECT id, run_id, iteration_key, input_index, item_id, input_digest, workflow_id, workflow_version_id,
               invocation_id, status, input_json, result_json, error_message, created_at, updated_at, completed_at
        FROM agent_workflow_iteration_items
        WHERE run_id = ?
        ORDER BY iteration_key ASC, input_index ASC
    `, [runId]);
    return rows.map(row => ({
        ...row,
        input_json: parseJsonObject(row.input_json) || {},
        result_json: parseJsonObject(row.result_json) || row.result_json || null
    }));
}

async function updateAgentRunTitleAndGoal(runId, userId, { title, goal, expectedNextRunGoal } = {}) {
    const run = await getRunForUser(runId, userId);
    if (!run) return null;
    if (expectedNextRunGoal !== undefined && expectedNextRunGoal !== run.next_run_goal) {
        throw Object.assign(new Error('重跑目标已变化，请刷新后重新修改。'), { status: 409, code: 'AGENT_RUN_EDIT_CONFLICT' });
    }
    const newTitle = title === undefined ? run.title : String(title || '').trim().slice(0, 200);
    let nextGoal = run.next_run_goal;
    if (goal !== undefined && String(goal).trim() !== (nextGoal ?? run.goal)) {
        if (!TERMINAL_STATUSES.has(run.status)) {
            throw Object.assign(new Error('任务尚未结束，当前只能修改标题。请在任务详情中处理当前步骤或停止任务后再修改目标。'),
                { status: 409, code: 'AGENT_RUN_GOAL_LOCKED' });
        }
        const chat = require('../services/chat-agent-bridge').isChatAgentRun(run);
        const clean = normalizeAgentGoal(goal, chat ? { maxLength: MAX_CHAT_AGENT_GOAL_LENGTH } : {});
        nextGoal = clean === run.goal ? null : clean;
    }
    // 执行目标、工作状态和验收记录属于同一次运行。只写下次重跑的草稿，避免覆盖并发提交的元数据。
    const changed = await execute(`
        UPDATE agent_runs
        SET title = ?, next_run_goal = ?, updated_at = clock_timestamp()
        WHERE id = ? AND user_id = ? AND deleted_at IS NULL
          AND next_run_goal IS NOT DISTINCT FROM ?::text AND title IS NOT DISTINCT FROM ?::text
          AND (next_run_goal IS NOT DISTINCT FROM ?::text OR status = ?)
    `, [newTitle, nextGoal, runId, userId, run.next_run_goal, run.title, nextGoal, run.status]);
    if (!changed) throw Object.assign(new Error('任务已变化，请刷新后重新修改。'), { status: 409, code: 'AGENT_RUN_EDIT_CONFLICT' });
    return getRunForUser(runId, userId);
}

module.exports = {
    previewRunFilterSql,
    getRunById,
    getRunForUser,
    getRunByDedupeKey,
    updateAgentRunTitleAndGoal,
    listRuns,
    listDeletedRunsForAdmin,
    listSteps,
    listDagNodes,
    listWorkflowInvocations,
    listWorkflowIterationItems
};
