'use strict';

const { asyncHandler } = require('../../http');
const studio = require('../../services/modeling-3d');
const projects = require('../../services/modeling-3d-projects');

function registerModelingRoutes(router, { authMiddleware, logAction }) {
    const root = '/apps/modeling-3d';
    router.use(root, authMiddleware, asyncHandler(async (_req, res, next) => {
        res.setHeader('Cache-Control', 'private, no-store');
        await studio.assertEnabled();
        next();
    }));
    router.get(root + '/capabilities', asyncHandler(async (req, res) => {
        res.json(await studio.capabilities(req.user));
    }));
    router.get(root + '/scenes/:runId', asyncHandler(async (req, res) => {
        const scene = await studio.readScene(req.user, req.params.runId);
        logAction(req, '打开已核验的三维模型', '建模记录 ' + req.params.runId);
        res.json(scene);
    }));
    router.get(root + '/projects', asyncHandler(async (req, res) => {
        res.json(await projects.listProjects(req.user));
    }));
    router.get(root + '/projects/:id', asyncHandler(async (req, res) => {
        res.json(await projects.openProject(req.user, req.params.id));
    }));
    router.post(root + '/projects', asyncHandler(async (req, res) => {
        const row = await projects.saveProject(req.user, req.body);
        logAction(req, '保存三维建模项目', row.name + '（第 ' + row.revision + ' 版）');
        res.json(row);
    }));
    router.post(root + '/projects/import', asyncHandler(async (req, res) => {
        const result = await projects.importProjects(req.user, req.body);
        if (result.imported > 0) logAction(req, '迁入本机三维项目', '已迁入 ' + result.imported + ' 个项目');
        res.json(result);
    }));
    router.delete(root + '/projects/:id', asyncHandler(async (req, res) => {
        const result = await projects.deleteProject(req.user, req.params.id);
        logAction(req, '删除三维建模项目', '项目 ' + req.params.id);
        res.json(result);
    }));
    const limit = (req, res, next) => req.app.locals.automationLimiter ? req.app.locals.automationLimiter(req, res, next) : next();
    router.post(root + '/assistant', limit, asyncHandler(async (req, res) => {
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        logAction(req, '三维建模助手', '请求建模建议');
        const reply = await studio.assist(req.user, req.body, controller.signal);
        await studio.assertEnabled();
        res.json(reply);
    }));
}

module.exports = { registerModelingRoutes };
