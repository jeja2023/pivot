/**
 * server/routes/agent-delivery.js
 * 文档渲染、Web 下载与本机受控交付的 HTTP 入口
 *
 * 落地方案 v1.2 §7.3、§7.5、§7.6、§7.7、§8.1：
 * 1. 路由层只做参数校验、鉴权与响应组装，全部业务规则在 services 层（开发规范第 3 章）；
 * 2. 交付意图只能由用户操作创建，因此这些端点全部要求会话鉴权；
 * 3. 本机写入必须同时满足「用户意图 + 设备身份 + 目录授权 + 一次性令牌」四条件，缺一即拒。
 */
const express = require('express');
const { asyncHandler } = require('../http');
const { createStandaloneArtifact, getAgentArtifactForUser } = require('../services/agent-artifacts');
const { createCodeRendition, normalizeCodeFile } = require('../services/agent-code-renditions');
const {
    createRendition,
    consumeDownloadToken,
    getRenditionForUser,
    issueDownloadToken,
    listRenditionsForArtifact,
    openRenditionContent,
    readRenditionIr
} = require('../services/agent-artifact-renditions');
const { listRendererStatus } = require('../services/document-rendering');
const {
    attestLocalDevice,
    issueDeviceChallenge,
    listLocalDevices,
    registerLocalDevice,
    revokeLocalDevice
} = require('../services/agent-local-devices');
const {
    listDeliveryIntents,
    traceDeliveryChain
} = require('../services/agent-artifact-delivery');
const { buildDeliveryFilename } = require('../services/agent-path-safety');

const CONTROLLED_DELIVERY_RETIRED_PAYLOAD = Object.freeze({
    error: '受控文件交付目录功能已下线，请直接使用下载功能。',
    code: 'CONTROLLED_DELIVERY_RETIRED'
});

function retiredControlledDelivery(_req, res) {
    return res.status(410).json(CONTROLLED_DELIVERY_RETIRED_PAYLOAD);
}

function isAdmin(user) {
    return ['admin', 'root'].includes(String(user?.role || '').toLowerCase());
}

/** 按 RFC 5987 输出 CJK 文件名，避免直接拼原始文件名造成响应头注入。 */
function contentDisposition(filename) {
    const fallback = filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
    return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function createAgentDeliveryRouter({ authMiddleware, logAction, automationLimiter, deviceChallengeLimiter } = {}) {
    const router = express.Router();
    const automationGuard = typeof automationLimiter === 'function' ? automationLimiter : (_req, _res, next) => next();
    const challengeGuard = typeof deviceChallengeLimiter === 'function' ? deviceChallengeLimiter : (_req, _res, next) => next();
    const writeLog = typeof logAction === 'function' ? logAction : () => {};

    // ONLYOFFICE 服务端拉取文件时没有用户浏览器会话；短期票据绑定用户和文件，读取时再次核验权限。
    router.get('/agents/onlyoffice/file', asyncHandler(async (req, res) => {
        // 全局错误处理器也不能将预览票据写入日志。
        req.originalUrl = String(req.originalUrl || req.url).split('?')[0];
        let claims;
        try { claims = require('../services/onlyoffice-preview').verifyReadTicket(req.query.token); }
        catch (_) { return res.status(403).json({ error: '预览凭据无效或已过期。' }); }
        const user = await require('../auth').getUserById(claims.userId);
        if (!user || user.status === 'disabled' || Number(user.token_version || 0) !== Number(claims.tokenVersion)) return res.status(403).json({ error: '预览权限已失效。' });
        const rendition = await getRenditionForUser(claims.renditionId, user);
        if (!rendition || !['docx', 'xlsx'].includes(rendition.format) || rendition.status !== 'ready' || (rendition.expires_at && new Date(rendition.expires_at).getTime() <= Date.now())) return res.status(404).json({ error: '预览文件不可用。' });
        let stream;
        try { ({ stream } = await openRenditionContent(rendition, user)); }
        catch (_) { return res.status(410).json({ error: '预览文件内容不可用。' }); }
        res.setHeader('Content-Type', rendition.mime_type);
        res.setHeader('Content-Length', String(rendition.byte_size));
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        try { await require('node:stream/promises').pipeline(stream, res); } catch (_) { res.destroy(); }
    }));

    router.post('/agents/renditions/:id/onlyoffice-preview', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const rendition = await getRenditionForUser(req.params.id, req.user);
        if (!rendition) return res.status(404).json({ error: '渲染产物不存在或无权访问。' });
        require('../services/tool-chain-observation').trackArtifactResponse(res, rendition, req.user, 'preview_config');
        if (rendition.status !== 'ready' || (rendition.expires_at && new Date(rendition.expires_at).getTime() <= Date.now())) return res.status(410).json({ error: '结果文件尚未就绪或已经过期。' });
        if (!['docx', 'xlsx'].includes(rendition.format)) return res.status(400).json({ error: '当前格式不支持文档预览。' });
        const config = require('../services/onlyoffice-preview').createPreviewConfig(rendition, req.user);
        res.setHeader('Cache-Control', 'no-store');
        res.json({ success: true, onlyoffice: config });
    }));

    // ── 渲染器状态 ──────────────────────────────────────────────────────────
    router.get('/agents/renderers', authMiddleware, asyncHandler(async (_req, res) => {
        res.json({ data: listRendererStatus() });
    }));

    // ── 渲染产物 ────────────────────────────────────────────────────────────
    router.post('/agents/chat-office-renditions', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const result = await require('../services/chat-office-renditions').createChatOfficeRendition(req.user, req.body || {});
        writeLog(req, '导出对话文稿', `消息编号 ${req.body.messageId}，文件编号 ${result.rendition.id}，格式 ${result.rendition.format}`);
        res.status(result.reused ? 200 : 201).json({ success: true, ...result });
    }));

    router.post('/agents/code-renditions', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const body = req.body || {};
        // 代码文件由用户在代码块工具栏点击保存时创建；模型不能调用此接口创建交付意图。
        const normalized = normalizeCodeFile({
            filename: body.filename,
            language: body.language,
            content: body.content
        });
        const artifact = await createStandaloneArtifact(req.user, {
            type: 'code',
            title: normalized.filename,
            content: normalized.content,
            preserveWhitespace: true,
            note: '用户从代码块发起的受控文件保存'
        });
        const result = await createCodeRendition({
            user: req.user,
            artifactId: artifact.id,
            filename: normalized.filename,
            language: normalized.format,
            content: normalized.content,
            toolCallId: `user:${req.user.id}:code:${artifact.id}`
        });
        writeLog(req, '创建受控代码文件产物', `产物ID: ${artifact.id}，格式: ${normalized.format}`);
        res.status(result.reused ? 200 : 201).json({
            success: true,
            artifact: { id: artifact.id, title: normalized.filename, type: 'code' },
            rendition: result.rendition,
            reused: result.reused
        });
    }));

    router.get('/agents/artifacts/:id/renditions', authMiddleware, asyncHandler(async (req, res) => {
        const rows = await listRenditionsForArtifact(req.params.id, req.user);
        if (!rows) return res.status(404).json({ error: '产物不存在或无权访问。' });
        res.json({ data: rows });
    }));

    router.post('/agents/artifacts/:id/renditions', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const artifact = await getAgentArtifactForUser(req.params.id, req.user);
        if (!artifact) return res.status(404).json({ error: '产物不存在或无权访问。' });
        const ir = req.body?.ir;
        if (!ir || typeof ir !== 'object' || Array.isArray(ir)) return res.status(400).json({ error: '请提供 Document IR 对象。' });
        const format = String(req.body?.format || '').trim().toLowerCase();
        if (!format) return res.status(400).json({ error: '请指定渲染格式。' });
        const result = await createRendition({
            user: req.user,
            artifactId: artifact.id,
            runId: artifact.run_id,
            // 用户在前端主动渲染时没有 Agent 工具调用，使用确定性的用户操作标识维持审计链。
            toolCallId: String(req.body?.toolCallId || `user:${req.user.id}:artifact:${artifact.id}`),
            ir,
            format
        });
        writeLog(req, '渲染 Agent 产物', `产物ID: ${artifact.id}，格式: ${format}，复用: ${result.reused ? '是' : '否'}`);
        res.status(result.reused ? 200 : 201).json({ success: true, rendition: result.rendition, reused: result.reused });
    }));

    router.get('/agents/renditions/:id/ir', authMiddleware, asyncHandler(async (req, res) => {
        const rendition = await getRenditionForUser(req.params.id, req.user);
        if (!rendition) return res.status(404).json({ error: '渲染产物不存在或无权访问。' });
        res.json({ success: true, ir: await readRenditionIr(rendition, req.user), irDigest: rendition.ir_digest });
    }));

    // 此视图从已授权版本的 IR 重新生成，只读且不创建新的交付文件。
    router.get('/agents/renditions/:id/document-preview', authMiddleware, asyncHandler(async (req, res) => {
        const rendition = await getRenditionForUser(req.params.id, req.user);
        if (!rendition) return res.status(404).json({ error: '渲染产物不存在或无权访问。' });
        require('../services/tool-chain-observation').trackArtifactResponse(res, rendition, req.user, 'preview');
        if (rendition.status !== 'ready' || (rendition.expires_at && new Date(rendition.expires_at).getTime() <= Date.now())) {
            return res.status(410).json({ error: '结果文件尚未就绪或已经过期。' });
        }
        if (rendition.format !== 'docx') return res.status(400).json({ error: '当前格式不支持文档预览。' });
        const ir = await readRenditionIr(rendition, req.user);
        const rendered = await require('../services/document-rendering').renderDocumentIr(ir, 'html');
        res.setHeader('Cache-Control', 'no-store');
        res.json({ success: true, html: rendered.buffer.toString('utf8'), imagePlaceholders: ir.blocks.some(block => block.type === 'image') });
    }));

    router.get('/agents/renditions/:id/image-preview', authMiddleware, asyncHandler(async (req, res) => {
        if (!/^[1-9]\d{0,18}$/u.test(req.params.id)) return res.status(404).json({ error: '图形不存在或无权访问。' });
        const rendition = await getRenditionForUser(req.params.id, req.user);
        if (rendition?.format !== 'svg' || rendition.mime_type !== 'image/svg+xml') {
            return res.status(404).json({ error: '图形不存在或无权访问。' });
        }
        if (rendition.status !== 'ready' || (rendition.expires_at && new Date(rendition.expires_at).getTime() <= Date.now())) {
            return res.status(410).json({ error: '图形尚未就绪或已经过期。' });
        }
        const { stream } = await openRenditionContent(rendition, req.user);
        require('../services/tool-chain-observation').trackArtifactResponse(res, rendition, req.user, 'preview');
        res.setHeader('Content-Type', 'image/svg+xml');
        res.setHeader('Content-Length', String(rendition.byte_size));
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
        try { await require('node:stream/promises').pipeline(stream, res); } catch (_) { res.destroy(); }
    }));

    router.post('/agents/renditions/:id/download-token', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const issued = await issueDownloadToken(req.user, req.params.id, { deviceId: req.body?.deviceId || null });
        if (!issued) return res.status(404).json({ error: '渲染产物不存在或无权访问。' });
        res.status(201).json({ success: true, ...issued });
    }));

    router.get('/agents/renditions/:id/download', authMiddleware, asyncHandler(async (req, res) => {
        const token = String(req.query.token || '').trim();
        if (!token) return res.status(400).json({ error: '缺少下载令牌。' });
        if (req.query.deviceId) return retiredControlledDelivery(req, res);
        const rendition = await consumeDownloadToken(req.user, token, { deviceId: null });
        if (!rendition) return res.status(404).json({ error: '文件已不可访问，请刷新结果后重试。' });
        require('../services/tool-chain-observation').trackArtifactResponse(res, rendition, req.user, 'download');
        if (String(rendition.id) !== String(req.params.id)) {
            return res.status(403).json({ error: '下载令牌与产物不匹配。' });
        }
        const artifact = await getAgentArtifactForUser(rendition.artifact_id, req.user);
        const filename = buildDeliveryFilename(artifact?.title || `产物-${rendition.artifact_id}`, rendition.format);
        const { stream } = await openRenditionContent(rendition, req.user);
        res.setHeader('Content-Type', rendition.mime_type);
        res.setHeader('Content-Length', String(rendition.byte_size));
        res.setHeader('Content-Disposition', contentDisposition(filename));
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Content-Digest', `sha256:${rendition.content_digest}`);
        res.setHeader('Cache-Control', 'no-store');
        const { pipeline } = require('node:stream/promises');
        try {
            await pipeline(stream, res);
        } catch (error) {
            if (!res.headersSent) res.status(500).json({ error: '读取渲染产物失败。' });
            else res.destroy(error);
        }
    }));

    // ── 本机设备身份 ────────────────────────────────────────────────────────
    router.post('/agents/local-devices/challenge', authMiddleware, challengeGuard, asyncHandler(async (req, res) => {
        const challenge = await issueDeviceChallenge(req.user, {
            purpose: req.body?.purpose,
            deviceId: req.body?.deviceId,
            userAgent: req.get?.('user-agent') || req.headers?.['user-agent'] || ''
        });
        res.status(201).json({ success: true, ...challenge });
    }));

    router.get('/agents/local-devices', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ data: await listLocalDevices(req.user) });
    }));

    router.post('/agents/local-devices', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const device = await registerLocalDevice(req.user, req.body || {});
        if (device.registration_type === 'created' || device.is_new) {
            writeLog(req, '注册本机交付设备', `设备: ${device.device_id}，密钥指纹: ${device.key_fingerprint}`);
        } else if (device.registration_type === 'rotated') {
            writeLog(req, '轮换本机交付设备密钥', `设备: ${device.device_id}，密钥指纹: ${device.key_fingerprint}`);
        } else if (device.registration_type === 'reactivated') {
            writeLog(req, '重新启用本机交付设备', `设备: ${device.device_id}，密钥指纹: ${device.key_fingerprint}`);
        }
        res.status(device.is_new ? 201 : 200).json({ success: true, device });
    }));

    router.post('/agents/local-devices/:deviceId/attest', authMiddleware, asyncHandler(async (req, res) => {
        const device = await attestLocalDevice(req.user, { ...(req.body || {}), deviceId: req.params.deviceId });
        res.json({ success: true, device });
    }));

    router.delete('/agents/local-devices/:deviceId', authMiddleware, automationGuard, asyncHandler(async (req, res) => {
        const device = await revokeLocalDevice(req.user, req.params.deviceId);
        if (!device) return res.status(404).json({ error: '设备不存在或无权操作。' });
        writeLog(req, '撤销本机交付设备', `设备: ${req.params.deviceId}`);
        res.json({ success: true, device });
    }));

    router.get('/agents/local-devices/:deviceId/output-grants', authMiddleware, retiredControlledDelivery);
    router.post('/agents/local-devices/:deviceId/output-grants', authMiddleware, retiredControlledDelivery);
    router.delete('/agents/output-grants/:grantId', authMiddleware, retiredControlledDelivery);

    // ── 交付审计只读反查与已下线写路径 ─────────────────────────────────────
    router.get('/agents/deliveries', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ data: await listDeliveryIntents(req.user, { limit: req.query.limit }) });
    }));

    router.get('/agents/deliveries/trace', authMiddleware, asyncHandler(async (req, res) => {
        if (!isAdmin(req.user)) return res.status(403).json({ error: '只有管理员可以反查交付链。' });
        const rows = await traceDeliveryChain(req.user, {
            runId: req.query.runId,
            contentDigest: req.query.contentDigest,
            pathHint: req.query.pathHint,
            intentId: req.query.intentId,
            limit: req.query.limit
        });
        res.json({ data: rows });
    }));

    router.post('/agents/deliveries', authMiddleware, retiredControlledDelivery);
    router.post('/agents/deliveries/claim', authMiddleware, retiredControlledDelivery);
    router.post('/agents/deliveries/reclaim', authMiddleware, retiredControlledDelivery);
    router.post('/agents/deliveries/:id/confirm', authMiddleware, retiredControlledDelivery);
    router.post('/agents/deliveries/:id/fail', authMiddleware, retiredControlledDelivery);
    router.delete('/agents/deliveries/:id', authMiddleware, retiredControlledDelivery);

    return router;
}

module.exports = { createAgentDeliveryRouter };
