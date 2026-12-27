'use strict';

const rateLimit = require('express-rate-limit');
const { getClientIp } = require('../../http');
const { createRateLimitStore } = require('../../services/rate-limit-store');
const documents = require('../../services/presentations/native/documents');
const collabRemote = require('../../services/presentations/native/collab-remote');
const jobs = require('../../services/presentations/native/jobs');
const { pptError } = require('../../services/presentations/presentation-errors');

function registerPresentationNativeRoutes(router, { authMiddleware, asyncHandler, writeLog }) {
    const root = '/apps/presentations/native';
    const networkStatus = 'disabled';
    const nativeRemoteLimiter = rateLimit({
        store: createRateLimitStore('apps:presentation-native-remote'),
        windowMs: 60 * 1000,
        max: 240,
        keyGenerator: req => getClientIp(req),
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: '远程演示访问过于频繁，请稍后重试。', code: 'PRESENTATION_REMOTE_RATE_LIMITED' }
    });
    router.get(root + '/info', authMiddleware, asyncHandler(async (_req, res) => {
        const videoMode = 'none';
        res.json({
            engine: { enabled: false, mode: 'pure_node', message: '已切换为纯 Node.js 引擎，历史原稿仅保留只读下载与归档删除。' },
            videoMode,
            network: networkStatus
        });
    }));
    router.get(root + '/remote/:token/state', nativeRemoteLimiter, asyncHandler(async (req, res) => {
        const remote = await collabRemote.getRemoteState(req.params.token);
        if (!remote) return res.status(404).json({ error: '远程演示链接不存在、已关闭或已过期。', code: 'PRESENTATION_REMOTE_SESSION_NOT_FOUND' });
        res.set('Cache-Control', 'no-store').json({ remote });
    }));
    router.get(root + '/remote/:token/slides/:slideIndex', nativeRemoteLimiter, asyncHandler(async (req, res) => {
        const buffer = await collabRemote.getRemoteSlideImage(req.params.token, req.params.slideIndex);
        if (!buffer) return res.status(404).json({ error: '远程演示页面不存在或链接已过期。' });
        res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }).type('png').send(buffer);
    }));
    router.get(root + '/documents', authMiddleware, asyncHandler(async (req, res) => res.json({ documents: await documents.list(req.user) })));
    router.get(root + '/documents/:id', authMiddleware, asyncHandler(async (req, res) => res.json({ document: documents.publicDocument(await documents.get(req.user, req.params.id)) })));
    router.get(root + '/documents/:id/versions', authMiddleware, asyncHandler(async (req, res) => res.json({ versions: await documents.versions(req.user, req.params.id) })));
    router.get(root + '/documents/:id/versions/:version', authMiddleware, asyncHandler(async (req, res) => res.json({ document: documents.publicDocument(await documents.get(req.user, req.params.id, Number(req.params.version))) })));
    router.get(root + '/documents/:id/versions/:version/preview/:slideIndex', authMiddleware, asyncHandler(async (req, res) => {
        const buffer = await documents.preview(req.user, req.params.id, Number(req.params.version), Number(req.params.slideIndex));
        res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }).type('png').send(buffer);
    }));
    router.get(root + '/documents/:id/download', authMiddleware, asyncHandler(async (req, res) => {
        const loaded = await documents.download(req.user, req.params.id, req.query.version === undefined ? null : Number(req.query.version));
        writeLog(req, '下载原稿版本PPTX', `文稿: ${req.params.id}，版本: ${req.query.version || '当前'}`);
        res.set('Cache-Control', 'private, no-store').attachment(loaded.title.replace(/[\r\n\\/]/g, '_') + '.pptx').send(loaded.buffer);
    }));
    router.post(root + '/documents/:id/restore-archive', authMiddleware, asyncHandler(async (req, res) => {
        await documents.restoreArchive(req.user, req.params.id);
        writeLog(req, '恢复归档PPTX原稿', `文稿: ${req.params.id}`);
        res.json({ success: true });
    }));
    router.delete(root + '/documents/:id', authMiddleware, asyncHandler(async (req, res) => {
        const permanent = String(req.query?.permanent || '').toLowerCase() === 'true';
        if (permanent) await documents.purge(req.user, req.params.id);
        else await documents.remove(req.user, req.params.id);
        writeLog(req, permanent ? '彻底删除原稿编辑文稿' : '归档原稿编辑文稿', `文稿: ${req.params.id}`);
        res.json({ success: true, permanent });
    }));
    router.get(root + '/documents/:id/comments', authMiddleware, asyncHandler(async (req, res) => res.json(await collabRemote.listComments(req.user, req.params.id, { slideId: req.query?.slideId, status: req.query?.status }))));
    router.post(root + '/documents/:id/comments', authMiddleware, asyncHandler(async (req, res) => {
        const comment = await collabRemote.createComment(req.user, req.params.id, req.body || {});
        writeLog(req, '发表原稿评论', `文稿: ${req.params.id}，页: ${comment.slideId || '全稿'}`);
        res.status(201).json({ success: true, comment });
    }));
    router.post(root + '/documents/:id/comments/:commentId/resolve', authMiddleware, asyncHandler(async (req, res) => {
        const comment = await collabRemote.resolveComment(req.user, req.params.id, req.params.commentId);
        writeLog(req, '更新原稿评论状态', `文稿: ${req.params.id}，评论: ${req.params.commentId}，状态: ${comment.status}`);
        res.json({ success: true, comment });
    }));
    router.delete(root + '/documents/:id/comments/:commentId', authMiddleware, asyncHandler(async (req, res) => {
        const result = await collabRemote.deleteComment(req.user, req.params.id, req.params.commentId);
        writeLog(req, '删除原稿评论', `文稿: ${req.params.id}，评论: ${req.params.commentId}`);
        res.json(result);
    }));
    router.get(root + '/documents/:id/presence', authMiddleware, asyncHandler(async (req, res) => res.json(await collabRemote.listPresence(req.user, req.params.id))));
    router.post(root + '/documents/:id/presence', authMiddleware, asyncHandler(async (req, res) => res.json(await collabRemote.recordPresence(req.user, req.params.id, req.body || {}))));
    router.delete(root + '/documents/:id/presence', authMiddleware, asyncHandler(async (req, res) => res.json(await collabRemote.leavePresence(req.user, req.params.id))));
    router.get(root + '/documents/:id/collaborators', authMiddleware, asyncHandler(async (req, res) => res.json(await collabRemote.listCollaborators(req.user, req.params.id))));
    router.get(root + '/documents/:id/collaborator-candidates', authMiddleware, asyncHandler(async (req, res) => res.json(await collabRemote.listCollaboratorCandidates(req.user, req.params.id, req.query))));
    router.post(root + '/documents/:id/collaborators', authMiddleware, asyncHandler(async (req, res) => {
        const collaborator = await collabRemote.addCollaborator(req.user, req.params.id, req.body || {});
        writeLog(req, '添加原稿协作者', `文稿: ${req.params.id}，协作者: ${collaborator.username}，权限: ${collaborator.role}`);
        res.status(201).json({ success: true, collaborator });
    }));
    router.delete(root + '/documents/:id/collaborators/:userId', authMiddleware, asyncHandler(async (req, res) => {
        const result = await collabRemote.removeCollaborator(req.user, req.params.id, req.params.userId);
        writeLog(req, '移除原稿协作者', `文稿: ${req.params.id}，用户: ${req.params.userId}`);
        res.json(result);
    }));
    router.post(root + '/documents/:id/remote-sessions', authMiddleware, (_req, res) => {
        return res.status(410).json({ error: '历史原稿不再支持新建远程投屏会话，请使用标准纯 Node 演示文稿投屏。', code: 'PRESENTATION_NATIVE_REMOTE_DISABLED' });
    });
    router.put(root + '/remote-sessions/:sessionId/slide', authMiddleware, asyncHandler(async (req, res) => res.json({ success: true, session: await collabRemote.setRemoteSlide(req.user, req.params.sessionId, req.body?.slideIndex) })));
    router.delete(root + '/remote-sessions/:sessionId', authMiddleware, asyncHandler(async (req, res) => {
        const session = await collabRemote.closeRemoteSession(req.user, req.params.sessionId);
        writeLog(req, '关闭原稿远程演示会话', `会话: ${req.params.sessionId}`);
        res.json({ success: true, session });
    }));
    router.post(root + '/jobs', authMiddleware, (_req, res) => {
        return res.status(410).json({ error: '旧版原生原稿容器任务已停用，保留历史只读下载与归档删除。', code: 'PRESENTATION_NATIVE_DISABLED' });
    });
    router.get(root + '/jobs/latest', authMiddleware, asyncHandler(async (req, res) => res.json({ task: await jobs.latest(req.user) })));
    router.get(root + '/jobs/:id', authMiddleware, asyncHandler(async (req, res) => {
        const task = await jobs.get(req.user, req.params.id);
        if (!task) return res.status(404).json({ error: '原稿任务不存在或无权访问。' });
        res.json({ task });
    }));
    router.post(root + '/jobs/:id/cancel', authMiddleware, asyncHandler(async (req, res) => res.json({ task: await jobs.cancel(req.user, req.params.id) })));
    router.post(root + '/jobs/:id/resume', authMiddleware, (_req, _res, next) => next(pptError('旧版原生原稿容器任务已停用，不再支持续跑。', 'PRESENTATION_NATIVE_DISABLED', 410)));
}
module.exports = { registerPresentationNativeRoutes };
