'use strict';

const { asyncHandler } = require('../../http');
const studio = require('../../services/modeling-3d');
const projects = require('../../services/modeling-3d-projects');
const { identifier } = require('../../../client/common/sandbox-model-scene');

function mutation(logAction, run) {
    return asyncHandler(async (req, res) => {
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        try {
            await run(req, res, controller.signal);
        } catch (error) {
            const patch = req.body?.initialPatch || req.body;
            const id = identifier(patch?.patchId) ? patch.patchId : '未分配';
            const reason = error.expose && error.status < 500 ? error.message : controller.signal.aborted ? '已取消' : '服务异常';
            logAction(req, '三维建模操作未完成', '补丁 ' + id + '，' + reason);
            if (error.current) return res.status(409).json({ error: error.message, code: error.code, current: error.current });
            throw error;
        }
    });
}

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
    router.post(root + '/projects', mutation(logAction, async (req, res, signal) => {
        const initial = req.body?.initialPatch;
        const audit = initial && logAction.inTransaction
            ? trx => logAction.inTransaction(trx, req, '补丁新建三维项目', '初始补丁 ' + initial.patchId + ' 共 ' + initial.operationCount + ' 步')
            : null;
        const row = await projects.saveProject(req.user, req.body, signal, audit);
        if (!audit || row.replayed) logAction(req, row.replayed ? '重查初始三维补丁' : '保存三维建模项目', row.id + '（第 ' + row.revision + ' 版）'
            + (initial ? '，初始补丁 ' + initial.patchId + ' 共 ' + initial.operationCount + ' 步' : ''));
        res.json(row);
    }));
    router.delete(root + '/projects/:id', asyncHandler(async (req, res) => {
        const result = await projects.deleteProject(req.user, req.params.id);
        logAction(req, '删除三维建模项目', '项目 ' + req.params.id);
        res.json(result);
    }));
    const limit = (req, res, next) => req.app.locals.automationLimiter ? req.app.locals.automationLimiter(req, res, next) : next();
    require('./modeling-3d-resources')(router, root, limit, logAction);
    router.post(root + '/projects/:id/patches', limit, mutation(logAction, async (req, res, signal) => {
        const patch = req.body;
        const detail = revision => '项目 ' + req.params.id + '，补丁 ' + patch.patchId + '，共 ' + patch.operationCount + ' 步，第 ' + revision + ' 版';
        const action = '提交三维建模补丁';
        const audit = logAction.inTransaction ? (trx, revision) => logAction.inTransaction(trx, req, action, detail(revision)) : null;
        const result = await projects.submitPatch(req.user, req.params.id, patch, signal, audit);
        if (result.replayed || !audit) logAction(req, result.replayed ? '重查三维建模补丁' : action, detail(result.revision));
        res.json(result);
    }));
    router.post(root + '/review', limit, mutation(logAction, async (req, res, signal) => {
        const result = await require('../../services/modeling-3d-review').review(req.user, req.body, signal);
        await studio.assertEnabled();
        logAction(req, '三维试拍画面比对', '项目 ' + req.body.projectId + ' 第 ' + result.revision + ' 版，第 ' + result.round
            + ' 轮，参考图 ' + req.body.references.length + ' 张，发现 ' + result.findings.length + ' 项'
            + (result.patch ? '，待确认补丁 ' + result.patch.patchId + '，共 ' + result.patch.operationCount + ' 步' : '，未生成修改'));
        res.json(result);
    }));
    router.post(root + '/assistant', limit, mutation(logAction, async (req, res, signal) => {
        logAction(req, '三维建模助手', '请求建模建议');
        const reply = await studio.assist(req.user, req.body, signal);
        await studio.assertEnabled();
        if (reply.patch) logAction(req, '生成三维建模补丁', '补丁 ' + reply.patch.patchId + '，共 ' + reply.patch.operationCount + ' 步，等待确认');
        res.json(reply);
    }));
}

module.exports = { registerModelingRoutes };
