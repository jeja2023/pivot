const express = require('express');
const { asyncHandler } = require('../http');
const {
    MEMORY_STATUS,
    attachKnowledgeDocumentSource,
    attachMemorySourceEvidence,
    approveKnowledgeDocumentSourceReview,
    attachWorkflowSource,
    approveWorkflowSourceReview,
    attachWorkspaceSource,
    approveWorkspaceSourceReview,
    archiveExpiredMemories,
    approveMemorySourceReview,
    cleanupMemoryExtractionJobs,
    exportMemories,
    getMemoryQualitySummary,
    getMemoryOutcomeMetrics,
    getMemoryOutcomeReadiness,
    getMemoryMergeSuggestions,
    getMemorySummary,
    getMemorySource,
    getMemoryUsage,
    listMemoryExtractionJobs,
    listMemoryOutcomePeriods,
    listMemories,
    mergeMemories,
    markMemoriesForChangedSource,
    processMemoryExtractionJobs,
    retryFailedMemoryExtractionJobs,
    setLongTermMemoryEnabled,
    softDeleteMemory,
    updateMemory,
    updateMemoryStatus,
    updateMemoryStatuses,
    upsertMemory
} = require('../services/long-term-memory');
const { resolvePublishedSkillMemorySource } = require('../services/agent-releases');
const { getMemoryPolicy, listMemoryPolicyVersions, updateMemoryPolicy } = require('../services/memory-governance');
const { applyMemoryIntent, previewMemoryIntent } = require('../services/agent-memory-intents');
const {
    createMemoryEvaluationCase,
    deleteMemoryEvaluationCase,
    listMemoryEvaluationCases,
    listMemoryEvaluationRuns,
    runMemoryEvaluation,
    updateMemoryEvaluationCase
} = require('../services/long-term-memory/memory-evaluation-runner');

function normalizeMemoryId(raw) {
    const id = Number.parseInt(raw, 10);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function sendServiceError(res, err) {
    if (err?.statusCode) {
        return res.status(err.statusCode).json({
            error: err.message,
            code: err.code || 'MEMORY_ERROR'
        });
    }
    throw err;
}

async function normalizeExplicitMemorySource(user, body = {}) {
    const sourceSessionId = String(body.sourceSessionId || body.source_session_id || '').trim().slice(0, 128);
    if (sourceSessionId) {
        const session = await require('../repositories/sessions').getSessionById(sourceSessionId, user.id);
        if (!session) {
            const error = new Error('记忆来源会话不存在或无权引用。');
            error.statusCode = 404;
            error.code = 'MEMORY_SOURCE_SESSION_NOT_FOUND';
            throw error;
        }
    }
    const requestedIds = Array.isArray(body.sourceMessageIds || body.source_message_ids)
        ? (body.sourceMessageIds || body.source_message_ids)
        : [];
    const ids = [...new Set(requestedIds.map(value => Number.parseInt(value, 10)).filter(value => Number.isSafeInteger(value) && value > 0))].slice(0, 20);
    if (!ids.length) return { sourceSessionId: sourceSessionId || null, sourceMessageIds: [] };
    const { query } = require('../db/client');
    const rows = await query(`
        SELECT id, session_id, content
        FROM messages
        WHERE user_id = ? AND deleted_at IS NULL AND id IN (${ids.map(() => '?').join(',')})
    `, [user.id, ...ids]);
    if (rows.length !== ids.length) {
        const error = new Error('记忆来源消息不存在或无权引用。');
        error.statusCode = 404;
        error.code = 'MEMORY_SOURCE_MESSAGE_NOT_FOUND';
        throw error;
    }
    if (sourceSessionId && rows.some(row => String(row.session_id || '') !== sourceSessionId)) {
        const error = new Error('记忆来源消息不属于指定会话。');
        error.statusCode = 400;
        error.code = 'MEMORY_SOURCE_SESSION_MISMATCH';
        throw error;
    }
    return {
        sourceSessionId: sourceSessionId || null,
        sourceMessageIds: ids,
        sourceEvidence: rows.map(row => ({
            messageId: Number(row.id),
            excerpt: String(row.content || '').replace(/\s+/g, ' ').trim().slice(0, 400)
        }))
    };
}

function createMemoriesRouter({ authMiddleware, logAction }) {
    const router = express.Router();

    router.get('/memories', authMiddleware, asyncHandler(async (req, res) => {
        const result = await listMemories(req.user.id, {
            status: req.query.status || MEMORY_STATUS.active,
            type: req.query.type || '',
            search: req.query.search || '',
            limit: req.query.limit,
            offset: req.query.offset
        });
        const summary = await getMemorySummary(req.user.id);
        res.json({
            success: true,
            summary,
            ...result
        });
    }));

    router.get('/memories/merge-suggestions', authMiddleware, asyncHandler(async (req, res) => {
        const suggestions = await getMemoryMergeSuggestions(req.user.id, { limit: req.query.limit });
        res.json({
            success: true,
            suggestions
        });
    }));

    router.get('/memories/quality', authMiddleware, asyncHandler(async (req, res) => {
        const summary = await getMemoryQualitySummary(req.user.id);
        res.json({ success: true, summary });
    }));

    router.get('/memories/outcomes', authMiddleware, asyncHandler(async (req, res) => {
        const [metrics, readiness, periods] = await Promise.all([
            getMemoryOutcomeMetrics(req.user.id, { days: req.query.days }),
            getMemoryOutcomeReadiness(req.user.id),
            listMemoryOutcomePeriods(req.user.id, { limit: req.query.limit })
        ]);
        res.json({ success: true, metrics, readiness, periods });
    }));

    router.get('/memories/evaluations/cases', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ success: true, cases: await listMemoryEvaluationCases(req.user, req.query || {}) });
    }));

    router.post('/memories/evaluations/cases', authMiddleware, asyncHandler(async (req, res) => {
        const evaluationCase = await createMemoryEvaluationCase(req.user, req.body || {});
        if (!evaluationCase) return res.status(400).json({ error: '评测名称和问题不能为空。' });
        res.status(201).json({ success: true, case: evaluationCase });
    }));

    router.put('/memories/evaluations/cases/:id', authMiddleware, asyncHandler(async (req, res) => {
        const evaluationCase = await updateMemoryEvaluationCase(req.user, req.params.id, req.body || {});
        if (!evaluationCase) return res.status(404).json({ error: '未找到指定的记忆评测用例。' });
        res.json({ success: true, case: evaluationCase });
    }));

    router.delete('/memories/evaluations/cases/:id', authMiddleware, asyncHandler(async (req, res) => {
        const deleted = await deleteMemoryEvaluationCase(req.user, req.params.id);
        if (!deleted) return res.status(404).json({ error: '未找到指定的记忆评测用例。' });
        res.json({ success: true });
    }));

    router.post('/memories/evaluations/run', authMiddleware, asyncHandler(async (req, res) => {
        const result = await runMemoryEvaluation(req.user, req.body || {});
        if (typeof logAction === 'function') logAction(req, '运行长期记忆评测', `用例数: ${result.run.summary?.cases || 0}`);
        res.json({ success: true, ...result });
    }));

    router.get('/memories/evaluations/runs', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ success: true, runs: await listMemoryEvaluationRuns(req.user, req.query || {}) });
    }));

    router.get('/memories/export', authMiddleware, asyncHandler(async (req, res) => {
        const exportData = await exportMemories(req.user.id, {
            status: req.query.status || 'all',
            type: req.query.type || '',
            search: req.query.search || '',
            offset: req.query.offset,
            pageSize: req.query.pageSize || req.query.limit,
            maxRecords: req.query.maxRecords,
            snapshot: String(req.query.snapshot || '').toLowerCase() === 'true' || String(req.query.snapshot || '') === '1'
        });
        res.json({
            success: true,
            export: exportData
        });
    }));

    router.get('/memories/jobs', authMiddleware, asyncHandler(async (req, res) => {
        const jobsData = await listMemoryExtractionJobs(req.user.id, {
            status: req.query.status || 'all',
            limit: req.query.limit,
            offset: req.query.offset
        });
        res.json({
            success: true,
            ...jobsData
        });
    }));

    router.post('/memories/jobs/retry', authMiddleware, asyncHandler(async (req, res) => {
        const result = await retryFailedMemoryExtractionJobs(req.user.id, req.body?.jobIds || req.body?.ids || []);
        if (typeof logAction === 'function') {
            logAction(req, '重试长期记忆提取任务', `已入队数量: ${result.queued}`);
        }
        const jobsData = await listMemoryExtractionJobs(req.user.id, { limit: 20 });
        return res.json({ success: true, ...result, jobs: jobsData });
    }));

    router.post('/memories/jobs/cleanup', authMiddleware, asyncHandler(async (req, res) => {
        const result = await cleanupMemoryExtractionJobs(req.user.id, {
            retentionDays: req.body?.retentionDays,
            limit: req.body?.limit
        });
        if (typeof logAction === 'function') {
            logAction(req, '清理长期记忆任务', `已删除数量: ${result.deleted}`);
        }
        const jobsData = await listMemoryExtractionJobs(req.user.id, { limit: 20 });
        return res.json({
            success: true,
            ...result,
            jobs: jobsData
        });
    }));

    router.post('/memories/jobs/process', authMiddleware, asyncHandler(async (req, res) => {
        const result = await processMemoryExtractionJobs({ userId: req.user.id, limit: req.body?.limit || 5 });
        const jobsData = await listMemoryExtractionJobs(req.user.id, { limit: 20 });
        return res.json({ success: true, ...result, jobs: jobsData });
    }));

    router.get('/memories/summary', authMiddleware, asyncHandler(async (req, res) => {
        const summary = await getMemorySummary(req.user.id);
        res.json({ success: true, summary });
    }));

    // 显式记忆始终视为用户确认，仍受敏感信息和类别策略拦截；不能借此把任意
    // 其他用户的会话/消息作为来源挂入自己的长期记忆。
    router.post('/memories/remember', authMiddleware, asyncHandler(async (req, res) => {
        try {
            const source = await normalizeExplicitMemorySource(req.user, req.body || {});
            const result = await upsertMemory(req.user.id, {
                content: req.body?.content,
                type: req.body?.type || 'preference',
                scope: req.body?.scope || 'user',
                salience: req.body?.salience ?? 0.8,
                confidence: req.body?.confidence ?? 0.9,
                expiresAt: req.body?.expiresAt || req.body?.expires_at || null,
                validFrom: req.body?.validFrom || req.body?.valid_from || null,
                scopeReference: req.body?.scopeReference || req.body?.scope_reference || '',
                projectId: req.body?.projectId || req.body?.project_id || '',
                factKey: req.body?.factKey || req.body?.fact_key || '',
                origin: 'explicit',
                assertedBy: 'user',
                ...source
            }, { user: req.user, confirmed: true, explicit: true, origin: 'explicit', assertedBy: 'user' });
            if (result?.skipped) {
                return res.status(422).json({ error: result.reason === 'invalid_or_sensitive' ? '该内容疑似包含敏感信息或过短，不能保存为长期记忆。' : '当前记忆策略不允许保存该内容。', code: `MEMORY_REMEMBER_${String(result.reason || 'REJECTED').toUpperCase()}` });
            }
            if (typeof logAction === 'function') logAction(req, '显式保存长期记忆', `结果: ${result.merged ? '合并已有记忆' : '新增记忆'}，来源会话: ${source.sourceSessionId || '无'}`);
            const summary = await getMemorySummary(req.user.id);
            return res.status(result.merged ? 200 : 201).json({ success: true, ...result, summary });
        } catch (err) {
            return sendServiceError(res, err);
        }
    }));

    router.post('/memories/intents/preview', authMiddleware, asyncHandler(async (req, res) => {
        const preview = await previewMemoryIntent(req.user, req.body?.text || req.body?.intent || '');
        res.json({ success: true, preview });
    }));

    router.post('/memories/intents/apply', authMiddleware, asyncHandler(async (req, res) => {
        try {
            const result = await applyMemoryIntent(req.user, req.body || {});
            if (typeof logAction === 'function') logAction(req, '执行自然语言记忆操作', `动作: ${result.action}，记忆ID: ${result.memoryId || result.result?.memory?.id || 'new'}`);
            res.json({ success: true, ...result, summary: await getMemorySummary(req.user.id) });
        } catch (error) {
            return sendServiceError(res, error);
        }
    }));

    router.put('/memories/settings', authMiddleware, asyncHandler(async (req, res) => {
        const enabled = req.body?.enabled !== false;
        const finalEnabled = await setLongTermMemoryEnabled(req.user.id, enabled);
        if (typeof logAction === 'function') {
            logAction(req, '更新长期记忆设置', finalEnabled ? '开启长期记忆' : '关闭长期记忆');
        }
        const summary = await getMemorySummary(req.user.id);
        res.json({
            success: true,
            enabled: finalEnabled,
            summary
        });
    }));

    router.get('/memories/policy', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ success: true, policy: await getMemoryPolicy(req.user.id) });
    }));

    router.put('/memories/policy', authMiddleware, asyncHandler(async (req, res) => {
        const policy = await updateMemoryPolicy(req.user.id, req.body || {});
        if (typeof logAction === 'function') logAction(req, '更新记忆治理策略', `禁止类别: ${(policy.blockedCategories || []).join(',') || '无'}`);
        res.json({ success: true, policy });
    }));

    router.get('/memories/policy/versions', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ success: true, data: await listMemoryPolicyVersions(req.user.id, req.query.limit) });
    }));

    // 受控连接器、文档/工作区版本服务在来源内容或版本变化时调用此入口。
    // 该动作只能把当前用户的记忆收紧为待复核，不能新增、恢复或扩大任何记忆。
    router.post('/memories/sources/revalidate', authMiddleware, asyncHandler(async (req, res) => {
        const sourceKind = String(req.body?.sourceKind || req.body?.source_kind || '').trim();
        const sourceRef = String(req.body?.sourceRef || req.body?.source_ref || '').trim();
        if (!sourceKind || !sourceRef || !Object.prototype.hasOwnProperty.call(req.body || {}, 'sourceContent') && !Object.prototype.hasOwnProperty.call(req.body || {}, 'source_content')) {
            return res.status(400).json({ error: '来源类型、来源引用和当前来源内容为必填项。', code: 'MEMORY_SOURCE_REVALIDATE_INPUT_INVALID' });
        }
        const { sourceFingerprint } = require('../services/long-term-memory');
        const sourceFingerprintValue = sourceFingerprint({
            sourceKind, sourceRef,
            content: String(req.body?.sourceContent ?? req.body?.source_content ?? '').slice(0, 500000),
            version: String(req.body?.sourceVersion ?? req.body?.source_version ?? '').slice(0, 255)
        });
        if (!sourceFingerprintValue) return res.status(503).json({ error: '未配置独立的来源指纹密钥，不能安全复核来源。', code: 'MEMORY_SOURCE_FINGERPRINT_SECRET_MISSING' });
        const result = await markMemoriesForChangedSource(req.user.id, {
            sourceKind, sourceRef, sourceFingerprint: sourceFingerprintValue, reason: req.body?.reason || 'source_changed'
        });
        if (typeof logAction === 'function') logAction(req, '复核长期记忆来源', `来源: ${sourceKind}/${sourceRef}，待复核: ${result.reviewed}`);
        res.json({ success: true, ...result, summary: await getMemorySummary(req.user.id) });
    }));

    router.post('/memories/:id/sources/review', authMiddleware, asyncHandler(async (req, res) => {
        try {
            const { sourceKind, sourceRef } = req.body || {};
            const result = await approveMemorySourceReview(req.user.id, req.params.id, { sourceKind, sourceRef });
            if (typeof logAction === 'function') logAction(req, '确认长期记忆来源复核', `记忆: ${result.memoryId}，复核证据: ${result.reviewed}，仍待复核: ${result.reviewRemaining}`);
            res.json({ success: true, ...result, summary: await getMemorySummary(req.user.id) });
        } catch (error) {
            return sendServiceError(res, error);
        }
    }));

    router.post('/memories/:id/sources/knowledge-document', authMiddleware, asyncHandler(async (req, res) => {
        try {
            const result = await attachKnowledgeDocumentSource(req.user.id, req.params.id, req.body?.documentId ?? req.body?.document_id);
            if (typeof logAction === 'function') logAction(req, '关联长期记忆知识来源', `记忆: ${result.memoryId}，来源: ${result.sourceRef}`);
            res.status(201).json({ success: true, ...result });
        } catch (error) {
            return sendServiceError(res, error);
        }
    }));

    router.post('/memories/:id/sources/knowledge-document/review', authMiddleware, asyncHandler(async (req, res) => {
        try {
            const result = await approveKnowledgeDocumentSourceReview(req.user.id, req.params.id, req.body?.sourceRef || req.body?.source_ref);
            if (typeof logAction === 'function') logAction(req, '确认长期记忆知识来源复核', `记忆: ${result.memoryId}，复核证据: ${result.reviewed}，仍待复核: ${result.reviewRemaining}`);
            res.json({ success: true, ...result, summary: await getMemorySummary(req.user.id) });
        } catch (error) {
            return sendServiceError(res, error);
        }
    }));

    router.post('/memories/:id/sources/workflow', authMiddleware, asyncHandler(async (req, res) => {
        try {
            const result = await attachWorkflowSource(req.user.id, req.params.id, req.body?.workflowId ?? req.body?.workflow_id);
            if (typeof logAction === 'function') logAction(req, '关联长期记忆工作流来源', `记忆: ${result.memoryId}，来源: ${result.sourceRef}`);
            res.status(201).json({ success: true, ...result });
        } catch (error) {
            return sendServiceError(res, error);
        }
    }));

    router.post('/memories/:id/sources/workflow/review', authMiddleware, asyncHandler(async (req, res) => {
        try {
            const result = await approveWorkflowSourceReview(req.user.id, req.params.id, req.body?.sourceRef || req.body?.source_ref);
            if (typeof logAction === 'function') logAction(req, '确认长期记忆工作流来源复核', `记忆: ${result.memoryId}，复核证据: ${result.reviewed}，仍待复核: ${result.reviewRemaining}`);
            res.json({ success: true, ...result, summary: await getMemorySummary(req.user.id) });
        } catch (error) {
            return sendServiceError(res, error);
        }
    }));

    router.post('/memories/:id/sources/skill', authMiddleware, asyncHandler(async (req, res) => {
        try {
            const source = await resolvePublishedSkillMemorySource(req.body?.skillId ?? req.body?.skill_id, req.user);
            const result = await attachMemorySourceEvidence(req.user.id, req.params.id, {
                sourceKind: 'agent_skill', sourceRef: `agent_skill:${source.skillId}`,
                sourceContent: source.content, sourceVersion: String(source.versionId),
                assertedBy: 'user', evidenceExcerpt: source.name
            });
            if (typeof logAction === 'function') logAction(req, '关联长期记忆技能来源', `记忆: ${result.memoryId}，来源: ${result.sourceRef}`);
            res.status(201).json({ success: true, ...result });
        } catch (error) {
            return sendServiceError(res, error);
        }
    }));

    router.post('/memories/:id/sources/skill/review', authMiddleware, asyncHandler(async (req, res) => {
        try {
            const match = String(req.body?.sourceRef || req.body?.source_ref || '').trim().match(/^agent_skill:([A-Za-z0-9._-]{1,64})$/);
            if (!match) return res.status(400).json({ error: '技能来源引用无效。', code: 'MEMORY_SKILL_SOURCE_REF_INVALID' });
            const source = await resolvePublishedSkillMemorySource(match[1], req.user);
            const result = await approveMemorySourceReview(req.user.id, req.params.id, {
                sourceKind: 'agent_skill', sourceRef: `agent_skill:${source.skillId}`,
                sourceContent: source.content, sourceVersion: String(source.versionId)
            });
            if (typeof logAction === 'function') logAction(req, '确认长期记忆技能来源复核', `记忆: ${result.memoryId}，复核证据: ${result.reviewed}，仍待复核: ${result.reviewRemaining}`);
            res.json({ success: true, ...result, summary: await getMemorySummary(req.user.id) });
        } catch (error) {
            return sendServiceError(res, error);
        }
    }));

    router.post('/memories/:id/sources/workspace', authMiddleware, asyncHandler(async (req, res) => {
        try {
            const result = await attachWorkspaceSource(req.user, req.params.id, req.body || {});
            if (typeof logAction === 'function') logAction(req, '关联长期记忆代码工作区来源', `记忆: ${result.memoryId}，来源: ${result.sourceRef}`);
            res.status(201).json({ success: true, ...result });
        } catch (error) {
            return sendServiceError(res, error);
        }
    }));

    router.post('/memories/:id/sources/workspace/review', authMiddleware, asyncHandler(async (req, res) => {
        try {
            const result = await approveWorkspaceSourceReview(req.user, req.params.id, req.body?.sourceRef || req.body?.source_ref);
            if (typeof logAction === 'function') logAction(req, '确认长期记忆代码工作区来源复核', `记忆: ${result.memoryId}，复核证据: ${result.reviewed}，仍待复核: ${result.reviewRemaining}`);
            res.json({ success: true, ...result, summary: await getMemorySummary(req.user.id) });
        } catch (error) {
            return sendServiceError(res, error);
        }
    }));

    router.put('/memories/status/bulk', authMiddleware, asyncHandler(async (req, res) => {
        const status = String(req.body?.status || MEMORY_STATUS.active);
        if (!Object.values(MEMORY_STATUS).includes(status)) {
            return res.status(400).json({ error: '记忆状态参数非法' });
        }
        const result = await updateMemoryStatuses(req.user.id, req.body?.ids || req.body?.memoryIds || [], status);
        if (typeof logAction === 'function') {
            logAction(req, '批量更新长期记忆状态', `状态: ${status}，更新数量: ${result.updated}`);
        }
        const summary = await getMemorySummary(req.user.id);
        return res.json({ success: true, ...result, summary });
    }));

    router.post('/memories/maintenance/archive-expired', authMiddleware, asyncHandler(async (req, res) => {
        const result = await archiveExpiredMemories(req.user.id, {
            status: req.body?.status || MEMORY_STATUS.disabled,
            limit: req.body?.limit
        });
        if (typeof logAction === 'function') {
            logAction(req, '归档过期长期记忆', `归档数量: ${result.archived}`);
        }
        const summary = await getMemoryQualitySummary(req.user.id);
        return res.json({
            success: true,
            ...result,
            summary
        });
    }));

    router.get('/memories/:id/source', authMiddleware, asyncHandler(async (req, res) => {
        const id = normalizeMemoryId(req.params.id);
        if (!id) return res.status(400).json({ error: '记忆 ID 参数非法' });
        const source = await getMemorySource(req.user.id, id);
        if (!source) return res.status(404).json({ error: '未找到指定的长期记忆记录' });
        return res.json({ success: true, ...source });
    }));

    router.get('/memories/:id/usage', authMiddleware, asyncHandler(async (req, res) => {
        const id = normalizeMemoryId(req.params.id);
        if (!id) return res.status(400).json({ error: '记忆 ID 参数非法', code: 'MEMORY_ID_INVALID' });
        const usage = await getMemoryUsage(req.user.id, id, { limit: req.query.limit });
        if (!usage) return res.status(404).json({ error: '未找到指定的长期记忆记录', code: 'MEMORY_NOT_FOUND' });
        res.json({ success: true, usage: { memoryId: id, ...usage } });
    }));

    router.put('/memories/:id', authMiddleware, asyncHandler(async (req, res) => {
        const id = normalizeMemoryId(req.params.id);
        if (!id) return res.status(400).json({ error: '记忆 ID 参数非法' });
        try {
            const memory = await updateMemory(req.user.id, id, req.body || {}, { user: req.user });
            if (!memory) return res.status(404).json({ error: '未找到指定的长期记忆记录' });
            if (typeof logAction === 'function') {
                logAction(req, '更新长期记忆', `记忆ID: ${id}`);
            }
            const summary = await getMemorySummary(req.user.id);
            return res.json({ success: true, memory, summary });
        } catch (err) {
            return sendServiceError(res, err);
        }
    }));

    router.put('/memories/:id/status', authMiddleware, asyncHandler(async (req, res) => {
        const id = normalizeMemoryId(req.params.id);
        if (!id) return res.status(400).json({ error: '记忆 ID 参数非法' });
        const status = String(req.body?.status || MEMORY_STATUS.active);
        if (!Object.values(MEMORY_STATUS).includes(status)) {
            return res.status(400).json({ error: '记忆状态参数非法' });
        }
        const changed = await updateMemoryStatus(req.user.id, id, status);
        if (!changed) return res.status(404).json({ error: '未找到指定的长期记忆记录' });
        if (typeof logAction === 'function') {
            logAction(req, '更新长期记忆状态', `记忆ID: ${id}，状态: ${status}`);
        }
        const summary = await getMemorySummary(req.user.id);
        return res.json({ success: true, summary });
    }));

    router.post('/memories/merge', authMiddleware, asyncHandler(async (req, res) => {
        try {
            const result = await mergeMemories(req.user.id, req.body?.targetId, req.body?.sourceId, { user: req.user });
            if (!result) return res.status(404).json({ error: '未找到指定的长期记忆记录' });
            if (typeof logAction === 'function') {
                logAction(req, '合并长期记忆', `目标记忆ID: ${req.body?.targetId}，源记忆ID: ${req.body?.sourceId}`);
            }
            const summary = await getMemorySummary(req.user.id);
            return res.json({ success: true, ...result, summary });
        } catch (err) {
            return sendServiceError(res, err);
        }
    }));

    router.delete('/memories/:id', authMiddleware, asyncHandler(async (req, res) => {
        const id = normalizeMemoryId(req.params.id);
        if (!id) return res.status(400).json({ error: '记忆 ID 参数非法' });
        const changed = await softDeleteMemory(req.user.id, id);
        if (!changed) return res.status(404).json({ error: '未找到指定的长期记忆记录' });
        if (typeof logAction === 'function') {
            logAction(req, '删除长期记忆', `记忆ID: ${id}`);
        }
        const summary = await getMemorySummary(req.user.id);
        return res.json({ success: true, summary });
    }));

    return router;
}

module.exports = {
    createMemoriesRouter
};
