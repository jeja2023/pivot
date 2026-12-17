'use strict';

const express = require('express');
const { asyncHandler } = require('../../http');
const { createSafeUpload, uploadSecurityMiddleware } = require('../../upload');
const { incoming, EXTENSIONS, MAX_BYTES } = require('../../services/transcription/media');
const service = require('../../services/transcription/workbench');

function createTranscriptionRouter({ authMiddleware, logAction, uploadLimiter }) {
    const router = express.Router();
    const receive = createSafeUpload({ root: incoming, extensions: EXTENSIONS, fileSize: MAX_BYTES,
        maxFields: 3, errorMessage: '请上传受支持的音频或视频文件。' }).single('file');
    router.use(authMiddleware, (_req, res, next) => {
        res.set('Cache-Control', 'private, no-store');
        next();
    });
    router.get('/capabilities', asyncHandler(async (req, res) => res.json(await service.capabilities(req.user))));
    router.get('/jobs', asyncHandler(async (req, res) => res.json(await service.list(req.user, req.query))));
    router.post('/jobs', uploadLimiter, receive, uploadSecurityMiddleware, asyncHandler(async (req, res) => {
        const controller = new AbortController();
        const abort = () => controller.abort();
        res.once('close', abort);
        try {
            const job = await service.submit(req.user, req.body, req.file, controller.signal);
            logAction(req, '创建音视频转写任务', `任务: ${job.id}`);
            res.status(202).json({ job });
        } finally {
            res.off('close', abort);
            await service.cleanupUpload(req.file);
        }
    }));
    router.get('/jobs/:id', asyncHandler(async (req, res) => res.json({ job: await service.detail(req.user, req.params.id) })));
    router.get('/jobs/:id/segments', asyncHandler(async (req, res) => res.json(await service.segmentPage(req.user, req.params.id, req.query))));
    router.patch('/jobs/:id/segments/:ordinal', asyncHandler(async (req, res) => {
        const segment = await service.edit(req.user, req.params.id, req.params.ordinal, req.body);
        logAction(req, '修订转写片段', `任务: ${req.params.id}，片段: ${segment.ordinal}，修订: ${segment.revision}`);
        res.json({ segment });
    }));
    router.get('/jobs/:id/segments/:ordinal/revisions', asyncHandler(async (req, res) => {
        res.json({ revisions: await service.history(req.user, req.params.id, req.params.ordinal) });
    }));
    for (const [name, label] of [['retry', '重试音视频转写'], ['cancel', '取消音视频转写']]) {
        router.post(`/jobs/:id/${name}`, asyncHandler(async (req, res) => {
            await service.action(req.user, req.params.id, name);
            logAction(req, label, `任务: ${req.params.id}`);
            res.json({ success: true });
        }));
    }
    router.delete('/jobs/:id', asyncHandler(async (req, res) => {
        await service.action(req.user, req.params.id, 'markDeleted');
        logAction(req, '删除音视频转写任务', `任务: ${req.params.id}`);
        res.json({ success: true });
    }));
    router.get('/jobs/:id/audio', asyncHandler(async (req, res, next) => {
        const filename = await service.preview(req.user, req.params.id);
        res.type('audio/mpeg').sendFile(filename, { cacheControl: false, acceptRanges: true, dotfiles: 'allow' }, error => {
            if (error && !res.headersSent) {
                res.removeHeader('Content-Type');
                next(error);
            }
        });
    }));
    router.get('/jobs/:id/export/:format', asyncHandler(async (req, res) => {
        const output = await service.exported(req.user, req.params.id, req.params.format);
        res.attachment(output.name).type(req.params.format === 'vtt' ? 'text/vtt; charset=utf-8' : 'text/plain; charset=utf-8').send(output.body);
    }));
    router.get('/dictionary', asyncHandler(async (req, res) => {
        const status = req.query.pending === 'true' ? 'pending' : req.query.shared === 'true' ? 'shared' : '';
        res.json(await service.dictionary(req.user, status, req.query));
    }));
    router.delete('/dictionary/:id', asyncHandler(async (req, res) => {
        await service.dictionaryAction(req.user, req.params.id, 'disable');
        logAction(req, '停用转写词条', `词条: ${req.params.id}`);
        res.json({ success: true });
    }));
    router.put('/dictionary/:id/review', asyncHandler(async (req, res) => {
        const decision = req.body?.decision;
        if (!['shared', 'rejected', 'disabled'].includes(decision)) return res.status(400).json({ error: '共享词条审核结论无效。' });
        await service.dictionaryAction(req.user, req.params.id, decision);
        const result = { shared: '通过', rejected: '驳回', disabled: '撤销' }[decision];
        logAction(req, '管理共享转写词条', `词条: ${req.params.id}，处理: ${result}`);
        res.json({ success: true });
    }));
    return router;
}

module.exports = { createTranscriptionRouter };
