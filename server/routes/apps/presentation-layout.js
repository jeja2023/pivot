'use strict';

const { isDeepStrictEqual } = require('node:util');
const { isAdmin } = require('../../permissions');
const { getPresentation, resolvePresentationAssets, resolveTemplateVersionForUser } = require('../../services/presentations/presentation-service');
const { buildLayoutVariantsMessages, parseLayoutVariantsProposal } = require('../../services/presentations/presentation-ai');
const { mergeLockedElements } = require('../../services/presentations/presentation-change-impact');
const { buildSlideLayoutVariants, buildTemplateLayoutVariants } = require('../../services/presentations/presentation-layout-variants');
const { generateFreeLayout } = require('../../services/presentations/presentation-free-layout');

function registerPresentationLayoutRoutes(router, { authMiddleware, asyncHandler, writeLog, runAiRequest }) {
    router.post('/apps/presentations/layout-variants', authMiddleware, asyncHandler(async (req, res) => {
        const body = req.body || {};
        if (!body.slide || typeof body.slide !== 'object') return res.status(400).json({ error: '请提供需要排版的页面。', code: 'PRESENTATION_SLIDE_REQUIRED' });
        let slide = body.slide;
        let current = null;
        let activeTemplate = null;
        if (body.presentationId) {
            current = await getPresentation(req.user, body.presentationId);
            const stored = current?.content?.slides?.find(item => item.id === body.slide.id);
            if (!stored) return res.status(404).json({ error: '页面不存在或无权访问。', code: 'PRESENTATION_SLIDE_NOT_FOUND' });
            if (stored.review?.status === 'approved') return res.status(409).json({ error: '当前页面已批准。请先解除批准，再生成版式方案。', code: 'PRESENTATION_SLIDE_APPROVED' });
            if (body.freeLayout === true) {
                if (current.isOwner === false && current.collaboratorRole !== 'editor' && !isAdmin(req.user)) return res.status(403).json({ error: '当前账号没有版式编辑权限。', code: 'PRESENTATION_EDIT_FORBIDDEN' });
                if (!Number.isSafeInteger(body.presentationVersion) || body.presentationVersion !== Number(current.version) || !isDeepStrictEqual(body.slide, stored)) return res.status(409).json({ error: '页面已修改，请保存后重新排版。', code: 'PRESENTATION_FREE_LAYOUT_STALE' });
                if (typeof body.model !== 'string' || !body.model.trim() || body.model.length > 160) return res.status(400).json({ error: '请选择有效的排版模型。', code: 'PRESENTATION_MODEL_REQUIRED' });
                if (body.instruction !== undefined && (typeof body.instruction !== 'string' || body.instruction.length > 1000)) return res.status(400).json({ error: '排版要求须为不超过 1000 字的文本。', code: 'PRESENTATION_FREE_LAYOUT_INSTRUCTION_INVALID' });
                return runAiRequest(req, res, body, null, { source: 'presentation_free_layout', auditAction: 'PPT 自由排版', maxTokens: 2500,
                    generate: async (_model, invoke, signal) => {
                        const canvas = { ...current.content, slides: [stored] };
                        const assets = await resolvePresentationAssets(req.user, canvas, { presentationId: current.id });
                        return generateFreeLayout({ canvas, slide: stored, instruction: body.instruction, invoke, signal,
                            assetResolver: async ref => assets.get(ref) || null });
                    } });
            }
            slide = body.slide || stored;
            if (current?.template?.id) {
                activeTemplate = await resolveTemplateVersionForUser(req.user, current.template.id, current.template.version, { historical: true }).catch(() => null);
            }
        }
        const fallbackVariants = () => activeTemplate
            ? buildTemplateLayoutVariants(slide, { template: activeTemplate, presentation: current?.content, aspectRatio: body.aspectRatio || current?.content?.aspectRatio })
            : buildSlideLayoutVariants(slide, { aspectRatio: body.aspectRatio });
        if (body.freeLayout === true) return res.status(400).json({ error: '请先保存需要排版的演示文稿。', code: 'PRESENTATION_FREE_LAYOUT_DOCUMENT_REQUIRED' });
        if (body.model) {
            try {
                const messages = buildLayoutVariantsMessages({
                    slide,
                    instruction: body.instruction,
                    aspectRatio: body.aspectRatio || current?.content?.aspectRatio
                });
                return await runAiRequest(req, res, body, messages, {
                    source: 'presentation_layout_variants',
                    auditAction: 'PPT AI生成版式方案',
                    maxTokens: 3500,
                    retryMalformedJson: true,
                    parse: async result => {
                        const parsed = parseLayoutVariantsProposal(result.content, slide, { aspectRatio: body.aspectRatio || current?.content?.aspectRatio });
                        const variants = parsed.variants.map(variant => ({
                            ...variant,
                            slide: mergeLockedElements(slide, variant.slide)
                        }));
                        return { variants, aiGenerated: true };
                    }
                });
            } catch (error) {
                if (error.code === 'PRESENTATION_AI_CANCELLED' || req.aborted) throw error;
                writeLog(req, 'PPT AI版式生成降级', `AI 版式生成失败，降级为规则排版: ${error.message}`);
                return res.json({
                    variants: fallbackVariants(),
                    fallback: true
                });
            }
        }
        return res.json({ variants: fallbackVariants() });
    }));
}

module.exports = { registerPresentationLayoutRoutes };
