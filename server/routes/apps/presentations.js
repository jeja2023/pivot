'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const fs = require('fs/promises');
const { asyncHandler, normalizeLimit } = require('../../http');
const { createSafeUpload, uploadSecurityMiddleware } = require('../../upload');
const { assetSizeLimits } = require('../../services/presentations/presentation-asset-service');
const { extractPresentationMaterial } = require('../../services/presentations/presentation-evidence');
const { callModelTextWithBudget } = require('../../services/model-text-call');
const { reportPresentationModelFailure } = require('../../services/presentations/presentation-model-error');
const { queryOne, execute } = require('../../db/client');
const { assertTenantContext } = require('../../services/agent-tenant-context');
const { getModelDailyUsageAsync } = require('../../services/models');
const {
    addPresentationCollaborator,
    createPresentation,
    createPresentationFromArtifact,
    createPresentationRemoteSession,
    setPresentationRemoteSlide,
    closePresentationRemoteSession,
    setPresentationFavorite,
    createPresentationComment,
    createPresentationExport,
    createPresentationTemplate,
    submitPresentationTemplateForReview,
    reviewPresentationTemplate,
    deletePresentation,
    purgePresentation,
    restoreArchivedPresentation,
    deletePresentationComment,
    duplicatePresentation,
    exportPresentationTemplate,
    getPresentation,
    getPresentationRow,
    getPresentationTemplateStatistics,
    getPresentationTemplateSource,
    reparsePresentationTemplateSource,
    getPresentationAsset,
    listPresentationAssets,
    publishPresentationAsset,
    assertPresentationEditor,
    getPresentationAssetByRef,
    resolvePresentationAssets,
    getPresentationVersion,
    listPresentationCollaborators,
    listCollaboratorCandidates,
    listPresentationComments,
    listPresentationExports,
    listPresentationTemplates,
    listPresentationVersions,
    listPresentations,
    createPresentationTemplateImportJob,
    getPresentationTemplateImportJob,
    runPresentationTemplateImportJob,
    cancelPresentationTemplateImportJob,
    previewPresentationTemplateFile,
    removePresentationCollaborator,
    resolveTemplateForUser,
    resolveTemplateVersionForUser,
    resolvePresentationComment,
    reviewPresentationSlide,
    rollbackPresentation,
    savePresentationContent,
    updatePresentationMetadata,
    updatePresentationTemplate,
    uploadPresentationAsset
} = require('../../services/presentations/presentation-service');
const {
    recordPresence,
    listActivePresence,
    leavePresence
} = require('../../services/presentations/presentation-presence');
const { listSharedPresence, recordSharedPresence, leaveSharedPresence } = require('../../services/presentations/presentation-shared-presence');
const { getDeploymentProfile } = require('../../services/deployment-profile');
const { runPresentationValidation } = require('../../services/presentations/presentation-validation');
const { buildSlidesMessages, buildContinueMessages, buildRewriteMessages, buildValidationMessages, filterOutlineSourceRefs, compilePresentationProposal, compileRewriteProposal, parseValidationProposal } = require('../../services/presentations/presentation-ai');
const { resolveAppsModel, buildModelSecretErrorPayload } = require('./helpers');
const { buildChart } = require('../../services/data-analysis');
const { getPresentationMetricsSnapshot, recordPresentationOutcome } = require('../../services/presentations/presentation-metrics');
const { isAdmin } = require('../../permissions');
const { MAX_MATERIAL_TEXT_CHARS, normalizeMaterials: normalizePresentationMaterials } = require('../../services/presentations/presentation-evidence');
const { buildPresentationDataNarrative } = require('../../services/presentations/presentation-data-narrative');
const { buildPresentationDeliveryGuide } = require('../../services/presentations/presentation-delivery-guide');
const { runRenderedPresentationQuality } = require('../../services/presentations/presentation-render-quality');
const { validateGenerationMaterials, prepareGenerationMaterials, materialNotice, confirmedRoster, generateRosterPages, largestPageBatch, requireCompleteModelReply } = require('../../services/presentations/presentation-generation-coverage');
const generationDrafts = require('../../services/presentations/presentation-generation-drafts');
const { generateOutline, outlineOutputTokens, isPresentationAiJsonError, buildAiJsonRepairMessages } = require('../../services/presentations/presentation-outline-generation');

const MAX_MATERIAL_TEXT = MAX_MATERIAL_TEXT_CHARS;
const SOURCE_FORMAT_PIVOT = 'pivot';

function contentDisposition(filename, mode = 'inline') {
    const safe = String(filename || 'presentation').replace(/[\\/\r\n"]/g, '_').slice(0, 180);
    const fallback = safe.replace(/[^\x20-\x7E]/g, '_');
    return `${mode}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}

async function removeUpload(file) {
    if (file?.path) await fs.rm(file.path, { force: true }).catch(() => {});
}

function normalizeMaterials(body) {
    return normalizePresentationMaterials(body?.materials);
}

async function withResolvedAiTemplate(user, body = {}) {
    const requestedId = body.templateId || body.template_id || body.presentation?.template?.id || 'executive-clean';
    const requestedVersion = body.templateVersion || body.template_version || body.presentation?.template?.version;
    const template = requestedVersion
        ? await resolveTemplateVersionForUser(user, requestedId, requestedVersion)
        : await resolveTemplateForUser(user, requestedId);
    if (!template) {
        const error = new Error('所选模板不存在、已无权访问或版本不可用，请重新选择模板。');
        error.status = 404; error.code = 'PRESENTATION_TEMPLATE_NOT_FOUND'; throw error;
    }
    return { ...body, templateId: template.id, templateVersion: template.version, template };
}

async function resolvePresentationAiModel(req) {
    const modelCfg = await resolveAppsModel(String(req.body?.model || '').trim(), req.user);
    if (!modelCfg) {
        const error = new Error('未找到可用模型，请在当前应用中选择模型或设置默认模型后再使用 AI 功能。');
        error.status = 404;
        error.code = 'MODEL_NOT_FOUND';
        throw error;
    }
    if (modelCfg.secret_error) {
        const error = new Error(buildModelSecretErrorPayload(modelCfg).error.message);
        error.status = 400;
        error.code = 'MODEL_SECRET_INVALID';
        throw error;
    }
    if (Number(modelCfg.daily_token_limit) > 0) {
        const used = await getModelDailyUsageAsync(req.user.id, modelCfg.id);
        if (used >= Number(modelCfg.daily_token_limit)) {
            const error = new Error('今日模型调用额度已用尽。');
            error.status = 429;
            error.code = 'INSUFFICIENT_QUOTA';
            throw error;
        }
    }
    return modelCfg;
}

async function callPresentationAi({ req, logAction, messages, taskId, source, auditAction, maxTokens, signal, modelCfg, jsonObject }) {
    modelCfg ||= await resolvePresentationAiModel(req);
    logAction(req, auditAction, `模型: ${modelCfg.name}`);
    try {
        const result = await callModelTextWithBudget({ modelCfg, user: req.user, messages, taskId, source, maxTokens, maxOutputTokensCap: maxTokens,
            temperature: 0.25, signal, jsonObject });
        return { ...result, model: modelCfg.model_name };
    } catch (error) {
        if (signal?.aborted) throw error;
        throw reportPresentationModelFailure(error, { req, modelId: modelCfg.id, source });
    }
}

async function outlineBody(user, input) {
    validateGenerationMaterials(input?.materials);
    const body = await withResolvedAiTemplate(user, { ...(input || {}), materials: normalizeMaterials(input) });
    const existingTitles = body.existingTitles;
    if (!String(body.topic || '').trim()) {
        throw Object.assign(new Error('请输入演示主题。'), { status: 400, code: 'PRESENTATION_TOPIC_REQUIRED' });
    }
    if (existingTitles !== undefined && (!Array.isArray(existingTitles) || existingTitles.length > 29
        || existingTitles.some(title => typeof title !== 'string' || title.length > 180))) {
        throw Object.assign(new Error('已生成的页面标题列表无效，请修订大纲后重试。'), { status: 400, code: 'PRESENTATION_OUTLINE_INVALID' });
    }
    return body;
}

function requestAbortSignal(req, res) {
    const controller = new AbortController();
    const onAbort = () => { if (!controller.signal.aborted) controller.abort(new Error('PPT AI 请求已取消。')); };
    if (req.aborted || res?.destroyed) onAbort();
    if (typeof req.once === 'function') req.once('aborted', onAbort);
    if (typeof res?.once === 'function') res.once('close', () => { if (!res.writableEnded) onAbort(); });
    return { signal: controller.signal, cleanup: () => req.removeListener?.('aborted', onAbort) };
}

function aiRequestDigest(body) {
    const clone = { ...(body || {}) }; delete clone.idempotencyKey;
    return crypto.createHash('sha256').update(JSON.stringify(clone)).digest('hex');
}

function aiIdempotencyError(message, code) {
    const error = new Error(message);
    error.status = 409;
    error.code = code;
    return error;
}

function cachedAiResponse(row) {
    try { return row.response_json ? JSON.parse(row.response_json) : null; } catch (_) { return null; }
}

async function inspectAiIdempotencyRow(row, context, allowReclaim = true) {
    if (!row) throw aiIdempotencyError('AI 请求状态未找到，请使用新的 Idempotency-Key 重试。', 'PRESENTATION_AI_REQUEST_MISSING');
    if (String(row.request_digest) !== context.digest) {
        throw aiIdempotencyError('同一 Idempotency-Key 不能用于不同的请求内容。', 'PRESENTATION_AI_IDEMPOTENCY_CONFLICT');
    }
    if (row.status === 'completed') {
        const cached = cachedAiResponse(row);
        if (cached) return { ...context, cached };
        throw aiIdempotencyError('已完成的 AI 请求结果损坏，请使用新的 Idempotency-Key 重试。', 'PRESENTATION_AI_RESULT_INVALID');
    }
    if (!allowReclaim) {
        throw aiIdempotencyError('相同 AI 请求正在处理中，请稍后重试。', 'PRESENTATION_AI_REQUEST_IN_PROGRESS');
    }
    const reclaimed = await queryOne(`
        UPDATE presentation_ai_requests
        SET status = 'processing', response_json = '', error_code = '', updated_at = clock_timestamp()
        WHERE tenant_id = ? AND user_id = ? AND idempotency_key = ? AND request_digest = ? AND (status = 'failed' OR (status = 'processing' AND updated_at < NOW() - INTERVAL '10 minutes'))
        RETURNING updated_at::text AS attempt
    `, [context.tenantId, context.userId, context.key, context.digest]);
    if (reclaimed) return { ...context, cached: null, attempt: reclaimed.attempt };
    const latest = await queryOne('SELECT * FROM presentation_ai_requests WHERE tenant_id = ? AND user_id = ? AND idempotency_key = ?', [context.tenantId, context.userId, context.key]);
    return inspectAiIdempotencyRow(latest, context, false);
}

async function beginAiIdempotency(req, body) {
    const key = String(req.get?.('Idempotency-Key') || body?.idempotencyKey || '').trim().slice(0, 180);
    if (!key) return null;
    const tenant = await assertTenantContext(req.user);
    const context = { key, tenantId: tenant.tenantId, userId: req.user.id, digest: aiRequestDigest(body), cached: null };
    const existing = await queryOne('SELECT * FROM presentation_ai_requests WHERE tenant_id = ? AND user_id = ? AND idempotency_key = ?', [context.tenantId, context.userId, context.key]);
    if (existing) return inspectAiIdempotencyRow(existing, context);
    const inserted = await queryOne(`
        INSERT INTO presentation_ai_requests
            (tenant_id, user_id, idempotency_key, request_digest, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'processing', NOW(), clock_timestamp())
        ON CONFLICT (tenant_id, user_id, idempotency_key) DO NOTHING
        RETURNING updated_at::text AS attempt
    `, [context.tenantId, context.userId, context.key, context.digest]);
    if (inserted) return { ...context, attempt: inserted.attempt };
    const contested = await queryOne('SELECT * FROM presentation_ai_requests WHERE tenant_id = ? AND user_id = ? AND idempotency_key = ?', [context.tenantId, context.userId, context.key]);
    return inspectAiIdempotencyRow(contested, context);
}

async function finishAiIdempotency(ctx, payload, errorCode = '') {
    if (!ctx?.key) return;
    await execute(`UPDATE presentation_ai_requests SET status=?,response_json=?,error_code=?,updated_at=NOW()
        WHERE tenant_id=? AND user_id=? AND idempotency_key=? AND status='processing' AND updated_at::text=?`,
    [errorCode ? 'failed' : 'completed', errorCode ? '' : JSON.stringify(payload || {}), errorCode, ctx.tenantId, ctx.userId, ctx.key, ctx.attempt]);
}

function createPresentationsRouter({ authMiddleware, logAction, uploadLimiter, upload } = {}) {
    const router = express.Router();
    const exportLimiter = rateLimit({ store: require('../../services/rate-limit-store').createRateLimitStore('presentation:export'),
        windowMs: 60_000, limit: 24, keyGenerator: req => String(req.user.id), standardHeaders: true, legacyHeaders: false,
        message: { error: '演示文稿导出过于频繁，请稍后再试。', code: 'PRESENTATION_EXPORT_RATE_LIMIT' } });
    const presentationUpload = createSafeUpload({ extensions: new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ttf', '.otf', '.woff', '.woff2', '.mp3', '.wav', '.ogg', '.aac', '.m4a', '.mp4', '.webm', '.mov', '.pdf', '.pptx', '.pptm', '.ppsm', '.bas', '.vba', '.docx', '.xlsx', '.txt', '.md', '.json']), fileSize: 100 * 1024 * 1024, maxFields: 12, errorMessage: 'PPT 素材仅支持图片、字体、音视频、PDF、DOCX、XLSX、TXT、Markdown 或模板 JSON' });
    const presentationFile = field => [presentationUpload.single(field), uploadSecurityMiddleware];
    const writeLog = typeof logAction === 'function' ? logAction : () => {};
    require('./presentation-design').registerPresentationDesignRoutes(router, { authMiddleware, asyncHandler, writeLog });
    require('./presentation-master').registerPresentationMasterRoutes(router, { authMiddleware, asyncHandler, writeLog, runAiRequest, requestAbortSignal });
    require('./presentation-storyline').registerPresentationStorylineRoutes(router, { authMiddleware, asyncHandler, writeLog });
    require('./presentation-native').registerPresentationNativeRoutes(router, { authMiddleware, asyncHandler, writeLog });
    require('./presentation-layout').registerPresentationLayoutRoutes(router, { authMiddleware, asyncHandler, writeLog, runAiRequest });
    require('./presentation-delivery').registerDeliveryRoutes(router, { authMiddleware, asyncHandler, writeLog, exportLimiter });

    router.get('/apps/presentations/metrics', authMiddleware, asyncHandler(async (req, res) => {
        if (!isAdmin(req.user)) return res.status(403).json({ error: '只有管理员可以查看 PPT 运营指标。', code: 'PRESENTATION_METRICS_ADMIN_REQUIRED' });
        res.json({ metrics: getPresentationMetricsSnapshot(), production: await require('../../services/presentations/presentation-production-trials').summary(req.user) });
    }));
    require('./presentation-remote').registerPresentationRemoteRoutes(router, { asyncHandler, contentDisposition });
    router.get('/apps/presentations/templates', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ assetSizeLimits, templates: await listPresentationTemplates(req.user, { includeDrafts: req.query.includeDrafts === 'true' }) });
    }));
    router.post('/apps/presentations/templates', authMiddleware, asyncHandler(async (req, res) => {
        const template = await createPresentationTemplate(req.user, req.body || {});
        writeLog(req, '创建PPT模板', `模板: ${template.id}`);
        res.status(201).json({ success: true, template });
    }));
    router.put('/apps/presentations/templates/:id', authMiddleware, asyncHandler(async (req, res) => {
        const template = await updatePresentationTemplate(req.user, req.params.id, req.body || {});
        writeLog(req, '更新PPT模板', `模板: ${template.id}，版本: ${template.version}`);
        res.json({ success: true, template });
    }));
    router.post('/apps/presentations/templates/:id/submit-review', authMiddleware, asyncHandler(async (req, res) => {
        const template = await submitPresentationTemplateForReview(req.user, req.params.id);
        writeLog(req, '提交PPT模板审核', '模板: ' + template.id);
        res.json({ success: true, template });
    }));
    router.post('/apps/presentations/templates/:id/review', authMiddleware, asyncHandler(async (req, res) => {
        const template = await reviewPresentationTemplate(req.user, req.params.id, req.body || {});
        writeLog(req, '审核PPT模板', '模板: ' + template.id + '，状态: ' + template.status);
        res.json({ success: true, template });
    }));
    router.get('/apps/presentations/templates/statistics', authMiddleware, asyncHandler(async (req, res) => {
        const statistics = await getPresentationTemplateStatistics(req.user);
        res.json({ statistics });
    }));
    router.post('/apps/presentations/templates/import', authMiddleware, uploadLimiter, presentationFile('file'), asyncHandler(async (req, res) => {
        try {
            if (!req.file?.path) return res.status(400).json({ error: '请选择模板包文件。' });
            if (Number(req.file.size || 0) > 20 * 1024 * 1024) {
                return res.status(413).json({ error: '模板包超过 20 MiB 大小上限。', code: 'PRESENTATION_TEMPLATE_PACKAGE_TOO_LARGE' });
            }
            const task = await createPresentationTemplateImportJob(req.user, await fs.readFile(req.file.path), { filename: req.file.originalname, mimeType: req.file.mimetype, scope: req.body?.scope, departmentName: req.body?.departmentName || req.body?.department_name, importMode: req.body?.importMode || req.body?.import_mode, publish: req.body?.publish !== 'false' });
            setImmediate(() => { runPresentationTemplateImportJob(req.user, task.id).catch(() => {}); });
            writeLog(req, '提交PPT模板导入任务', `任务: ${task.id}，文件: ${task.filename}`);
            return res.status(202).json({ success: true, task });
        } finally {
            await removeUpload(req.file);
        }
    }));
    router.get('/apps/presentations/templates/import/:taskId', authMiddleware, asyncHandler(async (req, res) => {
        const task = await getPresentationTemplateImportJob(req.user, req.params.taskId);
        if (!task) return res.status(404).json({ error: '模板导入任务不存在或无权访问。', code: 'PRESENTATION_TEMPLATE_IMPORT_NOT_FOUND' });
        if (task.status === 'queued') setImmediate(() => { runPresentationTemplateImportJob(req.user, task.id).catch(() => {}); });
        return res.json({ task });
    }));
    router.delete('/apps/presentations/templates/import/:taskId', authMiddleware, asyncHandler(async (req, res) => {
        const task = await cancelPresentationTemplateImportJob(req.user, req.params.taskId);
        writeLog(req, '取消PPT模板导入任务', '任务: ' + task.id);
        return res.json({ success: true, task });
    }));
    router.post('/apps/presentations/templates/import/preview', authMiddleware, uploadLimiter, presentationFile('file'), asyncHandler(async (req, res) => {
        try {
            if (!req.file?.path) return res.status(400).json({ error: '请选择模板包文件。', code: 'PRESENTATION_TEMPLATE_FILE_REQUIRED' });
            if (Number(req.file.size || 0) > 20 * 1024 * 1024) {
                return res.status(413).json({ error: '模板包超过 20 MiB 大小上限。', code: 'PRESENTATION_TEMPLATE_PACKAGE_TOO_LARGE' });
            }
            const preview = await previewPresentationTemplateFile(req.user, await fs.readFile(req.file.path), { filename: req.file.originalname, mimeType: req.file.mimetype, importMode: req.body?.importMode || req.body?.import_mode });
            writeLog(req, '预检PPT模板', `文件: ${String(req.file.originalname || '').slice(0, 120)}`);
            return res.json({ success: true, preview });
        } finally {
            await removeUpload(req.file);
        }
    }));
    router.get('/apps/presentations/templates/:id/package', authMiddleware, asyncHandler(async (req, res) => {
        const packageData = await exportPresentationTemplate(req.user, req.params.id);
        const filename = `${String(packageData.template.name || 'PPT模板').replace(/[\\/\r\n]/g, '_').slice(0, 100)}.pivot-ppt-template.json`;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', contentDisposition(filename));
        res.setHeader('Cache-Control', 'no-store');
        return res.send(JSON.stringify(packageData, null, 2));
    }));
    router.get('/apps/presentations/templates/:id/import-report', authMiddleware, asyncHandler(async (req, res) => {
        const template = req.query.version
            ? await resolveTemplateVersionForUser(req.user, req.params.id, req.query.version)
            : await resolveTemplateForUser(req.user, req.params.id);
        if (!template) return res.status(404).json({ error: '模板不存在或无权访问。', code: 'PRESENTATION_TEMPLATE_NOT_FOUND' });
        return res.json({ templateId: template.id, version: template.version, sourceFormat: template.sourceFormat || template.definition?.importMetadata?.sourceFormat || SOURCE_FORMAT_PIVOT, report: template.importReport || template.definition?.importMetadata?.report || [] });
    }));
    router.get('/apps/presentations/templates/:id/source', authMiddleware, asyncHandler(async (req, res) => {
        const source = await getPresentationTemplateSource(req.user, req.params.id, req.query.version);
        const extension = source.sourceFormat === 'pptx' ? '.pptx' : '.pivot-ppt-template.json';
        const filename = `${source.name.replace(/[\\/\r\n]/g, '_').slice(0, 100)}-v${source.version}${extension}`;
        res.setHeader('Content-Type', source.mimeType);
        res.setHeader('Content-Disposition', contentDisposition(filename));
        res.setHeader('Cache-Control', 'private, no-store');
        return res.send(source.buffer);
    }));
    router.post('/apps/presentations/templates/:id/reparse', authMiddleware, asyncHandler(async (req, res) => {
        const template = await reparsePresentationTemplateSource(req.user, req.params.id, { importMode: req.body?.importMode || req.body?.import_mode });
        writeLog(req, '重新解析PPT模板源文件', `模板: ${template.id}，版本: ${template.version}`);
        res.json({ success: true, template });
    }));

    router.get('/apps/presentations', authMiddleware, asyncHandler(async (req, res) => {
        const result = await listPresentations(req.user, {
            page: req.query.page,
            includeMasterDrafts: req.query.includeMasterDrafts === 'true',
            limit: normalizeLimit(req.query.limit, 50, 100), search: req.query.search, templateId: req.query.templateId, status: req.query.status, tag: req.query.tag, favorite: req.query.favorite,
            createdBy: req.query.createdBy || req.query.created_by, updatedFrom: req.query.updatedFrom || req.query.updated_from, updatedTo: req.query.updatedTo || req.query.updated_to
        });
        res.json(Array.isArray(result) ? { presentations: result } : result);
    }));
    router.post('/apps/presentations/from-artifact/:artifactId', authMiddleware, asyncHandler(async (req, res) => {
        const startedAt = Date.now(); const presentation = await createPresentationFromArtifact(req.user, req.params.artifactId, req.body || {});
        recordPresentationOutcome('from_artifact', { durationMs: Date.now() - startedAt });
        writeLog(req, '从智能体产物创建PPT', '产物: ' + req.params.artifactId + '，文稿: ' + presentation.id);
        res.status(201).json({ success: true, presentation });
    }));
    router.post('/apps/presentations', authMiddleware, asyncHandler(async (req, res) => {
        const startedAt = Date.now();
        try {
            const presentation = await createPresentation(req.user, req.body || {});
            recordPresentationOutcome('create', { outcome: 'success', durationMs: Date.now() - startedAt });
            writeLog(req, '创建PPT演示文稿', `文稿: ${presentation.id}`);
            res.status(201).json({ success: true, presentation });
        } catch (error) { recordPresentationOutcome('create', { outcome: 'failed', durationMs: Date.now() - startedAt }); throw error; }
    }));

    router.post('/apps/presentations/materials/extract', authMiddleware, uploadLimiter, upload.single('file'), asyncHandler(async (req, res) => {
        try {
            if (!req.file?.path) return res.status(400).json({ error: '请选择需要转换的材料文件。' });
            const { text, truncated } = await extractPresentationMaterial(req.file, { maxChars: MAX_MATERIAL_TEXT });
            if (!text.trim()) return res.status(422).json({ error: '未能从材料中提取可用文本，请检查文件内容或先进行 OCR。', code: 'PRESENTATION_MATERIAL_EMPTY' });
            writeLog(req, '提取PPT材料', `文件: ${String(req.file.originalname || '').slice(0, 120)}`);
            return res.json({ material: { id: `source_${Date.now()}`, title: String(req.file.originalname || '材料').slice(0, 240), type: '文件材料', locator: `文件 ${String(req.file.originalname || '材料').slice(0, 240)}`, text, truncated } });
        } finally {
            await removeUpload(req.file);
        }
    }));

    router.get('/apps/presentations/assets', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ assets: await listPresentationAssets(req.user, { type: req.query.type, search: req.query.search, limit: normalizeLimit(req.query.limit, 80, 200) }) });
    }));
    router.post('/apps/presentations/assets', authMiddleware, uploadLimiter, presentationFile('file'), asyncHandler(async (req, res) => {
        try {
            if (!req.file?.path) return res.status(400).json({ error: '请选择图片素材。' });
            if (Number(req.file.size || 0) > 25 * 1024 * 1024) {
                return res.status(413).json({ error: '素材文件超过 25 MiB 大小上限。', code: 'PRESENTATION_ASSET_TOO_LARGE' });
            }
            const buffer = await fs.readFile(req.file.path);
            const asset = await uploadPresentationAsset(req.user, { ...req.file, buffer }, { assetType: req.body?.assetType || req.body?.asset_type, scope: req.body?.scope, departmentName: req.body?.departmentName || req.body?.department_name });
            writeLog(req, '上传PPT素材', `素材: ${asset.id}，文件: ${asset.filename}`);
            return res.status(201).json({ success: true, asset });
        } finally {
            await removeUpload(req.file);
        }
    }));
    router.post('/apps/presentations/assets/publish', authMiddleware, asyncHandler(async (req, res) => {
        const asset = await publishPresentationAsset(req.user, req.body?.ref, { scope: req.body?.scope, departmentName: req.body?.departmentName || req.body?.department_name });
        writeLog(req, '发布PPT品牌素材', '素材: ' + asset.id + '，范围: ' + asset.scope);
        res.json({ success: true, asset });
    }));
    router.get('/apps/presentations/assets/:assetId/content', authMiddleware, asyncHandler(async (req, res) => {
        const result = await getPresentationAsset(req.user, req.params.assetId);
        if (!result) return res.status(404).json({ error: '素材不存在或无权访问。' });
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Type', result.asset.mimeType);
        res.setHeader('Content-Disposition', contentDisposition(result.asset.filename, result.asset.assetType === 'attachment' ? 'attachment' : 'inline'));
        res.setHeader('Cache-Control', 'private, no-store');
        return res.send(result.buffer);
    }));
    router.get('/apps/presentations/assets/content/by-ref', authMiddleware, asyncHandler(async (req, res) => {
        const result = await getPresentationAssetByRef(req.user, req.query.ref, { presentationId: req.query.presentationId || req.query.presentation_id });
        if (!result) return res.status(404).json({ error: '素材不存在或无权访问。' });
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Type', result.asset.mimeType);
        res.setHeader('Content-Disposition', contentDisposition(result.asset.filename, result.asset.assetType === 'attachment' ? 'attachment' : 'inline'));
        res.setHeader('Cache-Control', 'private, no-store');
        return res.send(result.buffer);
    }));

    async function runAiRequest(req, res, body, messages, options = {}) {
        const startedAt = Date.now();
        const idem = await beginAiIdempotency(req, options.generate ? { ...body, generationContractVersion: 2 } : body);
        if (idem?.cached) return res.json(idem.cached);
        const abort = requestAbortSignal(req, res);
        try {
            let modelCfg, result, payload, jsonObject = true;
            const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
            const invoke = async (input, callOptions = {}) => {
                abort.signal.throwIfAborted();
                modelCfg ||= await resolvePresentationAiModel(req);
                result = await callPresentationAi({ req, logAction: writeLog, messages: input, source: (options.source || 'presentation_ai') + (callOptions.sourceSuffix || ''),
                    auditAction: (options.auditAction || 'PPT AI操作') + (callOptions.auditSuffix || ''), maxTokens: callOptions.maxTokens || options.maxTokens || 4000,
                    signal: abort.signal, modelCfg, jsonObject });
                if (result.jsonObjectAccepted === false) jsonObject = false;
                for (const key of Object.keys(usage)) usage[key] += Number(result.usage?.[key] || 0);
                return result;
            };
            if (options.generate) {
                modelCfg = await resolvePresentationAiModel(req);
                payload = await options.generate(modelCfg, invoke, abort.signal);
            } else {
                await invoke(messages);
                try {
                    payload = await options.parse(requireCompleteModelReply(result), abort.signal);
                } catch (error) {
                    if (!options.retryMalformedJson || !isPresentationAiJsonError(error) || abort.signal.aborted) throw error;
                    try {
                        await invoke(buildAiJsonRepairMessages(result.content), { sourceSuffix: '_json_repair', auditSuffix: ' JSON 修复' });
                        payload = await options.parse(requireCompleteModelReply(result), abort.signal);
                    } catch (repairError) {
                        if (!isPresentationAiJsonError(repairError)) throw repairError;
                        const failure = new Error('AI 返回的页面数据格式不完整，系统已自动重试一次仍无法修复，请重新生成。');
                        failure.status = 422;
                        failure.code = 'PRESENTATION_AI_JSON_REPAIR_FAILED';
                        throw failure;
                    }
                }
            }
            const response = { ...payload, model: result?.model, usage, contextBudget: result?.contextBudget, requestId: req.id || req.get?.('x-request-id') || '' };
            await finishAiIdempotency(idem, response);
            recordPresentationOutcome(options.source || 'ai', { outcome: 'success', durationMs: Date.now() - startedAt, source: options.source || 'ai' });
            return res.json(response);
        } catch (error) {
            await finishAiIdempotency(idem, null, error.code || 'PRESENTATION_AI_FAILED');
            recordPresentationOutcome(options.source || 'ai', { outcome: abort.signal.aborted ? 'cancelled' : 'failed', durationMs: Date.now() - startedAt, source: options.source || 'ai' });
            if (abort.signal.aborted) return res.status(499).json({ error: 'AI 请求已取消。', code: 'PRESENTATION_AI_CANCELLED' });
            throw error;
        } finally { abort.cleanup(); }
    }

    router.post('/apps/presentations/native/documents/:id/ai/page-revision', authMiddleware, (_req, res) => {
        return res.status(410).json({
            error: '旧版原生原稿 AI 修订入口已停用，请使用新版纯 Node 演示文稿工作台编辑或重新生成。',
            code: 'PRESENTATION_NATIVE_AI_DISABLED'
        });
    });

    router.post('/apps/presentations/ai/outline', authMiddleware, asyncHandler(async (req, res) => {
        const body = await outlineBody(req.user, req.body);
        return runAiRequest(req, res, body, null, { source: 'presentation_outline', auditAction: 'PPT AI生成大纲',
            maxTokens: outlineOutputTokens(body), generate: (model, call) => generateOutline(body, model, call) });
    }));
    const outlineJobs = require('../../services/presentations/presentation-outline-jobs').createOutlineJobs({
        resolveTemplate: withResolvedAiTemplate, resolveModel: resolvePresentationAiModel, callModel: callPresentationAi
    });
    const outlineJobsPath = '/apps/presentations/ai/outline/jobs';
    router.post(outlineJobsPath, authMiddleware, asyncHandler(async (req, res) => {
        const body = await outlineBody(req.user, req.body);
        const task = await outlineJobs.start(req.user, body, req.get('Idempotency-Key'));
        writeLog(req, '提交 PPT 大纲生成任务', '任务: ' + task.id);
        res.status(202).json({ task });
    }));
    router.get(outlineJobsPath + '/latest', authMiddleware, asyncHandler(async (req, res) =>
        res.set('Cache-Control', 'no-store').json({ task: await outlineJobs.get(req.user, '',
            ['true', 'false'].includes(req.query.guided) ? req.query.guided === 'true' : null) })));
    router.get(outlineJobsPath + '/:id', authMiddleware, asyncHandler(async (req, res) => {
        const task = await outlineJobs.get(req.user, req.params.id);
        res.set('Cache-Control', 'no-store').status(task ? 200 : 404).json(task ? { task } : { error: '大纲任务不存在或无权访问。' });
    }));
    router.delete(outlineJobsPath + '/:id', authMiddleware, asyncHandler(async (req, res) => {
        const task = await outlineJobs.cancel(req.user, req.params.id);
        res.status(task ? 200 : 404).json(task ? { task } : { error: '大纲任务不存在或无权访问。' });
    }));

    router.post('/apps/presentations/ai/slides', authMiddleware, asyncHandler(async (req, res) => {
        validateGenerationMaterials(req.body?.materials);
        const body = await withResolvedAiTemplate(req.user, { ...(req.body || {}), materials: normalizeMaterials(req.body) });
        const requestBody = { ...body, outline: filterOutlineSourceRefs(body.outline, body.materials) };
        const roster = confirmedRoster(requestBody.outline);
        if (requestBody.draftId !== undefined) {
            const generation = await generationDrafts.startPlan(req.user, requestBody.draftId, requestBody, roster);
            return runDraftGeneration(req, res, requestBody.draftId, requestBody, roster, generation);
        }
        return runAiRequest(req, res, requestBody, null, {
            source: 'presentation_slides',
            auditAction: 'PPT AI生成页面',
            maxTokens: 7200,
            generate: async (model, call, signal) => {
                const { outcome, coverage, title } = await generateConfirmedPages(requestBody, roster, model, call, signal);
                const proposal = generationDrafts.assembleGeneratedProposal(roster, outcome, title);
                return { proposal, materialCoverage: coverage, validation: runPresentationValidation(proposal.presentation) };
            }
        });
    }));

    async function generateConfirmedPages(request, roster, model, call, signal, onAccepted) {
        const title = request.title || request.outline.title;
        const build = (materials, pages, compact = false, pageFeedback) => buildSlidesMessages({ ...request, materials, compact, pageFeedback, enforcePageIds: true,
            instruction: request.allowTextFallback ? [request.instruction, '缺少可用图片的待补页可用正文版式。保留图表和表格要求。'].filter(Boolean).join('\n') : request.instruction,
            outline: { title: request.outline.title, assumptions: request.outline.assumptions, slides: pages } });
        const largest = largestPageBatch(roster, batch => build([], batch, true));
        const prepared = await prepareGenerationMaterials(request.materials, model, materials => build(materials, largest, true), 7200, call, title);
        const productionProfile = require('../../services/presentations/presentation-production-profile').fromRequest(request);
        const outcome = await generateRosterPages(roster, (pages, compact, feedback) => call(build(prepared.materials, pages, compact, feedback), {
            sourceSuffix: compact ? '_missing_pages' : ''
        }), { compilePage: (page, confirmed) => generationDrafts.compileGenerationPage(page, confirmed, request,
            { productionProfile, signal, allowTextFallback: request.allowTextFallback === true }), onAccepted, signal });
        outcome.warnings = [...materialNotice(prepared.coverage), ...outcome.warnings];
        return { outcome, coverage: prepared.coverage, title };
    }

    function runDraftGeneration(req, res, id, requestBody, roster, generation) {
        const pending = generationDrafts.selectPending(roster, generation);
        if (!pending.length) return res.json({ draftId: id, warnings: [] });
        return runAiRequest(req, res, { id, digest: generation.digest, pending: pending.map(page => page.outlinePageId), model: req.body?.model,
            ...(requestBody.allowTextFallback === true ? { allowTextFallback: true } : {}) }, null, {
            source: 'presentation_slides',
            auditAction: '生成并保存大纲页面',
            maxTokens: 7200,
            generate: async (model, call, signal) => {
                const { outcome } = await generateConfirmedPages(requestBody, pending, model, call, signal, async compiled => {
                    signal.throwIfAborted();
                    await generationDrafts.saveGeneratedBatch(req.user, id, generation, compiled);
                });
                return { draftId: id, warnings: outcome.warnings.slice(0, 30) };
            }
        });
    }

    router.post('/apps/presentations/:id/ai/fill-missing', authMiddleware, asyncHandler(async (req, res) => {
        const generation = await generationDrafts.generationRequest(req.user, req.params.id);
        const body = await withResolvedAiTemplate(req.user, generation.input);
        if (String(body.template.snapshotDigest) !== String(generation.templateDigest)) return res.status(409).json({
            error: '模板版本摘要已变化，不能继续制作。', code: 'PRESENTATION_GENERATION_TEMPLATE_CHANGED'
        });
        const allowTextFallback = req.body?.allowTextFallback === true;
        return runDraftGeneration(req, res, req.params.id, { ...body, allowTextFallback }, confirmedRoster(body.outline), generation);
    }));

    router.post('/apps/presentations/ai/continue', authMiddleware, asyncHandler(async (req, res) => {
        const body = await withResolvedAiTemplate(req.user, { ...(req.body || {}), materials: normalizeMaterials(req.body) });
        if (!body.outline && !body.presentation) return res.status(400).json({ error: '请提供当前大纲或演示文稿。', code: 'PRESENTATION_CONTEXT_REQUIRED' });
        const requestedSlides = Math.max(1, Math.min(Number.parseInt(body.additionalSlideCount || body.additional_slide_count, 10) || 1, 10));
        const aspectRatio = body.aspectRatio || body.presentation?.aspectRatio || '16:9';
        const productionProfile = require('../../services/presentations/presentation-production-profile').fromRequest({
            ...body,
            productionProfile: body.productionProfile || body.presentation?.metadata?.productionProfile
        });
        const existingCount = Math.max(1, Array.isArray(body.presentation?.slides) ? body.presentation.slides.length : 1);
        return runAiRequest(req, res, { ...body, aspectRatio, productionProfile, additionalSlideCount: requestedSlides }, buildContinueMessages({ ...body, aspectRatio, productionProfile, additionalSlideCount: requestedSlides }), { source: 'presentation_continue', auditAction: 'PPT AI继续生成', maxTokens: Math.min(6000, 1100 * requestedSlides), retryMalformedJson: true, parse: async (result, signal) => {
            const proposal = await compilePresentationProposal(result.content, {
                title: body.title || body.topic || body.presentation?.title,
                templateId: body.templateId,
                template: body.template,
                aspectRatio,
                language: body.language || body.presentation?.metadata?.language,
                sources: body.materials,
                productionProfile,
                allowSplit: false,
                outlinePosition: existingCount,
                signal
            });
            if (!Array.isArray(proposal.presentation?.slides) || proposal.presentation.slides.length !== requestedSlides) {
                const error = new Error('AI 返回的新增页数与请求不一致，请重试。'); error.status = 422; error.code = 'PRESENTATION_AI_CONTINUE_COUNT_INVALID'; throw error;
            }
            const hasDesignLayouts = (body.template?.definition?.layouts || body.template?.layouts || []).some(layout => String(layout.id).startsWith('design-'));
            if (hasDesignLayouts && proposal.presentation.metadata?.designSkillVersion !== '3.0.0') {
                const { adaptEditorialTemplateForTone } = require('../../services/presentations/presentation-editorial-templates');
                const { applyTemplateLayoutLayers } = require('../../services/presentations/presentation-template-reflow');
                const { normalizePresentation } = require('../../services/presentations/presentation-schema');
                const toned = adaptEditorialTemplateForTone(body.template, productionProfile?.colorTone);
                proposal.presentation = applyTemplateLayoutLayers(proposal.presentation, toned, {
                    reflow: true, recolor: true, templateChanged: true, slideNumberOffset: existingCount, normalizePresentation
                });
            }
            return { proposal, validation: runPresentationValidation(proposal.presentation) };
        } });
    }));

    router.post('/apps/presentations/ai/rewrite', authMiddleware, asyncHandler(async (req, res) => {
        const input = { ...(req.body || {}), materials: normalizeMaterials(req.body) };
        let sources = input.materials;
        if (!input.slide || typeof input.slide !== 'object') return res.status(400).json({ error: '请提供要改写的页面。', code: 'PRESENTATION_SLIDE_REQUIRED' });
        if (input.presentationId) {
            const row = await getPresentationRow(req.user, input.presentationId, { includeContent: false });
            assertPresentationEditor(req.user, row);
            const current = await getPresentation(req.user, input.presentationId);
            const storedSlide = current?.content?.slides?.find(slide => slide.id === input.slide.id);
            if (!storedSlide) return res.status(404).json({ error: '待改写页面不存在或无权访问。', code: 'PRESENTATION_SLIDE_NOT_FOUND' });
            input.slide = storedSlide;
            sources = current.content.sources || [];
            const refs = new Set([...storedSlide.sourceRefs, ...storedSlide.elements.flatMap(element => element.sourceRefs || [])]);
            input.materials = sources.filter(source => refs.has(source.id) && source.excerpt && !source.analysisBinding).slice(0, 20)
                .map(source => ({ id: source.id, title: source.title, type: source.type, locator: source.locator, text: source.excerpt }));
            input.templateId = current.template.id;
            input.templateVersion = current.template.version;
            input.aspectRatio = current.content.aspectRatio;
            input.language = current.content.metadata?.language;
            input.productionProfile = current.content.metadata?.productionProfile;
        }
        if (input.slide.review?.status === 'approved') return res.status(409).json({ error: '当前页面已批准。请先解除批准，再生成改写建议。', code: 'PRESENTATION_SLIDE_APPROVED' });
        const body = await withResolvedAiTemplate(req.user, input);
        return runAiRequest(req, res, body, buildRewriteMessages(body), { source: 'presentation_rewrite', auditAction: 'PPT AI页面改写', maxTokens: 3500, retryMalformedJson: true,
            parse: (result, signal) => compileRewriteProposal(result.content, { title: body.title, templateId: body.templateId, template: body.template,
                slide: body.slide, aspectRatio: body.aspectRatio, language: body.language, sources, signal,
                productionProfile: require('../../services/presentations/presentation-production-profile').fromRequest(body) }) });
    }));

    router.post('/apps/presentations/ai/validate', authMiddleware, asyncHandler(async (req, res) => {
        const body = req.body || {};
        if (!body.presentation || typeof body.presentation !== 'object') return res.status(400).json({ error: '请提供待检查的演示文稿。', code: 'PRESENTATION_REQUIRED' });
        return runAiRequest(req, res, body, buildValidationMessages(body), { source: 'presentation_validate', auditAction: 'PPT AI内容检查', maxTokens: 3000, retryMalformedJson: true, parse: async result => ({ validation: parseValidationProposal(result.content) }) });
    }));

    router.post('/apps/presentations/from-analysis', authMiddleware, asyncHandler(async (req, res) => {
        const result = await require('../../services/presentations/presentation-analysis-report').createAnalysisReport(req.user, req.body || {});
        writeLog(req, '从分析图表生成汇报PPT', `文稿: ${result.presentation.id}`);
        return res.status(result.reused ? 200 : 201).json(result);
    }));

    router.post('/apps/presentations/data-chart', authMiddleware, asyncHandler(async (req, res) => {
        const body = req.body || {};
        const datasetId = String(body.datasetId || '').trim();
        if (!datasetId) return res.status(400).json({ error: '请选择数据集。', code: 'PRESENTATION_DATASET_REQUIRED' });
        const result = await buildChart(req.user.id, datasetId, body);
        const chart = result.chart;
        const colors = Array.isArray(chart.echartsOption?.color) ? chart.echartsOption.color.slice(0, 12) : [];
        const columns = ['分类', ...(chart.series || []).map(item => String(item.name || '数值'))];
        const rows = (chart.labels || []).map((label, index) => [String(label), ...(chart.series || []).map(series => Number(series.data?.[index]) || 0)]);
        writeLog(req, '插入数据分析图表到PPT', `数据集: ${datasetId}，图表: ${chart.chartType}`);
        const presentationChart = {
            type: 'chart', chartType: chart.chartType, title: chart.title,
            data: { columns, rows },
            options: { showLegend: (chart.series || []).length > 1, showLabels: false, colors },
            binding: { datasetId, queryDigest: `${chart.xAxis?.field || ''}:${chart.yAxis?.field || ''}:${chart.yAxis?.aggregation || ''}` },
            source: chart.source
        };
        return res.json({
            chart: {
                ...presentationChart,
                narrative: buildPresentationDataNarrative(presentationChart)
            }
        });
    }));

    require('./presentation-read').registerPresentationReads(router, authMiddleware, { writeLog, requestAbortSignal });
    router.patch('/apps/presentations/:id', authMiddleware, asyncHandler(async (req, res) => {
        const presentation = await updatePresentationMetadata(req.user, req.params.id, req.body || {});
        writeLog(req, '更新PPT演示文稿信息', `文稿: ${presentation.id}`);
        res.json({ success: true, presentation });
    }));
    router.put('/apps/presentations/:id/favorite', authMiddleware, asyncHandler(async (req, res) => {
        const result = await setPresentationFavorite(req.user, req.params.id, req.body?.favorite !== false);
        writeLog(req, result.favorite ? '收藏PPT演示文稿' : '取消收藏PPT演示文稿', '文稿: ' + req.params.id);
        res.json({ success: true, ...result });
    }));
    router.put('/apps/presentations/:id/content', authMiddleware, asyncHandler(async (req, res) => {
        const startedAt = Date.now();
        try {
            const presentation = await savePresentationContent(req.user, req.params.id, req.body || {}, { requireBaseDigest: true });
            recordPresentationOutcome('save', { outcome: 'success', durationMs: Date.now() - startedAt });
            writeLog(req, '保存PPT演示文稿', `文稿: ${presentation.id}，版本: ${presentation.version}`);
            res.json({ success: true, presentation });
        } catch (error) { recordPresentationOutcome('save', { outcome: 'failed', durationMs: Date.now() - startedAt }); throw error; }
    }));
    router.put('/apps/presentations/:id/slides/:slideId/review', authMiddleware, asyncHandler(async (req, res) => {
        const presentation = await reviewPresentationSlide(req.user, req.params.id, req.params.slideId, req.body?.approved !== false, req.body || {});
        writeLog(req, req.body?.approved === false ? '解除PPT页面批准' : '批准PPT页面', `文稿: ${presentation.id}，页面: ${req.params.slideId}`);
        res.json({ success: true, presentation });
    }));
    router.post('/apps/presentations/:id/restore-archive', authMiddleware, asyncHandler(async (req, res) => {
        await restoreArchivedPresentation(req.user, req.params.id);
        writeLog(req, '恢复归档PPT演示文稿', `文稿: ${req.params.id}`);
        res.json({ success: true });
    }));
    router.delete('/apps/presentations/:id', authMiddleware, asyncHandler(async (req, res) => {
        const permanent = String(req.query?.permanent || '').toLowerCase() === 'true';
        const deleted = permanent
            ? await purgePresentation(req.user, req.params.id)
            : await deletePresentation(req.user, req.params.id);
        if (!deleted) return res.status(404).json({ error: permanent ? '未找到可删除的演示文稿或无权访问。' : '演示文稿不存在或无权访问。' });
        writeLog(req, permanent ? '彻底删除PPT演示文稿' : '归档PPT演示文稿', `文稿: ${req.params.id}`);
        return res.json({ success: true, permanent });
    }));
    router.post('/apps/presentations/:id/remote-sessions', authMiddleware, asyncHandler(async (req, res) => {
        const session = await createPresentationRemoteSession(req.user, req.params.id, req.body || {});
        writeLog(req, '创建PPT远程演示会话', '文稿: ' + req.params.id + '，会话: ' + session.id);
        res.status(201).json({ success: true, session, displayUrl: '/presentation-display.html?token=' + encodeURIComponent(session.token) });
    }));
    router.put('/apps/presentations/remote-sessions/:sessionId/slide', authMiddleware, asyncHandler(async (req, res) => {
        const session = await setPresentationRemoteSlide(req.user, req.params.sessionId, req.body?.slideIndex);
        res.json({ success: true, session });
    }));
    router.delete('/apps/presentations/remote-sessions/:sessionId', authMiddleware, asyncHandler(async (req, res) => {
        const session = await closePresentationRemoteSession(req.user, req.params.sessionId);
        writeLog(req, '关闭PPT远程演示会话', '会话: ' + req.params.sessionId);
        res.json({ success: true, session });
    }));
    router.post('/apps/presentations/:id/duplicate', authMiddleware, asyncHandler(async (req, res) => {
        const presentation = await duplicatePresentation(req.user, req.params.id, req.body || {});
        writeLog(req, '复制PPT演示文稿', `源文稿: ${req.params.id}，新文稿: ${presentation.id}`);
        res.status(201).json({ success: true, presentation });
    }));
    router.get('/apps/presentations/:id/validation', authMiddleware, asyncHandler(async (req, res) => {
        const presentation = await getPresentation(req.user, req.params.id);
        if (!presentation) return res.status(404).json({ error: '演示文稿不存在或无权访问。' });
        res.json({ validation: runPresentationValidation(presentation.content) });
    }));
    router.get('/apps/presentations/:id/render-quality', authMiddleware, asyncHandler(async (req, res) => {
        const presentation = await getPresentation(req.user, req.params.id);
        if (!presentation) return res.status(404).json({ error: '演示文稿不存在或无权访问。' });
        const assets = await resolvePresentationAssets(req.user, presentation.content, { presentationId: presentation.id });
        const validation = await runRenderedPresentationQuality(presentation.content, { assetResolver: async ref => assets.get(ref) || null });
        res.json({ validation });
    }));
    router.get('/apps/presentations/:id/delivery-guide', authMiddleware, asyncHandler(async (req, res) => {
        const presentation = await getPresentation(req.user, req.params.id);
        if (!presentation) return res.status(404).json({ error: '演示文稿不存在或无权访问。' });
        res.json({ guide: buildPresentationDeliveryGuide(presentation.content) });
    }));
    router.get('/apps/presentations/:id/versions', authMiddleware, asyncHandler(async (req, res) => {
        const versions = await listPresentationVersions(req.user, req.params.id);
        if (!versions) return res.status(404).json({ error: '演示文稿不存在或无权访问。' });
        res.json({ versions });
    }));
    router.get('/apps/presentations/:id/versions/:version', authMiddleware, asyncHandler(async (req, res) => {
        const version = await getPresentationVersion(req.user, req.params.id, req.params.version);
        if (!version) return res.status(404).json({ error: '文稿版本不存在或无权访问。' });
        res.json({ version });
    }));
    router.post('/apps/presentations/:id/rollback', authMiddleware, asyncHandler(async (req, res) => {
        const presentation = await rollbackPresentation(req.user, req.params.id, req.body?.version, req.body?.note, req.body || {});
        writeLog(req, '恢复PPT演示文稿版本', `文稿: ${presentation.id}，版本: ${presentation.version}`);
        res.json({ success: true, presentation });
    }));
    router.post('/apps/presentations/:id/export', authMiddleware, exportLimiter, asyncHandler(async (req, res) => {
        if (req.body?.format !== undefined && typeof req.body.format !== 'string') return res.status(400).json({ error: '导出格式无效。', code: 'PRESENTATION_EXPORT_FORMAT_INVALID' });
        const startedAt = Date.now(); const format = req.body?.format || '';
        try {
            const result = await createPresentationExport(req.user, req.params.id, format, { slideIndex: req.body?.slideIndex, slideId: req.body?.slideId, aspectRatio: req.body?.aspectRatio, includeNotes: req.body?.includeNotes, includePageNumbers: req.body?.includePageNumbers, showSourceRefs: req.body?.showSourceRefs, allowSensitiveExport: req.body?.allowSensitiveExport === true, baseVersion: req.body?.baseVersion, baseDigest: req.body?.baseDigest, imageQuality: req.body?.imageQuality, fontStrategy: req.body?.fontStrategy });
            recordPresentationOutcome('export', { outcome: 'success', durationMs: Date.now() - startedAt, format });
            writeLog(req, '导出PPT演示文稿', `文稿: ${req.params.id}，格式: ${format}，复用: ${result.reused ? '是' : '否'}`);
            res.status(result.reused ? 200 : 201).json({ success: true, rendition: result.rendition, reused: result.reused, validation: result.validation, checks: result.exportChecks, durationMs: result.durationMs || 0 });
        } catch (error) { recordPresentationOutcome('export', { outcome: 'failed', durationMs: Date.now() - startedAt, format }); throw error; }
    }));
    router.get('/apps/presentations/:id/exports', authMiddleware, asyncHandler(async (req, res) => {
        const exports = await listPresentationExports(req.user, req.params.id);
        if (!exports) return res.status(404).json({ error: '演示文稿不存在或无权访问。' });
        res.json({ exports });
    }));
    router.get('/apps/presentations/:id/comments', authMiddleware, asyncHandler(async (req, res) => {
        const result = await listPresentationComments(req.user, req.params.id, {
            slideId: req.query?.slideId,
            status: req.query?.status
        });
        res.json(result);
    }));
    router.post('/apps/presentations/:id/comments', authMiddleware, asyncHandler(async (req, res) => {
        const comment = await createPresentationComment(req.user, req.params.id, req.body || {});
        writeLog(req, '发表PPT评论', `文稿: ${req.params.id}，页: ${comment.slideId || '全稿'}`);
        res.status(201).json({ success: true, comment });
    }));
    router.post('/apps/presentations/:id/comments/:commentId/resolve', authMiddleware, asyncHandler(async (req, res) => {
        const comment = await resolvePresentationComment(req.user, req.params.id, req.params.commentId);
        writeLog(req, '标记PPT评论状态', `文稿: ${req.params.id}，评论: ${req.params.commentId}，状态: ${comment.status}`);
        res.json({ success: true, comment });
    }));
    router.put('/apps/presentations/:id/comments/:commentId', authMiddleware, asyncHandler(async (req, res) => {
        const comment = await resolvePresentationComment(req.user, req.params.id, req.params.commentId);
        writeLog(req, '更新PPT评论状态', `文稿: ${req.params.id}，评论: ${req.params.commentId}，状态: ${comment.status}`);
        res.json({ success: true, comment });
    }));
    router.delete('/apps/presentations/:id/comments/:commentId', authMiddleware, asyncHandler(async (req, res) => {
        const result = await deletePresentationComment(req.user, req.params.id, req.params.commentId);
        writeLog(req, '删除PPT评论', `文稿: ${req.params.id}，评论: ${req.params.commentId}`);
        res.json(result);
    }));
    router.get('/apps/presentations/:id/presence', authMiddleware, asyncHandler(async (req, res) => {
        const presentation = await getPresentationRow(req.user, req.params.id);
        if (!presentation) return res.status(404).json({ error: '演示文稿不存在或无权访问。' });
        const activeCollaborators = getDeploymentProfile().requestedMode === 'multi_node'
            ? await listSharedPresence(presentation.id, req.user.id) : listActivePresence(presentation.id);
        res.json({ activeCollaborators, presences: activeCollaborators });
    }));
    router.post('/apps/presentations/:id/presence', authMiddleware, asyncHandler(async (req, res) => {
        const presentation = await getPresentationRow(req.user, req.params.id);
        if (!presentation) return res.status(404).json({ error: '演示文稿不存在或无权访问。' });
        const input = { slideId: req.body?.slideId || req.body?.activeSlideId,
            selectedElementId: req.body?.selectedElementId, isEditing: req.body?.isEditing };
        const activeCollaborators = getDeploymentProfile().requestedMode === 'multi_node'
            ? await recordSharedPresence({ presentationId: presentation.id, userId: req.user.id, ...input })
            : recordPresence({ presentationId: presentation.id, user: req.user, ...input });
        res.json({ activeCollaborators, presences: activeCollaborators });
    }));
    router.delete('/apps/presentations/:id/presence', authMiddleware, asyncHandler(async (req, res) => {
        const presentation = await getPresentationRow(req.user, req.params.id);
        if (!presentation) return res.status(404).json({ error: '演示文稿不存在或无权访问。' });
        const activeCollaborators = getDeploymentProfile().requestedMode === 'multi_node'
            ? await leaveSharedPresence({ presentationId: presentation.id, userId: req.user.id })
            : leavePresence({ presentationId: presentation.id, user: req.user });
        res.json({ activeCollaborators, presences: activeCollaborators });
    }));
    router.get('/apps/presentations/:id/collaborators', authMiddleware, asyncHandler(async (req, res) => {
        const result = await listPresentationCollaborators(req.user, req.params.id);
        res.json(result);
    }));
    router.get('/apps/presentations/:id/collaborator-candidates', authMiddleware, asyncHandler(async (req, res) => {
        const result = await listCollaboratorCandidates(req.user, req.params.id, req.query);
        res.json(result);
    }));
    router.post('/apps/presentations/:id/collaborators', authMiddleware, asyncHandler(async (req, res) => {
        const collaborator = await addPresentationCollaborator(req.user, req.params.id, req.body || {});
        writeLog(req, '添加PPT协作者', `文稿: ${req.params.id}，协作者: ${collaborator.username}，权限: ${collaborator.role}`);
        res.status(201).json({ success: true, collaborator });
    }));
    router.delete('/apps/presentations/:id/collaborators/:userId', authMiddleware, asyncHandler(async (req, res) => {
        const result = await removePresentationCollaborator(req.user, req.params.id, req.params.userId);
        writeLog(req, '移除PPT协作者', `文稿: ${req.params.id}，用户: ${req.params.userId}`);
        res.json(result);
    }));
    return router;
}

module.exports = { createPresentationsRouter };
