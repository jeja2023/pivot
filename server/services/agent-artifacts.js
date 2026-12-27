const { query, queryOne, execute, transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { publishUserEvent } = require('./realtime-events');
const { normalizePositiveInt } = require('./agent-validators');

let getRunDetailForUserCallback = null;
let getAgentRunTitleCallback = null;
let createAgentNotificationCallback = () => null;

function configureAgentArtifacts({ getRunDetailForUser, getAgentRunTitle, createAgentNotification } = {}) {
    if (typeof getRunDetailForUser === 'function') getRunDetailForUserCallback = getRunDetailForUser;
    if (typeof getAgentRunTitle === 'function') getAgentRunTitleCallback = getAgentRunTitle;
    if (typeof createAgentNotification === 'function') createAgentNotificationCallback = createAgentNotification;
}

function ensureGetRunDetailForUser() {
    if (typeof getRunDetailForUserCallback !== 'function') throw new Error('智能体产物运行时尚未配置。');
    return getRunDetailForUserCallback;
}

function ensureGetAgentRunTitle() {
    if (typeof getAgentRunTitleCallback !== 'function') throw new Error('智能体产物运行时尚未配置。');
    return getAgentRunTitleCallback;
}

async function listAgentNotifications(user, limit = 20) {
    return await query(`
        SELECT *
        FROM agent_notifications
        WHERE user_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
    `, [user.id, normalizePositiveInt(limit, 20, 1, 100)]);
}

async function markAgentNotificationRead(notificationId, user) {
    const notification = await queryOne('SELECT * FROM agent_notifications WHERE id = ? AND user_id = ?', [notificationId, user.id]);
    if (!notification) return null;
    await execute("UPDATE agent_notifications SET status = 'read', read_at = ? WHERE id = ?", [getBeijingTimestamp(), notificationId]);
    const updated = await queryOne('SELECT * FROM agent_notifications WHERE id = ?', [notificationId]);
    publishUserEvent(user.id, 'agent.notification', { notification: updated, reason: 'read' });
    return updated;
}

// 选择器与首页仅为来源复核及业务跳转读取必要正文。专业来源仍在返回前逐项验证。
function compactArtifactFields(workbench) {
    const linked = workbench ? "OR a.type = 'ppt_master' OR a.type LIKE 'official%'" : '';
    return `a.id, a.user_id, a.run_id, a.title, a.type, a.status, a.current_version_id, a.finance_analysis_id, a.created_at, a.updated_at,
        CASE WHEN a.type LIKE 'presentation%' OR a.type = 'policy_review_report' ${linked} THEN a.content END AS content`;
}

async function listAgentArtifacts(user, limit = 30, view = 'full') {
    const compact = ['selector', 'summary', 'workbench'].includes(view);
    const versionCount = view === 'selector' || view === 'workbench' ? '' :
        ', (SELECT COUNT(*) FROM agent_artifact_versions av WHERE av.artifact_id = a.id) AS version_count';
    const rows = await query(`
        SELECT ${compact ? compactArtifactFields(view === 'workbench') : 'a.*'},
               r.title AS run_title, r.status AS run_status, r.deleted_at AS run_deleted_at,
               v.version AS current_version ${versionCount}
        FROM agent_artifacts a
        LEFT JOIN agent_runs r ON r.id = a.run_id
        LEFT JOIN agent_artifact_versions v ON v.id = a.current_version_id
        WHERE a.user_id = ? AND COALESCE(a.status, 'active') <> 'deleted'
        ORDER BY COALESCE(a.updated_at, a.created_at) DESC, a.id DESC
        LIMIT ?
    `, [user.id, normalizePositiveInt(limit, 30, 1, 100)]);
    const { batchInspectRunKnowledgeAccess } = require('./knowledge-run-access');
    const checks = await batchInspectRunKnowledgeAccess(rows.map(row => row.run_id), user);
    const purgedMasterTasks = new Set();
    const masterTaskIds = rows.filter(r => r.type === 'ppt_master' && r.content).map(r => {
        try { return String(JSON.parse(r.content)?.taskId || ''); } catch (_) { return ''; }
    }).filter(Boolean);
    if (masterTaskIds.length) {
        try {
            const uniqueIds = [...new Set(masterTaskIds)];
            const taskRows = await query(
                `SELECT id FROM tool_tasks WHERE user_id = ? AND id IN (${uniqueIds.map(() => '?').join(',')}) AND COALESCE((result_json->'library'->>'deleted')::boolean, false) = true`,
                [user.id, ...uniqueIds]
            );
            (taskRows || []).forEach(tr => purgedMasterTasks.add(String(tr.id)));
        } catch (_) { /* 兼容非 PG 或表未就绪的测试场景 */ }
    }
    const financeRows = rows.filter(row => {
        if (!row.finance_analysis_id) return false;
        if (String(row.type || '').startsWith('presentation') || row.type === 'policy_review_report') return false;
        if (row.run_id && !checks.get(String(row.run_id))?.current) return false;
        return true;
    });
    // 批量复用单个事务复核资金分析产物权限，避免列表场景按行打开 N 个事务。
    const financeAllowed = new Map();
    if (financeRows.length > 0) {
        await transaction(async trx => {
            const access = require('./data-analysis/transaction-artifact-access');
            for (const row of financeRows) {
                try {
                    await access.assertAccess(row, user, trx);
                    financeAllowed.set(String(row.id), true);
                } catch (_) {
                    financeAllowed.set(String(row.id), false);
                }
            }
        });
    }
    const visible = [];
    for (const row of rows) {
        if (row.type === 'ppt_master' && purgedMasterTasks.size && row.content) {
            try {
                const tid = String(JSON.parse(row.content)?.taskId || '');
                if (tid && purgedMasterTasks.has(tid)) continue;
            } catch (_) { /* 忽略非 JSON 内容 */ }
        }
        if (row.run_id && !checks.get(String(row.run_id))?.current) continue;
        if (financeAllowed.has(String(row.id))) {
            if (!financeAllowed.get(String(row.id))) continue;
        } else {
            try { await require('./artifact-source-access').assertArtifactSources(row, user); } catch (_) { continue; }
        }
        if (view === 'selector' || view === 'summary') {
            const { id, title, type, current_version, version_count, created_at, updated_at } = row;
            const fields = { id, title, type, current_version };
            if (view === 'summary') Object.assign(fields, { version_count, created_at, updated_at });
            visible.push(fields);
        } else visible.push(row);
    }
    return visible;
}

async function getAgentArtifactForUser(artifactId, user, options = {}) {
    const artifact = await readOwnedArtifact(artifactId, user, options);
    if (artifact && !(await require('./knowledge-run-access').inspectRunKnowledgeAccess(artifact.run_id, user)).current) return null;
    if (artifact) await require('./artifact-source-access').assertArtifactSources(artifact, user);
    return artifact;
}

async function readOwnedArtifact(artifactId, user, options) {
    const includeDeleted = options.includeDeleted === true;
    return queryOne(`
        SELECT ${options.historyOnly ? compactArtifactFields(false) : 'a.*'}, r.title AS run_title, r.status AS run_status,
               v.version AS current_version,
               (SELECT COUNT(*) FROM agent_artifact_versions av WHERE av.artifact_id = a.id) AS version_count
        FROM agent_artifacts a
        LEFT JOIN agent_runs r ON r.id = a.run_id
        LEFT JOIN agent_artifact_versions v ON v.id = a.current_version_id
        WHERE a.id = ? AND a.user_id = ? ${includeDeleted ? '' : "AND COALESCE(a.status, 'active') <> 'deleted'"}
    `, [artifactId, user.id]);
}

async function listAgentArtifactVersions(artifactId, user, { view, page = 1, limit = 20 } = {}) {
    const paged = view === 'summary' || view === 'history';
    const historyOnly = view === 'history';
    const artifact = await getAgentArtifactForUser(artifactId, user, { historyOnly });
    if (!artifact) return null;
    return readVersionPage(artifact, { paged, historyOnly, page, limit });
}

async function listGenericVersionSummaries(artifactId, user, { page = 1, limit = 20 } = {}) {
    const artifact = await readOwnedArtifact(artifactId, user, { historyOnly: true });
    const access = require('./artifact-source-access');
    await access.assertGenericArtifactAccess(artifact, user);
    const needsBinding = String(artifact.type).startsWith('presentation');
    const result = await readVersionPage(artifact, { paged: true, historyOnly: true, page, limit, needsBinding });
    const summaries = [];
    for (const version of result.versions) {
        if (needsBinding) await access.assertArtifactSources({ ...artifact, content: version.content }, user);
        summaries.push({ version: version.version, created_at: version.created_at });
    }
    return { data: summaries, page: result.page, total: result.total, limit: result.limit };
}

async function readVersionPage(artifact, { paged, historyOnly, page, limit, needsBinding = false }) {
    const total = Number(artifact.version_count);
    const size = normalizePositiveInt(limit, 20, 1, 100);
    const current = normalizePositiveInt(page, 1, 1, Math.max(1, Math.ceil(total / size)));
    const versions = await query(`
        SELECT id, artifact_id, version, ${paged && !needsBinding ? '' : 'content,'} note, created_by, created_at
        FROM agent_artifact_versions
        WHERE artifact_id = ?
        ORDER BY version DESC, id DESC ${paged ? 'LIMIT ? OFFSET ?' : ''}
    `, paged ? [artifact.id, size, (current - 1) * size] : [artifact.id]);
    if (!paged) return { artifact, versions };
    return { ...(historyOnly ? {} : { artifact }), versions, total, page: current, limit: size, currentVersionId: artifact.current_version_id };
}

async function createOrUpdateRunArtifact({ runId, user, type = 'summary', title, content, note = '' } = {}) {
    if (String(type).trim() === 'mindmap') return require('./mindmaps/documents').save(user, { content, requestKey: `agent:${require('crypto').randomUUID()}`, note }, { runId }).then(result => getAgentArtifactForUser(result.id, user));
    const safeRunId = String(runId || '').trim();
    const safeType = String(type || 'summary').trim().slice(0, 40) || 'summary';
    const safeTitle = String(title || '智能体结果').trim().slice(0, 120) || '智能体结果';
    const safeContent = String(content || '').trim();
    const safeNote = String(note || '').trim().slice(0, 500);
    if (!safeRunId || !user?.id || !safeContent) {
        throw new Error('创建运行产物需要有效的任务、用户和内容。');
    }
    const run = await queryOne('SELECT id FROM agent_runs WHERE id = ? AND user_id = ? AND deleted_at IS NULL', [safeRunId, user.id]);
    if (!run) throw new Error('任务不存在或无权创建产物。');
    const existing = await queryOne(`
        SELECT id FROM agent_artifacts
        WHERE run_id = ? AND user_id = ? AND type = ?
        ORDER BY id DESC
        LIMIT 1
    `, [safeRunId, user.id, safeType]);
    if (existing) {
        return await createAgentArtifactVersion(existing.id, user, {
            content: safeContent,
            note: safeNote || '运行结果更新'
        });
    }
    const now = getBeijingTimestamp();
    let artifactId = 0;
    await transaction(async trx => {
        const row = await trx.queryOne(`
            INSERT INTO agent_artifacts (run_id, user_id, type, title, content, note, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            RETURNING id
        `, [safeRunId, user.id, safeType, safeTitle, safeContent, safeNote, now, now]);
        artifactId = row?.id;
        const versionRow = await trx.queryOne(`
            INSERT INTO agent_artifact_versions (artifact_id, version, content, note, created_by, created_at)
            VALUES (?, 1, ?, ?, ?, ?)
            RETURNING id
        `, [artifactId, safeContent, safeNote || '初始版本', user.id, now]);
        await trx.execute('UPDATE agent_artifacts SET current_version_id = ? WHERE id = ?', [versionRow?.id, artifactId]);
    });
    return await getAgentArtifactForUser(artifactId, user);
}

/**
 * 创建或更新不依附 Agent run 的用户 Artifact。
 * 公文工作台等人工创作入口也必须经过 Artifact → Rendition → Delivery 链路，
 * 不能为了导出而在浏览器或桌面端另起二进制文件通路。
 */
async function createStandaloneArtifact(user, body = {}, options = {}) {
    if (options.executor && String(body.type || '').trim() === 'mindmap') throw Object.assign(new Error('当前类型不支持嵌入已有交付事务。'), { status: 400 });
    if (String(body.type || '').trim() === 'mindmap') {
        const result = await require('./mindmaps/documents').save(user, { ...body, document: body.content, requestKey: body.requestKey || `artifact:${require('crypto').randomUUID()}` });
        return getAgentArtifactForUser(result.id, user);
    }
    if (!user?.id) {
        const err = new Error('创建独立产物需要有效用户。');
        err.status = 401;
        throw err;
    }
    const safeType = String(body.type || 'document').trim().slice(0, 40) || 'document';
    const safeTitle = String(body.title || '未命名文档').trim().slice(0, 120) || '未命名文档';
    // 普通文档沿用 trim；代码产物必须保留首尾空格和换行，否则会改变可运行性。
    const rawContent = String(body.content ?? '');
    const safeContent = body.preserveWhitespace === true ? rawContent : rawContent.trim();
    const safeNote = String(body.note || '用户文档保存').trim().slice(0, 500);
    if (!safeContent) {
        const err = new Error('独立产物内容不能为空。');
        err.status = 400;
        throw err;
    }
    const artifactId = Number.parseInt(body.artifactId ?? body.artifact_id, 10);
    if (Number.isSafeInteger(artifactId) && artifactId > 0) {
        if (options.executor) return createAgentArtifactVersion(artifactId, user, { content: safeContent, note: safeNote }, options);
        const existing = await getAgentArtifactForUser(artifactId, user);
        if (!existing || existing.run_id) return null;
        return await createAgentArtifactVersion(artifactId, user, { content: safeContent, note: safeNote });
    }
    const now = getBeijingTimestamp();
    let createdId = 0;
    let createdRecord;
    let createdVersionId;
    const persist = async trx => {
        const row = await trx.queryOne(`
            INSERT INTO agent_artifacts (run_id, user_id, type, title, content, note, created_at, updated_at)
            VALUES (NULL, ?, ?, ?, ?, ?, ?, ?)
            RETURNING id
        `, [user.id, safeType, safeTitle, safeContent, safeNote, now, now]);
        createdId = row?.id;
        createdRecord = row;
        const versionRow = await trx.queryOne(`
            INSERT INTO agent_artifact_versions (artifact_id, version, content, note, created_by, created_at)
            VALUES (?, 1, ?, ?, ?, ?)
            RETURNING id
        `, [createdId, safeContent, safeNote, user.id, now]);
        createdVersionId = versionRow?.id;
        await trx.execute('UPDATE agent_artifacts SET current_version_id = ? WHERE id = ?', [versionRow?.id, createdId]);
    };
    if (options.executor) await persist(options.executor); else await transaction(persist);
    if (options.executor) return { ...createdRecord, id: createdId, current_version_id: createdVersionId };
    return await getAgentArtifactForUser(createdId, user);
}

async function createAgentArtifactVersion(artifactId, user, body = {}, options = {}) {
    const artifact = options.executor ? await options.executor.queryOne("SELECT * FROM agent_artifacts WHERE id=? AND user_id=? AND run_id IS NULL AND COALESCE(status,'active')<>'deleted' FOR UPDATE", [artifactId, user.id]) : await getAgentArtifactForUser(artifactId, user);
    if (!artifact) return null;
    let content = await require('./artifact-source-access').protectVersion(artifact, String(body.content ?? artifact.content ?? '').trim(), user);
    if (artifact.type === 'mindmap') {
        if (options.executor) throw Object.assign(new Error('当前类型不支持嵌入已有交付事务。'), { status: 400 });
        const result = await require('./mindmaps/documents').save(user, { ...body, artifactId, document: content });
        return getAgentArtifactForUser(result.id, user);
    }
    if (!content) {
        const err = new Error('版本内容不能为空。');
        err.status = 400;
        throw err;
    }
    const note = String(body.note || '').trim().slice(0, 500);
    const now = getBeijingTimestamp();
    let versionId = 0;
    let updated;
    const persist = async trx => {
        const current = await trx.queryOne("SELECT * FROM agent_artifacts WHERE id = ? AND user_id = ? AND COALESCE(status, 'active') <> 'deleted' FOR UPDATE", [artifact.id, user.id]);
        if (!current) throw Object.assign(new Error('产物不存在或已删除。'), { status: 404 });
        await require('./artifact-source-access').assertArtifactSources(current, user);
        const latest = await trx.queryOne('SELECT * FROM agent_artifact_versions WHERE artifact_id = ? ORDER BY version DESC LIMIT 1', [artifact.id]);
        const pointer = current.current_version_id ? await trx.queryOne('SELECT version FROM agent_artifact_versions WHERE id = ? AND artifact_id = ?', [current.current_version_id, artifact.id]) : null;
        let currentVersion = Number(pointer?.version || current.version || 1);
        if (body.expectedVersion !== undefined && Number(body.expectedVersion) !== currentVersion) throw Object.assign(new Error('产物已被其他窗口更新，请重新打开后合并修改。'), { status: 409, code: 'ARTIFACT_VERSION_CONFLICT' });
        // 旧交互空间只归档已被替换的版本；首次进入统一版本链时补存当前快照。
        if (!pointer && (!latest || Number(latest.version) < currentVersion || latest.content !== current.content)) {
            currentVersion = Math.max(currentVersion, Number(latest?.version || 0) + 1);
            await trx.execute(`INSERT INTO agent_artifact_versions (artifact_id, version, content, metadata, note, created_by, created_at)
                VALUES (?, ?, ?, ?::jsonb, ?, ?, ?)`, [artifact.id, currentVersion, current.content, JSON.stringify(current.metadata || {}), current.note || '', user.id, current.updated_at || now]);
        }
        const rawContent = String(body.content ?? current.content ?? '');
        content = await require('./artifact-source-access').protectVersion(current, body.preserveWhitespace ? rawContent : rawContent.trim(), user);
        const version = Math.max(currentVersion, Number(latest?.version || 0)) + 1;
        const metadata = body.metadata === undefined ? current.metadata || {} : body.metadata;
        const versionRow = await trx.queryOne(`
            INSERT INTO agent_artifact_versions (artifact_id, version, content, metadata, note, created_by, created_at)
            VALUES (?, ?, ?, ?::jsonb, ?, ?, ?)
            RETURNING id
        `, [artifact.id, version, content, JSON.stringify(metadata), note, user.id, now]);
        versionId = versionRow?.id;
        updated = await trx.queryOne(`
            UPDATE agent_artifacts
            SET content = ?, note = ?, current_version_id = ?, version = ?, title = ?, description = ?, metadata = ?::jsonb, updated_at = ?
            WHERE id = ? AND user_id = ? RETURNING *
        `, [content, note, versionId, version, body.title ?? current.title, body.description ?? current.description, JSON.stringify(metadata), now, artifact.id, user.id]);
    };
    if (options.executor) { await persist(options.executor); return updated; }
    await transaction(persist);
    return await getAgentArtifactForUser(artifact.id, user);
}

function buildLineDiff(fromContent, toContent) {
    const fromLines = String(fromContent || '').split(/\r?\n/);
    const toLines = String(toContent || '').split(/\r?\n/);
    const max = Math.max(fromLines.length, toLines.length);
    const rows = [];
    for (let i = 0; i < max; i += 1) {
        const before = fromLines[i] ?? '';
        const after = toLines[i] ?? '';
        if (before === after) rows.push({ type: 'same', line: i + 1, text: before });
        else {
            if (before) rows.push({ type: 'remove', line: i + 1, text: before });
            if (after) rows.push({ type: 'add', line: i + 1, text: after });
        }
        if (rows.length >= 400) {
            rows.push({ type: 'truncated', line: i + 1, text: 'Diff 已截断，仅展示前 400 行变化。' });
            break;
        }
    }
    return rows;
}

async function diffAgentArtifactVersions(artifactId, user, fromVersion, toVersion) {
    const artifact = await getAgentArtifactForUser(artifactId, user);
    if (!artifact) return null;
    const from = await queryOne('SELECT * FROM agent_artifact_versions WHERE artifact_id = ? AND version = ?', [artifact.id, Number(fromVersion)]);
    const to = await queryOne('SELECT * FROM agent_artifact_versions WHERE artifact_id = ? AND version = ?', [artifact.id, Number(toVersion)]);
    if (!from || !to) {
        const err = new Error('对比版本不存在。');
        err.status = 404;
        throw err;
    }
    return { artifact, from, to, diff: buildLineDiff(from.content, to.content) };
}

async function rollbackAgentArtifactVersion(artifactId, user, version, note = '', expectedVersion) {
    const artifact = await getAgentArtifactForUser(artifactId, user);
    if (!artifact) return null;
    if (artifact.type === 'mindmap') throw require('../../client/common/mindmap-document').error('请在思维导图应用中选择版本恢复，以保留冲突保护。', 'MINDMAP_APP_REQUIRED', 409);
    const target = await queryOne('SELECT * FROM agent_artifact_versions WHERE artifact_id = ? AND version = ?', [artifact.id, Number(version)]);
    if (!target) {
        const err = new Error('回滚版本不存在。');
        err.status = 404;
        throw err;
    }
    return await createAgentArtifactVersion(artifact.id, user, {
        expectedVersion,
        content: target.content,
        note: String(note || `回滚到 v${target.version}`).slice(0, 500)
    });
}

async function saveAgentRunArtifact(runId, user, body = {}) {
    if (String(body.type || '').trim() === 'mindmap') return createOrUpdateRunArtifact({ runId, user, type: 'mindmap', content: body.content, note: body.note });
    const getRunDetailForUser = ensureGetRunDetailForUser();
    const getAgentRunTitle = ensureGetAgentRunTitle();
    const detail = await getRunDetailForUser(runId, user);
    if (!detail) return null;
    const content = String(body.content || detail.run.final_answer || detail.run.error_message || '').trim();
    if (!content) {
        const err = new Error('当前任务没有可沉淀的结果。');
        err.status = 400;
        throw err;
    }
    const title = String(body.title || getAgentRunTitle(detail.run) || '智能体结果').trim().slice(0, 120);
    const note = String(body.note || '初始沉淀').trim().slice(0, 500);
    const now = getBeijingTimestamp();
    let artifactId = 0;
    await transaction(async trx => {
        const row = await trx.queryOne(`
            INSERT INTO agent_artifacts (run_id, user_id, type, title, content, note, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            RETURNING id
        `, [runId, user.id, String(body.type || 'summary').slice(0, 40), title, content, note, now, now]);
        artifactId = row?.id;
        const versionRow = await trx.queryOne(`
            INSERT INTO agent_artifact_versions (artifact_id, version, content, note, created_by, created_at)
            VALUES (?, 1, ?, ?, ?, ?)
            RETURNING id
        `, [artifactId, content, note, user.id, now]);
        await trx.execute('UPDATE agent_artifacts SET current_version_id = ? WHERE id = ?', [versionRow?.id, artifactId]);
    });
    await createAgentNotificationCallback(user.id, runId, 'artifact', '智能体结果已沉淀', title);
    return await getAgentArtifactForUser(artifactId, user);
}

async function exportAgentRun(runId, user, format = 'json') {
    const getRunDetailForUser = ensureGetRunDetailForUser();
    const getAgentRunTitle = ensureGetAgentRunTitle();
    const rawDetail = await getRunDetailForUser(runId, user);
    const detail = rawDetail ? require('./agent-audit-projection').projectRunAudit(rawDetail) : null;
    if (!detail) return null;
    const payload = {
        exportedAt: getBeijingTimestamp(),
        run: detail.run,
        progress: detail.progress,
        steps: detail.steps,
        dagNodes: detail.dagNodes || []
    };
    await execute('UPDATE agent_runs SET export_count = COALESCE(export_count, 0) + 1, updated_at = ? WHERE id = ?', [getBeijingTimestamp(), runId]);
    if (format === 'markdown') {
        const lines = [
            `# ${getAgentRunTitle(detail.run) || '智能体任务报告'}`,
            '',
            `- 状态：${detail.run.status}`,
            `- 模型：${detail.run.model_name || detail.run.model_id || '-'}`,
            `- 运行模式：${detail.run.run_mode || 'standard'}`,
            `- 工具范围：${detail.run.tool_policy || 'all'}`,
            `- 模型用量：${Number(detail.run.total_tokens || 0)}`,
            '',
            '## 目标',
            detail.run.goal || '',
            '',
            '## 最终结果',
            detail.run.final_answer || detail.run.error_message || '暂无最终结果',
            '',
            '## 执行步骤',
            ...detail.steps.map(step => [
                `### ${step.step_index}. ${step.title || step.type}`,
                `- 类型：${step.type}`,
                `- 工具：${step.tool_name || '-'}`,
                `- 状态：${step.status}`,
                step.error_message ? `- 错误：${step.error_message}` : '',
                '',
                '```json',
                JSON.stringify({ input: step.input, output: step.output }, null, 2),
                '```',
                ''
            ].join('\n')),
            ...(detail.dagNodes?.length ? [
                '',
                '## 工作流节点',
                ...detail.dagNodes.map(node => [
                    `### ${node.title || node.node_key}`,
                    `- 工具：${node.tool_name || '-'}`,
                    `- 状态：${node.status || '-'}`,
                    node.error_message ? `- 错误：${node.error_message}` : '',
                    '',
                    '```json',
                    JSON.stringify({ input: node.input, output: node.output }, null, 2),
                    '```',
                    ''
                ].join('\n'))
            ] : [])
        ];
        return { contentType: 'text/markdown; charset=utf-8', filename: `${runId}.md`, body: lines.join('\n') };
    }
    return { contentType: 'application/json; charset=utf-8', filename: `${runId}.json`, body: JSON.stringify(payload, null, 2) };
}

module.exports = {
    createAgentArtifactVersion,
    configureAgentArtifacts,
    createOrUpdateRunArtifact,
    createStandaloneArtifact,
    diffAgentArtifactVersions,
    exportAgentRun,
    getAgentArtifactForUser,
    listAgentArtifactVersions,
    listGenericVersionSummaries,
    listAgentArtifacts,
    listAgentNotifications,
    markAgentNotificationRead,
    rollbackAgentArtifactVersion,
    saveAgentRunArtifact
};
