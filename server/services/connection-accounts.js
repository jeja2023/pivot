'use strict';

const { query, queryOne, execute, transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { isSuperAdmin } = require('../permissions');
const { decryptSecret } = require('../security');
const { createHash } = require('node:crypto');

const AUTH_STATES = new Set(['unconnected', 'authorizing', 'active', 'expiring', 'refresh_failed', 'disabled', 'revoked']);
const OWNERSHIP_SCOPES = new Set(['personal', 'unit', 'service']);

function parseJson(value, fallback) {
    if (value && typeof value === 'object') return value;
    try { return JSON.parse(value || '') || fallback; } catch (_) { return fallback; }
}

function databaseApi(executor) {
    return {
        one: (...args) => executor.queryOne(...args),
        many: (...args) => executor.query(...args),
        mutate: (...args) => executor.execute(...args)
    };
}

function publicConnectionAccount(row = {}, user) {
    const { auth_revision: _revision, endpoint_digest: _endpoint, connector_digest: _fingerprint, connector_config: _config, ...account } = row;
    return {
        ...account,
        canManage: canManageConnectionAccount(row, user),
        scopes: Array.isArray(row.scopes) ? row.scopes : parseJson(row.scopes, []),
        metadata: row.metadata && typeof row.metadata === 'object' ? row.metadata : parseJson(row.metadata, {}),
        encrypted_secret_ref: row.encrypted_secret_ref ? 'configured' : '',
        isExpired: Boolean(row.expires_at && Date.parse(row.expires_at) <= Date.now())
    };
}

function assertState(value) {
    const state = String(value || '').trim();
    if (!AUTH_STATES.has(state)) {
        const error = new Error('连接账户状态无效。');
        error.status = 400;
        throw error;
    }
    return state;
}

function assertOwnershipScope(value) {
    const scope = String(value || 'personal').trim();
    if (!OWNERSHIP_SCOPES.has(scope)) {
        const error = new Error('连接账户归属范围无效。');
        error.status = 400;
        throw error;
    }
    return scope;
}

function canAccessConnectionAccount(row, user) {
    if (!row || !user) return false;
    if (isSuperAdmin(user)) return true;
    if (row.ownership_scope === 'service') return row.owner_user_id === null || Number(row.owner_user_id) === Number(user.id);
    return Number(row.owner_user_id) === Number(user.id);
}

function canManageConnectionAccount(row, user) {
    return Boolean(row && user && (isSuperAdmin(user)
        || (row.owner_user_id != null && Number(row.owner_user_id) === Number(user.id))));
}

function connectionEndpointDigest(endpoint) {
    return createHash('sha256').update(String(endpoint || '').trim().replace(/\/+$/, '')).digest('hex');
}

function assertConnectionTarget(account, serverId) {
    if (serverId == null || account.server_id == null || String(account.server_id) !== String(serverId)) {
        throw Object.assign(new Error('连接账户未绑定到当前工具服务。'), { status: 403, code: 'CONNECTION_ACCOUNT_TARGET_MISMATCH' });
    }
}

function createConnectionAccountStore(deps = {}) {
    const read = deps.query || query;
    const readOne = deps.queryOne || queryOne;
    const write = deps.execute || execute;
    const transact = deps.transaction || transaction;
    const now = deps.getBeijingTimestamp || getBeijingTimestamp;

    async function ensureMcpConnectorDefinition(server, executor = { queryOne: readOne, execute: write }) {
        const db = databaseApi(executor);
        const slug = 'pivot.mcp-server';
        let definition = await db.one('SELECT * FROM connector_definitions WHERE slug = ?', [slug]);
        if (!definition) {
            definition = await db.one(`
                INSERT INTO connector_definitions (
                    slug, display_name, category, auth_type, supported_protocols, owner, version, status, created_at, updated_at
                ) VALUES (?, ?, 'mcp', 'api_key', ?::jsonb, 'Pivot', '1.0.0', 'active', ?, ?)
                RETURNING *
            `, [slug, 'MCP 工具服务', JSON.stringify(['mcp']), now(), now()]);
        }
        return definition;
    }

    async function createAccount(user, input = {}) {
        const connectorId = Number(input.connectorId ?? input.connector_id);
        if (!Number.isSafeInteger(connectorId) || connectorId <= 0) {
            const error = new Error('请选择有效的连接器。'); error.status = 400; throw error;
        }
        const definition = await readOne("SELECT * FROM connector_definitions WHERE id = ? AND status = 'active'", [connectorId]);
        if (!definition) {
            const error = new Error('连接器不存在或已停用。'); error.status = 404; throw error;
        }
        const scope = assertOwnershipScope(input.ownershipScope ?? input.ownership_scope ?? 'personal');
        if (scope !== 'personal' && !isSuperAdmin(user)) {
            const error = new Error('只有管理员可以创建单位或服务账号连接。'); error.status = 403; throw error;
        }
        const requestedDisplayName = input.displayName ?? input.display_name ?? definition.display_name ?? '';
        const displayName = String(requestedDisplayName).trim().slice(0, 255);
        if (!displayName) {
            const error = new Error('请填写连接账户名称。'); error.status = 400; throw error;
        }
        const serverId = input.serverId ?? input.server_id ?? null;
        if (serverId != null && (!Number.isSafeInteger(Number(serverId)) || Number(serverId) <= 0
            || !await require('./mcp-client').getAccessibleMcpServer(serverId, user))) {
            throw Object.assign(new Error('关联的工具服务不可用。'), { status: 404, code: 'CONNECTION_ACCOUNT_TARGET_MISMATCH' });
        }
        const nowValue = now();
        const row = await readOne(`
            INSERT INTO connection_accounts (
                connector_id, server_id, tenant_id, owner_user_id, ownership_scope, display_name, auth_state,
                scopes, metadata, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'unconnected', ?::jsonb, ?::jsonb, ?, ?) RETURNING *
        `, [
            definition.id, serverId, scope !== 'personal' ? (input.tenantId ?? input.tenant_id ?? null) : null,
            scope === 'service' ? null : user.id, scope, displayName,
            JSON.stringify(Array.isArray(input.scopes) ? input.scopes.slice(0, 100) : []), JSON.stringify(input.metadata && typeof input.metadata === 'object' ? input.metadata : {}), nowValue, nowValue
        ]);
        return publicConnectionAccount(row, user);
    }

    async function ensureLegacyMcpAccount(server, user = null) {
        if (!server?.id) return null;
        return transact(async trx => {
            const db = databaseApi(trx);
            const definition = await ensureMcpConnectorDefinition(server, trx);
            const ownerUserId = server.user_id ?? user?.id ?? null;
            const existing = await db.one(`
                SELECT * FROM connection_accounts
                WHERE server_id = ? AND owner_user_id IS NOT DISTINCT FROM ?
                ORDER BY id ASC LIMIT 1
            `, [server.id, ownerUserId]);
            if (existing) return publicConnectionAccount(existing);
            const databaseBacked = String(server.base_url || '').startsWith('pivot-db://');
            const state = server.api_key || databaseBacked ? 'active' : 'unconnected';
            const row = await db.one(`
                INSERT INTO connection_accounts (
                    connector_id, server_id, owner_user_id, ownership_scope, display_name, auth_state,
                    encrypted_secret_ref, metadata, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?)
                RETURNING *
            `, [
                definition.id, server.id, ownerUserId, ownerUserId ? 'personal' : 'service',
                `${server.name || 'MCP 服务'} 连接`, state,
                server.api_key ? `mcp_servers:${server.id}:api_key` : (databaseBacked ? `mcp_database_connections:${server.id}` : ''), JSON.stringify({ legacyServerId: server.id, migration: 'compatibility' }), now(), now()
            ]);
            return publicConnectionAccount(row);
        });
    }

    async function listForUser(user, options = {}) {
        const includeInactive = options.includeInactive === true;
        const rows = await read(`
            SELECT a.*, d.slug AS connector_slug, d.display_name AS connector_name, d.auth_type, d.category, d.status AS connector_status
            FROM connection_accounts a
            JOIN connector_definitions d ON d.id = a.connector_id
            WHERE (? = 1 OR a.owner_user_id = ? OR (a.ownership_scope = 'service' AND a.owner_user_id IS NULL))
              AND (? = 1 OR a.auth_state NOT IN ('revoked', 'disabled'))
            ORDER BY a.updated_at DESC, a.id DESC
        `, [isSuperAdmin(user) ? 1 : 0, user?.id || 0, includeInactive ? 1 : 0]);
        return rows.map(row => publicConnectionAccount(row, user));
    }

    async function getForUser(id, user) {
        const row = await readOne(`
            SELECT a.*, d.slug AS connector_slug, d.display_name AS connector_name, d.auth_type, d.category, d.status AS connector_status
            FROM connection_accounts a JOIN connector_definitions d ON d.id = a.connector_id
            WHERE a.id = ?
        `, [id]);
        return canAccessConnectionAccount(row, user) ? publicConnectionAccount(row, user) : null;
    }

    async function transition(id, user, patch = {}) {
        const current = await readOne('SELECT * FROM connection_accounts WHERE id = ?', [id]);
        if (!canManageConnectionAccount(current, user)) {
            const error = new Error('连接账户不存在或无权访问。');
            error.status = 404;
            throw error;
        }
        const state = patch.authState === undefined && patch.auth_state === undefined ? current.auth_state : assertState(patch.authState ?? patch.auth_state);
        const requestedDisplayName = patch.displayName ?? patch.display_name ?? current.display_name ?? '';
        const displayName = String(requestedDisplayName).trim().slice(0, 255) || current.display_name;
        const scopes = Array.isArray(patch.scopes) ? patch.scopes.map(item => String(item || '').trim()).filter(Boolean).slice(0, 100) : parseJson(current.scopes, []);
        const expiresAt = patch.expiresAt ?? patch.expires_at ?? current.expires_at ?? null;
        const lastError = String(patch.lastError ?? patch.last_error ?? (state === 'active' ? '' : current.last_error || '')).slice(0, 2000);
        const revokedAt = state === 'revoked' ? now() : (current.revoked_at || null);
        const changed = await write(`
            UPDATE connection_accounts
            SET display_name = ?, auth_state = ?, scopes = ?::jsonb, expires_at = ?,
                last_refresh_at = CASE WHEN ? = 'active' THEN ? ELSE last_refresh_at END,
                last_error = ?, revoked_at = ?, updated_at = ?, auth_revision = auth_revision + 1
            WHERE id = ? AND (auth_revision = ? OR ? IN ('disabled', 'revoked'))
        `, [displayName, state, JSON.stringify(scopes), expiresAt, state, now(), lastError, revokedAt, now(), id, current.auth_revision, state]);
        if (!changed) throw Object.assign(new Error('连接账户状态已变化，请刷新后重试。'), { status: 409, code: 'CONNECTION_ACCOUNT_STATE_CONFLICT' });
        return await getForUser(id, user);
    }

    async function assertUsable(id, user, requiredScopes = []) {
        const account = await getForUser(id, user);
        if (!account) {
            const error = new Error('未找到可用的连接账户。');
            error.code = 'CONNECTION_ACCOUNT_UNAVAILABLE';
            error.status = 403;
            throw error;
        }
        assertAccountReady(account, requiredScopes);
        return account;
    }

    function assertAccountReady(account, requiredScopes = []) {
        if (account.auth_state !== 'active' || account.connector_status === 'disabled') {
            const error = new Error(account.auth_state === 'revoked' ? '连接授权已撤销，请重新授权。' : '连接账户当前不可用，请完成授权或修复连接。');
            error.code = account.auth_state === 'revoked' ? 'CONNECTION_ACCOUNT_REVOKED' : 'CONNECTION_ACCOUNT_REAUTH_REQUIRED';
            error.status = 403;
            throw error;
        }
        if (account.expires_at && Date.parse(account.expires_at) <= Date.now()) {
            const error = new Error('连接授权已过期，请重新授权。');
            error.code = 'CONNECTION_ACCOUNT_EXPIRED';
            error.status = 403;
            throw error;
        }
        const scopes = new Set(parseJson(account.scopes, []));
        const missing = (requiredScopes || []).filter(scope => !scopes.has(scope));
        if (missing.length) {
            const error = new Error('连接账户缺少调用该工具所需的授权范围。');
            error.code = 'CONNECTION_ACCOUNT_SCOPE_MISSING';
            error.status = 403;
            error.missingScopes = missing;
            throw error;
        }
    }

    async function bindToolConnection(user, input = {}) {
        const toolItemId = Number(input.toolItemId ?? input.tool_item_id);
        const connectionAccountId = Number(input.connectionAccountId ?? input.connection_account_id);
        if (!Number.isSafeInteger(toolItemId) || toolItemId <= 0 || !Number.isSafeInteger(connectionAccountId) || connectionAccountId <= 0) {
            const error = new Error('请指定有效的工具目录项和连接账户。'); error.status = 400; throw error;
        }
        const account = await getForUser(connectionAccountId, user);
        if (!account?.canManage) {
            const error = new Error('连接账户不存在或无权访问。'); error.status = 404; throw error;
        }
        const tool = await readOne('SELECT id, server_id FROM tool_catalog_items WHERE id = ?', [toolItemId]);
        if (!tool) {
            const error = new Error('工具目录项不存在。'); error.status = 404; throw error;
        }
        assertConnectionTarget(account, tool.server_id);
        const server = await require('./mcp-client').getAccessibleMcpServer(tool.server_id, user);
        if (!server) throw Object.assign(new Error('工具服务不可用。'), { status: 404 });
        const isDefault = input.isDefault === true || input.is_default === true;
        if (isDefault && !isSuperAdmin(user) && String(server.user_id) !== String(user.id)) {
            throw Object.assign(new Error('只有工具服务所有者或系统管理员可以设置默认连接。'), { status: 403, code: 'CONNECTION_DEFAULT_FORBIDDEN' });
        }
        const allowedScopes = Array.isArray(input.allowedScopes || input.allowed_scopes)
            ? (input.allowedScopes || input.allowed_scopes).map(item => String(item || '').trim()).filter(Boolean).slice(0, 100)
            : [];
        const fieldPolicy = input.fieldPolicy && typeof input.fieldPolicy === 'object' && !Array.isArray(input.fieldPolicy) ? input.fieldPolicy : {};
        await transact(async trx => {
            const db = databaseApi(trx);
            await db.one('SELECT id FROM tool_catalog_items WHERE id = ? FOR UPDATE', [toolItemId]);
            if (isDefault) await db.mutate("UPDATE tool_connection_bindings SET is_default = FALSE, updated_at = ? WHERE tool_item_id = ? AND status = 'active'", [now(), toolItemId]);
            await db.mutate(`
                INSERT INTO tool_connection_bindings (tool_item_id, connection_account_id, allowed_scopes, field_policy, is_default, status, created_at, updated_at)
                VALUES (?, ?, ?::jsonb, ?::jsonb, ?, 'active', ?, ?)
                ON CONFLICT(tool_item_id, connection_account_id) DO UPDATE SET
                    allowed_scopes = excluded.allowed_scopes, field_policy = excluded.field_policy,
                    is_default = excluded.is_default, status = 'active', updated_at = excluded.updated_at
            `, [toolItemId, connectionAccountId, JSON.stringify(allowedScopes), JSON.stringify(fieldPolicy), isDefault, now(), now()]);
        });
        return await readOne(`SELECT * FROM tool_connection_bindings WHERE tool_item_id = ? AND connection_account_id = ?`, [toolItemId, connectionAccountId]);
    }

    async function resolveBoundConnection(toolItemId, user) {
        const rows = await read(`
            SELECT b.connection_account_id, b.allowed_scopes, b.is_default, b.status
            FROM tool_connection_bindings b
            JOIN connection_accounts a ON a.id = b.connection_account_id
            WHERE b.tool_item_id = ? AND b.status = 'active'
            ORDER BY (a.owner_user_id IS NOT DISTINCT FROM ?) DESC, b.is_default DESC, b.updated_at DESC, b.id DESC
        `, [toolItemId, user.id]);
        for (const row of rows) {
            const account = await getForUser(row.connection_account_id, user);
            if (account?.auth_state === 'active' && !account.isExpired && account.connector_status !== 'disabled') {
                return { account, binding: { ...row, allowed_scopes: parseJson(row.allowed_scopes, []) } };
            }
        }
        return null;
    }

    async function getConnectionAuthorization(id, user, server) {
        const row = await readOne(`SELECT a.*, d.auth_type, d.status AS connector_status,
            d.config AS config, d.default_scopes FROM connection_accounts a
            JOIN connector_definitions d ON d.id = a.connector_id WHERE a.id = ?`, [id]);
        if (!canAccessConnectionAccount(row, user)) throw Object.assign(new Error('未找到可用的连接账户。'), { status: 403, code: 'CONNECTION_ACCOUNT_UNAVAILABLE' });
        assertAccountReady(row);
        assertConnectionTarget(row, server?.id);
        // 旧 API 密钥继续由已登记工具服务自身管理。
        if (row.auth_type !== 'oauth2') return null;
        if (row.endpoint_digest !== connectionEndpointDigest(server.base_url)
            || row.connector_digest !== require('./connection-oauth').oauthConfigDigest(row)) {
            throw Object.assign(new Error('工具服务地址已变化，请重新授权连接账户。'), { status: 409, code: 'CONNECTION_ACCOUNT_REAUTH_REQUIRED' });
        }
        let decoded = '';
        try { decoded = decryptSecret(row.encrypted_secret_ref, `connection_accounts:${id}:oauth_tokens`); }
        catch (_) { decoded = ''; }
        if (decoded) {
            const tokens = parseJson(decoded, {});
            if (tokens.accessToken) return { type: 'bearer', token: String(tokens.accessToken), accountId: row.id };
        }
        throw Object.assign(new Error('连接账户没有有效的访问令牌，请重新授权。'), { status: 409, code: 'CONNECTION_ACCOUNT_REAUTH_REQUIRED' });
    }

    return { assertUsable, bindToolConnection, createAccount, ensureLegacyMcpAccount, getConnectionAuthorization, getForUser, listForUser, resolveBoundConnection, transition };
}

const defaultStore = createConnectionAccountStore();

module.exports = {
    canManageConnectionAccount,
    connectionEndpointDigest,
    assertConnectionTarget,
    publicConnectionAccount,
    ...defaultStore
};
