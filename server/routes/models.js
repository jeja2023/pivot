/* 模型管理路由 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { auditChange } = require('../services/settings-audit');
const crypto = require('crypto');
const { query, queryOne, execute, transaction } = require('../db/client');
const { asyncHandler, getClientIp } = require('../http');
const { createRateLimitStore } = require('../services/rate-limit-store');
const { comparePasswordOffThread } = require('../services/password-hasher');
const {
    assertSafeOutboundUrl,
    encryptSecret,
    decryptSecret
} = require('../security');
const {
    normalizeTags,
    normalizeBooleanFlag,
    normalizeToolCallMode,
    validateModelTokenSettings,
    normalizePriceCurrency,
    normalizePriceValue,
    isChatThinkingEnabled,
    normalizeThinkingControlMode,
    normalizeThinkingEffort,
    clearThinkingControlCache,
    getAccessibleModelAsync,
    getUserRunnableModelsAsync
} = require('../services/models');
const { getModelForStatusManagement, updateModelStatus } = require('../repositories/model-status');
const { getModelVideoEndpoint, updateModelVideoInput } = require('../repositories/model-video-input');
const { verifyModelVideoInput } = require('../services/model-video-probe');
const { capabilityEvidence } = require('../services/model-capability-evidence');
const { getModelCapabilityEndpoint, invalidateModelCapabilityEvidence } = require('../repositories/model-capability-evidence');
const { probeModelCapabilities } = require('../services/model-capability-probe');
const { getEmbeddingConfigAsync } = require('../services/rag-config');
const { getBeijingTimestamp } = require('../time');
const { isAdmin, isSuperAdmin } = require('../permissions');
const { safeJsonGet } = require('../services/safe-http-client');
const { buildModelAuthHeaders, normalizeModelUserAgent } = require('../services/model-adapter');
const { syncActiveEndpointModelsAsync } = require('../services/model-runtime');
const { exactCsvTokenSql } = require('../services/unit-visibility');

function normalizeModelTemperature(raw) {
    if (raw === undefined || raw === null || raw === '') return { value: null };
    const numeric = Number(raw);
    if (!Number.isFinite(numeric) || numeric < 0 || numeric > 2) {
        return { error: '模型温度（temperature）必须在 0 到 2 之间' };
    }
    return { value: numeric };
}

async function clearModelDefaultReferences(modelId, client = { execute }) {
    const id = String(modelId || '').trim();
    if (!id) return;
    await client.execute("UPDATE app_settings SET value = '', updated_at = ? WHERE key = 'default_model_id' AND value = ?",
        [getBeijingTimestamp(), id]);
    await client.execute('UPDATE users SET default_model_id = NULL WHERE default_model_id = ?', [Number(id) || id]);
}

function canManageModel(model, user) {
    if (!model || !user) return false;
    if (model.user_id === user.id) return true;
    return model.user_id === null && isSuperAdmin(user);
}

function canUseStoredModelSecret(model, user) {
    return canManageModel(model, user);
}

function canTestModel(model, user) {
    if (!model || !user) return false;
    if (model.user_id === user.id) return true;
    return model.user_id === null;
}

function normalizeChatThinkingEnabledFlag(body = {}) {
    return normalizeBooleanFlag(body.chat_thinking_enabled);
}

async function getTestableModel(modelId, user) {
    if (!modelId || !user?.id) return null;
    const isNumeric = /^\d+$/.test(String(modelId));
    let model;
    if (isNumeric) {
        model = await queryOne(
            "SELECT * FROM models WHERE COALESCE(status, 'active') IN ('active', 'disabled') AND (id = ? OR model_name = ?) AND (user_id = ? OR user_id IS NULL)",
            [modelId, modelId, user.id]
        );
    } else {
        model = await queryOne(
            "SELECT * FROM models WHERE COALESCE(status, 'active') IN ('active', 'disabled') AND model_name = ? AND (user_id = ? OR user_id IS NULL)",
            [modelId, user.id]
        );
    }
    if (!model) return null;
    if (model.user_id && model.user_id !== user.id) return null;
    if (!model.user_id && !isSuperAdmin(user)) {
        if ((model.status || 'active') === 'disabled') return null;
    }
    if (!model.user_id && !isAdmin(user)) {
        if (model.allowed_units) {
            const units = String(model.allowed_units || '').split(',').map(unit => unit.trim()).filter(Boolean);
            const userUnit = String(user.unit || '').trim();
            if (!userUnit || !units.includes(userUnit)) return null;
        }
    }
    if (model.api_key) {
        try {
            model.api_key = decryptSecret(model.api_key, 'models.api_key');
        } catch (e) {
            model.api_key = '';
            model.secret_error = e.message || '模型密钥解密失败';
        }
    }
    return model;
}

function buildModelsListUrl(url) {
    let modelsUrl = String(url || '').trim();
    if (!modelsUrl.includes('/v1') && !modelsUrl.includes('localhost') && !modelsUrl.includes('127.0.0.1')) {
        modelsUrl = modelsUrl.replace(/\/+$/, '') + '/v1';
    }
    if (!modelsUrl.endsWith('/models')) {
        modelsUrl = modelsUrl.replace(/\/+$/, '') + '/models';
    }
    return modelsUrl;
}

function createModelsRouter({ authMiddleware, logAction, normalizePage, normalizeLimit, probeLimiter = (req, res, next) => next() }) {
    const router = express.Router();

    router.get('/models/available', authMiddleware, asyncHandler(async (req, res) => {
        const models = (await getUserRunnableModelsAsync(req.user)).map(model => ({
            id: model.id,
            user_id: model.user_id,
            name: model.name,
            model_name: model.model_name,
            daily_token_limit: model.daily_token_limit,
            allowed_units: model.allowed_units,
            supports_vision: model.supports_vision,
            supports_video: Number(model.supports_video) === 1 ? 1 : 0,
            supports_reasoning: model.supports_reasoning,
            chat_thinking_enabled: isChatThinkingEnabled(model) ? 1 : 0,
            thinking_control_mode: normalizeThinkingControlMode(model.thinking_control_mode),
            thinking_effort: normalizeThinkingEffort(model.thinking_effort),
            supports_tool_calls: model.supports_tool_calls,
            tool_call_mode: normalizeToolCallMode(model.tool_call_mode),
            tool_call_probe_status: model.tool_call_probe_status || 'unknown',
            modelEvidence: capabilityEvidence(model),
            input_price_per_million: model.input_price_per_million || 0,
            output_price_per_million: model.output_price_per_million || 0,
            price_currency: normalizePriceCurrency(model.price_currency),
            type: 'chat',
            endpoint: '/v1/chat/completions',
            capabilities: [
                'chat',
                Number(model.supports_vision || 0) === 1 ? 'vision' : null,
                Number(model.supports_reasoning || 0) === 1 ? 'reasoning' : null,
                normalizeToolCallMode(model.tool_call_mode) !== 'disabled'
                    && (Number(model.supports_tool_calls || 0) === 1 || normalizeToolCallMode(model.tool_call_mode) === 'enabled')
                    ? 'tool_calls'
                    : null
            ].filter(Boolean)
        }));

        const embeddingConfig = await getEmbeddingConfigAsync(req.user?.id);
        const embeddingModel = String(embeddingConfig.http?.model || '').trim();
        const embeddingUrl = String(embeddingConfig.http?.url || '').trim();
        if (embeddingModel && embeddingUrl && !models.some(model => model.model_name === embeddingModel && model.type === 'embedding')) {
            models.push({
                id: `embedding:${embeddingModel}`,
                name: `${embeddingModel} (向量模型)`,
                model_name: embeddingModel,
                type: 'embedding',
                endpoint: '/v1/embeddings',
                capabilities: ['embeddings'],
                source: embeddingConfig.source?.url === 'user' || embeddingConfig.source?.model === 'user' || embeddingConfig.source?.apiKey === 'user'
                    ? 'personal'
                    : 'system'
            });
        }

        res.json(models);
    }));

    router.post('/models/fetch-remote', authMiddleware, probeLimiter, asyncHandler(async (req, res) => {
        let { url, api_key, id } = req.body;
        if (!url) return res.status(400).json({ error: '请填写接口地址' });
        const agent = normalizeModelUserAgent(req.body.user_agent);
        if (agent.error) return res.status(400).json({ success: false, error: agent.error });
        let userAgent = agent.value;

        url = String(url || '').trim();
        if (api_key) api_key = String(api_key).trim();

        try {
            await assertSafeOutboundUrl(url, req.user);
        } catch (e) {
            logAction(req, '模型列表拉取拦截', e.message);
            return res.json({ success: false, error: e.message });
        }

        // 处理掩码情况：只能复用当前用户可访问模型且 URL 未被替换时的真实 Key
        if (id && api_key === '********') {
            let storedModel = await getAccessibleModelAsync(id, req.user);
            if (!storedModel && id) {
                const candidate = await getModelForStatusManagement(id);
                if (candidate && canManageModel(candidate, req.user)) {
                    storedModel = candidate;
                    if (storedModel.api_key) {
                        try {
                            storedModel.api_key = decryptSecret(storedModel.api_key, 'models.api_key');
                        } catch (e) {
                            storedModel.api_key = '';
                            storedModel.secret_error = e.message || '模型密钥解密失败';
                        }
                    }
                }
            }
            if (!storedModel || String(storedModel.id) !== String(id) || !canUseStoredModelSecret(storedModel, req.user)) {
                logAction(req, '模型列表拉取拦截', `无权复用模型密钥，模型ID: ${id}`);
                return res.status(403).json({ success: false, error: '无权访问该模型或模型不存在' });
            }
            if (storedModel.secret_error) {
                return res.json({ success: false, error: `${storedModel.secret_error}，请重新保存该模型的 API Key` });
            }
            if (new URL(buildModelsListUrl(url)).href !== new URL(buildModelsListUrl(storedModel.url)).href) {
                logAction(req, '模型列表拉取拦截', `拒绝将模型密钥用于不同 URL，模型ID: ${id}`);
                return res.status(400).json({ success: false, error: '接口地址已变更，请重新输入 API Key 后再获取模型列表' });
            }
            api_key = storedModel.api_key;
            userAgent ??= storedModel.user_agent;
        } else if (id && userAgent === undefined) {
            const storedModel = await getModelForStatusManagement(id);
            if (canManageModel(storedModel, req.user) && buildModelsListUrl(url) === buildModelsListUrl(storedModel.url)) {
                userAgent = storedModel.user_agent;
            }
        }

        // 尝试自动补全 /v1
        let modelsUrl = buildModelsListUrl(url);

        try {
            const response = await safeJsonGet(modelsUrl, {
                user: req.user,
                headers: buildModelAuthHeaders({ api_key, user_agent: userAgent }),
                timeout: 10000
            });
            const rawModels = response.data.data || [];
            const modelIds = rawModels.map(m => m.id);
            res.json({ success: true, models: modelIds });
        } catch (e) {
            const errMsg = e.response?.data?.error?.message || e.message || '获取模型列表失败';
            res.json({ success: false, error: errMsg });
        }
    }));

    router.post('/models/test', authMiddleware, probeLimiter, asyncHandler(async (req, res) => {
        let { id, url, api_key, model_name, source } = req.body;
        const agent = normalizeModelUserAgent(req.body.user_agent);
        if (agent.error) return res.status(400).json({ success: false, error: agent.error });
        let userAgent = agent.value;
        if ([url, api_key, model_name, source].some(value => value != null && typeof value !== 'string')) {
            return res.status(400).json({ error: '模型地址、密钥、名称和来源必须是文本。' });
        }
        const testId = crypto.randomUUID().slice(0, 8);
        const testSource = source || (id ? 'auto' : 'manual');
        const isManual = testSource === 'manual';

        if (id) {
            const storedModel = await getTestableModel(id, req.user);
            if (!storedModel || String(storedModel.id) !== String(id) || !canTestModel(storedModel, req.user)) {
                return res.status(403).json({ error: '无权测试该模型或模型不存在' });
            }
            if ((storedModel.status || 'active') === 'disabled') {
                if (isManual) logAction(req, '模型测试拦截', `模型 ID: ${id}，原因: 模型未开启`);
                return res.status(400).json({ success: false, requestId: testId, error: '该模型尚未开启，开启后方可进行测试' });
            }
            if (storedModel.secret_error) {
                if (isManual) logAction(req, '模型测试拦截', `模型 ID: ${id}，原因: ${storedModel.secret_error}`);
                return res.json({ success: false, requestId: testId, error: `${storedModel.secret_error}，请重新保存该模型的 API Key` });
            }
            // 允许请求中的新值覆盖数据库值，除非请求值为掩码或空
            if (!canManageModel(storedModel, req.user)) {
                url = storedModel.url;
                userAgent = storedModel.user_agent;
            }
            if (!url || url === '********') url = storedModel.url;
            if (url === storedModel.url) userAgent ??= storedModel.user_agent;
            if (!api_key || api_key === '********') api_key = storedModel.api_key;
            if (!model_name) model_name = storedModel.model_name;
        }

        if (!url) return res.json({ success: false, requestId: testId, error: '请填写接口地址' });

        url = url.trim();
        if (api_key) api_key = api_key.trim();

        try {
            await assertSafeOutboundUrl(url, req.user);
        } catch (e) {
            if (isManual) logAction(req, '模型测试拦截', e.message);
            return res.json({ success: false, requestId: testId, error: e.message });
        }

        if (!url.includes('/v1') && !url.includes('localhost') && !url.includes('127.0.0.1')) {
            url = url.replace(/\/+$/, '') + '/v1';
        }

        let chatUrl = url;
        if (!chatUrl.endsWith('/chat/completions')) {
            chatUrl = chatUrl.replace(/\/+$/, '') + '/chat/completions';
        }

        const testLabel = `${model_name || '未命名'}${id ? `#${id}` : ''}`;
        req.log.debug({ testId, testSource, testLabel, chatUrl }, '正在验证模型地址');
        if (chatUrl.includes('localhost') || chatUrl.includes('127.0.0.1')) {
            req.log.debug({ testId }, '检测到 localhost，如果您是在 Docker 中运行，可能需要改为 host.docker.internal');
        }

        try {
            const testUrl = chatUrl.replace('/chat/completions', '/models');
            req.log.debug({ testId, testUrl }, '探测模型路径');
            await assertSafeOutboundUrl(testUrl, req.user);
            await safeJsonGet(testUrl, {
                user: req.user,
                headers: buildModelAuthHeaders({ api_key, user_agent: userAgent }),
                timeout: 10000
            });
            req.log.info(`模型测试成功: ${testLabel} (ID: ${testId})`);
            if (isManual) logAction(req, '测试模型', `模型连接成功: ${model_name || url}`);
            res.json({ success: true, requestId: testId, message: '连接成功' });
        } catch (e) {
            const errMsg = e.response?.data?.error?.message || e.message || e.code || '未知连接错误';
            req.log.error({ testId, err: errMsg }, '模型连接失败');
            if (isManual) logAction(req, '测试模型失败', `模型: ${model_name || url}，原因: ${errMsg}`);
            res.json({ success: false, requestId: testId, error: errMsg });
        }
    }));

    router.get('/models', authMiddleware, asyncHandler(async (req, res) => {
        const page = normalizePage(req.query.page);
        const limit = normalizeLimit(req.query.limit);
        const offset = (page - 1) * limit;
        const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim() : '';
        let statusCondition = "COALESCE(m.status, 'active') IN ('active', 'disabled')";
        if (statusFilter === 'active') {
            statusCondition = "COALESCE(m.status, 'active') = 'active'";
        } else if (statusFilter === 'disabled') {
            statusCondition = "COALESCE(m.status, 'active') = 'disabled'";
        }
        let where = '';
        let filterParams = [];

        const globalStatusCond = statusFilter === 'disabled'
            ? '1 = 0'
            : "COALESCE(m.status, 'active') = 'active'";

        if (!isAdmin(req.user)) {
            const unitCheck = `(COALESCE(m.allowed_units, '') = '' OR ${exactCsvTokenSql('m.allowed_units')})`;
            where = `WHERE (
                (m.user_id = ? AND ${statusCondition})
                OR (m.user_id IS NULL AND ${globalStatusCond} AND ${unitCheck})
            )`;
            filterParams = [req.user.id, (req.user.unit || '').trim()];
        } else if (!isSuperAdmin(req.user)) {
            // 普通管理员无权管理全局模型，停用的全局模型不在其模型配置页展示
            where = `WHERE (
                (m.user_id = ? AND ${statusCondition})
                OR (m.user_id IS NULL AND ${globalStatusCond})
            )`;
            filterParams = [req.user.id];
        } else {
            // 系统最高管理员：保留全部全局模型与非普通用户默认模型
            const isDefaultZeroCond = 'COALESCE(m.is_default, 0) = 0';
            where = `WHERE ${statusCondition} AND (m.user_id IS NULL OR u.role = 'admin' OR ${isDefaultZeroCond})`;
        }

        const isSA = isSuperAdmin(req.user) ? 1 : 0;
        const sortDefaultExpr = 'COALESCE(m.is_default, 0)';
        const sql = `
            SELECT 
                m.id, m.user_id, m.name, 
                (CASE 
                    WHEN ? = 1 AND m.user_id IS NULL THEN m.url
                    WHEN m.user_id = ? THEN m.url
                    ELSE '********'
                END) as url,
                m.url AS evidence_url, m.capability_evidence,
                m.user_agent, m.model_name, m.is_default, COALESCE(m.status, 'active') as status,
                m.daily_token_limit, m.allowed_units, m.created_at,
                m.temperature, m.max_input_tokens, m.max_tokens, m.context_window_tokens, m.monitor_url, m.max_concurrent, m.supports_vision, m.supports_video, m.supports_reasoning, m.chat_thinking_enabled, m.thinking_control_mode, m.thinking_effort, m.supports_tool_calls, m.tool_call_mode, m.tool_call_probe_status, m.tool_call_probe_protocol, m.tool_call_probe_error, m.tool_call_probed_at,
                m.input_price_per_million, m.output_price_per_million, m.price_currency,
                (CASE WHEN m.api_key IS NOT NULL AND length(m.api_key) > 0 THEN '********' ELSE '' END) AS api_key,
                COALESCE(NULLIF(u.deleted_username, ''), u.username) as owner_name, u.nickname as owner_nickname, u.role as owner_role
            FROM models m
            LEFT JOIN users u ON m.user_id = u.id
            ${where} 
            ORDER BY ${sortDefaultExpr} DESC, m.id DESC 
            LIMIT ? OFFSET ?
        `;
        const models = (await query(sql, [isSA, req.user.id, ...filterParams, limit, offset]))
            .map(({ evidence_url, capability_evidence, ...model }) => ({
                ...model,
                modelEvidence: capabilityEvidence({ ...model, url: evidence_url, capability_evidence }),
                user_agent: canManageModel(model, req.user) ? model.user_agent : undefined,
                thinking_control_mode: normalizeThinkingControlMode(model.thinking_control_mode),
                thinking_effort: normalizeThinkingEffort(model.thinking_effort),
                price_currency: normalizePriceCurrency(model.price_currency)
            }));
        const countSql = `
            SELECT COUNT(*) as count 
            FROM models m
            LEFT JOIN users u ON m.user_id = u.id
            ${where}
        `;
        const countRow = await queryOne(countSql, filterParams);
        const total = Number(countRow?.count || 0);
        res.json({ data: models, total });
    }));

    router.post('/models', authMiddleware, asyncHandler(async (req, res) => {
        const agent = normalizeModelUserAgent(req.body.user_agent);
        if (agent.error) return res.status(400).json({ error: agent.error });
        const { name, url, api_key, model_name, temperature, max_input_tokens, max_tokens, context_window_tokens, monitor_url } = req.body;
        if (!name || !url) return res.status(400).json({ error: '模型名称和接口地址不能为空' });
        try {
            await assertSafeOutboundUrl(url, req.user, { allowExplicitLoopbackForAdmin: true });
            if (monitor_url) await assertSafeOutboundUrl(monitor_url, req.user, { allowExplicitLoopbackForAdmin: true });
        } catch (err) {
            return res.status(400).json({ error: err.message });
        }

        const targetUserId = isSuperAdmin(req.user) && req.body.scope === 'global'
            ? null
            : req.user.id;
        const dailyLimit = Math.max(parseInt(req.body.daily_token_limit, 10) || 0, 0);
        const allowedUnits = targetUserId === null ? normalizeTags(req.body.allowed_units) : '';

        const tempResult = normalizeModelTemperature(temperature);
        if (tempResult.error) return res.status(400).json({ error: tempResult.error });
        const temp = tempResult.value;
        const tokenSettings = validateModelTokenSettings({ max_input_tokens, max_tokens, context_window_tokens });
        if (tokenSettings.error) return res.status(400).json({ error: tokenSettings.error });
        const { maxInputTokens, maxTokens, contextWindowTokens } = tokenSettings.values;
        const maxConcurrent = Math.max(parseInt(req.body.max_concurrent, 10) || 0, 0);
        const supportsVision = normalizeBooleanFlag(req.body.supports_vision);
        const supportsReasoning = normalizeBooleanFlag(req.body.supports_reasoning);
        const chatThinkingEnabled = normalizeChatThinkingEnabledFlag(req.body);
        const thinkingControlMode = normalizeThinkingControlMode(req.body.thinking_control_mode);
        const thinkingEffort = normalizeThinkingEffort(req.body.thinking_effort);
        const toolCallMode = normalizeToolCallMode(req.body.tool_call_mode);
        const inputPricePerMillion = normalizePriceValue(req.body.input_price_per_million);
        const outputPricePerMillion = normalizePriceValue(req.body.output_price_per_million);
        const priceCurrency = normalizePriceCurrency(req.body.price_currency);
        const status = req.body.status === 'disabled' ? 'disabled' : 'active';

        await transaction(async trx => {
            const created = await trx.queryOne(
                'INSERT INTO models (user_id, name, url, api_key, user_agent, model_name, status, daily_token_limit, allowed_units, created_at, temperature, max_input_tokens, max_tokens, context_window_tokens, monitor_url, max_concurrent, supports_vision, supports_reasoning, chat_thinking_enabled, thinking_control_mode, thinking_effort, supports_tool_calls, tool_call_mode, input_price_per_million, output_price_per_million, price_currency) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
                [targetUserId, name, url, encryptSecret(api_key, 'models.api_key'), agent.value ?? '', model_name, status, dailyLimit, allowedUnits, getBeijingTimestamp(), temp, maxInputTokens, maxTokens, contextWindowTokens, monitor_url || '', maxConcurrent, supportsVision, supportsReasoning, chatThinkingEnabled, thinkingControlMode, thinkingEffort, 0, toolCallMode, inputPricePerMillion, outputPricePerMillion, priceCurrency]
            );
            const options = { objectType: 'models', objectId: created.id };
            const detail = '添加' + (targetUserId === null ? '全局' : '个人') + '模型: ' + name;
            if (logAction.inTransaction) await logAction.inTransaction(trx, req, '添加模型', detail, options);
            else logAction(req, '添加模型', detail, options);
        });
        await syncActiveEndpointModelsAsync().catch(() => {});
        res.json({ success: true });
    }));

    router.put('/models/:id', authMiddleware, asyncHandler(async (req, res) => {
        const { name, url, api_key, model_name, temperature, max_input_tokens, max_tokens, context_window_tokens, monitor_url } = req.body;
        if (!name || !url) return res.status(400).json({ error: '模型名称和接口地址不能为空' });
        try {
            await assertSafeOutboundUrl(url, req.user, { allowExplicitLoopbackForAdmin: true });
            if (monitor_url) await assertSafeOutboundUrl(monitor_url, req.user, { allowExplicitLoopbackForAdmin: true });
        } catch (err) {
            return res.status(400).json({ error: err.message });
        }

        const existing = await queryOne('SELECT * FROM models WHERE id = ?', [req.params.id]);
        if (!canManageModel(existing, req.user)) return res.status(403).json({ error: '无权操作或模型不存在' });

        const agent = normalizeModelUserAgent(req.body.user_agent);
        if (agent.error) return res.status(400).json({ error: agent.error });
        const userAgent = agent.value ?? existing.user_agent;
        const reusingApiKey = api_key === undefined || api_key === '********';
        if (reusingApiKey && existing.api_key) {
            try {
                if (new URL(url).origin !== new URL(existing.url).origin) {
                    logAction(req, '拦截模型密钥复用', `模型接口地址跨源变更，拒绝复用已保存 API Key，模型ID: ${existing.id}`, { result: 'denied' });
                    return res.status(400).json({ error: '模型接口地址的主机或端口已变更，请重新输入 API Key 后再保存' });
                }
            } catch (_) {
                return res.status(400).json({ error: '模型接口地址格式无效，请重新输入 API Key 后再保存' });
            }
        }
        const nextApiKey = reusingApiKey
            ? require('../security').preserveEncryptedSecret(existing.api_key, 'models.api_key')
            : encryptSecret(api_key, 'models.api_key');
        const requestedScope = req.body.scope;
        if (requestedScope !== undefined && !['personal', 'global'].includes(requestedScope)) return res.status(400).json({ error: '可用范围无效' });
        if (!isSuperAdmin(req.user) && requestedScope === 'global') return res.status(403).json({ error: '只有系统最高管理员可以设置全局可用范围' });
        const currentScope = existing.user_id === null ? 'global' : 'personal';
        const nextScope = isSuperAdmin(req.user) && requestedScope !== undefined ? requestedScope : currentScope;
        const nextUserId = nextScope === 'global' ? null : req.user.id;
        const dailyLimit = Math.max(parseInt(req.body.daily_token_limit, 10) || 0, 0);
        const allowedUnits = nextScope === 'global' && isSuperAdmin(req.user)
            ? (req.body.allowed_units === undefined ? (existing.allowed_units || '') : normalizeTags(req.body.allowed_units))
            : '';

        const tempResult = normalizeModelTemperature(temperature);
        if (tempResult.error) return res.status(400).json({ error: tempResult.error });
        const temp = tempResult.value;
        const tokenSettings = validateModelTokenSettings({ max_input_tokens, max_tokens, context_window_tokens });
        if (tokenSettings.error) return res.status(400).json({ error: tokenSettings.error });
        const { maxInputTokens, maxTokens, contextWindowTokens } = tokenSettings.values;
        const maxConcurrent = Math.max(parseInt(req.body.max_concurrent, 10) || 0, 0);
        const supportsVision = normalizeBooleanFlag(req.body.supports_vision);
        const supportsReasoning = normalizeBooleanFlag(req.body.supports_reasoning);
        const chatThinkingEnabled = normalizeChatThinkingEnabledFlag(req.body);
        const thinkingControlMode = normalizeThinkingControlMode(req.body.thinking_control_mode ?? existing.thinking_control_mode);
        const thinkingEffort = normalizeThinkingEffort(req.body.thinking_effort ?? existing.thinking_effort);
        const toolCallMode = normalizeToolCallMode(req.body.tool_call_mode ?? existing.tool_call_mode);
        const inputPricePerMillion = normalizePriceValue(req.body.input_price_per_million);
        const outputPricePerMillion = normalizePriceValue(req.body.output_price_per_million);
        const priceCurrency = normalizePriceCurrency(req.body.price_currency || existing.price_currency);
        const requestedStatus = req.body.status !== undefined
            ? (['active', 'disabled'].includes(req.body.status) ? req.body.status : (existing.status || 'active'))
            : (existing.status || 'active');

        const changed = await transaction(async trx => {
            const previous = await trx.queryOne('SELECT * FROM models WHERE id = ? FOR UPDATE', [req.params.id]);
            if (!canManageModel(previous, req.user) || previous.user_id !== existing.user_id) return false;
            let updated;
            if (isSuperAdmin(req.user)) {
                updated = await trx.queryOne(
                    'UPDATE models SET user_id = ?, is_default = CASE WHEN ? = \'personal\' OR ? = \'disabled\' THEN 0 ELSE is_default END, status = ?, name = ?, supports_video = CASE WHEN url IS NOT DISTINCT FROM ? AND api_key IS NOT DISTINCT FROM ? AND user_agent = ? AND model_name IS NOT DISTINCT FROM ? AND user_id IS NOT DISTINCT FROM ? THEN supports_video ELSE 0 END, url = ?, api_key = ?, user_agent = ?, model_name = ?, daily_token_limit = ?, allowed_units = ?, temperature = ?, max_input_tokens = ?, max_tokens = ?, context_window_tokens = ?, monitor_url = ?, max_concurrent = ?, supports_vision = ?, supports_reasoning = ?, chat_thinking_enabled = ?, thinking_control_mode = ?, thinking_effort = ?, tool_call_mode = ?, tool_call_probe_status = CASE WHEN tool_call_mode = ? THEN tool_call_probe_status ELSE \'unknown\' END, tool_call_probe_error = CASE WHEN tool_call_mode = ? THEN tool_call_probe_error ELSE \'\' END, input_price_per_million = ?, output_price_per_million = ?, price_currency = ? WHERE id = ? AND user_id IS NOT DISTINCT FROM ? RETURNING *',
                    [nextUserId, nextScope, requestedStatus, requestedStatus, name, url, nextApiKey, userAgent, model_name, nextUserId, url, nextApiKey, userAgent, model_name, dailyLimit, allowedUnits, temp, maxInputTokens, maxTokens, contextWindowTokens, monitor_url || '', maxConcurrent, supportsVision, supportsReasoning, chatThinkingEnabled, thinkingControlMode, thinkingEffort, toolCallMode, toolCallMode, toolCallMode, inputPricePerMillion, outputPricePerMillion, priceCurrency, req.params.id, existing.user_id]
                );
                if (!updated) return 0;
                if ((nextScope === 'personal' || requestedStatus === 'disabled') && currentScope === 'global') {
                    await trx.execute("UPDATE app_settings SET value = '', updated_at = ? WHERE key = 'default_model_id' AND value = ?", [getBeijingTimestamp(), String(req.params.id)]);
                    await trx.execute('UPDATE users SET default_model_id = NULL WHERE default_model_id = ? AND id <> ?', [req.params.id, req.user.id]);
                } else if (nextScope === 'global' && allowedUnits) {
                    await trx.execute('UPDATE users SET default_model_id = NULL WHERE default_model_id = ? AND NOT (TRIM(COALESCE(unit, \'\')) = ANY(?::text[]))', [req.params.id, allowedUnits.split(',')]);
                }
            } else {
                updated = await trx.queryOne(
                    'UPDATE models SET status = ?, is_default = CASE WHEN ? = \'disabled\' THEN 0 ELSE is_default END, name = ?, supports_video = CASE WHEN url IS NOT DISTINCT FROM ? AND api_key IS NOT DISTINCT FROM ? AND user_agent = ? AND model_name IS NOT DISTINCT FROM ? THEN supports_video ELSE 0 END, url = ?, api_key = ?, user_agent = ?, model_name = ?, daily_token_limit = ?, temperature = ?, max_input_tokens = ?, max_tokens = ?, context_window_tokens = ?, monitor_url = ?, max_concurrent = ?, supports_vision = ?, supports_reasoning = ?, chat_thinking_enabled = ?, thinking_control_mode = ?, thinking_effort = ?, tool_call_mode = ?, tool_call_probe_status = CASE WHEN tool_call_mode = ? THEN tool_call_probe_status ELSE \'unknown\' END, tool_call_probe_error = CASE WHEN tool_call_mode = ? THEN tool_call_probe_error ELSE \'\' END, input_price_per_million = ?, output_price_per_million = ?, price_currency = ? WHERE id = ? AND user_id = ? RETURNING *',
                    [requestedStatus, requestedStatus, name, url, nextApiKey, userAgent, model_name, url, nextApiKey, userAgent, model_name, dailyLimit, temp, maxInputTokens, maxTokens, contextWindowTokens, monitor_url || '', maxConcurrent, supportsVision, supportsReasoning, chatThinkingEnabled, thinkingControlMode, thinkingEffort, toolCallMode, toolCallMode, toolCallMode, inputPricePerMillion, outputPricePerMillion, priceCurrency, req.params.id, req.user.id]
                );
                if (!updated) return false;
                if (requestedStatus === 'disabled') await clearModelDefaultReferences(req.params.id, trx);
            }
            await auditChange(logAction, req, '修改模型', '更新模型: ' + name + ' (ID: ' + req.params.id + ')')(
                trx, { ...previous, scope: currentScope }, { ...updated, scope: nextScope });
            return true;
        });

        if (changed) {
            if (isSuperAdmin(req.user) && (nextScope === 'personal' || requestedStatus === 'disabled') && currentScope === 'global') {
                await require('../services/app-settings').refreshAppSettingsCache();
            }
            clearThinkingControlCache(existing);
            clearThinkingControlCache({ url, model_name });
            await syncActiveEndpointModelsAsync().catch(() => {});
            res.json({ success: true });
        } else {
            res.status(403).json({ error: '无权修改或模型不存在' });
        }
    }));

    const withManagedModel = async (req, res, action) => {
        const id = Number(req.params.id);
        if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: '模型标识无效。' });
        const model = await getModelCapabilityEndpoint(id);
        if (!canManageModel(model, req.user) || !['active', 'disabled'].includes(model.status)) {
            return res.status(403).json({ error: '无权管理该模型或模型不存在。' });
        }
        res.set('Cache-Control', 'private, no-store');
        return action(model);
    };
    router.get('/models/:id/capability-evidence', authMiddleware, asyncHandler((req, res) => withManagedModel(req, res,
        model => res.json(capabilityEvidence(model)))));
    router.delete('/models/:id/capability-evidence', authMiddleware, asyncHandler((req, res) => withManagedModel(req, res, async model => {
        const invalidated = await invalidateModelCapabilityEvidence(model);
        if (!invalidated) return res.status(409).json({ error: '模型状态或归属已变化，请刷新后重试。' });
        logAction(req, '作废模型能力评测', `模型 ${model.id}`);
        return res.json(capabilityEvidence(invalidated));
    })));
    router.post('/models/:id/capability-evidence', authMiddleware, probeLimiter, asyncHandler((req, res) => withManagedModel(req, res, async model => {
        if (model.status !== 'active') return res.status(400).json({ error: '请先启用该模型，再验证能力。' });
        const profile = req.body?.profile ?? 'basic';
        if (!['basic', 'planning'].includes(profile)) return res.status(400).json({ error: '模型评测类型无效。' });
        if (req.headers?.prefer === 'respond-async') {
            const { user } = req;
            const task = await require('../services/model-check-tasks').startModelCheck(user, 'model.capability_check', model.id,
                async ({ signal, ensureCurrent }) => {
                    const check = async () => {
                        await ensureCurrent();
                        const actor = await require('../auth').getUserById(user.id);
                        const current = await getModelCapabilityEndpoint(model.id);
                        if (!actor || actor.status === 'disabled' || !canManageModel(current, actor) ||
                            current?.status !== 'active' || current.api_key !== model.api_key || current.url !== model.url ||
                            current.model_name !== model.model_name) throw new Error('模型或权限已变更。');
                    };
                    await probeModelCapabilities(model, user, profile, { signal, ensureCurrent: check });
                });
            logAction(req, '提交模型能力验证', '模型编号 ' + model.id, { result: 'accepted', objectId: task.id });
            return res.status(202).json({ task });
        }
        const evidence = await probeModelCapabilities(model, req.user, profile);
        logAction(req, '验证模型能力', `模型 ${model.id}，通过 ${evidence.verifiedCapabilities.length} 项`);
        return res.json(evidence);
    })));

    router.patch('/models/:id/video-input', authMiddleware, probeLimiter, asyncHandler(async (req, res) => {
        const id = Number(req.params.id);
        if (!Number.isSafeInteger(id) || id <= 0 || typeof req.body?.enabled !== 'boolean') {
            return res.status(400).json({ error: '视频验证参数无效。' });
        }
        const model = await getModelVideoEndpoint(id);
        if (!canManageModel(model, req.user) || !['active', 'disabled'].includes(model.status)) {
            return res.status(403).json({ error: '无权修改或模型不存在。' });
        }
        const enabled = req.body.enabled;
        let result;
        if (enabled) {
            try {
                result = await verifyModelVideoInput(model, req.user);
            } catch (error) {
                req.log.warn({ modelId: id, code: error.code, status: error.response?.status }, '模型视频能力验证失败');
                const expected = error.code?.startsWith('CHAT_VIDEO_');
                return res.status(expected ? error.statusCode : 422).json({
                    error: expected ? error.message : '视频请求未成功，请检查端点是否接受 MP4 视频输入、推理预算和模型状态。'
                });
            }
        }
        const verified = enabled && result.verified;
        if (!await updateModelVideoInput(model, verified)) {
            return res.status(409).json({ error: '验证期间模型配置已变化，请刷新后重试。' });
        }
        logAction(req, verified ? '启用模型视频输入' : '停用模型视频输入', `模型: ${id}`);
        if (enabled && !verified) {
            return res.status(422).json({ error: '模型未正确识别测试视频的画面顺序。' });
        }
        res.json({ success: true, supports_video: verified ? 1 : 0, usage: result?.usage });
    }));

    router.patch('/models/:id/status', authMiddleware, asyncHandler(async (req, res) => {
        const existing = await getModelForStatusManagement(req.params.id);
        if (!existing || existing.status === 'deleted' || existing.status === 'usage_only') {
            return res.status(404).json({ error: '模型不存在。' });
        }
        if (!canManageModel(existing, req.user)) {
            return res.status(403).json({ error: '无权操作该模型。' });
        }
        const targetStatus = String(req.body?.status || '').trim();
        if (!['active', 'disabled'].includes(targetStatus)) {
            return res.status(400).json({ error: '模型状态无效，仅支持 active（启用）或 disabled（停用）。' });
        }
        const changed = await transaction(async trx => {
            const prior = await getModelForStatusManagement(existing.id, trx);
            if (!canManageModel(prior, req.user) || prior.user_id !== existing.user_id) return 0;
            const count = await updateModelStatus({
                modelId: prior.id, status: targetStatus, userId: prior.user_id, isSuperAdmin: isSuperAdmin(req.user)
            }, trx);
            if (count) {
                if (targetStatus === 'disabled') await clearModelDefaultReferences(prior.id, trx);
                const action = targetStatus === 'disabled' ? '停用模型' : '启用模型';
                await auditChange(logAction, req, action, action + '：' + prior.name + ' (ID: ' + prior.id + ')')(trx, prior, { status: targetStatus });
            }
            return count;
        });
        if (!changed) {
            return res.status(403).json({ error: '修改模型状态失败或无权操作。' });
        }
        if (targetStatus === 'disabled') {
            if (existing.user_id === null) {
                await require('../services/app-settings').refreshAppSettingsCache().catch(() => {});
            }
            await syncActiveEndpointModelsAsync().catch(() => {});
            return res.json({ success: true, status: targetStatus, message: '模型已关闭（已停用）' });
        }
        await syncActiveEndpointModelsAsync().catch(() => {});
        return res.json({ success: true, status: targetStatus, message: '模型已开启（已启用）' });
    }));

    router.delete('/models/:id', authMiddleware, asyncHandler(async (req, res) => {
        const existing = await queryOne('SELECT * FROM models WHERE id = ?', [req.params.id]);
        if (!canManageModel(existing, req.user)) {
            return res.status(403).json({ error: '无权删除或模型不存在' });
        }
        let changed;
        if (isSuperAdmin(req.user) && existing.user_id === null) {
            changed = await execute("UPDATE models SET status = 'deleted', is_default = 0 WHERE id = ?", [req.params.id]);
        } else {
            changed = await execute("UPDATE models SET status = 'deleted', is_default = 0 WHERE id = ? AND user_id = ?", [req.params.id, req.user.id]);
        }
        if (changed > 0) {
            await clearModelDefaultReferences(req.params.id);
            await syncActiveEndpointModelsAsync().catch(() => {});
            logAction(req, '删除模型', `删除模型ID: ${req.params.id}`);
            res.json({ success: true });
        } else {
            res.status(403).json({ error: '无权删除或模型不存在' });
        }
    }));

    const modelKeyVerifyLimiter = rateLimit({
        store: createRateLimitStore('models:key-verify'),
        windowMs: 15 * 60 * 1000,
        max: 15,
        keyGenerator: req => `${req.user?.id ? `user_${req.user.id}` : 'anonymous'}:${getClientIp(req)}`,
        standardHeaders: false,
        legacyHeaders: false,
        message: { error: '密码验证过于频繁，请 15 分钟后再试。' }
    });

    router.post('/models/:id/key', authMiddleware, modelKeyVerifyLimiter, asyncHandler(async (req, res) => {
        const { password } = req.body || {};
        if (typeof password !== 'string' || !password) return res.status(400).json({ error: '需要输入密码进行二次验证' });

        let model = await getAccessibleModelAsync(req.params.id, req.user);
        if (!model) {
            const candidate = await getModelForStatusManagement(req.params.id);
            if (candidate && canManageModel(candidate, req.user)) {
                model = candidate;
                if (model.api_key) {
                    try {
                        model.api_key = decryptSecret(model.api_key, 'models.api_key');
                    } catch (e) {
                        model.api_key = '';
                        model.secret_error = e.message || '模型密钥解密失败';
                    }
                }
            }
        }
        if (!canUseStoredModelSecret(model, req.user)) return res.status(403).json({ error: '无权查看该模型密钥' });

        const user = await queryOne('SELECT password_hash FROM users WHERE id = ?', [req.user.id]);
        if (!user?.password_hash || !await comparePasswordOffThread(password, user.password_hash)) {
            logAction(req, '模型密钥查看失败', `密码验证失败，模型ID: ${req.params.id}`);
            return res.status(401).json({ error: '密码错误' });
        }

        logAction(req, '查看模型密钥', `模型ID: ${req.params.id}`);
        res.json({ key: model.api_key || '' });
    }));

    return router;
}

module.exports = { createModelsRouter };
