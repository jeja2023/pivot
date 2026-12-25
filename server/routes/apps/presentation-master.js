'use strict';

const { registerPresentationOutlineRoutes } = require('./presentation-outlines');
const { createLegacyLibraryDocuments } = require('../../services/presentations/legacy/library-documents');
const legacyTasks = require('../../services/presentations/legacy/read-only-tasks');

const legacyLibrary = createLegacyLibraryDocuments((user, id) => legacyTasks.lookup(user, id));

function disabledResponse(res, message) {
    return res.status(410).json({
        error: message || '旧版 PPT-Master 制作引擎已停用，请使用新版纯 Node 演示文稿工作台。',
        code: 'PRESENTATION_MASTER_DISABLED'
    });
}

function registerPresentationMasterRoutes(router, deps) {
    const { authMiddleware, asyncHandler, writeLog } = deps;
    registerPresentationOutlineRoutes(router, deps);

    router.get('/apps/presentations/master/info', authMiddleware, (_req, res) => {
        res.json({
            engine: {
                enabled: false,
                mode: 'pure_node',
                message: 'PPT 专业应用已升级为纯 Node.js 引擎，历史 PPT-Master 交付物仅保留只读下载与归档删除。',
                operations: [],
                profiles: [],
                editing: '历史交付物仅支持已存快照预览与原 PPTX 下载。'
            }
        });
    });

    router.post('/apps/presentations/master/model-preflight', authMiddleware, (_req, res) => disabledResponse(res));
    router.post('/apps/presentations/master/tasks', authMiddleware, (_req, res) => disabledResponse(res, '旧版 PPT-Master 新建任务入口已停用，请使用新版纯 Node 演示文稿工作台。'));
    router.post('/apps/presentations/master/outlines/:planId/produce', authMiddleware, (_req, res) => disabledResponse(res, '旧版 PPT-Master 按大纲制作入口已停用，请点击“生成可编辑初稿”。'));

    // 历史只读查询与已存快照预览（纯 Node + CAS，零容器依赖）
    router.get('/apps/presentations/master/tasks/latest', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ task: await legacyTasks.latest(req.user, String(req.query.presentationId || '')) });
    }));
    router.get('/apps/presentations/master/tasks/recent', authMiddleware, asyncHandler(async (req, res) => {
        res.set('Cache-Control', 'private, no-store').json({ tasks: await legacyTasks.recent(req.user) });
    }));
    router.get('/apps/presentations/master/tasks/active', authMiddleware, (_req, res) => {
        res.json({ task: null });
    });
    router.get('/apps/presentations/master/tasks/:taskId/review-pages', authMiddleware, asyncHandler(async (req, res) => {
        const preview = await legacyTasks.readSavedPages(req.user, req.params.taskId);
        res.set('Cache-Control', 'private, no-store').json(preview);
    }));
    router.get('/apps/presentations/master/tasks/:taskId/review-pages/:file', authMiddleware, asyncHandler(async (req, res) => {
        const image = await legacyTasks.readPagePreview(req.user, req.params.taskId, req.params.file);
        res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }).type('png').send(image);
    }));
    router.get('/apps/presentations/master/tasks/:taskId', authMiddleware, asyncHandler(async (req, res) => {
        const task = await legacyTasks.get(req.user, req.params.taskId);
        if (!task) return res.status(404).json({ error: '制作任务不存在或无权访问。' });
        res.json({ task });
    }));

    // 历史文稿库只读管理（收藏/打标/归档/复制/彻底删除）
    router.patch('/apps/presentations/master/tasks/:taskId/library', authMiddleware, asyncHandler(async (req, res) => {
        const details = await legacyLibrary.setLibraryDetails(req.user, req.params.taskId, req.body || {});
        writeLog(req, '更新PPT文稿库资料', `任务: ${req.params.taskId}`);
        res.json({ details });
    }));
    router.delete('/apps/presentations/master/tasks/:taskId/library', authMiddleware, asyncHandler(async (req, res) => {
        if (String(req.query?.permanent || '').toLowerCase() !== 'true') {
            return res.status(400).json({ error: '请先归档后再确认彻底删除。' });
        }
        await legacyLibrary.purgeLibraryDocument(req.user, req.params.taskId);
        writeLog(req, '彻底删除PPT文稿库记录', `任务: ${req.params.taskId}`);
        res.json({ success: true, permanent: true });
    }));
    router.post('/apps/presentations/master/tasks/:taskId/duplicate', authMiddleware, asyncHandler(async (req, res) => {
        const presentation = await legacyLibrary.duplicateLibraryDocument(req.user, req.params.taskId, req.body || {});
        writeLog(req, '复制PPT文稿', `任务: ${req.params.taskId}，来源: ${presentation.sourceVersion ? '保存版本 ' + presentation.sourceVersion : '原交付稿'}`);
        res.status(201).json({ presentation });
    }));

    // 所有旧写/重渲染/状态推进路由统一返回 410
    router.get('/apps/presentations/master/tasks/:taskId/review-draft', authMiddleware, (_req, res) => disabledResponse(res, '旧版草稿实时拉取已停用，请下载已完成的历史原 PPTX。'));
    router.get('/apps/presentations/master/tasks/:taskId/snapshots/:kind', authMiddleware, (_req, res) => disabledResponse(res, '旧版任务运行快照已停用，请下载已完成的历史原 PPTX。'));
    router.post('/apps/presentations/master/tasks/:taskId/review-pages', authMiddleware, (_req, res) => disabledResponse(res, '纯 Node.js 模式下不支持调用旧容器重新渲染预览，请直接下载原 PPTX。'));
    router.post('/apps/presentations/master/tasks/:taskId/review-pages/save', authMiddleware, (_req, res) => disabledResponse(res));
    router.post('/apps/presentations/master/tasks/:taskId/respond', authMiddleware, (_req, res) => disabledResponse(res));
    router.post('/apps/presentations/master/tasks/:taskId/resume', authMiddleware, (_req, res) => disabledResponse(res));
    router.post('/apps/presentations/master/tasks/:taskId/regenerate', authMiddleware, (_req, res) => disabledResponse(res));
    router.post('/apps/presentations/master/tasks/:taskId/cancel', authMiddleware, (_req, res) => disabledResponse(res));
}

module.exports = { registerPresentationMasterRoutes };
