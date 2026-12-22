const { getAppAvailability, getAppCatalog, updateAppAvailability } = require('../../services/app-availability');
const { getWorkspaceProjectDashboard } = require('../../services/workspace-project-dashboard');
const { asyncHandler } = require('../../http');

function registerAppAvailabilityRoutes(router, { authMiddleware, logAction }) {
    router.get('/apps/catalog', authMiddleware, asyncHandler(async (req, res) => {
        res.setHeader('Cache-Control', 'private, no-store');
        res.json(await getAppCatalog(req.user));
    }));
    router.post('/apps/:appId/visits', authMiddleware, asyncHandler(async (req, res) => {
        const app = (await getAppAvailability()).find(item => item.id === req.params.appId);
        if (!app) return res.status(404).json({ error: '应用不存在，请刷新应用中心后重试。' });
        if (!app.enabled) return res.status(403).json({ error: '应用已关闭，请返回应用中心。', code: 'APP_DISABLED' });
        const moduleName = app.id === 'code-workspace' ? 'development' : ['data-modeling', 'data-analysis'].includes(app.id) ? 'analysis'
            : app.id === 'transcription' ? 'speech' : 'document';
        logAction(req, '访问应用', app.name, {
            code: 'app.visit', module: moduleName, feature: app.name, objectType: 'apps', objectId: app.id
        });
        res.json({ success: true });
    }));
    router.put('/apps/:appId/availability', authMiddleware, asyncHandler(async (req, res) => {
        const app = await updateAppAvailability(req.user, req.params.appId, req.body?.enabled);
        logAction(req, app.enabled ? '开启应用' : '关闭应用', `应用: ${app.name} (${app.id})`);
        res.json({ success: true, app });
    }));
    router.get('/apps/code-workspace/projects/:projectId/overview', authMiddleware, asyncHandler(async (req, res) => {
        const app = (await getAppAvailability()).find(item => item.id === 'code-workspace');
        if (!app?.enabled) return res.status(403).json({ error: '代码工作区应用已关闭，请联系系统 admin 开启。', code: 'APP_DISABLED' });
        if (!/^[a-f0-9]{32}$/.test(String(req.params.projectId || ''))) return res.status(400).json({ error: '项目标识无效。', code: 'WORKSPACE_PROJECT_INVALID' });
        res.setHeader('Cache-Control', 'private, no-store');
        res.json(await getWorkspaceProjectDashboard(req.user, req.params.projectId, req.query));
    }));
    router.post('/apps/code-workspace/projects/:projectId/actions', authMiddleware, asyncHandler(async (req, res) => {
        const { action, runId, state } = req.body || {};
        if (!/^[a-f0-9]{32}$/.test(req.params.projectId) || typeof runId !== 'string' || !/^[\w-]{1,128}$/.test(runId)
            || !['authorize', 'revoke', 'undo', 'cancelUndo', 'copy', 'commit', 'sync', 'push', 'create', 'update', 'close', 'mergeRemote', 'merge', 'cleanup', 'abort', 'resolve'].includes(action)
            || !['confirmed', 'completed', 'uncertain'].includes(state)) return res.status(400).json({ error: '请核对交付操作和任务。' });
        await getWorkspaceProjectDashboard(req.user, req.params.projectId, { runId });
        logAction(req, '本机代码交付', '桌面报告 ' + action + ' / ' + state, {
            code: 'workspace.delivery', module: 'development', feature: '代码工作区', objectType: 'agent_runs', objectId: runId
        });
        res.json({ success: true });
    }));
    router.use('/apps', asyncHandler(async (req, res, next) => {
        const id = req.path.split('/')[1].toLowerCase();
        if (!['mindmaps', 'presentations', 'official-writing', 'data-analysis', 'regulations', 'ocr', 'pdf-tools', 'transcription'].includes(id)) return next();
        const apps = await getAppAvailability();
        // 数据分析和数据建模复用数据集接口，任一入口开启时保留共享底座。
        const enabled = apps.some(app => app.enabled && (app.id === id || (id === 'data-analysis' && app.id === 'data-modeling')));
        if (!enabled) return res.status(403).json({ error: '应用已关闭，请返回应用中心或联系系统 admin 开启。', code: 'APP_DISABLED' });
        // 各业务路由继续执行原有鉴权，包括使用独立令牌的演示遥控入口。
        return next();
    }));
}

module.exports = { registerAppAvailabilityRoutes };
