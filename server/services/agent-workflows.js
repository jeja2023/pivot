const { query, queryOne, execute, transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const {
    parseJsonObject,
    normalizeDagSpec,
    inspectDagTopology
} = require('./agent-validators');
const { formatToolList } = require('./agent-tool-catalog');
const { inspectDagContracts } = require('./agent-dag-contracts');
const workflowRepository = require('../repositories/workflows');
const {
    canAccessSharedResource,
    normalizeShareScope,
    normalizeShareSettings,
    parseAllowedUnits,
    parseAllowedUserIds
} = require('./unit-visibility');
const { filterExistingShareUserIds, listShareTargets } = require('./share-targets');
const { buildAgentWorkflowDependencyManifest, inspectAgentWorkflowDependencies } = require('./agent-workflow-dependencies');
const { modelGateEnabled, workflowModelCapabilities } = require('./model-capability-gates');
const { getPrimaryTenantId } = require('./enterprise-access');
const { isTenantAdmin } = require('./agent-skill-access');
const { persistWorkflowToolReleaseBindings } = require('./workflow-tool-releases');

/**
 * 工作流访问判定：所有者可读写，共享工作流按部门范围只读可运行。
 * write 为 true 时只承认所有者，保证编辑、发布、回滚和删除始终留在创建人手里。
 */
function assertWorkflowAccess(workflow, user, write = false) {
    if (!canAccessSharedResource(workflow, user, write)) return false;
    // 共享工作流只在发布后对接收方可见，避免草稿通过列表或运行入口泄露。
    if (!write && Number(workflow?.user_id) !== Number(user?.id)
        && normalizeShareScope(workflow?.scope) === 'shared'
        && !workflow?.published_version_id) return false;
    return true;
}

// 读取工作流原始行，不做归属过滤，由调用方用 assertWorkflowAccess 判定
async function findWorkflowRow(workflowId, { includeDeleted = false } = {}) {
    return await workflowRepository.getWorkflowById(workflowId, { includeDeleted });
}

// 取出仅所有者可操作的工作流，权限不足统一返回 null 交给路由层转 404
async function findOwnedWorkflowRow(workflowId, user) {
    const row = await findWorkflowRow(workflowId);
    return row && assertWorkflowAccess(row, user, true) ? row : null;
}

function normalizeDagRunInputs(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).slice(0, 50).map(([key, item]) => [String(key).trim().slice(0, 80), item]));
}

function llmNodeInputText(node) {
    const input = node?.input && typeof node.input === 'object' ? node.input : {};
    return [
        input.prompt,
        input.systemPrompt,
        input.system_prompt,
        input.input,
        input.text
    ].map(value => String(value || '')).join('\n');
}

function llmNodeReferencesWorkflowInput(node) {
    return /\{\{\s*(?:goal|run\.goal|inputs?\.|run\.inputs?\.)/i.test(llmNodeInputText(node));
}

function validateLlmNodePlacement(dagSpec) {
    const nodes = Array.isArray(dagSpec?.nodes) ? dagSpec.nodes : [];
    return nodes
        .filter(node => String(node?.tool || '').trim() === 'agent.llm')
        .filter(node => !(Array.isArray(node.dependsOn) && node.dependsOn.length > 0))
        .filter(node => !llmNodeReferencesWorkflowInput(node))
        .map(node => `${node.title || node.id} 缺少上游输入，请连接数据/检索节点，或在提示词中引用 {{goal}} / {{inputs.*}}。`);
}

function assertWorkflowLlmNodesConfigured(dagSpec, { requireDelegateModel = true } = {}) {
    const nodes = Array.isArray(dagSpec?.nodes) ? dagSpec.nodes : [];
    const modelNodes = nodes.filter(node => {
        const tool = String(node?.tool || '').trim();
        // 门禁关闭期间，已保存版本可以沿用历史委派模型选择。新定义须显式绑定。
        return (requireDelegateModel || tool !== 'agent.delegate') && workflowModelCapabilities(tool).length;
    });
    const unconfiguredNode = modelNodes.find(node => !String(
        node?.input?.model || node?.input?.modelId || node?.input?.model_id || ''
    ).trim());
    if (unconfiguredNode) {
        const err = new Error(`${unconfiguredNode.title || unconfiguredNode.id || '大模型节点'} 需要填写节点模型。`);
        err.status = 400;
        throw err;
    }
    const placementIssues = validateLlmNodePlacement(dagSpec);
    if (placementIssues.length) {
        const err = new Error(placementIssues[0]);
        err.status = 400;
        throw err;
    }
}

async function normalizeWorkflowPayload(body = {}, fallback = {}, user = {}) {
    const name = String(body.name || fallback.name || '').trim();
    if (!name) {
        const err = new Error('工作流名称不能为空');
        err.status = 400;
        throw err;
    }
    const rawDag = body.dagSpec || body.dag_spec || fallback.dag_spec || fallback.dagSpec || {};
    const dagSpec = normalizeDagSpec(parseJsonObject(rawDag));
    if (!dagSpec.nodes.length) {
        const err = new Error('工作流画布为空，至少需要包含一个节点');
        err.status = 400;
        throw err;
    }
    const topology = inspectDagTopology(dagSpec);
    if (topology.blockers.length) {
        const err = new Error(`工作流结构无效：${topology.blockers[0]}`);
        err.status = 400;
        err.details = { topology };
        throw err;
    }
    assertWorkflowLlmNodesConfigured(dagSpec);
    // Client-side readiness gives immediate feedback, but API callers can
    // bypass it. Reject known-tool inputs that do not satisfy the exact
    // normalized contract before persisting a workflow version.
    const contractReport = inspectDagContracts(dagSpec, await formatToolList(user, { toolPolicy: 'all' }));
    const inputBlockers = contractReport.nodes.flatMap(item => item.inputBlockers || []);
    if (inputBlockers.length) {
        const err = new Error(`工作流输入契约无效：${inputBlockers[0]}`);
        err.status = 400;
        err.details = { contracts: contractReport };
        throw err;
    }
    const share = normalizeShareSettings(body, user, fallback);
    const hasExplicitUserTargets = Object.prototype.hasOwnProperty.call(body, 'allowedUserIds')
        || Object.prototype.hasOwnProperty.call(body, 'allowed_user_ids');
    return {
        name,
        description: String(body.description || fallback.description || '').trim().slice(0, 300),
        note: String(body.note || '').trim().slice(0, 300),
        scope: share.scope,
        allowedUnits: share.allowedUnits,
        allowedUserIds: hasExplicitUserTargets
            ? await filterExistingShareUserIds(share.allowedUserIds, { excludeUserId: user.id })
            : share.allowedUserIds,
        dagSpec
    };
}

function normalizeDagInputsPayload(value) {
    if (!value) return {};
    if (typeof value === 'string') {
        const parsed = parseJsonObject(value);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? normalizeDagRunInputs(parsed) : {};
    }
    return normalizeDagRunInputs(value);
}

function formatAgentWorkflow(row, user = null) {
    if (!row) return null;
    const dagSpec = normalizeDagSpec(parseJsonObject(row.current_dag_spec || row.dag_spec || '') || { nodes: [] });
    const scope = normalizeShareScope(row.scope);
    const isOwner = user ? Number(row.user_id) === Number(user.id) : true;
    const publishedDagSpec = normalizeDagSpec(parseJsonObject(row.published_dag_spec || '') || { nodes: [] });
    const visibleDagSpec = isOwner ? dagSpec : sanitizeSharedDagSpec(publishedDagSpec);
    const visibleVersion = isOwner
        ? Number(row.current_version || row.version || 0)
        : Number(row.published_version || 0);
    return {
        id: row.id,
        user_id: row.user_id,
        name: row.name,
        description: row.description || '',
        scope,
        allowed_units: parseAllowedUnits(row.allowed_units),
        allowed_user_ids: parseAllowedUserIds(row.allowed_user_ids),
        is_owner: isOwner,
        // 共享给本人的工作流只能查看和运行，编辑入口由前端按此标志隐藏
        can_edit: isOwner,
        owner_name: row.owner_name || '',
        current_version_id: isOwner ? (row.current_version_id || null) : (row.published_version_id || null),
        current_version: visibleVersion,
        current_note: isOwner ? (row.current_note || '') : (row.published_note || ''),
        published_version_id: row.published_version_id || null,
        published_version: Number(row.published_version || 0),
        published_at: row.published_at || '',
        is_published: Boolean(row.published_version_id),
        dag_spec: visibleDagSpec,
        node_count: Array.isArray(visibleDagSpec.nodes) ? visibleDagSpec.nodes.length : 0,
        created_at: row.created_at,
        updated_at: row.updated_at,
        version_created_at: isOwner ? (row.version_created_at || '') : (row.published_version_created_at || '')
    };
}

function sanitizeSharedDagSpec(dagSpec = {}) {
    const next = parseJsonObject(JSON.stringify(dagSpec)) || { nodes: [] };
    if (!Array.isArray(next.nodes)) return next;
    const sensitiveKey = /(authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|pwd|private[-_]?key|credential)/i;
    const placeholder = '[configure controlled credential]';
    const redactSharedValue = (value, key = '') => {
        if (sensitiveKey.test(String(key)) && value !== null && value !== undefined && String(value).trim()) return placeholder;
        if (typeof value === 'string') {
            return value.replace(/([?&](?:authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|pwd|private[-_]?key|credential)=)[^&]+/gi, `$1${placeholder}`);
        }
        if (Array.isArray(value)) return value.map(item => redactSharedValue(item));
        if (!value || typeof value !== 'object') return value;
        return Object.fromEntries(Object.entries(value).map(([childKey, item]) => [childKey, redactSharedValue(item, childKey)]));
    };
    next.nodes.forEach(node => {
        if (node?.input && typeof node.input === 'object') node.input = redactSharedValue(node.input);
        if (String(node?.tool || '').trim() !== 'agent.http') return;
        const input = node?.input && typeof node.input === 'object' && !Array.isArray(node.input) ? node.input : {};
        if (input.headers && typeof input.headers === 'object' && !Array.isArray(input.headers)) {
            input.headers = Object.fromEntries(Object.entries(input.headers).map(([key, value]) => {
                const sensitive = /(authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|pwd|private[-_]?key)/i.test(String(key));
                return [key, sensitive && String(value ?? '').trim() ? '[需要配置受控凭据]' : value];
            }));
        }
        const redactObject = value => {
            if (!value || typeof value !== 'object') return value;
            return Object.fromEntries(Object.entries(value).map(([key, item]) => {
                const sensitive = /(authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|pwd|private[-_]?key)/i.test(String(key));
                if (sensitive && String(item ?? '').trim()) return [key, '[需要配置受控凭据]'];
                return [key, item && typeof item === 'object' ? redactObject(item) : item];
            }));
        };
        if (input.body && typeof input.body === 'object') input.body = redactObject(input.body);
        if (input.data && typeof input.data === 'object') input.data = redactObject(input.data);
        if (typeof input.url === 'string') {
            input.url = input.url.replace(/([?&](?:authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|private[-_]?key)=)[^&]+/gi, '$1[需要配置受控凭据]');
        }
        node.input = input;
    });
    return next;
}

async function getAgentWorkflowForUser(workflowId, user) {
    const row = await workflowRepository.getWorkflowForUser(workflowId);
    if (!assertWorkflowAccess(row, user, false)) return null;
    return formatAgentWorkflow(row, user);
}

async function listAgentWorkflows(user, options = {}) {
    const searchText = String(options.query || '').trim().toLowerCase();
    const publishedOnly = options.publishedOnly === true;
    const rows = await workflowRepository.listWorkflowsForUser(user.id, searchText || publishedOnly ? 200 : 100, searchText,
        { publishedOnly, userUnit: String(user.unit || '').trim() });
    return (rows || [])
        .filter(row => assertWorkflowAccess(row, user, false))
        .filter(row => !searchText || [row.name, row.description, ...(publishedOnly ? [] : [row.current_version, row.published_version])]
            .filter(value => value !== undefined && value !== null)
            .join(' ')
            .toLowerCase()
            .includes(searchText))
        .slice(0, 100)
        .map(row => publishedOnly ? {
            id: row.id, name: row.name, description: row.description, owner_name: row.owner_name,
            can_edit: Number(row.user_id) === Number(user.id), published_version: Number(row.published_version)
        } : formatAgentWorkflow(row, user));
}

async function listAgentWorkflowShareOptions(user) {
    return await listShareTargets(user);
}

async function resolveAgentWorkflowVersion(workflowId, user, version = 'current', options = {}) {
    const normalizedWorkflowId = Number.parseInt(workflowId, 10);
    if (!normalizedWorkflowId) return null;
    const workflow = await workflowRepository.getWorkflowVersionContext(normalizedWorkflowId);
    if (!workflow) return null;
    const tenantOverride = options.allowTenantAdmin === true && isTenantAdmin(user)
        && options.tenantId && Number(options.tenantId) === Number(await getPrimaryTenantId(workflow.user_id));
    if (!assertWorkflowAccess(workflow, user, false) && !tenantOverride) return null;
    const isOwner = Number(workflow.user_id) === Number(user.id);
    let requested = String(version || 'current').trim().toLowerCase();
    const pinnedPublished = options.publishedOnly === true && /^[1-9]\d*$/.test(requested) && Number.isSafeInteger(Number(requested));
    if (options.publishedOnly === true && requested !== 'published' && !pinnedPublished) {
        throw Object.assign(new Error('计划任务只允许使用已发布的工作流版本。'), { status: 409, code: 'SCHEDULE_WORKFLOW_RELEASE_REQUIRED' });
    }
    // 共享使用者只能运行发布版：默认的 current 自动落到 published，
    // 显式指定历史版本则拒绝，草稿和版本历史仍归创建人掌握
    if (!isOwner) {
        if (requested === 'current' || !requested) {
            requested = 'published';
        } else if (requested !== 'published' && !pinnedPublished && options.allowPinnedVersion !== true) {
            const err = new Error('共享工作流只能运行已发布版本。');
            err.status = 403;
            throw err;
        }
    }
    let versionRow = null;
    let mode = requested || 'current';
    let resolvedRelease = null;
    if (requested === 'published' || pinnedPublished) {
        if (!workflow.published_version_id) {
            const err = new Error('工作流尚未发布，不能以发布版运行。');
            err.status = 400;
            if (options.publishedOnly === true) err.code = 'SCHEDULE_WORKFLOW_RELEASE_REQUIRED';
            throw err;
        }
        const tenantId = user.tenant_id || await getPrimaryTenantId(user.id);
        const releaseRows = await workflowRepository.listRunnableWorkflowReleases({
            workflowId: workflow.id, userId: user.id, tenantId, ownerId: workflow.user_id, includeOwnerPublications: pinnedPublished
        });
        // 灰度分桶复用 agent-skill-rollout 的实现（每候选独立分桶 + 租户级 HMAC），
        // 避免同一套灰度语义在技能与工作流两处各写一份（落地方案 v1.2 §6.3）。
        const { computeRolloutBucket } = require('./agent-skill-rollout');
        const userId = Number(user?.id || 0);
        const userUnit = String(user?.unit || '').trim();
        const isReleaseAvailable = release => {
            const percent = Number(release.rollout_percent ?? 100);
            if (percent === 0) return false;
            if (isOwner && Number(release.published_by) === userId) return true;
            const ids = parseJsonObject(release.target_user_ids) || [];
            const units = parseJsonObject(release.target_units) || [];
            const bucket = computeRolloutBucket({ tenantId, releaseId: release.id, userId });
            return (!ids.length || ids.includes(userId)) && (!units.length || units.includes(userUnit)) && bucket < percent;
        };
        const pinnedVersion = pinnedPublished
            ? await workflowRepository.getWorkflowVersionByNumber(workflow.id, Number(requested)) : null;
        const pinnedVersionId = pinnedVersion?.id;
        const selectedRelease = releaseRows.find(release => isReleaseAvailable(release)
            && (!pinnedPublished || Number(release.workflow_version_id) === Number(pinnedVersionId)));
        // 兼容早期已写入 published_version_id、但尚未建立 release 投影记录的历史工作流。
        let legacyPublishedVersionId = releaseRows.length === 0 ? workflow.published_version_id : null;
        if (legacyPublishedVersionId) {
            const projection = await workflowRepository.getWorkflowReleaseProjection(workflow.id, legacyPublishedVersionId);
            // 普通发布会留下个人发布投影，共享访问仍以工作流 ACL 为准。
            if (projection && !(projection.status === 'published' && projection.rollout_scope === 'personal'
                && Number(projection.published_by) === Number(workflow.user_id) && Number(projection.rollout_percent) === 100
                && !projection.tool_dependency_stale && isReleaseAvailable({ ...projection, id: legacyPublishedVersionId }))) legacyPublishedVersionId = null;
        }
        const fallbackVersionId = pinnedPublished
            ? selectedRelease?.workflow_version_id || (Number(pinnedVersionId) === Number(legacyPublishedVersionId) ? legacyPublishedVersionId : null)
            : selectedRelease?.workflow_version_id || legacyPublishedVersionId;
        if (!fallbackVersionId) {
            const error = new Error(pinnedPublished ? '固定的工作流版本尚未发布、已撤回或当前账号无权使用。' : '当前账号尚未进入该工作流灰度范围，且没有可用的稳定版本。');
            error.status = 409;
            error.code = pinnedPublished ? 'SCHEDULE_WORKFLOW_RELEASE_REQUIRED' : 'WORKFLOW_ROLLOUT_NOT_ASSIGNED';
            throw error;
        }
        const effectiveRelease = selectedRelease || null;
        if (effectiveRelease?.tool_dependency_stale === true && options.allowStaleToolRelease !== true) {
            const error = new Error(effectiveRelease.tool_dependency_stale_reason || '工作流依赖的工具目录版本已变化，请所有者重新确认并发布工作流。');
            error.status = 409;
            error.code = 'WORKFLOW_TOOL_RELEASE_STALE';
            throw error;
        }
        versionRow = await workflowRepository.getWorkflowVersionById(workflow.id, fallbackVersionId);
        resolvedRelease = effectiveRelease;
        if (pinnedPublished) mode = 'published_pinned';
    } else if (requested === 'current') {
        versionRow = await workflowRepository.getWorkflowVersionById(workflow.id, workflow.current_version_id);
    } else {
        const numericVersion = Number.parseInt(requested, 10);
        if (!numericVersion) return null;
        mode = 'version';
        versionRow = await workflowRepository.getWorkflowVersionByNumber(workflow.id, numericVersion);
    }
    if (!versionRow) return null;
    const dagSpec = normalizeDagSpec(parseJsonObject(versionRow.dag_spec) || {});
    if (!dagSpec.nodes.length) {
        const err = new Error('目标工作流版本没有有效节点。');
        err.status = 400;
        throw err;
    }
    return {
        workflow: {
            id: workflow.id,
            user_id: workflow.user_id,
            is_owner: isOwner,
            name: workflow.name,
            current_version: Number(workflow.current_version || 0),
            published_version: Number(workflow.published_version || 0),
            published_at: workflow.published_at || ''
        },
        version: Number(versionRow.version || 0),
        version_id: versionRow.id,
        mode,
        releaseId: resolvedRelease?.id || null,
        dagSpec
    };
}

async function createAgentWorkflow(user, body = {}) {
    const data = await normalizeWorkflowPayload(body, {}, user);
    const now = getBeijingTimestamp();
    const workflowId = await transaction(async trx => {
        const draftKey = /^[A-Za-z0-9_-]{1,120}$/.test(body.editorDraftKey || '') ? body.editorDraftKey : '';
        if (draftKey) {
            const draft = await require('../repositories/workflow-editor-drafts').claimedCreation(trx, user.id, draftKey, { name: data.name, description: data.description, specText: JSON.stringify(data.dagSpec) });
            if (draft?.workflow_id) return draft.workflow_id;
        }
        const workflowInfo = await trx.queryOne(`
            INSERT INTO agent_workflows (user_id, name, description, scope, allowed_units, allowed_user_ids, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            RETURNING id
        `, [user.id, data.name, data.description, data.scope, data.allowedUnits, data.allowedUserIds, now, now]);
        const versionInfo = await trx.queryOne(`
            INSERT INTO agent_workflow_versions (workflow_id, version, dag_spec, note, created_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            RETURNING id
        `, [workflowInfo.id, 1, JSON.stringify(data.dagSpec), data.note, user.id, now]);
        await trx.execute('UPDATE agent_workflows SET current_version_id = ? WHERE id = ?', [versionInfo.id, workflowInfo.id]);
        if (draftKey) await require('../repositories/workflow-editor-drafts').linkCreation(trx, user.id, draftKey, workflowInfo.id);
        return workflowInfo.id;
    });
    const created = await getAgentWorkflowForUser(workflowId, user);
    if (!created) throw Object.assign(new Error('原草稿关联的工作流已删除或不可访问，请恢复原流程或另存新草稿。'), { status: 409, code: 'WORKFLOW_DRAFT_TARGET_UNAVAILABLE' });
    return created;
}

async function updateAgentWorkflow(workflowId, user, body = {}) {
    const current = await findOwnedWorkflowRow(workflowId, user);
    if (!current) return null;
    const data = await normalizeWorkflowPayload(body, current, user);
    const expectedVersion = Number.parseInt(body.expectedVersion ?? body.expected_version, 10);
    const now = getBeijingTimestamp();
    const saved = await transaction(async trx => {
        const locked = await trx.queryOne(`
            SELECT w.*, v.version AS current_version, v.dag_spec AS current_dag_spec
            FROM agent_workflows w
            LEFT JOIN agent_workflow_versions v ON v.id = w.current_version_id
            WHERE w.id = ? AND w.user_id = ? AND w.deleted_at IS NULL
            -- v 可能为空（例如迁移或异常修复期间）；PostgreSQL 不允许锁定
            -- LEFT JOIN 的可空侧。只锁定工作流主记录即可保护版本 CAS。
            FOR UPDATE OF w
        `, [current.id, user.id]);
        if (!locked) return null;
        if (Number.isInteger(expectedVersion) && expectedVersion > 0 && Number(locked.current_version || 0) !== expectedVersion) {
            const error = new Error('工作流已被其他窗口更新，请重新加载后再保存。');
            error.status = 409;
            error.code = 'WORKFLOW_VERSION_CONFLICT';
            throw error;
        }
        const shareUnchanged = normalizeShareScope(locked.scope) === data.scope
            && String(locked.allowed_units || '') === data.allowedUnits
            && String(locked.allowed_user_ids || '') === data.allowedUserIds;
        const unchanged = shareUnchanged
            && String(locked.name || '') === data.name
            && String(locked.description || '') === data.description
            && stableWorkflowJson(normalizeDagSpec(parseJsonObject(locked.current_dag_spec) || {})) === stableWorkflowJson(data.dagSpec);
        if (unchanged) return { workflowId: locked.id, changed: false };
        const nextRow = await trx.queryOne('SELECT COALESCE(MAX(version), 0) + 1 AS next FROM agent_workflow_versions WHERE workflow_id = ?', [locked.id]);
        const versionInfo = await trx.queryOne(`
            INSERT INTO agent_workflow_versions (workflow_id, version, dag_spec, note, created_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            RETURNING id
        `, [locked.id, Number(nextRow?.next || 1), JSON.stringify(data.dagSpec), data.note, user.id, now]);
        await trx.execute(`
            UPDATE agent_workflows
            SET name = ?, description = ?, scope = ?, allowed_units = ?, allowed_user_ids = ?, current_version_id = ?, updated_at = ?
            WHERE id = ? AND user_id = ? AND deleted_at IS NULL
        `, [data.name, data.description, data.scope, data.allowedUnits, data.allowedUserIds, versionInfo.id, now, locked.id, user.id]);
        return { workflowId: locked.id, changed: true };
    });
    if (!saved) return null;
    return await getAgentWorkflowForUser(current.id, user);
}

async function updateAgentWorkflowMetadata(workflowId, user, body = {}) {
    const current = await findOwnedWorkflowRow(workflowId, user);
    if (!current) return null;
    const name = String(body.name ?? current.name ?? '').trim().slice(0, 100) || '未命名工作流';
    const description = String(body.description ?? current.description ?? '').trim().slice(0, 300);
    if (String(current.name || '') === name && String(current.description || '') === description) {
        return await getAgentWorkflowForUser(current.id, user);
    }
    const now = getBeijingTimestamp();
    await execute(`
        UPDATE agent_workflows
        SET name = ?, description = ?, updated_at = ?
        WHERE id = ? AND user_id = ? AND deleted_at IS NULL
    `, [name, description, now, current.id, user.id]);
    return await getAgentWorkflowForUser(current.id, user);
}

async function updateAgentWorkflowSharing(workflowId, user, body = {}) {
    const current = await findOwnedWorkflowRow(workflowId, user);
    if (!current) return null;
    const share = normalizeShareSettings(body, user, current);
    if (share.scope === 'shared' && current.published_version_id) {
        const published = await workflowRepository.getWorkflowVersionById(current.id, current.published_version_id);
        const dagSpec = normalizeDagSpec(parseJsonObject(published?.dag_spec) || {});
        const manifest = buildAgentWorkflowDependencyManifest(dagSpec);
        if (manifest.sensitiveLiterals?.length) {
            const err = new Error('该工作流包含直接写入 HTTP 请求的敏感凭据，请改用凭据引用或平台托管执行后再共享。');
            err.status = 400;
            err.details = { dependencies: { sensitiveLiterals: manifest.sensitiveLiterals } };
            throw err;
        }
    }
    share.allowedUserIds = await filterExistingShareUserIds(share.allowedUserIds, { excludeUserId: user.id });
    const unchanged = normalizeShareScope(current.scope) === share.scope
        && String(current.allowed_units || '') === share.allowedUnits
        && String(current.allowed_user_ids || '') === share.allowedUserIds;
    if (unchanged) return await getAgentWorkflowForUser(current.id, user);
    const now = getBeijingTimestamp();
    const updateResult = await execute(`
        UPDATE agent_workflows
        SET scope = ?, allowed_units = ?, allowed_user_ids = ?, updated_at = ?
        WHERE id = ? AND user_id = ? AND deleted_at IS NULL
    `, [share.scope, share.allowedUnits, share.allowedUserIds, now, current.id, user.id]);
    if (Number(updateResult || 0) === 0) return null;
    return await getAgentWorkflowForUser(current.id, user);
}

async function publishAgentWorkflowVersion(workflowId, user, version = 'current', options = {}) {
    const sourceWorkflow = await findWorkflowRow(workflowId);
    const ownerAllowed = sourceWorkflow && assertWorkflowAccess(sourceWorkflow, user, true);
    const tenantOverride = options.allowTenantAdmin === true && isTenantAdmin(user)
        && options.tenantId && Number(options.tenantId) === Number(await getPrimaryTenantId(sourceWorkflow?.user_id));
    if (!ownerAllowed && !tenantOverride) return null;
    const resolved = await resolveAgentWorkflowVersion(workflowId, user, version || 'current', { allowTenantAdmin: tenantOverride, tenantId: options.tenantId });
    if (!resolved) return null;
    assertWorkflowLlmNodesConfigured(resolved.dagSpec);
    const topology = inspectDagTopology(resolved.dagSpec);
    if (topology.blockers.length) {
        const err = new Error(`发布前检查未通过：${topology.blockers[0]}`);
        err.status = 400;
        err.details = { topology };
        throw err;
    }
    const toolList = await formatToolList(user, { toolPolicy: 'all' });
    const contractReport = inspectDagContracts(resolved.dagSpec, toolList);
    if (contractReport.blockers.length) {
        const err = new Error(`发布前检查未通过：${contractReport.blockers[0]}`);
        err.status = 400;
        err.details = { contracts: contractReport };
        throw err;
    }
    if (modelGateEnabled('workflow')) {
        const owner = ownerAllowed ? user : await require('../auth').getUserById(resolved.workflow.user_id);
        if (!owner || owner.status === 'disabled') throw Object.assign(new Error('工作流所有者已不可用，无法确认发布依赖。'), { status: 409 });
        const report = await inspectAgentWorkflowDependencies(resolved.dagSpec, owner, { toolList: ownerAllowed ? toolList : undefined });
        const otherIssue = report.blockers.find(issue => !report.modelBlockers.includes(issue));
        if (otherIssue) throw Object.assign(new Error(otherIssue), { status: 409, code: 'WORKFLOW_DEPENDENCY_REQUIRED' });
        if (report.modelBlockers.length) throw Object.assign(new Error(report.modelBlockers[0]), { status: 409, code: 'MODEL_CAPABILITY_REQUIRED' });
    }
    if (normalizeShareScope((await findWorkflowRow(workflowId))?.scope) === 'shared') {
        const manifest = buildAgentWorkflowDependencyManifest(resolved.dagSpec);
        if (manifest.sensitiveLiterals?.length) {
            const err = new Error('共享工作流不能发布直接写入 HTTP 请求的敏感凭据，请改用凭据引用或平台托管执行。');
            err.status = 400;
            err.details = { dependencies: { sensitiveLiterals: manifest.sensitiveLiterals } };
            throw err;
        }
    }
    if (options.requireFixedEvaluation === true) {
        const evaluationRows = await query(`
            SELECT er.summary, er.target_snapshot
            FROM agent_eval_runs er
            JOIN agent_eval_suites es ON es.id = er.suite_id
            WHERE es.workflow_id = ? AND er.user_id = ? AND er.status = 'completed'
            ORDER BY er.created_at DESC LIMIT 50
        `, [resolved.workflow.id, user.id]);
        const evaluation = evaluationRows.find(row => Number(parseJsonObject(row.target_snapshot)?.workflowVersionId || 0) === Number(resolved.version_id));
        const passRate = Number(parseJsonObject(evaluation?.summary)?.passRate || 0);
        if (!evaluation || passRate < 80) {
            const err = new Error('工作流必须通过固定评测集（通过率至少 80%）后才能发布。');
            err.status = 409;
            err.code = 'WORKFLOW_EVALUATION_GATE_FAILED';
            throw err;
        }
    }
    if (options.dryRun === true) return resolved;
    const now = getBeijingTimestamp();
    await execute(`
        UPDATE agent_workflows
        SET published_version_id = ?, published_at = ?, updated_at = ?
        WHERE id = ? AND user_id = ? AND deleted_at IS NULL
    `, [resolved.version_id, now, now, resolved.workflow.id, resolved.workflow.user_id]);
    if (options.skipRelease !== true) try {
        const release = await queryOne(`INSERT INTO agent_workflow_releases (workflow_id, workflow_version_id, rollout_scope, rollout_percent, target_user_ids, target_units, status, published_by, published_at) VALUES (?, ?, 'personal', 100, '[]'::jsonb, '[]'::jsonb, 'published', ?, ?) ON CONFLICT(workflow_id, workflow_version_id) DO UPDATE SET status = 'published', rollout_percent = 100, published_by = excluded.published_by, published_at = excluded.published_at RETURNING id`, [resolved.workflow.id, resolved.version_id, user.id, now]);
        if (release?.id) await persistWorkflowToolReleaseBindings(release.id, resolved.dagSpec);
    } catch (releaseError) {
        releaseError.code = releaseError.code || 'WORKFLOW_RELEASE_RECORD_FAILED';
        throw releaseError;
    }
    return await getAgentWorkflowForUser(resolved.workflow.id, user) || { ...resolved.workflow, published_version_id: resolved.version_id, published_version: resolved.version };
}

async function listAgentWorkflowVersions(workflowId, user) {
    const workflow = await workflowRepository.getOwnedWorkflow(workflowId, user.id);
    if (!workflow) return null;
    const rows = await workflowRepository.listWorkflowVersions(workflow.id);
    return (rows || []).map(row => ({
        ...row,
        dag_spec: parseJsonObject(row.dag_spec) || { nodes: [] }
    }));
}

async function restoreAgentWorkflowVersion(workflowId, user, version) {
    const workflow = await workflowRepository.getOwnedWorkflow(workflowId, user.id);
    if (!workflow) return null;
    const source = await workflowRepository.getWorkflowVersionByNumber(workflow.id, version);
    if (!source) return null;
    const dagSpec = normalizeDagSpec(parseJsonObject(source.dag_spec) || {});
    if (!dagSpec.nodes.length) {
        const err = new Error('目标版本没有有效节点，无法回滚。');
        err.status = 400;
        throw err;
    }
    const now = getBeijingTimestamp();
    const nextRow = await queryOne('SELECT COALESCE(MAX(version), 0) + 1 AS next FROM agent_workflow_versions WHERE workflow_id = ?', [workflow.id]);
    const nextVersion = Number(nextRow?.next || 1);
    const versionInfo = await queryOne(`
        INSERT INTO agent_workflow_versions (workflow_id, version, dag_spec, note, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        RETURNING id
    `, [workflow.id, nextVersion, JSON.stringify(dagSpec), `从 v${source.version} 回滚`, user.id, now]);
    await execute('UPDATE agent_workflows SET current_version_id = ?, updated_at = ? WHERE id = ?', [
        versionInfo.id, now, workflow.id
    ]);
    return await getAgentWorkflowForUser(workflow.id, user);
}

function normalizeWorkflowGraphForDiff(spec = {}) {
    const dag = normalizeDagSpec(spec || {});
    return {
        dag,
        nodes: new Map(dag.nodes.map(node => [node.id, node]))
    };
}

function stableWorkflowJson(value) {
    if (value === null || value === undefined) return 'null';
    if (typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableWorkflowJson).join(',')}]`;
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableWorkflowJson(value[key])}`).join(',')}}`;
}

function sameJsonValue(left, right) {
    return stableWorkflowJson(left ?? null) === stableWorkflowJson(right ?? null);
}

function comparableWorkflowNode(node = {}) {
    return {
        title: node.title,
        tool: node.tool,
        input: node.input,
        inputSchema: node.inputSchema,
        outputSchema: node.outputSchema,
        dependsOn: node.dependsOn,
        condition: node.condition,
        when: node.when || null,
        retryLimit: node.retryLimit,
        timeoutMs: node.timeoutMs,
        onError: node.onError,
        optionalCommentary: node.optionalCommentary === true,
        fallbackOutput: node.fallbackOutput ?? null,
        joinMode: node.joinMode || 'all',
        cache: node.cache !== false
    };
}

function buildWorkflowVersionDiff(fromSpec = {}, toSpec = {}) {
    const fromGraph = normalizeWorkflowGraphForDiff(fromSpec);
    const toGraph = normalizeWorkflowGraphForDiff(toSpec);
    const fromNodes = fromGraph.nodes;
    const toNodes = toGraph.nodes;
    const added = [];
    const removed = [];
    const changed = [];
    const workflowChanges = [];
    toNodes.forEach((node, id) => {
        const before = fromNodes.get(id);
        if (!before) {
            added.push({ id, title: node.title, tool: node.tool });
            return;
        }
        const changes = [];
        if (before.title !== node.title) changes.push('标题');
        if (before.tool !== node.tool) changes.push('工具');
        if (!sameJsonValue(before.input, node.input)) changes.push('输入');
        if (!sameJsonValue(before.inputSchema, node.inputSchema)) changes.push('输入契约');
        if (!sameJsonValue(before.outputSchema, node.outputSchema)) changes.push('输出契约');
        if (!sameJsonValue(before.dependsOn, node.dependsOn)) changes.push('依赖');
        if (before.condition !== node.condition) changes.push('条件');
        if (!sameJsonValue(before.when || null, node.when || null)) changes.push('条件表达式');
        if (before.retryLimit !== node.retryLimit) changes.push('重试');
        if (before.timeoutMs !== node.timeoutMs) changes.push('超时');
        if (before.onError !== node.onError) changes.push('失败策略');
        if (!sameJsonValue(before.fallbackOutput ?? null, node.fallbackOutput ?? null)) changes.push('兜底输出');
        if ((before.joinMode || 'all') !== (node.joinMode || 'all')) changes.push('汇聚方式');
        if ((before.cache !== false) !== (node.cache !== false)) changes.push('缓存');
        if (changes.length) {
            changed.push({
                id,
                before: comparableWorkflowNode(before),
                after: comparableWorkflowNode(node),
                changes
            });
        }
    });
    fromNodes.forEach((node, id) => {
        if (!toNodes.has(id)) removed.push({ id, title: node.title, tool: node.tool });
    });
    if (!sameJsonValue(fromGraph.dag.edges || [], toGraph.dag.edges || [])) {
        workflowChanges.push({ label: '路由边', before: fromGraph.dag.edges || [], after: toGraph.dag.edges || [] });
    }
    if ((fromGraph.dag.cacheEnabled !== false) !== (toGraph.dag.cacheEnabled !== false)) {
        workflowChanges.push({ label: '工作流缓存', before: fromGraph.dag.cacheEnabled !== false, after: toGraph.dag.cacheEnabled !== false });
    }
    return {
        summary: {
            added: added.length,
            removed: removed.length,
            changed: changed.length + workflowChanges.length
        },
        added,
        removed,
        changed,
        workflowChanges
    };
}

async function diffAgentWorkflowVersions(workflowId, user, fromVersion, toVersion = 'current') {
    const workflow = await workflowRepository.getWorkflowDiffContext(workflowId, user.id);
    if (!workflow) return null;
    const normalizeVersion = value => {
        if (String(value || '').trim() === 'current') return Number(workflow.current_version || 0);
        return Number.parseInt(value, 10);
    };
    const from = normalizeVersion(fromVersion);
    const to = normalizeVersion(toVersion);
    if (!from || !to) return null;
    const rows = await workflowRepository.listWorkflowVersionsForDiff(workflow.id, from, to);
    const fromRow = (rows || []).find(row => Number(row.version) === from);
    const toRow = (rows || []).find(row => Number(row.version) === to);
    if (!fromRow || !toRow) return null;
    const content = buildWorkflowVersionDiff(parseJsonObject(fromRow.dag_spec) || {}, parseJsonObject(toRow.dag_spec) || {});
    return {
        workflow: { id: workflow.id, name: workflow.name },
        from: { version: fromRow.version, note: fromRow.note || '', created_at: fromRow.created_at },
        to: { version: toRow.version, note: toRow.note || '', created_at: toRow.created_at },
        ...content
    };
}

async function deleteAgentWorkflow(workflowId, user) {
    const workflow = await workflowRepository.getOwnedWorkflow(workflowId, user.id);
    if (!workflow) return null;
    const now = getBeijingTimestamp();
    await execute('UPDATE agent_workflows SET deleted_at = ?, updated_at = ? WHERE id = ?', [now, now, workflow.id]);
    await execute(`
        UPDATE agent_schedules
        SET status = 'paused', next_run_at = NULL, dispatch_retry_at = NULL,
            claim_token = NULL, claim_expires_at = NULL,
            last_error = '引用的工作流已删除', updated_at = ?
        WHERE user_id = ? AND deleted_at IS NULL
          AND (run_config::jsonb->>'workflowId') = ?
    `, [now, user.id, String(workflow.id)]);
    return workflow;
}

// 恢复已删除工作流（软撤销）
async function restoreAgentWorkflow(workflowId, user) {
    const workflow = await workflowRepository.getRecentlyDeletedOwnedWorkflow(workflowId, user.id);
    if (!workflow) return null;
    const now = getBeijingTimestamp();
    await execute('UPDATE agent_workflows SET deleted_at = NULL, updated_at = ? WHERE id = ?', [now, workflow.id]);
    return await getAgentWorkflowForUser(workflow.id, user);
}

module.exports = {
    sanitizeSharedDagSpec,
    assertWorkflowAccess,
    assertWorkflowLlmNodesConfigured,
    buildWorkflowVersionDiff,
    createAgentWorkflow,
    deleteAgentWorkflow,
    diffAgentWorkflowVersions,
    formatAgentWorkflow,
    getAgentWorkflowForUser,
    listAgentWorkflowVersions,
    listAgentWorkflows,
    listAgentWorkflowShareOptions,
    normalizeDagInputsPayload,
    normalizeDagRunInputs,
    publishAgentWorkflowVersion,
    resolveAgentWorkflowVersion,
    restoreAgentWorkflow,
    restoreAgentWorkflowVersion,
    updateAgentWorkflow,
    updateAgentWorkflowMetadata,
    updateAgentWorkflowSharing
};
