const { asyncHandler } = require('../http');
const service = require('../services/workflow-editor-experience');
const repository = require('../repositories/workflow-editor-drafts');
const { propose } = require('../services/workflow-ai-authoring');
const { getAgentWorkflowForUser } = require('../services/agent-workflows');

function registerWorkflowEditorRoutes(router, authMiddleware) {
    router.post('/agents/workflow-editor/propose', authMiddleware, asyncHandler(async (req, res) => {
        const controller = new AbortController();
        res.once?.('close', () => { if (!res.writableFinished) controller.abort(); });
        if (req.aborted || res.destroyed) return;
        const draft = await propose(req.user, req.body || {}, { signal: controller.signal });
        if (!controller.signal.aborted) res.json(draft);
    }));
    router.get('/agents/workflow-editor/drafts', authMiddleware, asyncHandler(async (req, res) => res.json({ data: await repository.list(req.user.id) })));
    router.get('/agents/workflow-editor/drafts/:key', authMiddleware, asyncHandler(async (req, res) => res.json({ draft: await service.getDraft(req.user, req.params.key) })));
    router.put('/agents/workflow-editor/drafts/:key', authMiddleware, asyncHandler(async (req, res) => res.json({ draft: await service.saveDraft(req.user, req.params.key, req.body) })));
    router.delete('/agents/workflow-editor/drafts/:key', authMiddleware, asyncHandler(async (req, res) => {
        await repository.remove(req.user.id, service.key(req.params.key)); res.json({ success: true });
    }));
    router.get('/agents/workflow-editor/preferences', authMiddleware, asyncHandler(async (req, res) => res.json({ data: await repository.preferences(req.user.id) })));
    router.get('/agents/workflow-editor/recent-runs', authMiddleware, asyncHandler(async (req, res) => res.json({ data: await repository.recentRuns(req.user.id) })));
    router.patch('/agents/workflows/:id/preference', authMiddleware, asyncHandler(async (req, res) => res.json({ preference: await service.preference(req.user, req.params.id, req.body || {}) })));
    router.get('/agents/workflows/:id/run-context', authMiddleware, asyncHandler(async (req, res) => res.json(await service.runContext(req.user, req.params.id, req.query.scheduleVersion ?? null))));
    router.get('/agents/workflows/:id/editor-context', authMiddleware, asyncHandler(async (req, res) => {
        const id = Number(req.params.id);
        const workflow = Number.isSafeInteger(id) && id > 0 ? await getAgentWorkflowForUser(id, req.user) : null;
        if (!workflow) return res.status(404).json({ error: '工作流不存在或当前账号无权访问。' });
        res.set('Cache-Control', 'private, no-store');
        res.json({ workflow });
    }));
}
module.exports = { registerWorkflowEditorRoutes };
