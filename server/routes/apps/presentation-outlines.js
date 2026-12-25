'use strict';

/**
 * 演示文稿模板目录与已确认大纲独立路由（纯 Node.js，零 PPT-Master 容器依赖）。
 */
const outlinePlans = require('../../services/presentations/outline/outline-plans');
const { pptError } = require('../../services/presentations/presentation-errors');

function registerPresentationOutlineRoutes(router, { authMiddleware, asyncHandler, writeLog, runAiRequest }) {
    router.get('/apps/presentations/template-catalog', authMiddleware, asyncHandler(async (req, res) => {
        res.json(await require('../../services/presentations/presentation-template-catalog').list(req.user));
    }));
    router.get('/apps/presentations/template-catalog/:id/preview', authMiddleware, asyncHandler(async (req, res) => {
        const preview = await require('../../services/presentations/presentation-catalog-preview').preview(req.user, req.params.id, req.query);
        res.set('Cache-Control', 'private, no-store').type(preview.mimeType).send(preview.buffer);
    }));
    router.post('/apps/presentations/ai/outline/available-materials', authMiddleware, asyncHandler(async (req, res) => {
        const body = req.body || {};
        const { prepareAvailableOutlineRewrite } = require('../../services/presentations/outline/available-outline-rewrite');
        const rewrite = prepareAvailableOutlineRewrite(body);
        res.set('Cache-Control', 'no-store');
        if (!rewrite.needed) return res.json(rewrite.apply([]));
        return runAiRequest(req, res, body, null, {
            source: 'presentation_outline_available_materials', auditAction: 'PPT 按现有材料改写大纲', maxTokens: 3600,
            generate: (_model, call, signal) => rewrite.generate(call, signal)
        });
    }));

    const registerOutlineEndpoints = prefix => {
        router.post(`${prefix}/preview`, authMiddleware, asyncHandler(async (req, res) => {
            res.set('Cache-Control', 'no-store').json(outlinePlans.preview(req.body || {}));
        }));
        router.post(prefix, authMiddleware, asyncHandler(async (req, res) => {
            const plan = await outlinePlans.confirm(req.user, req.body || {});
            writeLog(req, '确认PPT制作大纲', '大纲: ' + plan.id);
            res.status(201).json({ plan });
        }));
        router.get(prefix, authMiddleware, asyncHandler(async (req, res) => {
            res.set('Cache-Control', 'no-store').json({ plans: await outlinePlans.recent(req.user) });
        }));
        router.get(`${prefix}/templates`, authMiddleware, (_req, res) =>
            res.set('Cache-Control', 'no-store').json(outlinePlans.templates()));
        router.get(`${prefix}/:planId`, authMiddleware, asyncHandler(async (req, res) => {
            const plan = await outlinePlans.read(req.user, req.params.planId);
            res.set('Cache-Control', 'no-store').json({ plan, outline: outlinePlans.standardOutline(plan) });
        }));
        router.post(`${prefix}/:planId/editable-draft`, authMiddleware, asyncHandler(async (req, res) => {
            const { revision, digest } = req.body || {};
            if (revision !== 1 || !/^[a-f0-9]{64}$/u.test(digest || '')) {
                throw pptError('请先确认当前大纲。', 'PPT_MASTER_OUTLINE_EVIDENCE_REQUIRED', 422);
            }
            const plan = await outlinePlans.read(req.user, req.params.planId, revision, digest);
            const { createAvailableMaterialsDraft } = require('../../services/presentations/outline/available-outline-rewrite');
            const draft = await createAvailableMaterialsDraft(req.user, plan);
            writeLog(req, '按已确认大纲生成可编辑初稿', '文稿: ' + draft.draftId);
            res.status(201).set('Cache-Control', 'no-store').json(draft);
        }));
    };

    registerOutlineEndpoints('/apps/presentations/outlines');
}

module.exports = { registerPresentationOutlineRoutes };
