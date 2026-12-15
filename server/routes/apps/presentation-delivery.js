'use strict';

const jobs = require('../../services/presentations/presentation-delivery-jobs');
const { pageCandidate } = require('../../services/presentations/presentation-page-candidates');

function registerDeliveryRoutes(router, { authMiddleware, asyncHandler, writeLog, exportLimiter }) {
    const base = '/apps/presentations/delivery/jobs';
    router.post(base, authMiddleware, exportLimiter, asyncHandler(async (req, res) => {
        const task = await jobs.start(req.user, req.body || {});
        writeLog(req, '提交演示文稿交付任务', '任务编号 ' + task.id);
        res.status(202).set('Cache-Control', 'no-store').json({ task });
    }));
    router.get(base + '/:id', authMiddleware, asyncHandler(async (req, res) => {
        res.set('Cache-Control', 'no-store').json({ task: await jobs.get(req.user, req.params.id) });
    }));
    router.delete(base + '/:id', authMiddleware, asyncHandler(async (req, res) => {
        const task = await jobs.get(req.user, req.params.id, true);
        writeLog(req, '停止演示文稿交付任务', '任务编号 ' + task.id);
        res.set('Cache-Control', 'no-store').json({ task });
    }));
    router.post('/apps/presentations/:id/page-candidate', authMiddleware, exportLimiter, asyncHandler(async (req, res) => {
        const result = await pageCandidate(req.user, req.params.id, req.body || {});
        writeLog(req, '处理演示文稿单页候选', '文稿 ' + req.params.id + '，操作 ' + req.body.action);
        res.set('Cache-Control', 'no-store').json(result);
    }));
}

module.exports = { registerDeliveryRoutes };
