const { query, queryOne } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { listAgentInbox } = require('./agent-inbox');
const { listAgentGoals } = require('./agent-goals');
const { listAgentSchedules } = require('./agent-schedules');
const { listPublishedOwnedWorkflowSummaries } = require('../repositories/agent-workflows');
const { listAgentArtifacts } = require('./agent-artifacts');
const { listRuns } = require('./agent-runs');
const { getUserSettingValueAsync, setUserSettingAsync } = require('./user-settings');
const { formatAgentStatus } = require('./agent-validators');
const { getAgentProfile } = require('./agent-profile');
const { getMemorySummary, isLongTermMemoryEnabled } = require('./long-term-memory');
const { getAgentLearningOverview } = require('./agent-learning');

const SHORTCUT_SETTING_KEY = 'personal_workbench.shortcuts';
const DEFAULT_SHORTCUTS = ['presentations', 'official-writing', 'data-analysis', 'ocr', 'pdf-tools', 'workflows'];
const ALLOWED_SHORTCUTS = new Set([...DEFAULT_SHORTCUTS, 'mindmaps', 'regulations']);
const MAX_SHORTCUTS = 6;
const WORKBENCH_LIMITS = Object.freeze({
    inboxFetch: 30,
    attention: 10,
    recentSource: 10,
    recentWork: 30,
    plans: 5,
    workflows: 5,
    recentRuns: 6
});
const ACTION_REQUIRED = new Set(['waiting_approval', 'approval_required', 'awaiting_approval', 'awaiting_commit']);
const ARTIFACT_TYPE_LABELS = Object.freeze({
    presentation: 'PPT 演示文稿',
    ppt_master: 'PPT 智能制作',
    official_writing: '公文写作',
    mindmap: '思维导图',
    summary: '摘要文档',
    report: '分析报告',
    table: '数据表格',
    document: '文档成果',
    markdown: '文档成果',
    code: '代码成果',
    chart: '图表成果'
});

function sanitizeWorkbenchText(value) {
    let text = String(value || '');
    if (!text) return '';
    text = text.split(/\n---\s*\n【参考文档/)[0];
    text = text.replace(/!\[([^\]]*)\]\(\/uploads\/[^)]+\)/g, (_, alt) => {
        const cleanAlt = String(alt || '').trim();
        return cleanAlt ? `（图片：${cleanAlt}）` : '（图片）';
    });
    text = text.replace(/\[(?:附件|文件)[:：]\s*([^\]]+)\]\(\/uploads\/[^)]+\)/g, (_, name) => `（${String(name || '').trim()}）`);
    text = text.replace(/\[([^\]]+)\]\(\/uploads\/[^)]+\)/g, (_, name) => `（${String(name || '').trim()}）`);
    text = text.replace(/\/uploads\/[^\s)\]]+/g, '');
    return text.replace(/\s+/g, ' ').replace(/\s+（/g, '（').trim();
}

function formatArtifactTypeLabel(type) {
    const key = String(type || '').trim().toLowerCase();
    return ARTIFACT_TYPE_LABELS[key] || '应用成果';
}

function normalizeShortcuts(value) {
    const input = Array.isArray(value) ? value : (() => {
        try { return JSON.parse(String(value || '[]')); } catch (_) { return []; }
    })();
    const shortcuts = [...new Set((Array.isArray(input) ? input : []).map(item => String(item || '').trim()).filter(item => ALLOWED_SHORTCUTS.has(item)))];
    return shortcuts.length ? shortcuts.slice(0, MAX_SHORTCUTS) : [...DEFAULT_SHORTCUTS];
}

async function safe(action, fallback) {
    try { return await action(); } catch (_) { return fallback; }
}

function toRecentWork(kind, record, extra = {}) {
    if (kind === 'session') {
        return {
            id: record.id,
            kind,
            title: sanitizeWorkbenchText(record.title) || '未命名对话',
            meta: `大模型对话 · ${Number(record.msg_count || 0)} 条消息${Number(record.is_pinned || 0) ? ' · 已置顶' : ''}`,
            updatedAt: record.updated_at || record.created_at || null
        };
    }
    if (kind === 'artifact') {
        const artifactType = String(record.type || 'summary');
        const isPresentation = artifactType === 'presentation' || artifactType === 'ppt_master';
        const isOfficialWriting = artifactType === 'official_writing';
        const isMindmap = artifactType === 'mindmap';
        let writingDocumentId = '';
        if (isOfficialWriting) {
            try { writingDocumentId = String(JSON.parse(record.content || '{}').documentId || ''); } catch (_) {}
            if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(writingDocumentId)) writingDocumentId = '';
        }
        const linkedPresentationId = extra.presentationClientId || record.presentation_client_id || (artifactType === 'presentation' ? record.client_id : null) || null;
        const targetId = writingDocumentId || linkedPresentationId || record.id;
        const typeLabel = formatArtifactTypeLabel(artifactType);
        const runTitle = sanitizeWorkbenchText(record.run_title || '');
        return {
            id: record.id,
            kind: linkedPresentationId || artifactType === 'presentation' ? 'presentation' : kind,
            artifactType,
            targetId,
            documentId: isOfficialWriting ? writingDocumentId || undefined : undefined,
            presentationId: linkedPresentationId || (artifactType === 'presentation' ? targetId : undefined),
            runId: record.run_id || null,
            title: sanitizeWorkbenchText(record.title) || (isPresentation ? '未命名演示文稿' : (isOfficialWriting ? '未命名公文' : (isMindmap ? '未命名思维导图' : '未命名成果'))),
            meta: isPresentation || isOfficialWriting || isMindmap
                ? typeLabel
                : `${typeLabel}${runTitle ? ` · ${runTitle}` : ''}`,
            updatedAt: record.updated_at || record.created_at || null
        };
    }
    const type = record.schedule_id ? '计划任务' : record.run_mode === 'dag' ? '工作流运行' : '任务运行';
    return {
        id: record.id,
        kind,
        title: sanitizeWorkbenchText(record.title || record.goal) || '未命名任务',
        meta: `${type} · ${formatAgentStatus(record.status)}`,
        statusText: formatAgentStatus(record.status),
        status: record.status,
        updatedAt: record.updated_at || record.created_at || null
    };
}

function selectAttention(items) {
    const explicitApprovalRuns = new Set(items.filter(item => item.sourceType === 'approval' && item.runId).map(item => item.runId));
    return items.filter(item => {
        if (item.sourceType !== 'run') return item.sourceType === 'approval' || item.sourceType === 'evolution' || item.unread;
        return ACTION_REQUIRED.has(item.status) && (item.status === 'awaiting_commit' || !explicitApprovalRuns.has(item.runId));
    }).slice(0, WORKBENCH_LIMITS.attention).map(item => ({
        ...item,
        title: sanitizeWorkbenchText(item.title) || item.title || '待处理事项',
        body: sanitizeWorkbenchText(item.body)
    }));
}

async function loadLegacyWorkbench(user) {
    const [goals, completedArtifactCount, profile, memorySummary, learning] = await Promise.all([
        safe(() => listAgentGoals(user, { status: 'active', limit: 5 }), []),
        safe(async () => {
            const [artifactRow, runResult] = await Promise.all([
                queryOne("SELECT COUNT(*) AS count FROM agent_artifacts WHERE user_id = ? AND (type <> 'mindmap' OR status <> 'deleted')", [user.id]),
                listRuns(user, { status: 'completed', limit: 1 })
            ]);
            return Math.max(Number(artifactRow?.count || 0), Number(runResult?.total || 0));
        }, 0),
        safe(() => getAgentProfile(user.id), null),
        safe(() => getMemorySummary(user.id, isLongTermMemoryEnabled), {}),
        safe(() => getAgentLearningOverview(user), { experiences: [], proposals: [], settings: {} })
    ]);
    return { goals, completedArtifactCount, profile, memorySummary, learning };
}

async function getPersonalWorkbench(user, { includeLegacy = true } = {}) {
    const [inbox, artifacts, sessions, runPage, shortcutSetting, workflows, plans, legacy] = await Promise.all([
        safe(() => listAgentInbox(user, { limit: WORKBENCH_LIMITS.inboxFetch, actionableOnly: true }), null),
        safe(() => listAgentArtifacts(user, WORKBENCH_LIMITS.recentSource), []),
        safe(() => query(`
            SELECT s.id, s.title, s.is_pinned, s.created_at, s.updated_at,
                   (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id AND m.deleted_at IS NULL) AS msg_count
            FROM sessions s
            WHERE s.user_id = ? AND s.deleted_at IS NULL AND COALESCE(s.is_archived, 0) = 0
            ORDER BY COALESCE(s.is_pinned, 0) DESC, COALESCE(s.updated_at, s.created_at) DESC, s.id DESC
            LIMIT ?
        `, [user.id, WORKBENCH_LIMITS.recentSource]), []),
        safe(() => listRuns(user, { limit: WORKBENCH_LIMITS.recentSource, recentActivity: true }), { data: [] }),
        safe(() => getUserSettingValueAsync(user.id, SHORTCUT_SETTING_KEY), ''),
        safe(() => listPublishedOwnedWorkflowSummaries(user.id, WORKBENCH_LIMITS.workflows), null),
        safe(() => listAgentSchedules(user, { upcomingLimit: WORKBENCH_LIMITS.plans }), null),
        includeLegacy ? loadLegacyWorkbench(user) : null
    ]);
    const actionableInbox = selectAttention((inbox?.data || []).filter(Boolean));

    const presentationArtifactIds = (artifacts || [])
        .filter(a => a && ['presentation', 'ppt_master'].includes(String(a.type || '')))
        .map(a => a.id)
        .filter(Boolean);
    const presentationMap = new Map();
    if (presentationArtifactIds.length) {
        const placeholders = presentationArtifactIds.map(() => '?').join(',');
        const pRows = await safe(() => query(`
            SELECT client_id, artifact_id
            FROM presentation_documents
            WHERE artifact_id IN (${placeholders}) AND deleted_at IS NULL
        `, presentationArtifactIds), []);
        (pRows || []).forEach(r => {
            if (r?.artifact_id && r?.client_id) presentationMap.set(Number(r.artifact_id), String(r.client_id));
        });
    }

    const recentWork = [
        ...sessions.map(record => toRecentWork('session', record)),
        ...artifacts.map(record => toRecentWork('artifact', record, {
            presentationClientId: presentationMap.get(Number(record.id))
        })),
        ...runPage.data.map(record => toRecentWork('run', record))
    ]
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
        .slice(0, WORKBENCH_LIMITS.recentWork);
    const recentRuns = (runPage?.data || []).slice(0, WORKBENCH_LIMITS.recentRuns).map(record => ({
        id: record.id,
        title: sanitizeWorkbenchText(record.title || record.goal) || '未命名运行',
        kind: record.schedule_id ? '计划任务' : record.run_mode === 'dag' ? '工作流' : '自主任务',
        status: record.status,
        statusText: formatAgentStatus(record.status),
        updatedAt: record.updated_at || record.created_at || null
    }));
    const dashboard = {
        generatedAt: getBeijingTimestamp(),
        inbox: actionableInbox,
        inboxUnavailable: inbox === null,
        automation: {
            workflows: workflows?.map(row => ({ id: row.id, name: row.name, version: Number(row.published_version) })) ?? null,
            plans: plans?.map(row => ({
                id: row.id,
                name: row.name,
                nextRunAt: row.next_run_at,
                lastRunId: row.last_run_status ? row.last_run_id : null,
                lastRunStatus: row.last_run_status ? formatAgentStatus(row.last_run_status) : ''
            })) ?? null,
            recentRuns
        },
        recentWork,
        shortcuts: normalizeShortcuts(shortcutSetting)
    };
    if (!legacy) return dashboard;
    const { goals, completedArtifactCount, profile, memorySummary, learning } = legacy;
    return {
        ...dashboard,
        goals: goals.slice(0, 5),
        stats: {
            attention: actionableInbox.length,
            automations: goals.length,
            artifactsThisWeek: completedArtifactCount,
            completedArtifacts: completedArtifactCount
        },
        assistant: {
            displayName: profile?.displayName || '',
            profileVersion: Number(profile?.version || 0),
            profileReady: Boolean(profile?.displayName || profile?.role || (profile?.workHabits || []).length || (profile?.commonTasks || []).length),
            activeMemories: Number(memorySummary?.active || 0),
            disabledMemories: Number(memorySummary?.disabled || 0),
            memoryEnabled: memorySummary?.enabled !== false,
            experiences: Array.isArray(learning?.experiences) ? learning.experiences.length : 0,
            pendingExperiences: Array.isArray(learning?.proposals)
                ? learning.proposals.filter(item => ['candidate_created', 'waiting_user_review', 'validation_failed'].includes(String(item?.status || ''))).length
                : 0,
            autoLearning: learning?.settings?.autoLearning !== false
        }
    };
}

async function updatePersonalWorkbenchShortcuts(user, shortcuts) {
    const normalized = normalizeShortcuts(shortcuts);
    await setUserSettingAsync(user.id, SHORTCUT_SETTING_KEY, JSON.stringify(normalized));
    return normalized;
}

module.exports = { formatArtifactTypeLabel, getPersonalWorkbench, normalizeShortcuts, sanitizeWorkbenchText, updatePersonalWorkbenchShortcuts };
