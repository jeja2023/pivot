const { query, queryOne, execute, transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { getBuiltInToolDefinitions } = require('./agent-tools');
const { listMcpServers } = require('./mcp-client');
const { isAdmin, isSuperAdmin } = require('../permissions');
const { loadCapabilityPackagesByKeys } = require('../repositories/capability-governance');

const PACKAGE_TYPES = new Set(['builtin_tool', 'mcp_server', 'database_connection']);
const PACKAGE_STATUSES = new Set(['enabled', 'disabled']);
const TOOL_RISK_LEVELS = new Set(['low', 'medium', 'high']);

function sourceKey(type, ref) {
    return `${type}:${String(ref ?? '').trim()}`;
}

function normalizeStatus(value) {
    return PACKAGE_STATUSES.has(value) ? value : 'enabled';
}

function cleanCapabilityName(name) {
    return String(name || '')
        .replace(/^内置\s*/u, '')
        .replace(/^系统内置\s*/u, '')
        .replace(/^Viz\s*MCP\s*/iu, '图表生成 ')
        .replace(/^Report\s*MCP\s*/iu, '报告编排 ')
        .replace(/^Documents\s*MCP\s*/iu, '文档解析 ')
        .replace(/^Data\s*MCP\s*/iu, '数据处理 ')
        .replace(/^Format\s*MCP\s*/iu, '格式转换 ')
        .replace(/\s*MCP$/iu, '')
        .trim();
}

function parsePackageConfig(value) {
    if (!value) return {};
    try {
        const parsed = typeof value === 'string' ? JSON.parse(value) : value;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (e) {
        return {};
    }
}

function parseBoolean(value, fallback = false) {
    if (value === true || value === 'true' || value === 1 || value === '1') return true;
    if (value === false || value === 'false' || value === 0 || value === '0') return false;
    return fallback;
}

function normalizeToolGovernance(value = {}) {
    const enabled = parseBoolean(value.enabled, value.status !== 'disabled');
    const riskLevel = TOOL_RISK_LEVELS.has(value.riskLevel || value.risk_level)
        ? (value.riskLevel || value.risk_level)
        : 'medium';
    return {
        enabled,
        riskLevel,
        approvalRequired: parseBoolean(value.approvalRequired ?? value.approval_required, false),
        usage: String(value.usage || value.applicability || '').slice(0, 500)
    };
}

function normalizePackageConfig(config = {}, existing = {}) {
    const base = parsePackageConfig(config);
    const previous = parsePackageConfig(existing);
    return {
        ...previous,
        ...base,
        tools: {
            ...(previous.tools && typeof previous.tools === 'object' ? previous.tools : {}),
            ...(base.tools && typeof base.tools === 'object' ? base.tools : {})
        }
    };
}

async function upsertCapabilityPackage({ type, sourceRef, name, description = '', scope = 'user', userId = null, status = 'enabled', config = {} }) {
    const sourceRefText = String(sourceRef ?? '').trim();
    if (!PACKAGE_TYPES.has(type) || !sourceRefText || !name) return null;
    const key = sourceKey(type, sourceRefText);
    const now = getBeijingTimestamp();
    const existing = await queryOne('SELECT config FROM capability_packages WHERE package_key = ?', [key]);
    const nextConfig = normalizePackageConfig(config, existing?.config);
    await execute(`
        INSERT INTO capability_packages (
            package_key, type, source_ref, user_id, scope, name, description, status, config, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(package_key) DO UPDATE SET
            type = excluded.type,
            source_ref = excluded.source_ref,
            user_id = excluded.user_id,
            scope = excluded.scope,
            name = excluded.name,
            description = excluded.description,
            status = CASE WHEN excluded.type IN ('mcp_server', 'database_connection') THEN excluded.status ELSE capability_packages.status END,
            config = CASE WHEN excluded.type IN ('mcp_server', 'database_connection') THEN excluded.config ELSE capability_packages.config END,
            updated_at = excluded.updated_at
    `, [
        key,
        type,
        sourceRefText,
        userId,
        scope,
        cleanCapabilityName(name).slice(0, 120),
        String(description || '').slice(0, 1000),
        normalizeStatus(status),
        JSON.stringify(nextConfig),
        now,
        now
    ]);
    return await queryOne('SELECT * FROM capability_packages WHERE package_key = ?', [key]);
}

let lastSyncCapabilityTime = 0;
const CAPABILITY_SYNC_INTERVAL_MS = 60000;

async function syncCapabilityPackages(user) {
    lastSyncCapabilityTime = Date.now();
    const builtInDefs = getBuiltInToolDefinitions(user);
    for (const tool of builtInDefs) {
        await upsertCapabilityPackage({
            type: 'builtin_tool',
            sourceRef: tool.name,
            name: tool.title || tool.name,
            description: tool.description || '',
            scope: tool.admin ? 'admin' : 'global',
            userId: null,
            config: { toolName: tool.name, admin: Boolean(tool.admin) }
        });
    }

    const mcpServers = await listMcpServers(user);
    const activeServerKeys = new Set();
    for (const server of mcpServers) {
        const isDatabase = server.server_type === 'database';
        activeServerKeys.add(sourceKey(isDatabase ? 'database_connection' : 'mcp_server', String(server.id)));
        await upsertCapabilityPackage({
            type: isDatabase ? 'database_connection' : 'mcp_server',
            sourceRef: String(server.id),
            name: server.name,
            description: server.description || server.base_url || '',
            scope: server.user_id ? 'user' : 'global',
            userId: server.user_id || null,
            status: server.status === 'active' ? 'enabled' : 'disabled',
            config: {
                serverId: server.id,
                serverType: server.server_type,
                databaseType: server.database_connection?.database_type || ''
            }
        });
    }

    const existingMcpRows = await query("SELECT package_key FROM capability_packages WHERE type IN ('mcp_server', 'database_connection')");
    for (const row of existingMcpRows) {
        if (!activeServerKeys.has(row.package_key)) {
            await execute('DELETE FROM capability_packages WHERE package_key = ?', [row.package_key]);
        }
    }
}

async function maybeSyncCapabilityPackages(user, force = false) {
    const now = Date.now();
    if (!force && now - lastSyncCapabilityTime < CAPABILITY_SYNC_INTERVAL_MS) {
        return;
    }
    await syncCapabilityPackages(user);
}

function canAccessPackage(row, user) {
    if (!row) return false;
    if (isSuperAdmin(user)) return true;
    if (row.scope === 'admin') return false;
    return !row.user_id || row.user_id === user.id;
}

function isGlobalPolicyPackage(row) {
    return Boolean(row && !row.user_id && (row.scope === 'global' || row.scope === 'admin'));
}

function canAccessGlobalPolicyPackage(row, user) {
    if (!row || !isAdmin(user) || !isGlobalPolicyPackage(row)) return false;
    if (row.scope === 'admin' && !isSuperAdmin(user)) return false;
    return true;
}

async function listCapabilityPackages(user) {
    await maybeSyncCapabilityPackages(user);
    const rows = await query(`
        SELECT *
        FROM capability_packages
        WHERE (? = 1 OR scope != 'admin')
          AND (? = 1 OR user_id IS NULL OR user_id = ?)
        ORDER BY
            CASE type WHEN 'builtin_tool' THEN 1 WHEN 'database_connection' THEN 2 ELSE 3 END,
            name ASC
    `, [isSuperAdmin(user) ? 1 : 0, isSuperAdmin(user) ? 1 : 0, user.id]);
    return rows.map(row => ({
        ...row,
        enabled: row.status !== 'disabled',
        config: parsePackageConfig(row.config)
    }));
}

async function listGlobalCapabilityPackages(user) {
    await maybeSyncCapabilityPackages(user);
    if (!isAdmin(user)) return [];
    const rows = await query(`
        SELECT *
        FROM capability_packages
        WHERE user_id IS NULL
          AND scope IN ('global', 'admin')
          AND (? = 1 OR scope != 'admin')
        ORDER BY
            CASE type WHEN 'builtin_tool' THEN 1 WHEN 'database_connection' THEN 2 ELSE 3 END,
            name ASC
    `, [isSuperAdmin(user) ? 1 : 0]);
    return rows.map(row => ({
        ...row,
        enabled: row.status !== 'disabled',
        config: parsePackageConfig(row.config)
    }));
}

async function getCapabilityPackage(packageKey, user) {
    await maybeSyncCapabilityPackages(user);
    const row = await queryOne('SELECT * FROM capability_packages WHERE package_key = ?', [packageKey]);
    if (!canAccessPackage(row, user)) return null;
    return {
        ...row,
        enabled: row.status !== 'disabled',
        config: parsePackageConfig(row.config)
    };
}

async function getGlobalCapabilityPackage(packageKey, user) {
    await maybeSyncCapabilityPackages(user);
    const row = await queryOne('SELECT * FROM capability_packages WHERE package_key = ?', [packageKey]);
    if (!canAccessGlobalPolicyPackage(row, user)) return null;
    return {
        ...row,
        enabled: row.status !== 'disabled',
        config: parsePackageConfig(row.config)
    };
}

async function setCapabilityPackageStatus(packageKey, user, status = 'enabled') {
    const row = await queryOne('SELECT * FROM capability_packages WHERE package_key = ?', [packageKey]);
    if (!canAccessPackage(row, user)) return null;
    if (row.scope === 'global' && !isSuperAdmin(user)) {
        const err = new Error('只有 admin 权限层级可以启停全局能力包。');
        err.status = 403;
        throw err;
    }
    const nextStatus = normalizeStatus(status);
    await execute('UPDATE capability_packages SET status = ?, updated_at = ? WHERE package_key = ?', [
        nextStatus, getBeijingTimestamp(), packageKey
    ]);
    return await queryOne('SELECT * FROM capability_packages WHERE package_key = ?', [packageKey]);
}

async function setGlobalCapabilityPackageStatus(packageKey, user, status = 'enabled', audit) {
    return transaction(async trx => {
        const row = await trx.queryOne('SELECT * FROM capability_packages WHERE package_key = ? FOR UPDATE', [packageKey]);
        if (!canAccessGlobalPolicyPackage(row, user)) return null;
        if (!isSuperAdmin(user)) throw Object.assign(new Error('只有系统管理员可以调整全局工具策略。'), { status: 403 });
        const item = await trx.queryOne('UPDATE capability_packages SET status = ?, updated_at = ? WHERE package_key = ? RETURNING *',
            [normalizeStatus(status), getBeijingTimestamp(), packageKey]);
        await audit?.(trx, row, { status: item.status });
        return item;
    });
}

function getCapabilityToolGovernanceFromPackage(item, toolName, user = null) {
    if (!item) return normalizeToolGovernance();
    if (user && !canAccessPackage(item, user)) return { ...normalizeToolGovernance(), enabled: false };
    if (item.status === 'disabled') return { ...normalizeToolGovernance(), enabled: false };
    const config = parsePackageConfig(item.config);
    const tools = config.tools && typeof config.tools === 'object' ? config.tools : {};
    return normalizeToolGovernance(tools[toolName] || {});
}

async function getCapabilityToolGovernance(type, sourceRef, toolName, user = null) {
    const key = sourceKey(type, sourceRef);
    const row = await queryOne('SELECT status, scope, user_id, config FROM capability_packages WHERE package_key = ?', [key]);
    if (!row) return normalizeToolGovernance();
    return getCapabilityToolGovernanceFromPackage(row, toolName, user);
}

async function getCapabilityToolGovernanceBatch(items = [], user = null, { loadPackages = loadCapabilityPackagesByKeys } = {}) {
    const entries = Array.isArray(items) ? items : [];
    const keys = [...new Set(entries.map(item => sourceKey(item.type, item.sourceRef)))];
    if (!keys.length) return [];
    const rows = await loadPackages(keys);
    const packages = new Map((rows || []).map(row => [row.package_key, row]));
    return entries.map(item => getCapabilityToolGovernanceFromPackage(packages.get(sourceKey(item.type, item.sourceRef)), item.toolName, user));
}

async function isToolCapabilityEnabled(type, sourceRef, toolName, user = null) {
    const gov = await getCapabilityToolGovernance(type, sourceRef, toolName, user);
    return gov.enabled;
}

async function setCapabilityToolGovernance(packageKey, user, toolName, patch = {}) {
    return transaction(trx => updateToolGovernance(trx, packageKey, user, toolName, patch, false));
}

async function updateToolGovernance(trx, packageKey, user, toolName, patch, globalOnly, audit) {
    const row = await trx.queryOne('SELECT * FROM capability_packages WHERE package_key = ? FOR UPDATE', [packageKey]);
    if (globalOnly && !canAccessGlobalPolicyPackage(row, user)) return null;
    if (!canAccessPackage(row, user)) return null;
    if ((globalOnly || row.scope === 'global') && !isSuperAdmin(user)) {
        const err = new Error('只有 admin 权限层级可以调整全局能力工具。');
        err.status = 403;
        throw err;
    }
    const name = String(toolName || '').trim();
    if (!name) {
        const err = new Error('请指定工具名称。');
        err.status = 400;
        throw err;
    }
    const config = parsePackageConfig(row.config);
    const tools = config.tools && typeof config.tools === 'object' ? config.tools : {};
    const next = normalizeToolGovernance({
        ...(tools[name] || {}),
        ...patch
    });
    const nextConfig = {
        ...config,
        tools: {
            ...tools,
            [name]: next
        }
    };
    await trx.execute('UPDATE capability_packages SET config = ?, updated_at = ? WHERE package_key = ?', [
        JSON.stringify(nextConfig), getBeijingTimestamp(), packageKey
    ]);
    await audit?.(trx, normalizeToolGovernance(tools[name] || {}), next);
    return {
        packageKey,
        toolName: name,
        governance: next
    };
}

async function setGlobalCapabilityToolGovernance(packageKey, user, toolName, patch = {}, audit) {
    return transaction(trx => updateToolGovernance(trx, packageKey, user, toolName, patch, true, audit));
}

async function filterBuiltInToolsByCapability(tools, user, options = {}) {
    // 能力包状态存储在 PostgreSQL 中；未配置数据库连接时不存在任何禁用配置，
    // 直接按默认（启用）返回，避免工具目录组装在纯单元测试环境下因连接池未初始化而失败。
    if (!process.env.DATABASE_URL) return tools.map(tool => ({ ...tool, governance: normalizeToolGovernance() }));
    const governance = await getCapabilityToolGovernanceBatch(tools.map(tool => ({ type: 'builtin_tool', sourceRef: tool.name, toolName: tool.name })), user, options);
    return tools.map((tool, index) => ({ ...tool, governance: governance[index] })).filter(tool => tool.governance.enabled);
}

async function filterMcpToolsByCapability(tools, user, options = {}) {
    if (!process.env.DATABASE_URL) return tools.map(tool => ({ ...tool, governance: normalizeToolGovernance() }));
    const governance = await getCapabilityToolGovernanceBatch(tools.map(tool => ({
        type: tool.serverType === 'database' ? 'database_connection' : 'mcp_server', sourceRef: String(tool.serverId ?? ''), toolName: tool.name
    })), user, options);
    return tools.map((tool, index) => ({ ...tool, governance: governance[index] })).filter(tool => tool.governance.enabled);
}

module.exports = {
    filterBuiltInToolsByCapability,
    filterMcpToolsByCapability,
    getCapabilityPackage,
    getGlobalCapabilityPackage,
    getCapabilityToolGovernance,
    getCapabilityToolGovernanceBatch,
    getCapabilityToolGovernanceFromPackage,
    isToolCapabilityEnabled,
    listCapabilityPackages,
    listGlobalCapabilityPackages,
    setCapabilityPackageStatus,
    setGlobalCapabilityPackageStatus,
    setCapabilityToolGovernance,
    setGlobalCapabilityToolGovernance,
    syncCapabilityPackages,
    upsertCapabilityPackage
};
