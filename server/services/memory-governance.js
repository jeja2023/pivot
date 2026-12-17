const { refreshUserSettingsCacheForUser } = require('./user-settings');
const { bumpMemoryRevision } = require('./long-term-memory/memory-gate');
const { query, queryOne, transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { hasSensitiveContent, hasUnsafeMemoryInstruction, normalizeMemoryType } = require('./long-term-memory/memory-utils');

const MEMORY_POLICY_KEY = 'agent_memory_policy';
const MEMORY_CATEGORIES = Object.freeze(['fact', 'preference', 'temporary', 'sensitive']);
const DEFAULT_MEMORY_POLICY = Object.freeze({
    autoCapture: true,
    blockedCategories: [],
    requireConfirmation: false,
    sensitiveHandling: 'never_persist'
});

function parsePolicy(value) {
    if (!value) return { ...DEFAULT_MEMORY_POLICY };
    let parsed = value;
    if (typeof value === 'string') {
        try { parsed = JSON.parse(value); } catch (_) { parsed = {}; }
    }
    const raw = parsed && typeof parsed === 'object' ? parsed : {};
    return {
        ...DEFAULT_MEMORY_POLICY,
        autoCapture: raw.autoCapture !== false,
        blockedCategories: [...new Set((Array.isArray(raw.blockedCategories) ? raw.blockedCategories : [])
            .map(String).filter(category => MEMORY_CATEGORIES.includes(category)))],
        requireConfirmation: raw.requireConfirmation === true,
        sensitiveHandling: 'never_persist'
    };
}

async function getMemoryPolicy(userId) {
    // 记忆策略属于写入控制面，不能使用尽力而为的设置缓存；数据库异常不能
    // 被误判为用户没有配置策略。
    const setting = await queryOne('SELECT value FROM user_settings WHERE user_id = ? AND key = ?', [Number(userId), MEMORY_POLICY_KEY]);
    const policy = parsePolicy(setting?.value);
    try {
        const latest = await queryOne('SELECT version, effective_at FROM agent_memory_policy_versions WHERE user_id = ? ORDER BY version DESC LIMIT 1', [Number(userId)]);
        return { ...policy, version: Number(latest?.version || 1), effectiveAt: latest?.effective_at || null };
    } catch (_) {
        return { ...policy, version: 1, effectiveAt: null };
    }
}

async function updateMemoryPolicy(userId, patch = {}) {
    const saved = await transaction(async trx => {
        await bumpMemoryRevision(userId, trx);
        const current = await trx.queryOne('SELECT value FROM user_settings WHERE user_id = ? AND key = ?', [Number(userId), MEMORY_POLICY_KEY]);
        const policy = parsePolicy({ ...parsePolicy(current?.value), ...patch });
        const now = getBeijingTimestamp();
        await trx.execute(`INSERT INTO user_settings (user_id,key,value,updated_at) VALUES (?,?,?,?)
            ON CONFLICT(user_id,key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        [Number(userId), MEMORY_POLICY_KEY, JSON.stringify(policy), now]);
        const row = await trx.queryOne(`INSERT INTO agent_memory_policy_versions
            (user_id,version,policy_json,effective_at,changed_fields,created_at)
            SELECT ?, COALESCE(MAX(version),1)+1, ?, ?, ?, ? FROM agent_memory_policy_versions
            WHERE user_id = ? RETURNING version`,
        [Number(userId), JSON.stringify(policy), now, JSON.stringify(Object.keys(patch || {}).slice(0, 32)), now, Number(userId)]);
        return { ...policy, version: Number(row.version), effectiveAt: now };
    });
    await refreshUserSettingsCacheForUser(userId);
    return saved;
}

async function listMemoryPolicyVersions(userId, limit = 24) {
    const rows = await query('SELECT version, policy_json, effective_at, changed_fields, created_at FROM agent_memory_policy_versions WHERE user_id = ? ORDER BY version DESC LIMIT ?', [Number(userId), Math.max(1, Math.min(Number.parseInt(limit, 10) || 24, 100))]);
    return rows.map(row => ({ version: Number(row.version), policy: parsePolicy(row.policy_json), effectiveAt: row.effective_at || null, changedFields: parsePolicyArray(row.changed_fields), createdAt: row.created_at || null }));
}

function parsePolicyArray(value) {
    if (Array.isArray(value)) return value;
    try { const parsed = JSON.parse(String(value || '[]')); return Array.isArray(parsed) ? parsed : []; } catch (_) { return []; }
}

function classifyMemory({ type = '', category = '', content = '' } = {}) {
    if (hasSensitiveContent(content) || hasUnsafeMemoryInstruction(content) || String(category).toLowerCase() === 'sensitive') return 'sensitive';
    const requested = String(category || '').trim().toLowerCase();
    if (MEMORY_CATEGORIES.includes(requested) && requested !== 'sensitive') return requested;
    const normalizedType = normalizeMemoryType(type);
    if (normalizedType === 'preference') return 'preference';
    if (normalizedType === 'episode') return 'temporary';
    return 'fact';
}

function normalizeMemoryGovernance(input = {}) {
    const category = classifyMemory(input);
    return { category, retentionMode: String(input.retentionMode || (category === 'temporary' ? 'session' : 'persistent')).trim().slice(0, 24) };
}

async function evaluateMemoryCapture(userId, input = {}) {
    const category = classifyMemory(input);
    const policy = await getMemoryPolicy(userId);
    const explicit = input.explicit === true || input.origin === 'explicit';
    // 自动捕获和类别开关只约束后台提取。用户显式确认的“记住”是独立动作，
    // 但仍绝不允许持久化敏感或指令型内容。
    const blocked = category === 'sensitive' || (!explicit && (!policy.autoCapture || policy.blockedCategories.includes(category)));
    return {
        allowed: !blocked,
        category,
        requiresConfirmation: !explicit && !blocked && policy.requireConfirmation,
        reason: category === 'sensitive' ? 'sensitive_never_persist'
            : !explicit && !policy.autoCapture ? 'auto_capture_disabled'
                : !explicit && policy.blockedCategories.includes(category) ? 'category_blocked' : ''
    };
}

async function resolveMemoryGovernance(userId, input = {}, options = {}) {
    const governance = normalizeMemoryGovernance(input);
    if (governance.category === 'sensitive') return { ...governance, allowed: false, reason: 'sensitive_never_persist' };
    try {
        const capture = await evaluateMemoryCapture(userId, { ...input, category: governance.category });
        if (!capture.allowed || (capture.requiresConfirmation && options.confirmed !== true)) return { ...governance, allowed: false, reason: capture.reason || 'confirmation_required' };
    } catch (error) {
        // 自动持久化必须失败关闭；明确原因让任务在策略存储暂时异常后可重试。
        return { ...governance, allowed: false, reason: 'memory_policy_unavailable', errorCode: error?.code || '' };
    }
    return { ...governance, allowed: true, reason: '' };
}

async function filterMemoriesForRetrieval(userId, rows = []) {
    const policy = await getMemoryPolicy(userId);
    return (Array.isArray(rows) ? rows : []).filter(row => (row.origin === 'explicit' || !policy.blockedCategories.includes(classifyMemory({ type: row.type, category: row.governance_class, content: row.content }))) && !(row.sensitive === true || row.sensitive === 1));
}

function buildMemoryGovernanceContext(policyValue) {
    const policy = parsePolicy(policyValue);
    return `PIVOT_MEMORY_POLICY_BEGIN\n自动记忆：${policy.autoCapture ? '开启' : '关闭'}\n禁止类别：${policy.blockedCategories.length ? policy.blockedCategories.join('、') : '无'}\n敏感信息：永不持久化\nPIVOT_MEMORY_POLICY_END`;
}

module.exports = {
    DEFAULT_MEMORY_POLICY,
    MEMORY_CATEGORIES,
    MEMORY_POLICY_KEY,
    buildMemoryGovernanceContext,
    classifyMemory,
    evaluateMemoryCapture,
    getMemoryPolicy,
    listMemoryPolicyVersions,
    parsePolicy,
    normalizeMemoryGovernance,
    resolveMemoryGovernance,
    filterMemoriesForRetrieval,
    updateMemoryPolicy
};
