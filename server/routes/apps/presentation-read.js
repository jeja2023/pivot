'use strict';

const { asyncHandler } = require('../../http');
const { getPresentation } = require('../../services/presentations/presentation-service');

function registerPresentationReads(router, authMiddleware, { writeLog, requestAbortSignal }) {
    const chat = require('../../services/presentations/chat-document');
    router.post('/apps/presentations/chat/document', authMiddleware, asyncHandler(async (req, res) => {
        const abort = requestAbortSignal(req, res);
        try {
            const result = await chat.resolveChatPresentation(req.user, req.body || {}, abort.signal);
            if (result.created) writeLog(req, '创建PPT演示文稿', '对话文稿 ' + result.presentation.id);
            res.set('Cache-Control', 'private, no-store').status(result.created ? 201 : 200).json(result);
        } finally { abort.cleanup(); }
    }));
    router.get('/apps/presentations/:id/chat-preview/:page', authMiddleware, asyncHandler(async (req, res) => {
        const abort = requestAbortSignal(req, res);
        try {
            const image = await chat.previewPage(req.user, req.params.id, req.params.page, req.query.version, req.query.digest, abort.signal);
            res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }).type('png').send(image);
        } finally { abort.cleanup(); }
    }));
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
