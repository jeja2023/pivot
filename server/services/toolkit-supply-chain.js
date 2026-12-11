'use strict';

const crypto = require('crypto');
const { query: selectMany, queryOne: selectOne, transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { isSuperAdmin } = require('../permissions');
const { assertRegisteredCapabilities } = require('./agent-capability-registry');
const { normalizeCatalogTools, activeRelease, releaseItems } = require('./tool-catalog-releases');
const { getAccessibleMcpServer } = require('./mcp-client');
const { validateJsonSchemaDefinition } = require('./agent-dag-contracts');

const TOOLKIT_SLUG_RE = /^[a-z0-9][a-z0-9.-]{1,126}$/;
const SEMVER_RE = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const MIN_RELEASE_TOP3_RATE = 80;
const PROTOCOL_TYPES = new Set(['mcp', 'builtin', 'api_operation']);

function stable(value) {
    if (Array.isArray(value)) return value.map(stable);
    if (!value || typeof value !== 'object') return value;
    return Object.keys(value).sort().reduce((target, key) => { target[key] = stable(value[key]); return target; }, {});
}

function canonical(value) { return JSON.stringify(stable(value)); }
function digest(value) { return crypto.createHash('sha256').update(typeof value === 'string' ? value : canonical(value)).digest('hex'); }
function parseJson(value, fallback = {}) { if (value && typeof value === 'object') return value; try { return JSON.parse(value || '') || fallback; } catch (_) { return fallback; } }
function toolkitError(message, code = 'TOOLKIT_MANIFEST_INVALID', status = 422) { const error = new Error(message); error.code = code; error.status = status; return error; }

function normalizedProtocol(manifest = {}) {
    const protocol = manifest.protocol && typeof manifest.protocol === 'object' && !Array.isArray(manifest.protocol) ? manifest.protocol : {};
    const type = String(protocol.type || manifest.protocolType || '').trim().toLowerCase();
    const versions = Array.isArray(protocol.versions) ? protocol.versions.map(item => String(item || '').trim()).filter(Boolean).slice(0, 10) : [];
    return { type, versions };
}

function validateToolkitManifest(raw = {}) {
    const manifest = raw && typeof raw === 'object' && !Array.isArray(raw) ? JSON.parse(JSON.stringify(raw)) : {};
    const errors = [];
    const schemaVersion = String(manifest.schemaVersion || manifest.schema_version || '').trim();
    if (schemaVersion !== '1.0') errors.push('schemaVersion 必须为 1.0。');
    const slug = String(manifest.slug || '').trim().toLowerCase();
    if (!TOOLKIT_SLUG_RE.test(slug)) errors.push('slug 只能使用小写字母、数字、点和短横线，长度 2–127。');
    const version = String(manifest.version || '').trim();
    if (!SEMVER_RE.test(version)) errors.push('version 必须为语义化版本，例如 1.2.3。');
    const displayName = String(manifest.displayName || manifest.display_name || '').trim().slice(0, 255);
    if (!displayName) errors.push('displayName 为必填项。');
    const publisher = String(manifest.publisher || '').trim().slice(0, 255);
    if (!publisher) errors.push('publisher 为必填项。');
    const protocol = normalizedProtocol(manifest);
    if (!PROTOCOL_TYPES.has(protocol.type)) errors.push('protocol.type 必须为 mcp、builtin 或 api_operation。');
    if (protocol.type === 'mcp' && !protocol.versions.length) errors.push('MCP 工具包必须声明支持的协议版本。');
    const tools = [...new Set((Array.isArray(manifest.tools) ? manifest.tools : []).map(item => String(item || '').trim()).filter(Boolean))];
    if (!tools.length || tools.length > 2_000) errors.push('tools 必须包含 1–2000 个稳定工具名。');
    if (tools.some(name => !/^[A-Za-z0-9_.-]{1,128}$/.test(name))) errors.push('tools 中存在不合法的工具名。');
    const capabilityResult = assertRegisteredCapabilities(manifest.requiredCapabilities || manifest.required_capabilities || []);
    if (!capabilityResult.valid) errors.push(`requiredCapabilities 包含未登记能力：${capabilityResult.unknown.join('、')}。`);
    const scopes = [...new Set((Array.isArray(manifest.requiredScopes || manifest.required_scopes) ? (manifest.requiredScopes || manifest.required_scopes) : []).map(item => String(item || '').trim()).filter(Boolean))].slice(0, 100);
    const dataClassification = String(manifest.dataClassification || manifest.data_classification || 'internal').trim();
    if (!['public', 'internal', 'confidential', 'restricted'].includes(dataClassification)) errors.push('dataClassification 必须为 public、internal、confidential 或 restricted。');
    const privacyUrl = String(manifest.privacyUrl || manifest.privacy_url || '').trim();
    if (privacyUrl) {
        try { if (new URL(privacyUrl).protocol !== 'https:') errors.push('privacyUrl 必须使用 HTTPS。'); } catch (_) { errors.push('privacyUrl 不是有效 URL。'); }
    }
    const signature = String(manifest.signature || '').trim();
    const keyId = String(manifest.keyId || manifest.key_id || '').trim();
    if (signature && !keyId) errors.push('签名工具包必须声明 keyId。');
    return {
        valid: errors.length === 0,
        errors,
        manifest: {
            schemaVersion, slug, version, displayName, publisher,
            protocol: { type: protocol.type, versions: protocol.versions }, tools,
            requiredCapabilities: capabilityResult.capabilities,
            requiredScopes: scopes,
            dataClassification,
            privacyUrl,
            docsUrl: String(manifest.docsUrl || manifest.docs_url || '').trim(),
            healthcheck: manifest.healthcheck === true,
            signature,
            keyId
        }
    };
}

function verifyToolkitSignature(manifest, key = null) {
    const signature = String(manifest?.signature || '').trim();
    if (!signature) return { verified: false, reason: 'unsigned' };
    if (!key || key.status !== 'active' || key.revoked_at || (key.expires_at && Date.parse(key.expires_at) <= Date.now())) return { verified: false, reason: 'key_unavailable' };
    if (key.publisher !== manifest.publisher) return { verified: false, reason: 'publisher_mismatch' };
    try {
        const publicKey = rsaPublicKey(key.public_key_pem);
        const payload = { ...manifest, signature: undefined, keyId: undefined };
        delete payload.signature;
        delete payload.keyId;
        const verified = crypto.verify('RSA-SHA256', Buffer.from(canonical(payload)), publicKey, Buffer.from(signature, 'base64'));
        return { verified, reason: verified ? 'verified' : 'signature_invalid', keyId: key.key_id };
    } catch (_) { return { verified: false, reason: 'signature_invalid' }; }
}

function rsaPublicKey(pem) {
    const key = crypto.createPublicKey(pem);
    if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < 2048) {
        throw toolkitError('工具包签名需要至少 2048 位的 RSA 公钥。', 'TOOLKIT_SIGNING_KEY_INVALID');
    }
    return key;
}

function validateToolkitTools(manifest, tools = [], serverId = 1) {
    const errors = [];
    let normalized = [];
    try { normalized = normalizeCatalogTools(tools, { serverId }); } catch (error) { errors.push(...(error.details || [error.message])); }
    const declared = new Set(manifest.tools || []);
    const found = new Set(normalized.map(item => item.toolName));
    const missing = [...declared].filter(name => !found.has(name));
    if (missing.length) errors.push(`Manifest 声明的工具未在目录中发现：${missing.slice(0, 10).join('、')}。`);
    normalized.forEach(tool => {
        if (tool.outputSchema && Object.keys(tool.outputSchema).length) validateJsonSchemaDefinition(tool.outputSchema, `${tool.toolName}.output_schema`, errors);
    });
    return { passed: errors.length === 0, errors, toolCount: normalized.length, normalized };
}

async function registerToolkitSigningKey(user, input = {}) {
    if (!isSuperAdmin(user)) throw toolkitError('只有系统管理员可以登记工具包签名密钥。', 'TOOLKIT_SIGNING_KEY_FORBIDDEN', 403);
    const keyId = String(input.keyId || input.key_id || '').trim().slice(0, 128);
    const publisher = String(input.publisher || '').trim().slice(0, 255);
    const publicKey = String(input.publicKeyPem || input.public_key_pem || '').trim();
    if (!keyId || !publisher || !publicKey.includes('BEGIN PUBLIC KEY')) throw toolkitError('请提供 keyId、publisher 和 PEM 公钥。');
    try { rsaPublicKey(publicKey); } catch (_) { throw toolkitError('请输入有效的 2048 位或更长的 RSA 公钥。', 'TOOLKIT_SIGNING_KEY_INVALID'); }
    const now = getBeijingTimestamp();
    return await selectOne(`
        INSERT INTO toolkit_signing_keys (key_id, publisher, algorithm, public_key_pem, status, expires_at, created_by, created_at, updated_at)
        VALUES (?, ?, 'RSA-SHA256', ?, 'active', ?, ?, ?, ?)
        ON CONFLICT(key_id) DO UPDATE SET publisher = excluded.publisher, public_key_pem = excluded.public_key_pem,
            status = 'active', expires_at = excluded.expires_at, revoked_at = NULL, updated_at = excluded.updated_at
        RETURNING *
    `, [keyId, publisher, publicKey, input.expiresAt || input.expires_at || null, user.id, now, now]);
}

async function createToolkitRelease(user, input = {}) {
    const checked = validateToolkitManifest(input.manifest || input);
    if (!checked.valid) throw toolkitError(`工具包 Manifest 校验失败：${checked.errors.join('；')}`);
    const manifest = checked.manifest;
    const key = manifest.keyId ? await selectOne('SELECT * FROM toolkit_signing_keys WHERE key_id = ?', [manifest.keyId]) : null;
    const signature = verifyToolkitSignature(manifest, key);
    const now = getBeijingTimestamp();
    const validation = { manifest: { passed: true, errors: [] }, signature, tools: { passed: false, errors: ['待连接工具目录后校验。'] } };
    const status = signature.verified ? 'validated' : 'draft';
    return await selectOne(`
        INSERT INTO toolkit_releases (slug, version, display_name, publisher, protocol_type, protocol_versions, manifest, content_digest, signature, signing_key_id, signature_verified, validation, server_id, status, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?)
        RETURNING *
    `, [manifest.slug, manifest.version, manifest.displayName, manifest.publisher, manifest.protocol.type, JSON.stringify(manifest.protocol.versions), JSON.stringify(manifest), digest({ ...manifest, signature: undefined }), manifest.signature, manifest.keyId || null, signature.verified, JSON.stringify(validation), Number(input.serverId || input.server_id) || null, status, user.id, now, now]);
}

async function inspectReleaseEvidence(db, release, runId, evaluatorId) {
    const checked = validateToolkitManifest(parseJson(release.manifest, {}));
    const manifest = checked.manifest;
    const key = manifest.keyId ? await db.queryOne('SELECT * FROM toolkit_signing_keys WHERE key_id = ? FOR SHARE', [manifest.keyId]) : null;
    const signature = verifyToolkitSignature(manifest, key);
    const server = release.server_id && await db.queryOne('SELECT id, status FROM mcp_servers WHERE id = ? FOR UPDATE', [release.server_id]);
    const catalog = server?.status === 'active' ? await activeRelease(server.id, db) : null;
    const items = catalog ? await releaseItems(catalog.id, db) : [];
    const missing = manifest.tools.filter(name => !items.some(item => item.tool_name === name));
    const tools = {
        passed: Boolean(catalog && !missing.length && items.length),
        errors: !catalog ? ['工具包缺少可用的已激活目录。'] : missing.length ? ['目录缺少 Manifest 声明的工具。'] : [],
        toolCount: items.length,
        releaseId: catalog?.id || null,
        catalogDigest: catalog?.source_digest || ''
    };
    const run = runId ? await db.queryOne(`SELECT * FROM tool_eval_runs WHERE id = ? AND status = 'completed'
        AND release_id = ? AND created_by = ?`, [runId, tools.releaseId, evaluatorId]) : null;
    const summary = parseJson(run?.summary, {});
    const caseCount = Number(summary.caseCount || 0);
    const top3Rate = Number(summary.top3Rate || 0);
    const coveredTools = new Set(Array.isArray(summary.coveredTools) ? summary.coveredTools : []);
    const passed = Boolean(run && summary.catalogDigest === tools.catalogDigest && caseCount >= 1
        && top3Rate >= MIN_RELEASE_TOP3_RATE && manifest.tools.every(name => coveredTools.has(`mcp.${server.id}.${name}`)));
    return {
        manifest: { passed: checked.valid, errors: checked.errors },
        signature,
        tools,
        evaluation: {
            runId: run?.id || '', actorId: run?.created_by || null, caseCount, top3Rate,
            minimumTop3Rate: MIN_RELEASE_TOP3_RATE, passed,
            errors: passed ? [] : ['需要通过当前目录版本的工具选择评测，覆盖 Manifest 声明的全部工具。']
        }
    };
}

function passedReleaseGates(validation) {
    return ['manifest', 'signature', 'tools', 'evaluation'].every(key =>
        key === 'signature' ? validation.signature?.verified === true : validation[key]?.passed === true);
}

async function validateToolkitRelease(id, user, options = {}) {
    const runId = String(options.evaluationRunId || options.evaluation_run_id || '').trim();
    return await transaction(async db => {
        const release = await db.queryOne('SELECT * FROM toolkit_releases WHERE id = ? AND (created_by = ? OR ? = 1) FOR UPDATE', [id, user.id, isSuperAdmin(user) ? 1 : 0]);
        if (!release || (release.server_id && !await getAccessibleMcpServer(release.server_id, user))) return null;
        if (release.status === 'published') throw toolkitError('已发布工具包请创建新版本后重新校验。', 'TOOLKIT_RELEASE_ALREADY_PUBLISHED', 409);
        const validation = await inspectReleaseEvidence(db, release, runId, user.id);
        const status = passedReleaseGates(validation) ? 'pending_review' : 'blocked';
        return await db.queryOne(`UPDATE toolkit_releases SET signature_verified = ?, validation = ?::jsonb, status = ?, updated_at = ?
            WHERE id = ? RETURNING *`, [validation.signature.verified, JSON.stringify(validation), status, getBeijingTimestamp(), id]);
    });
}

async function reviewToolkitRelease(id, user, input = {}) {
    if (!isSuperAdmin(user)) throw toolkitError('只有系统管理员可以审核工具包发布。', 'TOOLKIT_REVIEW_FORBIDDEN', 403);
    const status = String(input.status || '').trim();
    if (!['published', 'blocked'].includes(status)) throw toolkitError('审核状态只能为 published 或 blocked。');
    const note = String(input.note || input.reviewNote || '').trim().slice(0, 2000);
    return await transaction(async db => {
        const release = await db.queryOne('SELECT * FROM toolkit_releases WHERE id = ? FOR UPDATE', [id]);
        if (!release) return null;
        let validation = parseJson(release.validation, {});
        if (status === 'published') {
            const previous = validation;
            if (release.status !== 'pending_review' || !passedReleaseGates(previous)) {
                throw toolkitError('请先完成当前工具包版本的校验。', 'TOOLKIT_RELEASE_GATE_FAILED', 409);
            }
            validation = await inspectReleaseEvidence(db, release, previous.evaluation.runId, previous.evaluation.actorId);
            if (!passedReleaseGates(validation) || validation.tools.catalogDigest !== previous.tools.catalogDigest) {
                throw toolkitError('工具包发布依据已变化，请重新校验。', 'TOOLKIT_RELEASE_GATE_FAILED', 409);
            }
        }
        const now = getBeijingTimestamp();
        return await db.queryOne(`UPDATE toolkit_releases SET status = ?, validation = ?::jsonb, review_note = ?,
            reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ? RETURNING *`,
        [status, JSON.stringify(validation), note, user.id, now, now, id]);
    });
}

async function listToolkitReleases(user, options = {}) {
    const includeAll = isSuperAdmin(user) && options.includeAll === true;
    const rows = await selectMany(`
        SELECT id, slug, version, display_name, publisher, protocol_type, protocol_versions, content_digest,
               signing_key_id, signature_verified, validation, server_id, status, review_note, reviewed_by, reviewed_at,
               created_by, created_at, updated_at
        FROM toolkit_releases WHERE (? = 1 OR created_by = ? OR status = 'published')
        ORDER BY updated_at DESC, id DESC LIMIT 200
    `, [includeAll ? 1 : 0, user.id]);
    return rows.map(row => ({ ...row, protocol_versions: parseJson(row.protocol_versions, []), validation: parseJson(row.validation, {}) }));
}

module.exports = {
    createToolkitRelease,
    listToolkitReleases,
    registerToolkitSigningKey,
    reviewToolkitRelease,
    validateToolkitManifest,
    validateToolkitRelease,
    validateToolkitTools,
    verifyToolkitSignature
};
