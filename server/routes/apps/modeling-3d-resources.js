'use strict';

const { asyncHandler } = require('../../http');
const { keys } = require('../../../client/common/sandbox-model-scene');
const assets = require('../../services/modeling-3d-assets');
const renders = require('../../services/modeling-3d-renders');
const rateLimit = require('express-rate-limit');
const { createRateLimitStore } = require('../../services/rate-limit-store');

module.exports = function registerResources(router, root, limit, logAction) {
    // 一次合法打开可能请求 32 个代理和多批地形，不能挤占助手、渲染和取消的额度。
    const previews = rateLimit({ store: createRateLimitStore('http:model-preview'), windowMs: 60000, max: 240,
        keyGenerator: req => 'user_' + req.user.id, message: { error: '预览请求较多，请稍后重新取景。' } });
    router.get(root + '/assets', asyncHandler(async (req, res) => {
        res.json(await assets.catalog(req.user, req.query.page));
    }));
    router.get(root + '/sets/1/:model', previews, asyncHandler(async (req, res) => {
        const data = await require('../../services/modeling-3d-film').readPiece(req.params.model, 1);
        res.set('X-Content-Type-Options', 'nosniff').set('X-Content-SHA256', assets.sha(data)).type('model/gltf-binary').send(data);
    }));
    router.get(root + '/lighting/1/:model', previews, asyncHandler(async (req, res) => {
        const data = await require('../../services/modeling-3d-film').readPiece(req.params.model, 1, true);
        res.set('X-Content-Type-Options', 'nosniff').set('X-Content-SHA256', assets.sha(data)).type('application/octet-stream').send(data);
    }));
    router.post(root + '/preview', previews, asyncHandler(async (req, res) => {
        const result = await assets.preview(req.user, req.body);
        if (!req.body.tiles) logAction(req, '读取三维代理', req.body.assetId + ' 第 ' + req.body.version + ' 版');
        else logAction(req, '读取三维地形区块', req.body.assetId + ' 第 ' + req.body.version + ' 版，共 ' + req.body.tiles.length + ' 块');
        if (!result.data) return res.json(result);
        res.set('X-Content-Type-Options', 'nosniff');
        if (result.stats) res.set('X-Model-Stats', JSON.stringify(result.stats));
        res.type(result.mime).send(result.data);
    }));
    router.get(root + '/renders', asyncHandler(async (req, res) => {
        res.json(await renders.list(req.user, req.query.projectId, req.query.page));
    }));
    router.post(root + '/renders', limit, asyncHandler(async (req, res) => {
        const job = await renders.submit(req.user, req.body);
        logAction(req, '提交服务器三维渲染', job.id);
        res.json(job);
    }));
    for (const action of ['cancel', 'retry']) router.post(root + '/renders/:id/' + action, limit, asyncHandler(async (req, res) => {
        keys(req.body ?? {}, []);
        const job = await renders.control(req.user, req.params.id, action);
        logAction(req, action === 'cancel' ? '取消服务器三维渲染' : '重试服务器三维渲染', job.id);
        res.json(job);
    }));
    router.get(root + '/renders/:id/result', limit, asyncHandler(async (req, res) => {
        const value = await renders.result(req.user, req.params.id);
        logAction(req, '下载三维渲染结果', req.params.id);
        res.set('X-Content-Type-Options', 'nosniff').set('X-Content-SHA256', value.digest)
            .attachment('Pivot-' + req.params.id + '.' + value.format)
            .type(value.format === 'mp4' ? 'video/mp4' : value.format === 'png' ? 'image/png' : 'image/x-exr').send(value.data);
    }));
};
