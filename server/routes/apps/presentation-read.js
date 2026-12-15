'use strict';

const { asyncHandler } = require('../../http');
const { getPresentation } = require('../../services/presentations/presentation-service');

function registerPresentationReads(router, authMiddleware) {
    // 两种读取都复核文稿、分析来源和协作权限。轮询接口没有返回正文的分支。
    const read = project => asyncHandler(async (req, res) => {
        const presentation = await getPresentation(req.user, req.params.id);
        if (!presentation) return res.status(404).json({ error: '演示文稿不存在或无权访问。' });
        return res.set('Cache-Control', 'private, no-store').json(project(presentation));
    });
    router.get('/apps/presentations/:id/sync-state', authMiddleware,
        read(({ version, contentDigest, collaboratorRole }) => ({ version, contentDigest, collaboratorRole })));
    router.get('/apps/presentations/:id', authMiddleware, read(presentation => ({ presentation })));
}

module.exports = { registerPresentationReads };
