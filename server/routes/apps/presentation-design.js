'use strict';

const actions = require('../../services/presentations/presentation-design-actions');
const qualityTasks = require('../../services/presentations/presentation-quality-tasks');
const presentationService = require('../../services/presentations/presentation-service');
const { renderPresentation } = require('../../services/presentations/presentation-renderer');
const { loadCatalog: loadIconCatalog } = require('../../services/presentations/presentation-icons');
const {
    buildContactSheet,
    validateVisualReviewPatch,
    recompileContactSheetContent,
    reviewContactSheetWithModel
} = require('../../services/presentations/presentation-contact-sheet');

function registerPresentationDesignRoutes(router, { authMiddleware, asyncHandler, writeLog }) {
    router.get('/apps/presentations/design/info', authMiddleware, asyncHandler(async (req, res) => res.json(await actions.designInfo(req.user))));
    router.get('/apps/presentations/icons', authMiddleware, (_req, res) => {
        const catalog = loadIconCatalog();
        res.set({ 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' }).json({
            viewBox: catalog.viewBox || '0 0 24 24',
            icons: catalog.icons || {}
        });
    });
    router.get('/apps/presentations/:id/contact-sheet', authMiddleware, asyncHandler(async (req, res) => {
        const doc = await presentationService.getPresentation(req.user, req.params.id);
        if (!doc) return res.status(404).json({ error: '演示文稿不存在或无权访问。' });
        const assets = await presentationService.resolvePresentationAssets(req.user, doc.content, { presentationId: doc.id });
        const maxPages = Math.min(18, (doc.content.slides || []).length);
        const pngs = [];
        for (let i = 0; i < maxPages; i++) {
            const rendered = await renderPresentation(doc.content, 'png', { slideIndex: i, assetResolver: async ref => assets.get(ref) || null });
            pngs.push(rendered.buffer);
        }
        const sheet = await buildContactSheet(pngs, { columns: Number(req.query.columns) || 3 });
        res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }).type('png').send(sheet);
    }));
    router.post('/apps/presentations/:id/contact-sheet/review', authMiddleware, asyncHandler(async (req, res) => {
        const { model = '', columns = 3 } = req.body || {};
        if (typeof model !== 'string' || model.length > 160) return res.status(400).json({ error: '请选择有效的视觉模型。' });
        const doc = await presentationService.getPresentation(req.user, req.params.id);
        if (!doc) return res.status(404).json({ error: '演示文稿不存在或无权访问。' });
        const assets = await presentationService.resolvePresentationAssets(req.user, doc.content, { presentationId: doc.id });
        const controller = new AbortController();
        const onAbort = () => controller.abort();
        req.once('aborted', onAbort);
        res.once('close', () => { if (!res.writableEnded) onAbort(); });
        try {
            const review = await reviewContactSheetWithModel(doc.content, req.user, {
                modelId: model,
                columns: Number(columns) || 3,
                signal: controller.signal,
                assetResolver: async ref => assets.get(ref) || null
            });
            writeLog(req, 'PPT拼图AI视觉审稿', `文稿: ${req.params.id}，状态: ${review.status}，建议条数: ${review.patches.length}`);
            res.json({ review });
        } finally { req.removeListener('aborted', onAbort); }
    }));
    router.post('/apps/presentations/:id/contact-sheet/patches', authMiddleware, asyncHandler(async (req, res) => {
        const doc = await presentationService.getPresentation(req.user, req.params.id);
        if (!doc) return res.status(404).json({ error: '演示文稿不存在或无权访问。' });
        const rawPatches = Array.isArray(req.body?.patches) ? req.body.patches : [];
        if (!rawPatches.length || rawPatches.length > 30) return res.status(400).json({ error: '请提供 1 至 30 条有效的结构化审稿补丁。' });
        const validated = rawPatches.map(validateVisualReviewPatch);
        const template = doc.template?.id
            ? await presentationService.resolveTemplateVersionForUser(req.user, doc.template.id, doc.template.version, { historical: true }).catch(() => null)
            : null;
        const { content, applied } = recompileContactSheetContent(doc.content, validated, template);
        const updated = await presentationService.updatePresentation(req.user, req.params.id, {
            baseVersion: doc.version,
            content
        });
        writeLog(req, '应用PPT视觉审稿补丁', `文稿: ${req.params.id}，应用条数: ${applied.length}`);
        res.json({ presentation: updated, applied });
    }));
    router.post('/apps/presentations/:id/design-tasks', authMiddleware, asyncHandler(async (req, res) => {
        const { mode = 'visual', model = '' } = req.body || {};
        if (!['visual', 'layout', 'visual_repair', 'production'].includes(mode) || typeof model !== 'string' || model.length > 160) return res.status(400).json({ error: '请选择有效的检查方式和模型。' });
        const task = await qualityTasks.createQualityTask(req.user, { presentationId: req.params.id, mode, modelId: model });
        writeLog(req, '创建PPT整稿检查', `文稿: ${req.params.id}，任务: ${task.id}，方式: ${mode}`);
        res.status(202).json({ task });
    }));
    router.get('/apps/presentations/:id/design-tasks/latest', authMiddleware, asyncHandler(async (req, res) => res.json({ task: await qualityTasks.getQualityTask(req.user, req.params.id) })));
    router.get('/apps/presentations/:id/design-tasks/:taskId', authMiddleware, asyncHandler(async (req, res) => {
        const task = await qualityTasks.getQualityTask(req.user, req.params.id, req.params.taskId);
        if (!task) return res.status(404).json({ error: '检查任务不存在或已无权访问。' });
        res.json({ task });
    }));
    router.post('/apps/presentations/:id/design-tasks/:taskId/cancel', authMiddleware, asyncHandler(async (req, res) => {
        const task = await qualityTasks.cancelQualityTask(req.user, req.params.id, req.params.taskId);
        if (!task) return res.status(404).json({ error: '检查任务不存在或已无权访问。' });
        res.json({ task });
    }));
    router.post('/apps/presentations/:id/visual-review', authMiddleware, asyncHandler(async (req, res) => {
        const { slideIndex, model } = req.body || {};
        if (!Number.isInteger(slideIndex) || slideIndex < 0 || (model !== undefined && (typeof model !== 'string' || model.length > 160))) return res.status(400).json({ error: '请选择有效页码和模型。' });
        const controller = new AbortController();
        const onAbort = () => controller.abort();
        req.once('aborted', onAbort);
        res.once('close', () => { if (!res.writableEnded) onAbort(); });
        try {
            const review = await actions.review(req.user, { presentationId: req.params.id, slideIndex, modelId: model }, { signal: controller.signal });
            writeLog(req, 'PPT视觉复核', `文稿: ${req.params.id}，页码: ${slideIndex + 1}，状态: ${review.status}`);
            res.json({ review });
        } finally { req.removeListener('aborted', onAbort); }
    }));
}

module.exports = { registerPresentationDesignRoutes };
