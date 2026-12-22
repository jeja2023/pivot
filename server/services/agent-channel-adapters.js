const crypto = require('crypto');
const net = require('net');
const tls = require('tls');
const { query, queryOne, execute } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { safeJsonRequest } = require('./safe-http-client');
const { assertSafeMcpOutboundUrl, createSafeHttpAgentsForUser } = require('../security');
const { resolveCredentialSecret } = require('./workflow-credentials');
const { publishUserEvent } = require('./realtime-events');
const { buildImPayload, sendIm, validateImTarget } = require('./builtin-mcp-im');

const MAX_ATTEMPTS = 6;
const MAX_BODY_CHARS = 20000;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const DELIVERY_CLAIM_LEASE_MS = Math.max(30_000, Number.parseInt(process.env.AGENT_CHANNEL_DELIVERY_CLAIM_LEASE_MS || '60000', 10) || 60_000);

function parseJson(value, fallback = {}) {
    if (value && typeof value === 'object') return value;
    try { return JSON.parse(String(value || '')); } catch (_) { return fallback; }
}

function normalizeAttachments(value) {
    const items = Array.isArray(value) ? value : [];
    return items.slice(0, 20).map(item => ({
        name: String(item?.name || '').slice(0, 255),
        url: String(item?.url || '').slice(0, 2000),
        contentType: String(item?.contentType || item?.content_type || '').slice(0, 120),
        bytes: Math.max(0, Number(item?.bytes || 0)),
        sha256: String(item?.sha256 || '').slice(0, 128),
        contentBase64: String(item?.contentBase64 || item?.content_base64 || '').slice(0, 2 * 1024 * 1024)
    })).filter(item => item.name && item.url && item.bytes <= MAX_ATTACHMENT_BYTES);
}

function backoff(attempt) {
    return Math.min(60 * 60 * 1000, 1000 * (2 ** Math.min(Math.max(attempt - 1, 0), 10)) + Math.floor(Math.random() * 500));
}

function deliveryIdempotencyKey(input = {}) {
    return String(input.idempotencyKey || input.idempotency_key || `delivery:${input.eventType || 'event'}:${input.sourceId || input.runId || crypto.randomUUID()}`).slice(0, 255);
}

function serializeChannelDelivery(row = {}) {
    const interaction = parseJson(row.interaction, {});
    // 不把 Gateway 加密目标、回调 nonce 或其它内部投递字段交给浏览器。
    delete interaction.outboundTargetEncrypted;
    return {
        id: Number(row.id),
        bindingId: row.binding_id,
        runId: row.run_id || interaction.runId || null,
        eventType: row.event_type || '',
        subject: row.subject || '',
        status: row.status || '',
        attempts: Number(row.attempts || 0),
        lastError: String(row.last_error || '').slice(0, 600),
        nextAttemptAt: row.next_attempt_at || null,
        deliveredAt: row.delivered_at || null,
        deadLetteredAt: row.dead_lettered_at || null,
        createdAt: row.created_at || null,
        updatedAt: row.updated_at || null,
        interaction
    };
}

async function listChannelDeliveriesForUser(user, options = {}) {
    const status = String(options.status || 'all').trim();
    const limit = Math.max(1, Math.min(Number.parseInt(options.limit, 10) || 50, 200));
    const params = [user.id];
    const where = ['d.user_id = ?'];
    if (['queued', 'delivering', 'delivered', 'dead_letter'].includes(status)) {
        where.push('d.status = ?');
        params.push(status);
    }
    if (options.runId) {
        where.push("COALESCE(d.interaction->>'runId', '') = ?");
        params.push(String(options.runId));
    }
    const rows = await query(`
        SELECT d.*
        FROM agent_channel_deliveries d
        WHERE ${where.join(' AND ')}
        ORDER BY d.created_at DESC, d.id DESC
        LIMIT ?
    `, [...params, limit]);
    return rows.map(serializeChannelDelivery);
}

async function retryChannelDeliveryForUser(deliveryId, user) {
    const id = Number.parseInt(deliveryId, 10);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const row = await queryOne('SELECT * FROM agent_channel_deliveries WHERE id = ? AND user_id = ?', [id, user.id]);
    if (!row) return null;
    if (parseJson(row.interaction, {}).taskEffectId) throw Object.assign(new Error('该操作需在原任务核对回执，不能重复发送。'), { status: 409, code: 'AGENT_RECEIPT_REVIEW_REQUIRED' });
    if (!['dead_letter', 'queued'].includes(String(row.status || ''))) {
        const error = new Error('仅失败或等待中的投递可手动重试。');
        error.status = 409;
        error.code = 'CHANNEL_DELIVERY_RETRY_STATE_INVALID';
        throw error;
    }
    const now = getBeijingTimestamp();
    const updated = await execute(`
        UPDATE agent_channel_deliveries
        SET status = 'queued', attempts = CASE WHEN status = 'dead_letter' THEN 0 ELSE attempts END,
            next_attempt_at = ?, last_error = '', dead_lettered_at = NULL,
            claim_token = NULL, claim_expires_at = NULL, updated_at = ?
        WHERE id = ? AND user_id = ? AND status IN ('dead_letter','queued')
          AND EXISTS (SELECT 1 FROM agent_channel_bindings b WHERE b.id = agent_channel_deliveries.binding_id AND b.status = 'active')
    `, [now, now, id, user.id]);
    if (!updated) throw Object.assign(new Error('投递状态已变化或渠道已停用，请刷新后重试。'), { status: 409 });
    const retry = await deliverChannelDelivery(id);
    return serializeChannelDelivery(retry || await queryOne('SELECT * FROM agent_channel_deliveries WHERE id = ? AND user_id = ?', [id, user.id]));
}

function gatewayOutboundTarget(binding, interaction = {}) {
    const encrypted = String(interaction.outboundTargetEncrypted || '').trim();
    if (!encrypted) return '';
    return require('./agent-channel-gateway').decryptOutboundTarget(binding.id, encrypted);
}

function outboundInteractionForProvider(interaction = {}) {
    const safe = { ...(interaction && typeof interaction === 'object' ? interaction : {}) };
    delete safe.outboundTargetEncrypted;
    return safe;
}

async function enqueueChannelDelivery(user, input = {}, executor = { queryOne }) {
    const binding = await executor.queryOne("SELECT * FROM agent_channel_bindings WHERE id = ? AND user_id = ? AND status = 'active'", [String(input.bindingId || ''), user.id]);
    if (!binding) return null;
    if (input.interaction?.analysisSource) await require('./data-analysis/bi/tools').assertModelDelivery({ sender: user, runId: input.interaction.analysisSource.runId, recipientUserIds: input.interaction.analysisSource.recipientUserIds, channelType: binding.channel_type });
    const bindingConfig = parseJson(binding.config, {});
    const requestedPlatform = String(input.platform || input.interaction?.platform || '').trim().toLowerCase();
    const boundPlatform = String(bindingConfig.platform || '').trim().toLowerCase();
    if (requestedPlatform && requestedPlatform !== boundPlatform) {
        const error = new Error('通知节点选择的平台与渠道绑定不一致。');
        error.code = 'CHANNEL_PLATFORM_MISMATCH';
        error.status = 400;
        throw error;
    }
    if (input.requirePlatform === true && !['wecom', 'feishu', 'dingtalk'].includes(boundPlatform)) {
        const error = new Error('通知节点只能使用企业微信、飞书或钉钉的受控渠道绑定。');
        error.code = 'CHANNEL_PLATFORM_REQUIRED';
        error.status = 400;
        throw error;
    }
    const attachments = normalizeAttachments(input.attachments);
    if (attachments.some(item => item.bytes > MAX_ATTACHMENT_BYTES)) throw Object.assign(new Error('附件超过渠道允许的大小。'), { status: 413, code: 'CHANNEL_ATTACHMENT_TOO_LARGE' });
    const key = deliveryIdempotencyKey(input);
    const now = getBeijingTimestamp();
    const interaction = {
        ...(input.interaction && typeof input.interaction === 'object' ? input.interaction : {}),
        ...(input.runId ? { runId: String(input.runId).slice(0, 128) } : {}),
        ...(boundPlatform ? { platform: boundPlatform } : {})
    };
    const row = await executor.queryOne(`INSERT INTO agent_channel_deliveries (binding_id, user_id, tenant_id, idempotency_key, event_type, subject, body, attachments, interaction, status, attempts, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?) ON CONFLICT(binding_id, idempotency_key) DO UPDATE SET updated_at = agent_channel_deliveries.updated_at RETURNING id`, [binding.id, user.id, binding.tenant_id || user.tenant_id || input.tenantId || null, key, String(input.eventType || 'agent.event').slice(0, 80), String(input.subject || '').slice(0, 255), String(input.body || '').slice(0, MAX_BODY_CHARS), JSON.stringify(attachments), JSON.stringify(interaction), now, now, now]);
    const delivery = await executor.queryOne('SELECT * FROM agent_channel_deliveries WHERE id = ?', [row?.id]);
    if (delivery) delivery.bindingPlatform = boundPlatform;
    return delivery;
}

function chunkText(body, limit = 3500) {
    const text = String(body || '');
    const chunks = [];
    for (let index = 0; index < text.length; index += limit) chunks.push(text.slice(index, index + limit));
    return chunks.length ? chunks : [''];
}

async function deliverWebhook(binding, delivery, user) {
    const config = parseJson(binding.config, {});
    const url = String(config.url || '').trim();
    if (!url) throw Object.assign(new Error('Webhook 渠道缺少 URL。'), { code: 'CHANNEL_URL_MISSING' });
    await assertSafeMcpOutboundUrl(url, user);
    const interaction = parseJson(delivery.interaction, {});
    const outboundTarget = gatewayOutboundTarget(binding, interaction);
    if (interaction.source === 'channel_gateway' && !outboundTarget) throw Object.assign(new Error('Webhook 渠道缺少受保护的回复目标。'), { code: 'CHANNEL_GATEWAY_TARGET_MISSING' });
    const providerInteraction = outboundInteractionForProvider(interaction);
    const chunks = chunkText(delivery.body, Number(config.chunkSize || 3500));
    for (let index = 0; index < chunks.length; index += 1) {
        await safeJsonRequest({ method: 'post', url, data: { eventType: delivery.event_type, subject: delivery.subject, body: chunks[index], chunkIndex: index, chunkTotal: chunks.length, idempotencyKey: `${delivery.idempotency_key}:${index}`, attachments: parseJson(delivery.attachments, []), ...(outboundTarget ? { target: outboundTarget } : {}), interaction: providerInteraction }, user, assertUrl: assertSafeMcpOutboundUrl, headers: config.headers || {}, timeout: Math.min(Number(config.timeoutMs || 15000), 30000), createAgents: targetUser => createSafeHttpAgentsForUser(targetUser, { allowPrivateEnv: 'ALLOW_PRIVATE_MCP_URLS', allowExplicitLoopbackForAdmin: true }), validateStatus: status => status >= 200 && status < 300 });
    }
}

async function deliverEmail(binding, delivery, user) {
    const config = parseJson(binding.config, {});
    const endpoint = String(config.endpoint || '').trim();
    if (endpoint) {
        await assertSafeMcpOutboundUrl(endpoint, user);
        return safeJsonRequest({ method: 'post', url: endpoint, data: { to: binding.channel_key, subject: delivery.subject, text: delivery.body, attachments: parseJson(delivery.attachments, []), idempotencyKey: delivery.idempotency_key }, user, assertUrl: assertSafeMcpOutboundUrl, headers: config.headers || {}, timeout: 30000, createAgents: targetUser => createSafeHttpAgentsForUser(targetUser, { allowPrivateEnv: 'ALLOW_PRIVATE_MCP_URLS', allowExplicitLoopbackForAdmin: true }), validateStatus: status => status >= 200 && status < 300 });
    }
    const host = String(config.host || '').trim();
    const port = Number(config.port || (config.secure ? 465 : 587));
    const from = String(config.from || '').trim();
    if (!host || !from) throw Object.assign(new Error('邮件渠道需要 endpoint 或 SMTP host/from。'), { code: 'CHANNEL_EMAIL_ENDPOINT_MISSING' });
    if (config.secure !== true) throw Object.assign(new Error('直接 SMTP 渠道必须启用 TLS；非 TLS 邮件请配置受控 HTTPS endpoint。'), { code: 'CHANNEL_SMTP_TLS_REQUIRED' });
    if (port !== 465) throw Object.assign(new Error('直接 SMTP 渠道当前只允许 implicit TLS 的 465 端口；587 请配置受控 HTTPS endpoint。'), { code: 'CHANNEL_SMTP_PORT_INVALID' });
    await assertSafeMcpOutboundUrl(`https://${host}:${port}`, user);
    const credential = binding.credential_ref ? await resolveCredentialSecret(binding.credential_ref, user) : null;
    if (config.authUser && !credential) throw Object.assign(new Error('SMTP 渠道凭据引用不可用。'), { code: 'CHANNEL_EMAIL_CREDENTIAL_MISSING' });
    await sendSmtpMessage({ host, port, secure: config.secure === true, user: String(config.authUser || ''), password: credential?.value || '', from, to: binding.channel_key, subject: delivery.subject, body: delivery.body, attachments: parseJson(delivery.attachments, []) });
}

function smtpLine(value) { return `${String(value || '').replace(/[\r\n]/g, ' ').slice(0, 1000)}\r\n`; }
function sendSmtpMessage(options = {}) {
    return new Promise((resolve, reject) => {
        const socket = options.secure ? tls.connect({ host: options.host, port: options.port, rejectUnauthorized: true }) : net.connect({ host: options.host, port: options.port });
        let buffer = '';
        let step = 0;
        let settled = false;
        const finish = error => { if (settled) return; settled = true; socket.end(); error ? reject(error) : resolve(); };
        const fail = message => finish(Object.assign(new Error(message), { code: 'CHANNEL_SMTP_ERROR' }));
        const send = command => socket.write(command);
        socket.setTimeout(30000, () => fail('SMTP 连接超时。'));
        socket.on('error', error => finish(error));
        socket.on('data', chunk => {
            buffer += chunk.toString();
            if (!buffer.includes('\r\n')) return;
            const lines = buffer.split('\r\n');
            buffer = lines.pop();
            const line = lines[lines.length - 1] || '';
            const code = Number.parseInt(line.slice(0, 3), 10);
            if (code >= 400) return fail(`SMTP 服务拒绝请求：${line}`);
            if (step === 0) { step = 1; send('EHLO pivot.local\r\n'); return; }
            if (step === 1) { step = options.user ? 2 : 4; return send(options.user ? 'AUTH LOGIN\r\n' : `MAIL FROM:<${options.from}>\r\n`); }
            if (step === 2) { step = 3; return send(`${Buffer.from(options.user).toString('base64')}\r\n`); }
            if (step === 3) { step = 4; return send(`${Buffer.from(options.password).toString('base64')}\r\n`); }
            if (step === 4) { step = 5; return send(`RCPT TO:<${options.to}>\r\n`); }
            if (step === 5) { step = 6; return send('DATA\r\n'); }
            if (step === 6) {
                step = 7;
                const boundary = `pivot_${crypto.randomBytes(8).toString('hex')}`;
                const attachments = (options.attachments || []).filter(item => item.contentBase64).map(item => `--${boundary}\r\nContent-Type: ${item.contentType || 'application/octet-stream'}; name="${String(item.name).replace(/"/g, '')}"\r\nContent-Disposition: attachment; filename="${String(item.name).replace(/"/g, '')}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${item.contentBase64}\r\n`).join('');
                const message = `From: ${smtpLine(options.from)}To: ${smtpLine(options.to)}Subject: ${smtpLine(options.subject)}MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${String(options.body || '').replace(/\r?\n/g, '\r\n')}\r\n${attachments}--${boundary}--\r\n.\r\n`;
                return send(message);
            }
            if (step === 7) finish();
        });
    });
}

async function deliverIm(binding, delivery, user) {
    const config = parseJson(binding.config, {});
    const platform = String(config.platform || '').trim().toLowerCase();
    if (['wecom', 'feishu', 'dingtalk'].includes(platform)) {
        return deliverPlatformIm(binding, delivery, user, platform);
    }
    if (config.driver === 'builtinIm' || config.driver === 'pivot-im') {
        const targetType = String(config.targetType || 'user').toLowerCase() === 'group' ? 'group' : 'user';
        const target = validateImTarget({ ...config, defaultTarget: binding.channel_key }, binding.channel_key, targetType);
        const credential = binding.credential_ref ? await resolveCredentialSecret(binding.credential_ref, user) : null;
        const chunks = chunkText(delivery.body, Number(config.chunkSize || 3000));
        for (let index = 0; index < chunks.length; index += 1) {
            await sendIm(config, credential?.value || '', buildImPayload(config, { target, targetType, title: delivery.subject, message: chunks[index], chunkIndex: index, chunkTotal: chunks.length, idempotencyKey: `${delivery.idempotency_key}:${index}` }, user), user);
        }
        return;
    }
    const endpoint = String(config.endpoint || '').trim();
    if (!endpoint) throw Object.assign(new Error('IM 渠道缺少受控发送端点。'), { code: 'CHANNEL_IM_ENDPOINT_MISSING' });
    await assertSafeMcpOutboundUrl(endpoint, user);
    const interaction = parseJson(delivery.interaction, {});
    const outboundTarget = gatewayOutboundTarget(binding, interaction);
    const target = String(outboundTarget || binding.channel_key || '').trim();
    if (interaction.source === 'channel_gateway' && !outboundTarget) throw Object.assign(new Error('IM 渠道缺少受保护的回复目标。'), { code: 'CHANNEL_IM_TARGET_MISSING' });
    const chunks = chunkText(delivery.body, Number(config.chunkSize || 3000));
    const providerInteraction = outboundInteractionForProvider(interaction);
    for (let index = 0; index < chunks.length; index += 1) await safeJsonRequest({ method: 'post', url: endpoint, data: { target, title: delivery.subject, message: chunks[index], chunkIndex: index, chunkTotal: chunks.length, idempotencyKey: `${delivery.idempotency_key}:${index}`, interaction: providerInteraction }, user, assertUrl: assertSafeMcpOutboundUrl, createAgents: targetUser => createSafeHttpAgentsForUser(targetUser, { allowPrivateEnv: 'ALLOW_PRIVATE_MCP_URLS', allowExplicitLoopbackForAdmin: true }), headers: config.headers || {}, timeout: 30000, validateStatus: status => status >= 200 && status < 300 });
}

function appendQuery(url, values = {}) {
    const parsed = new URL(url);
    Object.entries(values).forEach(([key, value]) => parsed.searchParams.set(key, String(value)));
    return parsed.toString();
}

function buildPlatformImPayload(platform, delivery, config = {}) {
    const interaction = parseJson(delivery.interaction, {});
    const format = String(interaction.format || config.format || 'text').toLowerCase() === 'markdown' ? 'markdown' : 'text';
    const body = String(delivery.body || '').slice(0, 20000);
    const subject = String(delivery.subject || '').slice(0, 255);
    if (platform === 'wecom') {
        if (format === 'markdown') return { msgtype: 'markdown', markdown: { content: body } };
        return { msgtype: 'text', text: { content: body, ...(Array.isArray(config.mentionedList) ? { mentioned_list: config.mentionedList.slice(0, 100) } : {}) } };
    }
    if (platform === 'feishu') {
        if (format === 'markdown') return { msg_type: 'post', content: { post: { zh_cn: { title: subject, content: [[{ tag: 'text', text: body }]] } } } };
        return { msg_type: 'text', content: { text: subject ? `${subject}\n${body}` : body } };
    }
    if (format === 'markdown') return { msgtype: 'markdown', markdown: { title: subject || 'Pivot 工作流通知', text: body }, ...(config.at && typeof config.at === 'object' ? { at: config.at } : {}) };
    return { msgtype: 'text', text: { content: subject ? `${subject}\n${body}` : body }, ...(config.at && typeof config.at === 'object' ? { at: config.at } : {}) };
}

async function deliverPlatformIm(binding, delivery, user, platform) {
    const config = parseJson(binding.config, {});
    const endpoint = String(config.url || config.endpoint || '').trim();
    if (!endpoint) throw Object.assign(new Error(`${platform} 通知渠道缺少 Webhook URL。`), { code: 'CHANNEL_PLATFORM_URL_MISSING' });
    const credential = binding.credential_ref ? await resolveCredentialSecret(binding.credential_ref, user) : null;
    let url = endpoint;
    if (platform === 'dingtalk' && credential?.value) {
        const timestamp = Date.now();
        const sign = crypto.createHmac('sha256', credential.value).update(`${timestamp}\n${credential.value}`).digest('base64');
        url = appendQuery(endpoint, { timestamp, sign });
    }
    await assertSafeMcpOutboundUrl(url, user);
    const payload = buildPlatformImPayload(platform, delivery, config);
    return safeJsonRequest({
        method: 'post',
        url,
        data: payload,
        user,
        assertUrl: assertSafeMcpOutboundUrl,
        createAgents: targetUser => createSafeHttpAgentsForUser(targetUser, { allowPrivateEnv: 'ALLOW_PRIVATE_MCP_URLS', allowExplicitLoopbackForAdmin: true }),
        headers: { 'Content-Type': 'application/json', ...(config.headers && typeof config.headers === 'object' ? config.headers : {}) },
        timeout: Math.min(Number(config.timeoutMs || 30000), 30000),
        validateStatus: status => status >= 200 && status < 300
    });
}

async function reclaimExpiredChannelDeliveryClaims() {
    const now = getBeijingTimestamp();
    return await execute(`
        UPDATE agent_channel_deliveries
        SET status = CASE WHEN interaction->>'taskEffectId' IS NULL THEN 'queued' ELSE 'dead_letter' END,
            dead_lettered_at = CASE WHEN interaction->>'taskEffectId' IS NULL THEN NULL ELSE NOW() END,
            last_error = CASE WHEN interaction->>'taskEffectId' IS NULL THEN last_error ELSE '发送租约已失效，回执待人工核对。' END,
            claim_token = NULL, claim_expires_at = NULL, updated_at = ?
        WHERE status = 'delivering' AND claim_expires_at IS NOT NULL AND claim_expires_at <= NOW()
    `, [now]);
}

async function claimChannelDelivery(deliveryId, claimToken = crypto.randomUUID()) {
    const token = String(claimToken || '').trim().slice(0, 128);
    if (!token) throw new Error('渠道投递认领令牌不能为空。');
    const now = getBeijingTimestamp();
    return await queryOne(`
        UPDATE agent_channel_deliveries
        SET status = 'delivering', claim_token = ?, claim_expires_at = ?, updated_at = ?
        WHERE id = ? AND status = 'queued' AND next_attempt_at <= NOW()
          AND EXISTS (SELECT 1 FROM agent_channel_bindings b WHERE b.id = agent_channel_deliveries.binding_id
              AND b.user_id = agent_channel_deliveries.user_id AND b.status = 'active')
        RETURNING *
    `, [token, getBeijingTimestamp(new Date(Date.now() + DELIVERY_CLAIM_LEASE_MS)), now, deliveryId]);
}

async function deliverChannelDelivery(deliveryId, options = {}) {
    const claimToken = String(options.claimToken || crypto.randomUUID()).trim().slice(0, 128);
    const claimed = await claimChannelDelivery(deliveryId, claimToken);
    if (!claimed) return null;
    const loadedDelivery = await queryOne('SELECT d.*, b.status AS binding_status, b.updated_at::text AS binding_stamp, b.channel_type, b.channel_key, b.credential_ref, b.config, b.notification_policy FROM agent_channel_deliveries d JOIN agent_channel_bindings b ON b.id = d.binding_id WHERE d.id = ?', [claimed.id]);
    // 外键正常情况下会保证 binding 存在；仍以认领行作为失败回写目标，避免
    // 历史脏数据或人工删除关联记录时留下永不回收的 delivering 状态。
    const delivery = loadedDelivery || claimed;
    const controlled = Boolean(parseJson(delivery.interaction, {}).taskEffectId);
    try {
        if (!loadedDelivery) throw Object.assign(new Error('渠道投递关联配置不存在。'), { code: 'CHANNEL_DELIVERY_BINDING_MISSING' });
        const user = await queryOne("SELECT id, username, nickname, unit, role FROM users WHERE id = ? AND deleted_at IS NULL AND COALESCE(status,'active')='active'", [delivery.user_id]);
        if (!user) throw Object.assign(new Error('渠道投递所属用户已停用或不存在。'), { code: 'CHANNEL_DELIVERY_USER_MISSING' });
        const analysisSource = parseJson(delivery.interaction, {}).analysisSource;
        const receipt = analysisSource && await require('./data-analysis/bi/tools').assertModelDelivery({ sender: user, runId: analysisSource.runId, recipientUserIds: analysisSource.recipientUserIds, channelType: delivery.channel_type });
        const current = await queryOne(`SELECT b.status, b.updated_at::text AS version, b.updated_at = ?::timestamptz AS unchanged
            FROM agent_channel_bindings b JOIN agent_channel_deliveries d ON d.binding_id = b.id AND d.user_id = b.user_id
            WHERE d.id = ? AND d.claim_token = ? AND d.status = 'delivering' AND d.claim_expires_at > clock_timestamp()`,
        [delivery.binding_stamp, delivery.id, claimToken]);
        if (controlled) await require('./agent-delivery-receipts').assertNotificationCurrent(delivery, user, current);
        if (!current || !current.unchanged || current.status !== 'active' || delivery.binding_status !== 'active') {
            await execute(`UPDATE agent_channel_deliveries SET status = 'queued', claim_token = NULL, claim_expires_at = NULL,
                updated_at = NOW() WHERE id = ? AND claim_token = ? AND status = 'delivering'`, [delivery.id, claimToken]);
            return null;
        }
        if (delivery.channel_type === 'web') {
            const publish = () => publishUserEvent(delivery.user_id, 'agent.channel', { deliveryId: delivery.id, eventType: delivery.event_type, subject: delivery.subject, body: delivery.body, attachments: parseJson(delivery.attachments, []), interaction: parseJson(delivery.interaction, {}) });
            if (receipt) await require('./data-analysis/bi/delivery').consume(receipt, publish);
            else publish();
        }
        else if (delivery.channel_type === 'webhook') await deliverWebhook(delivery, delivery, user);
        else if (delivery.channel_type === 'email') await deliverEmail(delivery, delivery, user);
        else if (delivery.channel_type === 'im') await deliverIm(delivery, delivery, user);
        else throw new Error(`暂不支持渠道类型：${delivery.channel_type}`);
        const delivered = await queryOne(`
            UPDATE agent_channel_deliveries
            SET status = 'delivered', delivered_at = ?, claim_token = NULL, claim_expires_at = NULL, updated_at = ?
            WHERE id = ? AND status = 'delivering' AND claim_token = ?
            RETURNING *
        `, [getBeijingTimestamp(), getBeijingTimestamp(), delivery.id, claimToken]);
        const gatewaySessionId = parseJson(delivery.interaction, {})?.gatewaySessionId;
        if (delivered && gatewaySessionId) {
            try {
                await require('./agent-channel-gateway').recordChannelGatewayDelivery(gatewaySessionId, delivered.delivered_at);
            } catch (_) {
                // 会话活跃时间仅用于界面；不能影响已确认的外部投递结果。
            }
        }
        return delivered || null;
    } catch (error) {
        const attempts = Number(delivery.attempts || 0) + 1;
        const dead = controlled || error.code === 'CHANNEL_DELIVERY_USER_MISSING' || attempts >= MAX_ATTEMPTS || /^ANALYSIS_MODEL_/.test(error.code || '');
        const settled = await queryOne(`
            UPDATE agent_channel_deliveries
            SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ?,
                dead_lettered_at = CASE WHEN ? THEN ? ELSE dead_lettered_at END,
                claim_token = NULL, claim_expires_at = NULL, updated_at = ?
            WHERE id = ? AND status = 'delivering' AND claim_token = ?
            RETURNING *
        `, [dead ? 'dead_letter' : 'queued', attempts, getBeijingTimestamp(new Date(Date.now() + backoff(attempts))), controlled ? '通知未取得有效回执，请在原任务中核对。' : String(error.message || error).slice(0, 2000), dead, dead ? getBeijingTimestamp() : null, getBeijingTimestamp(), delivery.id, claimToken]);
        if (dead && settled && typeof options.onDeadLetter === 'function') await options.onDeadLetter(settled, error);
        return settled || null;
    }
}

async function dispatchChannelDeliveries(limit = 50, options = {}) {
    await reclaimExpiredChannelDeliveryClaims();
    const rows = await query(`SELECT d.id FROM agent_channel_deliveries d JOIN agent_channel_bindings b
        ON b.id = d.binding_id AND b.user_id = d.user_id AND b.status = 'active'
        WHERE d.status = 'queued' AND d.next_attempt_at <= NOW() ORDER BY d.created_at, d.id LIMIT ?`, [Math.max(1, Math.min(Number.parseInt(limit, 10) || 50, 200))]);
    for (const row of rows) await deliverChannelDelivery(row.id, options);
    return { processed: rows.length };
}

module.exports = { MAX_ATTEMPTS, MAX_ATTACHMENT_BYTES, backoff, buildPlatformImPayload, chunkText, claimChannelDelivery, deliverEmail, deliverIm, deliverWebhook, dispatchChannelDeliveries, deliverChannelDelivery, deliveryIdempotencyKey, enqueueChannelDelivery, listChannelDeliveriesForUser, normalizeAttachments, retryChannelDeliveryForUser, serializeChannelDelivery };
