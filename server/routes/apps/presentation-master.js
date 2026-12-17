'use strict';

const tasks = require('../../services/presentations/master/tasks');
const outlinePlans = require('../../services/presentations/master/outline-plans');
const runtime = require('../../services/presentations/master/runtime');
const { checkModel } = require('../../services/presentations/master/model-preflight');
const { MAX_INPUT_FILE_BYTES } = require('../../services/presentations/master/input-snapshots');

function registerPresentationMasterRoutes(router, { authMiddleware, asyncHandler, writeLog, runAiRequest, requestAbortSignal }) {
    router.get('/apps/presentations/template-catalog', authMiddleware, asyncHandler(async (req, res) => res.json(await require('../../services/presentations/presentation-template-catalog').list(req.user))));
    router.get('/apps/presentations/template-catalog/:id/preview', authMiddleware, asyncHandler(async (req, res) => {
        const preview = await require('../../services/presentations/presentation-catalog-preview').preview(req.user, req.params.id, req.query);
        res.set('Cache-Control', 'private, no-store').type(preview.mimeType).send(preview.buffer);
    }));
    router.get('/apps/presentations/master/info', authMiddleware, asyncHandler(async (_req, res) => {
        const available = await runtime.availability();
        res.json({ engine: { ...available, revision: available.revision || runtime.lock.revision, version: available.version || runtime.lock.skillVersion,
            maxInputFileBytes: MAX_INPUT_FILE_BYTES, operations: ['generate', 'create_template', 'edit_native'], profiles: ['default', 'quick', 'beautify', 'image_to_pptx'],
            editing: '保留原生PPTX和完整项目源包；复杂对象不自动转换为Pivot画布。' } });
    }));
    router.post('/apps/presentations/master/model-preflight', authMiddleware, asyncHandler(async (req, res) => {
        const available = await runtime.availability();
        runtime.requireReady(available, req.body?.operation || 'generate');
        res.set('Cache-Control', 'no-store');
        const { modelId, operation, profile, template, title, instruction, pageCount, visionRequired } = req.body || {};
        if ((title !== undefined && (typeof title !== 'string' || title.length > 120)) ||
            (instruction !== undefined && (typeof instruction !== 'string' || instruction.length > 16000))) {
            throw runtime.error('预检的文稿名称或制作要求无效。');
        }
        const productionProfile = require('../../services/presentations/presentation-production-profile').fromRequest(req.body || {});
        res.json({ compatibility: await checkModel(req.user, { modelId, operation, profile, template, title, instruction, pageCount, productionProfile },
            { visionRequired: visionRequired === true, signal: requestAbortSignal(req, res).signal }) });
    }));
    router.post('/apps/presentations/master/tasks', authMiddleware, asyncHandler(async (req, res) => {
        const task = await tasks.start(req.user, req.body || {}, { signal: requestAbortSignal(req, res).signal });
        writeLog(req, '创建完整PPT制作任务', `任务: ${task.id}`); res.status(202).json({ task });
    }));
    router.post('/apps/presentations/master/outlines/preview', authMiddleware, asyncHandler(async (req, res) => {
        res.set('Cache-Control', 'no-store').json(outlinePlans.preview(req.body || {}));
    }));
    router.post('/apps/presentations/ai/outline/available-materials', authMiddleware, asyncHandler(async (req, res) => {
        const body = req.body || {};
        const { prepareAvailableOutlineRewrite } = require('../../services/presentations/master/available-outline-rewrite');
        const rewrite = prepareAvailableOutlineRewrite(body);
        res.set('Cache-Control', 'no-store');
        if (!rewrite.needed) return res.json(rewrite.apply([]));
        return runAiRequest(req, res, body, null, {
            source: 'presentation_outline_available_materials', auditAction: 'PPT 按现有材料改写大纲', maxTokens: 3600,
            generate: (_model, call, signal) => rewrite.generate(call, signal)
        });
    }));
    router.post('/apps/presentations/master/outlines', authMiddleware, asyncHandler(async (req, res) => {
        const plan = await outlinePlans.confirm(req.user, req.body || {});
        writeLog(req, '确认PPT制作大纲', '大纲: ' + plan.id);
        res.status(201).json({ plan });
    }));
    router.get('/apps/presentations/master/outlines', authMiddleware, asyncHandler(async (req, res) => {
        res.set('Cache-Control', 'no-store').json({ plans: await outlinePlans.recent(req.user) });
    }));
    router.get('/apps/presentations/master/outlines/templates', authMiddleware, (_req, res) =>
        res.set('Cache-Control', 'no-store').json(outlinePlans.templates()));
    router.get('/apps/presentations/master/outlines/:planId', authMiddleware, asyncHandler(async (req, res) => {
        const plan = await outlinePlans.read(req.user, req.params.planId);
        res.set('Cache-Control', 'no-store').json({ plan, outline: outlinePlans.standardOutline(plan) });
    }));
    router.post('/apps/presentations/master/outlines/:planId/produce', authMiddleware, asyncHandler(async (req, res) => {
        const task = await tasks.startOutline(req.user, req.params.planId, req.body || {});
        writeLog(req, '按已确认大纲制作PPT', '任务: ' + task.id);
        res.status(202).json({ task });
    }));
    router.post('/apps/presentations/master/outlines/:planId/editable-draft', authMiddleware, asyncHandler(async (req, res) => {
        const { revision, digest } = req.body || {};
        if (revision !== 1 || !/^[a-f0-9]{64}$/u.test(digest || '')) throw runtime.error('请先确认当前大纲。', 'PPT_MASTER_OUTLINE_EVIDENCE_REQUIRED', 422);
        const plan = await outlinePlans.read(req.user, req.params.planId, revision, digest);
        const { createAvailableMaterialsDraft } = require('../../services/presentations/master/available-outline-rewrite');
        const draft = await createAvailableMaterialsDraft(req.user, plan);
        writeLog(req, '按已确认大纲生成可编辑初稿', '文稿: ' + draft.draftId);
        res.status(201).set('Cache-Control', 'no-store').json(draft);
    }));
    router.get('/apps/presentations/master/tasks/latest', authMiddleware, asyncHandler(async (req, res) => res.json({ task: await tasks.latest(req.user, String(req.query.presentationId || '')) })));
    router.get('/apps/presentations/master/tasks/recent', authMiddleware, asyncHandler(async (req, res) => {
        res.set('Cache-Control', 'private, no-store').json({ tasks: await tasks.recent(req.user) });
    }));
    router.get('/apps/presentations/master/tasks/active', authMiddleware, asyncHandler(async (req, res) => res.json({ task: await tasks.activeTask(req.user) })));
    router.get('/apps/presentations/master/tasks/:taskId/review-draft', authMiddleware, asyncHandler(async (req, res) => {
        const draft = await tasks.readReviewDraft(req.user, req.params.taskId);
        writeLog(req, '下载待核验PPT草稿', `任务: ${req.params.taskId}`);
        res.set('Cache-Control', 'private, no-store').attachment(draft.filename).send(draft.buffer);
    }));
    router.post('/apps/presentations/master/tasks/:taskId/review-pages', authMiddleware, asyncHandler(async (req, res) => {
        const preview = await tasks.inspectPages(req.user, req.params.taskId);
        res.set('Cache-Control', 'private, no-store').json(preview);
    }));
    router.get('/apps/presentations/master/tasks/:taskId/snapshots/:kind', authMiddleware, asyncHandler(async (req, res) => {
        const file = await tasks.readSnapshot(req.user, req.params.taskId, req.params.kind);
        writeLog(req, '读取PPT制作快照', `任务: ${req.params.taskId}，类型: ${req.params.kind}`);
        res.set('Cache-Control', 'private, no-store').attachment(file.filename).type(file.mimeType).send(file.buffer);
    }));
    router.get('/apps/presentations/master/tasks/:taskId/review-pages', authMiddleware, asyncHandler(async (req, res) => {
        const preview = await tasks.readSavedPages(req.user, req.params.taskId);
        res.set('Cache-Control', 'private, no-store').json(preview);
    }));
    router.post('/apps/presentations/master/tasks/:taskId/review-pages/save', authMiddleware, asyncHandler(async (req, res) => {
        const preview = await tasks.saveReviewPages(req.user, req.params.taskId, req.body?.exportRevision);
        writeLog(req, '保存已通过的PPT页面', `任务: ${req.params.taskId}`);
        res.set('Cache-Control', 'private, no-store').json(preview);
    }));
    router.get('/apps/presentations/master/tasks/:taskId/review-pages/:file', authMiddleware, asyncHandler(async (req, res) => {
        const image = await tasks.readPagePreview(req.user, req.params.taskId, req.params.file);
        res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }).type('png').send(image);
    }));
    router.get('/apps/presentations/master/tasks/:taskId', authMiddleware, asyncHandler(async (req, res) => {
        const task = await tasks.get(req.user, req.params.taskId);
        if (!task) return res.status(404).json({ error: '制作任务不存在或无权访问。' });
        res.json({ task });
    }));
    router.patch('/apps/presentations/master/tasks/:taskId/library', authMiddleware, asyncHandler(async (req, res) => {
        const details = await tasks.setLibraryDetails(req.user, req.params.taskId, req.body || {});
        writeLog(req, '更新PPT文稿库资料', `任务: ${req.params.taskId}`);
        res.json({ details });
    }));
    router.delete('/apps/presentations/master/tasks/:taskId/library', authMiddleware, asyncHandler(async (req, res) => {
        if (String(req.query?.permanent || '').toLowerCase() !== 'true') {
            return res.status(400).json({ error: '请先归档后再确认彻底删除。' });
        }
        await tasks.purgeLibraryDocument(req.user, req.params.taskId);
        writeLog(req, '彻底删除PPT文稿库记录', `任务: ${req.params.taskId}`);
        res.json({ success: true, permanent: true });
    }));
    router.post('/apps/presentations/master/tasks/:taskId/duplicate', authMiddleware, asyncHandler(async (req, res) => {
        const presentation = await tasks.duplicateLibraryDocument(req.user, req.params.taskId, req.body || {});
        writeLog(req, '复制PPT文稿', `任务: ${req.params.taskId}，来源: ${presentation.sourceVersion ? '保存版本 ' + presentation.sourceVersion : '原交付稿'}`);
        res.status(201).json({ presentation });
    }));
    router.post('/apps/presentations/master/tasks/:taskId/respond', authMiddleware, asyncHandler(async (req, res) => res.json({ task: await tasks.respond(req.user, req.params.taskId, req.body) })));
    router.post('/apps/presentations/master/tasks/:taskId/resume', authMiddleware, asyncHandler(async (req, res) => res.json({ task: await tasks.resume(req.user, req.params.taskId, req.body || {}, requestAbortSignal(req, res).signal) })));
    router.post('/apps/presentations/master/tasks/:taskId/regenerate', authMiddleware, asyncHandler(async (req, res) => {
        const task = await tasks.regenerate(req.user, req.params.taskId, { signal: requestAbortSignal(req, res).signal }, req.body || {});
        writeLog(req, '重新生成整份PPT', `任务: ${task.id}`);
        res.status(202).json({ task });
    }));
    router.post('/apps/presentations/master/tasks/:taskId/cancel', authMiddleware, asyncHandler(async (req, res) => {
        const task = await tasks.cancel(req.user, req.params.taskId);
        if (!task) return res.status(404).json({ error: '制作任务不存在或无权访问。' });
        res.json({ task });
    }));
}
module.exports = { registerPresentationMasterRoutes };
