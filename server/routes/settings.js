/* 系统设置路由 */
const express = require('express');
const { queryOne, execute, transaction } = require('../db/client');
const { asyncHandler } = require('../http');
const { getBeijingTimestamp } = require('../time');
const { clearAllRagCache } = require('../services/rag-cache');
const {
    getAppSettingsMap,
    getAppSettingValue,
    refreshAppSettingsCache,
    setAppSettingAsync
} = require('../services/app-settings');
const { assertSafeOutboundHostname, assertSafeOutboundUrl, getSafeOutboundOptionsForUser, validateModelUrl } = require('../security');
const {
    RAG_CONFIG_KEYS,
    getPublicEmbeddingConfig,
    getPublicEmbeddingConfigAsync,
    getPublicRerankConfig,
    getEmbeddingConfigAsync,
    getRagConfig,
    getRagConfigAsync,
    toRagSettingValue
} = require('../services/rag-config');
const {
    deleteUserSettingAsync,
    setUserSettingAsync
} = require('../services/user-settings');
const {
    MEMORY_CONFIG_KEYS,
    getMemoryConfig,
    toMemorySettingValue
} = require('../services/memory-config');
const {
    API_ACCESS_SETTING_KEY,
    getApiAccessSetting
} = require('../services/api-access-settings');
const {
    buildRuntimeConfigSnapshot,
    getUploadRuntimeConfig,
    saveRuntimeConfigAsync
} = require('../services/runtime-settings');
const { syncGlobalAiConcurrencySettings } = require('../services/concurrency');
const { getModelEndpointRuntimeStatus, syncConfiguredRuntimes } = require('../services/model-runtime');
const { monitoring: { syncAgentRuntimeConcurrency } } = require('../services/agent-runtime');
const { syncKnowledgeDocumentIndexConcurrency } = require('../services/rag-documents');
const { syncMemoryCompressionConcurrency } = require('../services/chat-context-compaction');
const { getDeploymentProfile } = require('../services/deployment-profile');
const { getPermissionCapabilities, isAdmin, isSuperAdmin, requireCapability } = require('../permissions');
const { safeJsonGet } = require('../services/safe-http-client');
const { speechSettings } = require('../services/speech-recognition/settings');
const { registerSpeechSettingsRoutes } = require('./speech-settings');
const { registerPresentationMasterSettingsRoutes } = require('./presentation-master-settings');
const { pptMasterSettings } = require('../services/presentations/master/settings');
const { invalidateMonitorSummaryCache } = require('./admin-stats');
const { getStealthConfig, setStealthConfigAsync } = require('../services/stealth-service');
const {
    activateManagedOrganizationSigningKey,
    disableManagedOrganizationSigning,
    generateManagedOrganizationSigningKey,
    getOrganizationSigningConfigStatus,
    importManagedOrganizationSigningKey
} = require('../services/agent-skill-signing-configuration');
const {
    getDocumentProcessingSettings,
    updateDocumentProcessingSettings,
    getOcrEngineStatus,
    getOcrVlStatus
} = require('../services/document-processing');
const { OCR_MODES, normalizeOcrServiceUrl } = require('../services/document-processing/constants');

const systemSettingsTabs = {
    account: '账号安全', keys: 'API 接入', models: '模型配置', usage: '用量审计',
    attachments: '附件库', memories: '长期记忆', users: '用户管理', announcements: '公告管理',
    'app-services': '应用服务', 'tool-policy': '工具策略', 'global-params': '全局参数',
    monitor: '系统监控', ops: '数据概览', logs: '审计日志'
};

function validateOcrSettingsUrl(value, user) {
    try {
        const url = normalizeOcrServiceUrl(value);
        const parsed = validateModelUrl(url, user);
        assertSafeOutboundHostname(parsed.hostname, getSafeOutboundOptionsForUser(user, { allowExplicitLoopbackForAdmin: true }));
        return url;
    } catch (error) {
        error.status = 400;
        throw error;
    }
}

const allowedSettings = new Set([
    'default_model_id',
    API_ACCESS_SETTING_KEY,
    MEMORY_CONFIG_KEYS.threshold,
    RAG_CONFIG_KEYS.scoreThreshold,
    RAG_CONFIG_KEYS.topK,
    RAG_CONFIG_KEYS.candidateLimit,
    RAG_CONFIG_KEYS.chunkSize,
    RAG_CONFIG_KEYS.chunkOverlap,
    RAG_CONFIG_KEYS.embeddingMode,
    RAG_CONFIG_KEYS.embeddingApiUrl,
    RAG_CONFIG_KEYS.embeddingApiKey,
    RAG_CONFIG_KEYS.embeddingModel,
    RAG_CONFIG_KEYS.rerankEnabled,
    RAG_CONFIG_KEYS.rerankApiUrl,
    RAG_CONFIG_KEYS.rerankApiKey,
    RAG_CONFIG_KEYS.rerankModel,
    RAG_CONFIG_KEYS.rerankProtocol,
    RAG_CONFIG_KEYS.rerankCandidateLimit,
    RAG_CONFIG_KEYS.rerankTimeoutMs
]);

const userEmbeddingSettings = new Set([
    RAG_CONFIG_KEYS.scoreThreshold,
    RAG_CONFIG_KEYS.topK,
    RAG_CONFIG_KEYS.candidateLimit,
    RAG_CONFIG_KEYS.chunkSize,
    RAG_CONFIG_KEYS.chunkOverlap,
    RAG_CONFIG_KEYS.embeddingMode,
    RAG_CONFIG_KEYS.embeddingApiUrl,
    RAG_CONFIG_KEYS.embeddingApiKey,
    RAG_CONFIG_KEYS.embeddingModel
]);

function buildEmbeddingModelListUrls(url) {
    const rawUrl = String(url || '').trim().replace(/\/+$/, '');
    const lowerUrl = rawUrl.toLowerCase();
    if (!rawUrl) return [];
    if (lowerUrl.endsWith('/api/embed') || lowerUrl.endsWith('/api/embeddings')) {
        return [`${rawUrl.replace(/\/api\/(?:embed|embeddings)$/i, '')}/api/tags`];
    }
    if (lowerUrl.endsWith('/api/tags')) {
        return [rawUrl];
    }
    if (lowerUrl.endsWith('/models')) {
        return [rawUrl];
    }
    if (lowerUrl.endsWith('/v1')) {
        return [`${rawUrl}/models`];
    }
    return [`${rawUrl}/v1/models`, `${rawUrl}/models`, `${rawUrl}/api/tags`];
}

function extractEmbeddingModelIds(data) {
    const rawModels = Array.isArray(data?.data) ? data.data
        : Array.isArray(data?.models) ? data.models
        : [];
    return rawModels
        .map(model => typeof model === 'string' ? model : (model?.id || model?.name || model?.model))
        .filter(Boolean);
}

const toSettingValue = (key, value) => {
    if (value === null || value === undefined || value === '') {
        return '';
    }
    if (Object.values(RAG_CONFIG_KEYS).includes(key)) {
        return toRagSettingValue(key, value);
    }
    if (Object.values(MEMORY_CONFIG_KEYS).includes(key)) {
        return toMemorySettingValue(key, value);
    }
    if (key === API_ACCESS_SETTING_KEY) {
        return value === true || String(value || '').trim().toLowerCase() === 'true' ? 'true' : 'false';
    }
    return String(value);
};

function getSettings() {
    return getAppSettingsMap();
}

// The settings page only needs configuration metadata. Never send stored
// credentials or opaque tokens back to a browser, even when the caller is an
// administrator. The write endpoints still use the private settings map.
const SENSITIVE_SETTING_KEY_RE = /(?:api[_-]?key|secret|password|token|credential|webhook|private|signing|keyring)/i;

function getPublicSettings() {
    const settings = getSettings();
    return Object.fromEntries(Object.entries(settings).map(([key, metadata]) => {
        if (!SENSITIVE_SETTING_KEY_RE.test(key)) return [key, metadata];
        return [key, {
            ...metadata,
            value: '',
            enabled: Boolean(metadata?.value),
            configured: Boolean(metadata?.value),
            redacted: true
        }];
    }));
}

async function saveUserEmbeddingSettings(req, updates) {
    const now = getBeijingTimestamp();
    const changed = [];

    for (const key of Object.keys(updates || {})) {
        if (!userEmbeddingSettings.has(key)) continue;
        const value = toSettingValue(key, updates[key]);
        if (key === RAG_CONFIG_KEYS.embeddingApiUrl && value) {
            await assertSafeOutboundUrl(value, req.user);
        }
        if (key === RAG_CONFIG_KEYS.embeddingApiKey && !value) continue;
        if (key !== RAG_CONFIG_KEYS.embeddingApiKey && !value) {
            await deleteUserSettingAsync(req.user.id, key);
            changed.push(`${key}=<fallback>`);
            continue;
        }
        await setUserSettingAsync(req.user.id, key, value, { updatedAt: now });
        changed.push(key === RAG_CONFIG_KEYS.embeddingApiKey ? `${key}=********` : `${key}=${value}`);
    }

    return changed;
}

function createSettingsRouter({ authMiddleware, adminMiddleware, logAction }) {
    const router = express.Router();
    registerSpeechSettingsRoutes(router, { authMiddleware, logAction });
    registerPresentationMasterSettingsRoutes(router, { authMiddleware, logAction });

    router.post('/admin/settings/visits', authMiddleware, adminMiddleware, (req, res) => {
        const tab = req.body?.tab;
        if (typeof tab !== 'string' || !Object.hasOwn(systemSettingsTabs, tab)) {
            return res.status(400).json({ error: '设置菜单无效，请刷新页面后重试。' });
        }
        if (tab === 'tool-policy' && !isSuperAdmin(req.user)) {
            return res.status(403).json({ error: '仅系统管理员可访问工具策略，请选择其他菜单。' });
        }
        logAction(req, '访问系统设置', systemSettingsTabs[tab], {
            code: 'settings.visit', objectType: 'settings-tab', objectId: tab
        });
        res.json({ success: true });
    });

    router.get('/settings', authMiddleware, asyncHandler(async (req, res) => {
        const settings = getSettings();
        const uploadRuntimeConfig = getUploadRuntimeConfig();
        const ocrSettings = getDocumentProcessingSettings();
        const payload = {
            ragEnabled: true,
            ragConfig: await getRagConfigAsync({}, isSuperAdmin(req.user) ? null : req.user?.id),
            memoryConfig: getMemoryConfig(settings),
            apiAccessEnabled: getApiAccessSetting(),
            embeddingConfig: await getPublicEmbeddingConfigAsync(isSuperAdmin(req.user) ? null : req.user?.id),
            retrievalModelConfig: getPublicEmbeddingConfig(),
            rerankConfig: getPublicRerankConfig(),
            speechConfig: speechSettings.publicConfig({ administrator: isSuperAdmin(req.user) }),
            pptMasterConfig: await pptMasterSettings.publicConfig({ administrator: isSuperAdmin(req.user) }),
            ocrConfig: {
                engine: ocrSettings.engine || 'http',
                serviceUrl: ocrSettings.serviceUrl || '',
                vlConfigured: Boolean(ocrSettings.vlServiceUrl),
                ...(isSuperAdmin(req.user) ? { vlServiceUrl: ocrSettings.vlServiceUrl } : {})
            },
            uploadLimits: {
                maxAttachmentsPerMessage: uploadRuntimeConfig.maxAttachmentsPerMessage,
                maxImagesPerMessage: uploadRuntimeConfig.maxImagesPerMessage
            },
            defaultModelId: settings.default_model_id?.value || null,
            personalDefaultModelId: req.user?.default_model_id || null,
            permissions: getPermissionCapabilities(req.user),
            settings: getPublicSettings()
        };
        if (!isSuperAdmin(req.user)) {
            if (payload.retrievalModelConfig?.apiUrl) {
                payload.retrievalModelConfig = {
                    ...payload.retrievalModelConfig,
                    apiUrl: '********'
                };
            }
            if (payload.embeddingConfig?.apiUrl && !(payload.embeddingConfig.isPersonal && payload.embeddingConfig.source?.url === 'user')) {
                payload.embeddingConfig = {
                    ...payload.embeddingConfig,
                    apiUrl: '********'
                };
            }
            if (payload.rerankConfig?.apiUrl) {
                payload.rerankConfig = {
                    ...payload.rerankConfig,
                    apiUrl: '********'
                };
            }
            if (payload.ocrConfig) {
                payload.ocrConfig = {
                    ...payload.ocrConfig,
                    serviceUrl: payload.ocrConfig.serviceUrl ? '********' : '',
                    configured: Boolean(payload.ocrConfig.serviceUrl)
                };
            }
        } else if (payload.ocrConfig) {
            payload.ocrConfig.configured = Boolean(payload.ocrConfig.serviceUrl);
        }
        if (isAdmin(req.user)) {
            payload.runtimeConfig = buildRuntimeConfigSnapshot();
            payload.deploymentProfile = getDeploymentProfile();
        }
        res.json(payload);
    }));

    router.get('/settings/ocr', authMiddleware, asyncHandler(async (req, res) => {
        if (!isSuperAdmin(req.user)) return res.status(403).json({ error: '权限不足' });
        return res.json({
            settings: getDocumentProcessingSettings(),
            engines: await getOcrEngineStatus()
        });
    }));

    router.put('/settings/ocr', authMiddleware, asyncHandler(async (req, res) => {
        if (!isSuperAdmin(req.user)) return res.status(403).json({ error: '只有最高管理员可配置 OCR 识别服务' });
        const body = req.body || {};
        const patch = {};
        for (const key of ['serviceUrl', 'vlServiceUrl']) {
            if (!Object.hasOwn(body, key)) continue;
            if (typeof body[key] !== 'string') return res.status(400).json({ error: 'OCR 服务地址格式不正确' });
            const value = body[key].trim();
            patch[key] = value ? validateOcrSettingsUrl(value, req.user) : '';
        }
        const updated = await updateDocumentProcessingSettings({
            patch,
            userId: req.user.id
        });
        logAction(req, '修改系统 OCR 识别服务设置', `文字识别${updated.serviceUrl ? '已配置' : '未配置'}，文档解析（VL）${updated.vlServiceUrl ? '已配置' : '未配置'}`);
        return res.json({ success: true, settings: updated });
    }));

    router.post('/settings/ocr-test', authMiddleware, asyncHandler(async (req, res) => {
        const rawUrl = String(req.body?.serviceUrl || '').trim();
        const testOptions = {};
        if (req.body?.ocrMode === OCR_MODES.VL && !isSuperAdmin(req.user)) {
            return res.status(403).json({ error: '只有最高管理员可测试文档解析服务地址' });
        }
        if (rawUrl && rawUrl !== '********') {
            if (!isSuperAdmin(req.user)) return res.status(403).json({ error: '权限不足：只有管理员可指定新的服务地址进行测试' });
            testOptions.serviceUrl = validateOcrSettingsUrl(rawUrl, req.user);
        }
        if (req.body?.ocrMode === OCR_MODES.VL) {
            const vl = await getOcrVlStatus(testOptions);
            return res.json({ success: vl.available, message: vl.available ? '文档解析（VL）服务连接成功' : vl.error });
        }
        const engines = await getOcrEngineStatus(testOptions);
        const httpEngine = engines.http || {};
        return res.json({
            success: httpEngine.available === true,
            engines,
            message: httpEngine.available ? 'OCR 服务连接成功' : (httpEngine.error || 'OCR 服务连接失败')
        });
    }));

    router.post('/settings/embedding-models', authMiddleware, asyncHandler(async (req, res) => {
        let { apiUrl, apiKey } = req.body || {};
        if (!apiUrl) return res.status(400).json({ success: false, error: '请先填写 Embedding Base URL' });

        apiUrl = String(apiUrl || '').trim();
        apiKey = String(apiKey || '').trim();

        // 如果用户没填密钥（输入框为空），尝试使用已保存的密钥
        if (!apiKey) {
            const savedConfig = (await getEmbeddingConfigAsync(req.user.id)).http;
            apiKey = savedConfig.apiKey || '';
        }
        try {
            await assertSafeOutboundUrl(apiUrl, req.user);
        } catch (e) {
            logAction(req, '向量模型列表拉取拦截', e.message);
            return res.json({ success: false, error: e.message });
        }

        const candidates = buildEmbeddingModelListUrls(apiUrl);
        let lastError = null;
        for (const modelsUrl of candidates) {
            try {
                const response = await safeJsonGet(modelsUrl, {
                    user: req.user,
                    headers: {
                        Authorization: apiKey ? `Bearer ${apiKey}` : undefined,
                        'x-api-key': apiKey || undefined,
                        'User-Agent': 'Pivot-AI-Client/1.0'
                    },
                    timeout: 10000
                });
                const models = extractEmbeddingModelIds(response.data);
                if (models.length === 0) {
                    lastError = new Error('未获取到可用模型');
                    continue;
                }
                return res.json({ success: true, models: [...new Set(models)] });
            } catch (e) {
                lastError = e;
            }
        }

        const errMsg = lastError?.response?.data?.error?.message || lastError?.message || '获取模型列表失败';
        res.json({ success: false, error: errMsg });
    }));

    router.put('/settings/embedding', authMiddleware, asyncHandler(async (req, res) => {
        const changed = await saveUserEmbeddingSettings(req, req.body || {});
        if (changed.length > 0) {
            clearAllRagCache();
            logAction(req, '修改个人向量模型配置', changed.join('；'));
        }
        const isSuper = isSuperAdmin(req.user);
        const userEmbedding = await getPublicEmbeddingConfigAsync(req.user?.id);
        const rerankCfg = getPublicRerankConfig();
        const maskedUserEmbedding = (!isSuper && userEmbedding?.apiUrl && !(userEmbedding.isPersonal && userEmbedding.source?.url === 'user'))
            ? { ...userEmbedding, apiUrl: '********' }
            : userEmbedding;
        const maskedRerank = (!isSuper && rerankCfg?.apiUrl)
            ? { ...rerankCfg, apiUrl: '********' }
            : rerankCfg;
        res.json({
            success: true,
            ragConfig: await getRagConfigAsync({}, req.user?.id),
            embeddingConfig: maskedUserEmbedding,
            rerankConfig: maskedRerank
        });
    }));

    router.put('/settings/default-model', authMiddleware, asyncHandler(async (req, res) => {
        const rawModelId = req.body?.default_model_id;
        const parsedModelId = rawModelId === null || rawModelId === undefined || rawModelId === ''
            ? null
            : Number.parseInt(rawModelId, 10);

        if (parsedModelId !== null && (!Number.isInteger(parsedModelId) || parsedModelId <= 0)) {
            return res.status(400).json({ error: '默认模型参数无效' });
        }

        if (parsedModelId !== null) {
            const sql = isSuperAdmin(req.user)
                ? "SELECT id FROM models WHERE id = ? AND COALESCE(status, 'active') = 'active'"
                : "SELECT id FROM models WHERE id = ? AND COALESCE(status, 'active') = 'active' AND (user_id = ? OR user_id IS NULL)";
            const params = isSuperAdmin(req.user)
                ? [parsedModelId]
                : [parsedModelId, req.user.id];
            const model = await queryOne(sql, params);
            if (!model) {
                return res.status(400).json({ error: '只能将您可访问且已启用的模型设为默认' });
            }
        }

        await execute('UPDATE users SET default_model_id = ? WHERE id = ?', [parsedModelId, req.user.id]);
        const changed = parsedModelId === null ? '清空个人默认模型' : `模型ID: ${parsedModelId}`;
        logAction(req, '修改个人默认模型', changed);
        res.json({ success: true, personalDefaultModelId: parsedModelId });
    }));

    router.put('/admin/settings/memory', authMiddleware, requireCapability('manageGlobalSettings'), asyncHandler(async (req, res) => {
        const value = toMemorySettingValue(MEMORY_CONFIG_KEYS.threshold, req.body?.memory_threshold ?? req.body?.threshold);
        await setAppSettingAsync(MEMORY_CONFIG_KEYS.threshold, value, { updatedBy: req.user.id });

        logAction(req, '修改长期记忆相似度阈值', `${MEMORY_CONFIG_KEYS.threshold}=${value}`);
        const settings = getSettings();
        res.json({
            success: true,
            memoryConfig: getMemoryConfig(settings),
            runtimeConfig: buildRuntimeConfigSnapshot(),
            apiAccessEnabled: getApiAccessSetting(),
            settings: getPublicSettings()
        });
    }));

    router.put('/admin/settings/runtime', authMiddleware, adminMiddleware, asyncHandler(async (req, res) => {
        if (!isSuperAdmin(req.user)) {
            return res.status(403).json({ error: '只有 admin 权限层级可以修改全局参数。' });
        }
        const result = await saveRuntimeConfigAsync(req.body || {}, req.user?.id || null);
        if (result.error) return res.status(400).json({ error: result.error });

        let modelEndpointRuntime = [];
        let knowledgeIndexQueue = null;
        let agentQueue = null;
        let memoryCompressionConcurrency = null;
        let globalAiConcurrency = null;

        try {
            globalAiConcurrency = syncGlobalAiConcurrencySettings();
            syncConfiguredRuntimes();
            modelEndpointRuntime = getModelEndpointRuntimeStatus();
            agentQueue = await syncAgentRuntimeConcurrency();
            knowledgeIndexQueue = await syncKnowledgeDocumentIndexConcurrency();
            memoryCompressionConcurrency = syncMemoryCompressionConcurrency();
        } catch (e) {
            req.log?.warn({ err: e.message }, '运行时配置保存后的同步刷新失败');
        }

        invalidateMonitorSummaryCache();

        if (result.changed.length > 0) {
            logAction(req, '修改系统运行配置', result.changed.join('；'));
        }

        res.json({
            success: true,
            runtimeConfig: result.config,
            changed: result.changed,
            globalAiConcurrency,
            modelEndpointRuntime,
            agentQueue,
            knowledgeIndexQueue,
            memoryCompressionConcurrency
        });
    }));

    router.put('/admin/settings', authMiddleware, adminMiddleware, asyncHandler(async (req, res) => {
        if (!isSuperAdmin(req.user)) {
            return res.status(403).json({ error: '只有 admin 权限层级可以修改系统全局设置。' });
        }
        const updates = req.body || {};
        const changed = [];
        for (const key of Object.keys(updates)) {
            if (!allowedSettings.has(key)) continue;
            const value = toSettingValue(key, updates[key]);
            if (key === 'default_model_id' && value) {
                const globalModel = await queryOne('SELECT id, status FROM models WHERE id = ? AND user_id IS NULL', [value]);
                if (!globalModel) {
                    throw new Error('系统默认模型只能选择全局模型，不能选择用户私有模型');
                }
                if (globalModel.status === 'disabled') {
                    throw new Error('不能将已关闭/停用的模型设为系统默认模型');
                }
            }
            if (key === RAG_CONFIG_KEYS.embeddingApiUrl && value) {
                await assertSafeOutboundUrl(value, req.user);
            }
            if (key === RAG_CONFIG_KEYS.rerankApiUrl && value) {
                await assertSafeOutboundUrl(value, req.user);
            }
            if ((key === RAG_CONFIG_KEYS.embeddingApiKey || key === RAG_CONFIG_KEYS.rerankApiKey) && !value) continue;
            await setAppSettingAsync(key, value, { updatedBy: req.user.id });
            changed.push([RAG_CONFIG_KEYS.embeddingApiKey, RAG_CONFIG_KEYS.rerankApiKey].includes(key) ? `${key}=********` : `${key}=${value}`);
        }

        if (changed.length > 0) {
            logAction(req, '修改系统设置', changed.join('，'));
            if (changed.some(item => item.startsWith('rag_'))) {
                clearAllRagCache();
            }
        }

        const settings = getSettings();
        res.json({
            success: true,
            ragEnabled: true,
            ragConfig: getRagConfig(),
            memoryConfig: getMemoryConfig(settings),
            runtimeConfig: buildRuntimeConfigSnapshot(),
            apiAccessEnabled: getApiAccessSetting(),
            embeddingConfig: getPublicEmbeddingConfig(),
            rerankConfig: getPublicRerankConfig(),
            defaultModelId: settings.default_model_id?.value || null,
            personalDefaultModelId: req.user?.default_model_id || null,
            settings: getPublicSettings()
        });
    }));

    router.post('/settings/password', authMiddleware, asyncHandler(async (req, res) => {
        const { oldPassword, newPassword } = req.body;
        if (typeof oldPassword !== 'string' || !oldPassword || typeof newPassword !== 'string' || !newPassword) {
            return res.status(400).json({ error: '旧密码和新密码均不能为空' });
        }

        const user = await queryOne('SELECT password_hash FROM users WHERE id = ?', [req.user.id]);
        const { comparePasswordOffThread, hashPasswordOffThread } = require('../services/password-hasher');
        if (!await comparePasswordOffThread(oldPassword, user.password_hash)) {
            return res.status(400).json({ error: '旧密码错误' });
        }

        const { validatePassword } = require('../auth');
        try {
            validatePassword(newPassword);
        } catch (e) {
            return res.status(400).json({ error: e.message });
        }

        const newHash = await hashPasswordOffThread(newPassword, Math.max(12, Number.parseInt(process.env.BCRYPT_ROUNDS || '12', 10) || 12));
        await transaction(async (trx) => {
            await trx.execute('UPDATE users SET password_hash = ?, token_version = COALESCE(token_version, 0) + 1 WHERE id = ?', [newHash, req.user.id]);
            await trx.execute('DELETE FROM refresh_tokens WHERE user_id = ?', [req.user.id]);
            await logAction.inTransaction?.(trx, req, '修改密码', '用户自主修改了登录密码');
        });

        require('../services/realtime-session').revokeRealtimeSessions(req.user.id);
        if (!logAction.inTransaction) logAction(req, '修改密码', '用户自主修改了登录密码');
        res.json({ success: true, message: '密码修改成功' });
    }));

    router.get('/settings/stealth', authMiddleware, requireCapability('manageGlobalSettings'), asyncHandler(async (req, res) => {
        if (!isAdmin(req.user)) {
            return res.status(403).json({ error: '需要管理员权限' });
        }
        const config = await getStealthConfig();
        res.json({ success: true, ...config });
    }));

    router.put('/settings/stealth', authMiddleware, requireCapability('manageGlobalSettings'), asyncHandler(async (req, res) => {
        if (!isAdmin(req.user)) {
            return res.status(403).json({ error: '需要管理员权限' });
        }
        const { enabled, secret, regenerateSecret } = req.body || {};
        const updated = await setStealthConfigAsync({
            enabled: typeof enabled === 'boolean' ? enabled : undefined,
            secret: typeof secret === 'string' ? secret : undefined,
            regenerateSecret: Boolean(regenerateSecret),
            userId: req.user.id
        });
        logAction(req, '更新隐身模式配置', {
            enabled: updated.enabled,
            regenerateSecret: Boolean(regenerateSecret)
        });
        res.json({ success: true, ...updated });
    }));

    // 组织签名密钥只允许系统最高管理员管理。状态接口不返回私钥，普通管理员可据此判断共享发布是否可用。
    router.get('/settings/skill-signing', authMiddleware, asyncHandler(async (req, res) => {
        if (!isAdmin(req.user)) return res.status(403).json({ error: '需要管理员权限' });
        await refreshAppSettingsCache();
        res.json({ success: true, ...getOrganizationSigningConfigStatus() });
    }));

    router.post('/settings/skill-signing/generate', authMiddleware, asyncHandler(async (req, res) => {
        if (!isSuperAdmin(req.user)) return res.status(403).json({ error: '只有系统最高管理员可以生成组织签名密钥。' });
        const status = await generateManagedOrganizationSigningKey({ keyId: req.body?.keyId, userId: req.user.id });
        logAction(req, '生成并启用组织 Skill 签名密钥', `密钥标识: ${status.activeKeyId}；指纹: ${status.fingerprint.slice(0, 16)}`);
        res.status(201).json({ success: true, ...status });
    }));

    router.post('/settings/skill-signing/import', authMiddleware, asyncHandler(async (req, res) => {
        if (!isSuperAdmin(req.user)) return res.status(403).json({ error: '只有系统最高管理员可以导入组织签名密钥。' });
        const status = await importManagedOrganizationSigningKey({
            privateKey: req.body?.privateKey,
            publicKey: req.body?.publicKey,
            keyId: req.body?.keyId,
            activate: req.body?.activate !== false,
            userId: req.user.id
        });
        logAction(req, '导入组织 Skill 签名密钥', `密钥标识: ${status.activeKeyId || '仅历史复验'}；未记录私钥内容。`);
        res.status(201).json({ success: true, ...status });
    }));

    router.post('/settings/skill-signing/activate', authMiddleware, asyncHandler(async (req, res) => {
        if (!isSuperAdmin(req.user)) return res.status(403).json({ error: '只有系统最高管理员可以切换组织签名密钥。' });
        const status = await activateManagedOrganizationSigningKey({ keyId: req.body?.keyId, userId: req.user.id });
        logAction(req, '启用组织 Skill 签名密钥', `密钥标识: ${status.activeKeyId}`);
        res.json({ success: true, ...status });
    }));

    router.post('/settings/skill-signing/disable', authMiddleware, asyncHandler(async (req, res) => {
        if (!isSuperAdmin(req.user)) return res.status(403).json({ error: '只有系统最高管理员可以停用组织签名。' });
        const status = await disableManagedOrganizationSigning({ userId: req.user.id });
        logAction(req, '停用组织 Skill 共享签名', '保留历史公钥用于复验，后续团队/组织共享发布将被拒绝。');
        res.json({ success: true, ...status });
    }));

    return router;
}

function isSettingEnabled(key) {
    return getAppSettingValue(key) === 'true';
}

module.exports = {
    createSettingsRouter,
    isSettingEnabled,
    buildEmbeddingModelListUrls,
    extractEmbeddingModelIds
};
