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
const { defaultAppPins, getAppAvailability, isPinnableApp } = require('./app-availability');
const { getRunWorkProgress, loadRecentJobs } = require('./user-work-items');

const SHORTCUT_SETTING_KEY = 'personal_workbench.shortcuts';
const DEFAULT_SHORTCUTS = [...defaultAppPins, 'workflows'];
const MAX_SHORTCUTS = 6;
const WORKBENCH_LIMITS = Object.freeze({
    inboxFetch: 24,
    attention: 8,
    recentSource: 8,
    recentWork: 24,
    plans: 2,
    workflows: 2,
    recentRuns: 5
});
const ACTION_REQUIRED = new Set(['waiting_approval', 'approval_required', 'awaiting_approval', 'awaiting_commit']);
const ARTIFACT_TYPE_LABELS = Object.freeze({
    presentation: 'PPT 演示文稿',
    ppt_master: 'PPT 智能制作',
    presentation_native: 'PPT 原稿交付',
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

function artifactAppId(type) {
    const key = String(type || '').trim().toLowerCase();
    if (key === 'presentation' || key === 'ppt_master' || key === 'presentation_native' || /^presentation_[a-f0-9]{16}$/.test(key)) return 'presentations';
    if (key === 'official_writing' || /^official_[a-z0-9_-]+$/.test(key)) return 'official-writing';
    if (key === 'mindmap') return 'mindmaps';
    return '';
}

function formatArtifactTypeLabel(type) {
    const key = String(type || '').trim().toLowerCase();
    if (ARTIFACT_TYPE_LABELS[key]) return ARTIFACT_TYPE_LABELS[key];
    if (/^presentation_[a-f0-9]{16}$/i.test(key)) return 'PPT 演示文稿';
    if (/^official_[a-z0-9_-]+$/i.test(key)) return '公文写作';
    return '应用成果';
}

function normalizeShortcuts(value, fallback = DEFAULT_SHORTCUTS) {
    const input = Array.isArray(value) ? value : (() => {
        try { return JSON.parse(String(value || '[]')); } catch (_) { return []; }
    })();
    const shortcuts = [...new Set((Array.isArray(input) ? input : []).map(item => String(item || '').trim()).filter(item => item === 'workflows' || isPinnableApp(item)))];
    return shortcuts.length ? shortcuts.slice(0, MAX_SHORTCUTS) : [...fallback];
}

function shortcutView(stored, apps) {
    const shortcutOptions = apps.filter(app => app.enabled && app.pinnable).map(({ id, name, hint }) => ({ id, name, hint }));
    shortcutOptions.push({ id: 'workflows', name: '工作流', hint: '编排可复用自动化' });
    const available = new Set(shortcutOptions.map(app => app.id));
    const shortcuts = stored.filter(id => available.has(id));
    return { shortcuts, shortcutOptions, shortcutCapacity: MAX_SHORTCUTS - (stored.length - shortcuts.length) };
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
        const isNativePresentation = artifactType === 'presentation_native';
        const isOfficialWriting = artifactType === 'official_writing';
        const isOfficialArtifact = isOfficialWriting || /^official_[a-z0-9_-]+$/i.test(artifactType);
        const isMindmap = artifactType === 'mindmap';
        let writingDocumentId = '';
        if (isOfficialArtifact) {
            try { writingDocumentId = String(JSON.parse(record.content || '{}').documentId || ''); } catch (_) {}
            if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(writingDocumentId)) writingDocumentId = '';
        }
        let masterTaskId = '';
        if (artifactType === 'ppt_master') {
            try { masterTaskId = String(JSON.parse(record.content || '{}').taskId || ''); } catch (_) {}
            if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(masterTaskId)) masterTaskId = '';
        }
        let nativeDocumentId = '';
        if (isNativePresentation) {
            try { nativeDocumentId = String(JSON.parse(record.content || '{}').documentId || ''); } catch (_) {}
            if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(nativeDocumentId)) nativeDocumentId = '';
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
            documentId: isOfficialArtifact ? writingDocumentId || undefined : undefined,
            masterTaskId: artifactType === 'ppt_master' ? masterTaskId || undefined : undefined,
            nativeDocumentId: isNativePresentation ? nativeDocumentId || undefined : undefined,
            presentationId: linkedPresentationId || (artifactType === 'presentation' ? targetId : undefined),
            runId: record.run_id || null,
            title: sanitizeWorkbenchText(record.title) || (isPresentation ? '未命名演示文稿' : (isNativePresentation ? '未命名演示文稿' : (isOfficialArtifact ? '未命名公文' : (isMindmap ? '未命名思维导图' : '未命名成果')))),
            meta: isPresentation || isNativePresentation || isOfficialArtifact || isMindmap
                ? typeLabel
                : `${typeLabel}${runTitle ? ` · ${runTitle}` : ''}`,
            updatedAt: record.updated_at || record.created_at || null
        };
    }
    const type = record.schedule_id ? '计划任务' : record.run_mode === 'dag' ? '工作流运行' : '任务运行';
    const progress = extra.progress || { status: record.status, statusText: formatAgentStatus(record.status) };
    return {
        id: record.id,
        kind,
        title: sanitizeWorkbenchText(record.title || record.goal) || '未命名任务',
        meta: `${extra.app || type} · ${progress.statusText}`,
        updatedAt: record.updated_at || record.created_at || null,
        ...progress
    };
}

const ATTENTION_TITLE_MAP = Object.freeze({
    'dag run completed': '工作流执行完成',
    'dag run failed': '工作流执行异常',
    'dag run error': '工作流执行异常',
    'run completed': '自主任务执行完成',
    'agent run completed': '自主任务执行完成',
    'run failed': '自主任务运行失败',
    'agent run failed': '自主任务运行失败',
    'run cancelled': '自主任务已停止',
    'agent run cancelled': '自主任务已停止',
    'task completed with errors': '任务执行完成（含局部告警）',
    'approval required': '任务需要审批'
});

function formatAttentionTitle(value) {
    const cleaned = sanitizeWorkbenchText(value);
    if (!cleaned) return '待处理事项';
    return ATTENTION_TITLE_MAP[cleaned.toLowerCase()] || ATTENTION_TITLE_MAP[cleaned] || cleaned;
}

function selectAttention(items) {
    const explicitApprovalRuns = new Set(items.filter(item => item.sourceType === 'approval' && item.runId).map(item => item.runId));
    return items.filter(item => {
        if (item.sourceType !== 'run') return item.sourceType === 'approval' || item.sourceType === 'evolution' || item.unread;
        return ACTION_REQUIRED.has(item.status) && (item.status === 'awaiting_commit' || !explicitApprovalRuns.has(item.runId));
    }).slice(0, WORKBENCH_LIMITS.attention).map(item => ({
        ...item,
        title: formatAttentionTitle(item.title),
        body: sanitizeWorkbenchText(item.body)
    }));
}

async function runBoundedTasks(tasks, concurrency = 4) {
    const results = new Array(tasks.length);
    const limit = Math.max(1, Math.min(Number(concurrency) || 4, tasks.length || 1));
    let cursor = 0;
    const worker = async () => {
        while (cursor < tasks.length) {
            const index = cursor;
            cursor += 1;
            results[index] = await tasks[index]();
        }
    };
    await Promise.all(Array.from({ length: limit }, worker));
    return results;
}

async function loadLegacyWorkbench(user) {
    const [goals, completedArtifactCount, profile, memorySummary, learning] = await runBoundedTasks([
        () => safe(() => listAgentGoals(user, { status: 'active', limit: 5 }), []),
        () => safe(async () => {
            const [artifactRow, runResult] = await Promise.all([
                queryOne("SELECT COUNT(*) AS count FROM agent_artifacts WHERE user_id = ? AND COALESCE(status, 'active') <> 'deleted'", [user.id]),
                listRuns(user, { status: 'completed', limit: 1 })
            ]);
            return Math.max(Number(artifactRow?.count || 0), Number(runResult?.total || 0));
        }, 0),
        () => safe(() => getAgentProfile(user.id), null),
        () => safe(() => getMemorySummary(user.id, isLongTermMemoryEnabled), {}),
        () => safe(() => getAgentLearningOverview(user), { experiences: [], proposals: [], settings: {} })
    ], 2);
    return { goals, completedArtifactCount, profile, memorySummary, learning };
}

function parseRunMetadata(value) {
    if (value && typeof value === 'object') return value;
    try { return JSON.parse(String(value || '{}')) || {}; } catch (_) { return {}; }
}

function extractWorkflowIdFromRun(record) {
    const meta = parseRunMetadata(record?.metadata);
    const raw = meta.workflowId ?? meta.workflow_id ?? '';
    const text = String(raw || '').trim();
    return /^\d+$/.test(text) ? text : '';
}

function extractArtifactJsonField(content, field) {
    try {
        const value = String(JSON.parse(content || '{}')?.[field] || '').trim();
        return /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(value) ? value : '';
    } catch (_) {
        return '';
    }
}

async function filterLiveRuns(runs = []) {
    const list = Array.isArray(runs) ? runs.filter(Boolean) : [];
    if (!list.length) return [];
    const scheduleIds = [...new Set(list.map(r => r.schedule_id).filter(id => id !== null && id !== undefined && id !== ''))];
    const workflowIds = [...new Set(list.map(extractWorkflowIdFromRun).filter(Boolean))];
    const [liveSchedules, liveWorkflows] = await Promise.all([
        scheduleIds.length ? safe(() => query(`SELECT id FROM agent_schedules WHERE id IN (${scheduleIds.map(() => '?').join(',')}) AND deleted_at IS NULL`, scheduleIds), null) : null,
        workflowIds.length ? safe(() => query('SELECT id FROM agent_workflows WHERE id = ANY(?::bigint[]) AND deleted_at IS NULL', [workflowIds]), null) : null
    ]);
    const liveScheduleSet = liveSchedules ? new Set(liveSchedules.map(r => String(r.id))) : null;
    const liveWorkflowSet = liveWorkflows ? new Set(liveWorkflows.map(r => String(r.id))) : null;
    return list.filter(record => {
        if (record.deleted_at) return false;
        if (liveScheduleSet && record.schedule_id !== null && record.schedule_id !== undefined && record.schedule_id !== '' && !liveScheduleSet.has(String(record.schedule_id))) {
            return false;
        }
        const wfId = extractWorkflowIdFromRun(record);
        if (liveWorkflowSet && wfId && !liveWorkflowSet.has(wfId)) return false;
        return true;
    });
}

async function resolveLiveArtifactsAndPresentations(user, artifacts = []) {
    const list = Array.isArray(artifacts) ? artifacts.filter(Boolean) : [];
    const presentationMap = new Map();
    if (!list.length) return { liveArtifacts: [], presentationMap };

    const presentationArtifactIds = [];
    const masterTaskIds = [];
    const nativeDocumentIds = [];
    const officialDocumentIds = [];
    const linkedRunIds = [];
    const allArtifactIds = [];

    for (const a of list) {
        const type = String(a.type || '');
        if (a.id) allArtifactIds.push(a.id);
        if (a.run_id) linkedRunIds.push(String(a.run_id));
        if (['presentation', 'ppt_master'].includes(type)) presentationArtifactIds.push(a.id);
        if (type === 'ppt_master') {
            const taskId = extractArtifactJsonField(a.content, 'taskId');
            if (taskId) masterTaskIds.push(taskId);
        } else if (type === 'presentation_native') {
            const docId = extractArtifactJsonField(a.content, 'documentId');
            if (docId) nativeDocumentIds.push(docId);
        } else if (type === 'official_writing' || /^official_[a-z0-9_-]+$/i.test(type)) {
            const docId = extractArtifactJsonField(a.content, 'documentId');
            if (docId) officialDocumentIds.push(docId);
        }
    }

    const uniq = arr => [...new Set(arr.filter(Boolean))];
    const uPptIds = uniq(presentationArtifactIds);
    const uMasterIds = uniq(masterTaskIds);
    const uNativeIds = uniq(nativeDocumentIds);
    const uOfficialIds = uniq(officialDocumentIds);
    const uRunIds = uniq(linkedRunIds);
    const uAllIds = uniq(allArtifactIds);

    const [pRows, masterRows, nativeRows, officialRows, runRows, txRows] = await Promise.all([
        uPptIds.length ? safe(() => query(`
            SELECT artifact_id,
                   MAX(CASE WHEN deleted_at IS NULL THEN client_id ELSE NULL END) AS active_client_id,
                   COUNT(*) AS total_rows
            FROM presentation_documents
            WHERE artifact_id IN (${uPptIds.map(() => '?').join(',')})
            GROUP BY artifact_id
        `, uPptIds), null) : null,
        uMasterIds.length ? safe(() => query(`
            SELECT id,
                   COALESCE((result_json->'library'->>'archived')::boolean, false) AS is_archived,
                   COALESCE((result_json->'library'->>'deleted')::boolean, false) AS is_deleted
            FROM tool_tasks
            WHERE user_id = ? AND id IN (${uMasterIds.map(() => '?').join(',')})
        `, [user.id, ...uMasterIds]), null) : null,
        uNativeIds.length ? safe(() => query(`
            SELECT id FROM presentation_native_documents
            WHERE id IN (${uNativeIds.map(() => '?').join(',')}) AND deleted_at IS NULL
        `, uNativeIds), null) : null,
        uOfficialIds.length ? safe(() => query(`
            SELECT client_id FROM official_writing_documents
            WHERE user_id = ? AND client_id IN (${uOfficialIds.map(() => '?').join(',')}) AND deleted_at IS NULL
        `, [user.id, ...uOfficialIds]), null) : null,
        uRunIds.length ? safe(() => query(`
            SELECT r.id, r.deleted_at, r.schedule_id, r.metadata
            FROM agent_runs r
            WHERE r.id IN (${uRunIds.map(() => '?').join(',')})
        `, uRunIds), null) : null,
        uAllIds.length ? safe(() => query(`
            SELECT o.artifact_id, (r.id IS NOT NULL) AS has_run
            FROM analysis_transaction_outputs o
            LEFT JOIN analysis_transaction_runs r ON r.id = o.analysis_id
            WHERE o.artifact_id IN (${uAllIds.map(() => '?').join(',')})
        `, uAllIds), null) : null
    ]);

    const deletedPptArtifactIds = new Set();
    (pRows || []).forEach(r => {
        if (r?.artifact_id && r?.active_client_id) presentationMap.set(Number(r.artifact_id), String(r.active_client_id));
        else if (r?.artifact_id && Number(r.total_rows || 0) > 0) deletedPptArtifactIds.add(Number(r.artifact_id));
    });
    const liveMasterTaskSet = masterRows ? new Set(masterRows.filter(r => !r.is_archived && !r.is_deleted).map(r => String(r.id))) : null;
    const liveNativeDocSet = nativeRows ? new Set(nativeRows.map(r => String(r.id))) : null;
    const liveOfficialDocSet = officialRows ? new Set(officialRows.map(r => String(r.client_id))) : null;
    const liveLinkedRuns = runRows ? await filterLiveRuns(runRows) : null;
    const liveRunIdSet = liveLinkedRuns ? new Set(liveLinkedRuns.map(r => String(r.id))) : null;
    const deletedTxArtifactIds = new Set();
    (txRows || []).forEach(r => { if (r?.artifact_id && !r.has_run) deletedTxArtifactIds.add(Number(r.artifact_id)); });

    const liveArtifacts = list.filter(a => {
        const type = String(a.type || '');
        if (a.run_deleted_at) return false;
        if (a.run_id && liveRunIdSet && !liveRunIdSet.has(String(a.run_id))) return false;
        if (deletedPptArtifactIds.has(Number(a.id))) return false;
        if (deletedTxArtifactIds.has(Number(a.id))) return false;
        if (type === 'ppt_master' && liveMasterTaskSet) {
            const taskId = extractArtifactJsonField(a.content, 'taskId');
            if (taskId && !liveMasterTaskSet.has(taskId)) return false;
        }
        if (type === 'presentation_native' && liveNativeDocSet) {
            const docId = extractArtifactJsonField(a.content, 'documentId');
            if (docId && !liveNativeDocSet.has(docId)) return false;
        }
        if ((type === 'official_writing' || /^official_[a-z0-9_-]+$/i.test(type)) && liveOfficialDocSet) {
            const docId = extractArtifactJsonField(a.content, 'documentId');
            if (docId && !liveOfficialDocSet.has(docId)) return false;
        }
        return true;
    });
    return { liveArtifacts, presentationMap };
}

async function getPersonalWorkbench(user, { includeLegacy = true } = {}) {
    const candidateFetchLimit = Math.max(WORKBENCH_LIMITS.recentSource * 3, 24);
    // 限制单次首页聚合的数据库并发度，避免多用户同时进入工作台瞬间打满连接池。
    const [inbox, artifacts, sessions, runPage, shortcutSetting, workflows, plans, legacy, apps] = await runBoundedTasks([
        () => safe(() => listAgentInbox(user, { limit: WORKBENCH_LIMITS.inboxFetch, actionableOnly: true }), null),
        () => safe(() => listAgentArtifacts(user, candidateFetchLimit, 'workbench'), []),
        () => safe(() => query(`
            SELECT s.id, s.title, s.is_pinned, s.created_at, s.updated_at,
                   (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id AND m.deleted_at IS NULL) AS msg_count
            FROM sessions s
            WHERE s.user_id = ? AND s.deleted_at IS NULL AND COALESCE(s.is_archived, 0) = 0
            ORDER BY COALESCE(s.is_pinned, 0) DESC, COALESCE(s.updated_at, s.created_at) DESC, s.id DESC
            LIMIT ?
        `, [user.id, WORKBENCH_LIMITS.recentSource]), []),
        () => safe(() => listRuns(user, { limit: candidateFetchLimit, recentActivity: true }), { data: [] }),
        () => safe(() => getUserSettingValueAsync(user.id, SHORTCUT_SETTING_KEY), ''),
        () => safe(() => listPublishedOwnedWorkflowSummaries(user.id, WORKBENCH_LIMITS.workflows), null),
        () => safe(() => listAgentSchedules(user, { upcomingLimit: WORKBENCH_LIMITS.plans }), null),
        () => (includeLegacy ? loadLegacyWorkbench(user) : Promise.resolve(null)),
        () => safe(getAppAvailability, null)
    ], 4);
    const actionableInbox = selectAttention((inbox?.data || []).filter(Boolean));
    const [{ liveArtifacts, presentationMap }, liveRuns] = await Promise.all([
        resolveLiveArtifactsAndPresentations(user, artifacts),
        filterLiveRuns(runPage?.data || [])
    ]);

    const disabledAppIds = Array.isArray(apps) ? new Set(apps.filter(app => !app.enabled).map(app => app.id)) : new Set();
    const visibleArtifacts = liveArtifacts.filter(record => {
        const appId = artifactAppId(record?.type);
        return !appId || !disabledAppIds.has(appId);
    }).slice(0, WORKBENCH_LIMITS.recentSource);
    const jobWork = await loadRecentJobs(user, liveRuns, apps, WORKBENCH_LIMITS.recentSource);
    const runCandidates = [...liveRuns, ...jobWork.additionalRuns];
    const progressByRun = new Map(runCandidates.map(record => [record.id, getRunWorkProgress({
        ...record, metadata: parseRunMetadata(record.metadata)
    }, jobWork.runs.get(record.id), jobWork.apps, jobWork.unavailable)]));
    const runTime = record => Date.parse(progressByRun.get(record.id).updatedAt || record.updated_at || record.created_at) || 0;
    const visibleRuns = runCandidates.sort((a, b) => runTime(b) - runTime(a)).slice(0, WORKBENCH_LIMITS.recentSource);
    const recentWork = [
        ...sessions.map(record => toRecentWork('session', record)),
        ...visibleArtifacts.map(record => toRecentWork('artifact', record, {
            presentationClientId: presentationMap.get(Number(record.id))
        })),
        ...visibleRuns.map(record => {
            const progress = progressByRun.get(record.id);
            return toRecentWork('run', record, { progress, app: jobWork.apps.get(progress.target?.app) });
        }),
        ...jobWork.jobs
    ]
        .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
        .slice(0, WORKBENCH_LIMITS.recentWork);
    const recentRuns = visibleRuns.slice(0, WORKBENCH_LIMITS.recentRuns).map(record => ({
        id: record.id,
        title: sanitizeWorkbenchText(record.title || record.goal) || '未命名运行',
        kind: record.schedule_id ? '计划任务' : record.run_mode === 'dag' ? '工作流' : '自主任务',
        updatedAt: record.updated_at || record.created_at || null,
        ...progressByRun.get(record.id)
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
        ...shortcutView(normalizeShortcuts(shortcutSetting), apps || [])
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
    const [setting, apps] = await Promise.all([getUserSettingValueAsync(user.id, SHORTCUT_SETTING_KEY), getAppAvailability()]);
    const stored = normalizeShortcuts(setting);
    const view = shortcutView(stored, apps);
    const available = new Set(view.shortcutOptions.map(app => app.id));
    const chosen = normalizeShortcuts(shortcuts, []).filter(id => available.has(id));
    if (!chosen.length || chosen.length > view.shortcutCapacity) {
        throw Object.assign(new Error('可选入口已变化，请刷新工作台后重新选择。'), { status: 400 });
    }
    const pending = [...chosen];
    const normalized = stored.map(id => available.has(id) ? pending.shift() : id).filter(Boolean).concat(pending);
    await setUserSettingAsync(user.id, SHORTCUT_SETTING_KEY, JSON.stringify(normalized));
    return shortcutView(normalized, apps);
}

module.exports = { formatArtifactTypeLabel, getPersonalWorkbench, normalizeShortcuts, sanitizeWorkbenchText, updatePersonalWorkbenchShortcuts };
