'use strict';

const { asyncHandler } = require('../http');
const { getSessionContextMeta } = require('../llm');
const { getAccessibleModelAsync } = require('../services/models');
const { getChatSessionContext } = require('../repositories/sessions');
const { describeJob, getCompactionJob, previewCompaction, sessionCompaction, startCompaction } = require('../services/chat-context-compaction');

function validModelId(value) {
    return value == null || value === '' || (/^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value)));
}

async function contextForSessionRequest(req) {
    const modelId = validModelId(req.query?.modelId) ? Number(req.query?.modelId) || null : null;
    const model = await getAccessibleModelAsync(modelId, req.user);
    const meta = await getSessionContextMeta(req.params.id, req.user.id, model);
    return { ...meta, compaction: sessionCompaction(req.params.id, req.user.id) };
}

async function findCompressionModel(req, res, value) {
    if (!validModelId(value)) {
        res.status(400).json({ error: '模型编号无效。' });
        return null;
    }
    const model = await getAccessibleModelAsync(Number(value) || null, req.user);
    if (!model || model.secret_error) {
        res.status(400).json({ error: '当前模型无法用于压缩，请选择有权使用且配置有效的模型。' });
        return null;
    }
    return model;
}

function resultMessage(result) {
    if (result.message) return result.message;
    if (result.compressed) {
        const scope = result.turnCount ? `已压缩 ${result.turnCount} 轮早期对话` : '已合并已有摘要';
        return `${scope}，实际释放 ${result.releasedTokens.toLocaleString('zh-CN')} Token。`;
    }
    if (result.reason === 'too_many') return '当前压缩任务较多，请稍后重试。';
    return '当前会话暂时没有可压缩的完整早期轮次。';
}

function registerChatSessionContextRoutes(router, authMiddleware, logAction) {
    const owned = asyncHandler(async (req, res, next) => {
        if (!await getChatSessionContext(req.params.id, req.user.id)) return res.status(404).json({ error: '会话不存在' });
        next();
    });
    router.get('/sessions/:id/context', authMiddleware, owned, asyncHandler(async (req, res) => {
        if (!validModelId(req.query.modelId)) return res.status(400).json({ error: '模型编号无效。' });
        res.json({ contextMeta: await contextForSessionRequest(req) });
    }));
    router.get('/sessions/:id/compact', authMiddleware, owned, asyncHandler(async (req, res) => {
        if (req.query.jobId != null) {
            const jobId = String(req.query.jobId);
            if (!/^[a-f0-9-]{36}$/i.test(jobId)) return res.status(400).json({ error: '压缩任务编号无效。' });
            const job = getCompactionJob(req.params.id, req.user.id, jobId);
            if (!job) return res.status(404).json({ error: '压缩状态已过期，请刷新会话或重新预览。' });
            return res.json({ job: { ...job, message: job.result ? resultMessage(job.result) : '正在生成摘要…' } });
        }
        const model = await findCompressionModel(req, res, req.query.modelId);
        if (!model) return;
        const preview = await previewCompaction(req.params.id, req.user.id, model);
        res.json({ ...preview, modelId: model.id });
    }));
    router.post('/sessions/:id/compact', authMiddleware, owned, asyncHandler(async (req, res) => {
        const model = await findCompressionModel(req, res, req.body?.modelId);
        if (!model) return;
        const selectionId = req.body?.selectionId;
        const asyncMode = req.body?.async === true;
        if ((asyncMode || selectionId != null) && (typeof selectionId !== 'string' || !/^[a-f0-9]{64}$/.test(selectionId))) {
            return res.status(400).json({ error: '请先预览要压缩的范围。' });
        }
        const { job, started } = startCompaction(req.params.id, req.user.id, model, { force: true, user: req.user, selectionId });
        if (started) {
            await logAction(req, '手动压缩上下文', `会话ID: ${req.params.id}`);
            void job.promise.then(result => logAction(req, '手动压缩上下文结果', `会话ID: ${req.params.id}，结果: ${result.compressed ? '已压缩' : result.failed ? '失败' : '已跳过'}`)).catch(() => {});
        }
        if (asyncMode) return res.status(202).json({ job: describeJob(job) });
        // 兼容旧客户端及调用方沿用的同步返回格式。
        const result = started ? await job.promise : { skipped: true, reason: 'duplicate', message: '上下文压缩正在进行中。' };
        if (result.failed) return res.status(result.code === 'MEMORY_COMPRESSION_TIMEOUT' ? 504 : result.code === 'COMPACTION_PLAN_CHANGED' ? 409 : 422)
            .json({ error: result.message, code: result.code });
        res.json({ success: true, compressed: Boolean(result.compressed), skipped: Boolean(result.skipped),
            inProgress: result.reason === 'duplicate', reason: result.reason || '', message: resultMessage(result),
            contextMeta: result.after || await getSessionContextMeta(req.params.id, req.user.id, model) });
    }));
}

module.exports = { contextForSessionRequest, registerChatSessionContextRoutes };
