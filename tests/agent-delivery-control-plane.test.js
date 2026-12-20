const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

const skipWithoutDatabase = { skip: !process.env.DATABASE_URL };
const suffix = crypto.randomBytes(4).toString('hex');

const { approveSkillVersionForSharing, createSkillVersion, publishSkillVersion, resolvePublishedSkill, validateSkillVersion } = require('../server/services/agent-releases');
const { listAgentSkillsForUser } = require('../server/services/agent-skills');
const { createStandaloneArtifact } = require('../server/services/agent-artifacts');
const { deleteSkillReleasePermission, listSkillReleasePermissions, upsertSkillReleasePermission } = require('../server/services/agent-skill-access');
const { recordSigningEnvelope } = require('../server/services/agent-skill-signing');
const { claimConnectorTask, completeConnectorTask, createConnectorTask, heartbeatConnector, listConnectorDevices, reclaimConnectorTasks, waitForConnectorTask } = require('../server/services/agent-local-connector');
const { handleWorkspaceMemorySourceEvent } = require('../server/services/workspace-memory-source-lifecycle');
const { listCachedMcpTools } = require('../server/services/mcp-client');
const { issueExecutionGrant } = require('../server/services/agent-execution-grant');
const { registerExecutionGrant } = require('../server/services/agent-execution-grant-ledger');
const { putBuffer, readBuffer, buildCasRef, incrementRefCount, deleteIfUnreferenced, openReadStream } = require('../server/services/agent-artifact-cas');
const { createRendition, issueDownloadToken, consumeDownloadToken, getRenditionForUser } = require('../server/services/agent-artifact-renditions');
const {
    claimDeliveryIntent,
    confirmDelivery,
    createDeliveryIntent,
    failDelivery,
    reclaimDeliveryIntents,
    traceDeliveryChain
} = require('../server/services/agent-artifact-delivery');
const {
    attestLocalDevice,
    issueDeviceChallenge,
    registerLocalDevice,
    registerOutputGrant,
    revokeLocalDevice,
    revokeOutputGrant
} = require('../server/services/agent-local-devices');

function pool() {
    return require('../server/db/pg-connection').getPgPool();
}

async function ensureTenant(name) {
    const existing = await pool().query('SELECT id FROM organizations WHERE slug = $1', [name]);
    if (existing.rows.length) return Number(existing.rows[0].id);
    const created = await pool().query(
        "INSERT INTO organizations (name, slug, status) VALUES ($1, $1, 'active') RETURNING id",
        [name]
    );
    return Number(created.rows[0].id);
}

async function ensureTeam(tenantId, slug) {
    const existing = await pool().query('SELECT id FROM teams WHERE organization_id = $1 AND slug = $2', [tenantId, slug]);
    if (existing.rows.length) return Number(existing.rows[0].id);
    const created = await pool().query(
        "INSERT INTO teams (organization_id, name, slug, status) VALUES ($1, $2, $2, 'active') RETURNING id",
        [tenantId, slug]
    );
    return Number(created.rows[0].id);
}

async function ensureUser(username, role = 'admin') {
    const existing = await pool().query('SELECT id, role FROM users WHERE username = $1', [username]);
    if (existing.rows.length) return { id: Number(existing.rows[0].id), username, role: existing.rows[0].role };
    const created = await pool().query(
        "INSERT INTO users (username, password_hash, nickname, unit, role, status, created_at) VALUES ($1, 'hash', $1, 'QA', $2, 'active', NOW()) RETURNING id",
        [username, role]
    );
    return { id: Number(created.rows[0].id), username, role };
}

async function joinTeam(teamId, userId, role = 'admin') {
    await pool().query(
        "INSERT INTO team_members (team_id, user_id, role, status) VALUES ($1, $2, $3, 'active') ON CONFLICT (team_id, user_id) DO UPDATE SET status = 'active', role = $3",
        [teamId, userId, role]
    );
}

async function createRunAndArtifact(user) {
    const runId = `run-${suffix}-${crypto.randomBytes(3).toString('hex')}`;
    await pool().query(
        "INSERT INTO agent_runs (id, user_id, goal, status, created_at, updated_at) VALUES ($1, $2, '交付链路集成测试', 'succeeded', NOW(), NOW())",
        [runId, user.id]
    );
    const artifact = await pool().query(
        "INSERT INTO agent_artifacts (run_id, user_id, type, title, content, note, created_at, updated_at) VALUES ($1, $2, 'summary', '年度核查通知', '正文', '', NOW(), NOW()) RETURNING id",
        [runId, user.id]
    );
    return { runId, artifactId: Number(artifact.rows[0].id) };
}

function documentIr(title = '关于开展年度核查的通知') {
    return {
        ir_version: '1',
        doc_type: 'report',
        meta: { title, issuer: '示例单位', issued_at: '2026-08-31' },
        blocks: [
            { type: 'heading', level: 1, text: '一、总体要求' },
            { type: 'paragraph', runs: [{ text: '正文示例。' }], style: { indent_chars: 2, line_height: 1.5 } }
        ],
        footer: { page_number: true, format: '— {page} —' }
    };
}

function signedManifest(name, privateKey, overrides = {}) {
    const { canonicalJson } = require('../server/services/agent-skills');
    const manifest = {
        schemaVersion: 1,
        id: `integration.${name}`,
        name,
        version: '1.0.0',
        title: '集成测试技能',
        capabilities: ['knowledge.search'],
        tools: ['rag.search'],
        inputs: {},
        outputs: {},
        ...overrides
    };
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(canonicalJson(manifest));
    signer.end();
    manifest.signature = signer.sign(privateKey).toString('base64');
    return manifest;
}

function unsignedManifest(name, overrides = {}) {
    return {
        schemaVersion: 1,
        id: `integration.${name}`,
        name,
        version: '1.0.0',
        title: '集成测试技能',
        capabilities: ['knowledge.search'],
        tools: ['rag.search'],
        inputs: {},
        outputs: {},
        ...overrides
    };
}

async function cleanupSkill(name) {
    await pool().query('DELETE FROM agent_skill_releases WHERE name = $1', [name]);
    await pool().query('DELETE FROM agent_skill_validations WHERE skill_version_id IN (SELECT id FROM agent_skill_versions WHERE name = $1)', [name]);
    await pool().query('DELETE FROM agent_skills WHERE name = $1', [name]);
    await pool().query('DELETE FROM agent_skill_versions WHERE name = $1', [name]);
}

async function approveSharedVersion(versionId, user) {
    const previous = {
        publicKey: process.env.AGENT_SKILL_PUBLIC_KEY,
        privateKey: process.env.AGENT_SKILL_ORGANIZATION_PRIVATE_KEY_BASE64,
        keyId: process.env.AGENT_SKILL_ORGANIZATION_KEY_ID
    };
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.AGENT_SKILL_PUBLIC_KEY = keys.publicKey.export({ type: 'spki', format: 'pem' });
    process.env.AGENT_SKILL_ORGANIZATION_PRIVATE_KEY_BASE64 = Buffer.from(keys.privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');
    process.env.AGENT_SKILL_ORGANIZATION_KEY_ID = `org-test-${suffix}`;
    const result = await approveSkillVersionForSharing(versionId, user);
    return {
        result,
        restore() {
            if (previous.publicKey === undefined) delete process.env.AGENT_SKILL_PUBLIC_KEY; else process.env.AGENT_SKILL_PUBLIC_KEY = previous.publicKey;
            if (previous.privateKey === undefined) delete process.env.AGENT_SKILL_ORGANIZATION_PRIVATE_KEY_BASE64; else process.env.AGENT_SKILL_ORGANIZATION_PRIVATE_KEY_BASE64 = previous.privateKey;
            if (previous.keyId === undefined) delete process.env.AGENT_SKILL_ORGANIZATION_KEY_ID; else process.env.AGENT_SKILL_ORGANIZATION_KEY_ID = previous.keyId;
        }
    };
}

test('createSkillVersion 拒绝外部 ownerKey 并且关闭签名旁路', skipWithoutDatabase, async () => {
    const tenantId = await ensureTenant(`pivot-tenant-a-${suffix}`);
    const user = { ...(await ensureUser(`pivot_owner_${suffix}`)), tenant_id: tenantId };
    const name = `integration-owner-${suffix}`;
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
    try {
        await assert.rejects(
            () => createSkillVersion(user, { manifest: signedManifest(name, privateKey), ownerKey: 'scope:global', requireSignature: false }),
            error => error.code === 'SKILL_OWNER_KEY_FORBIDDEN'
        );
        // signatureVerified 由外部传入 true 时仍须实际校验签名。
        await assert.rejects(
            () => createSkillVersion(user, {
                manifest: { schemaVersion: 1, id: `integration.${name}`, name, version: '1.0.0', capabilities: [], tools: [], inputs: {}, outputs: {} },
                signatureVerified: true,
                requireSignature: true,
                publicKey: publicKeyPem
            }),
            error => error.code === 'SKILL_SIGNATURE_INVALID'
        );
        const version = await createSkillVersion(user, {
            manifest: signedManifest(name, privateKey),
            requireSignature: true,
            publicKey: publicKeyPem
        });
        assert.equal(version.owner_key, `user:${user.id}`);
        assert.equal(Number(version.tenant_id), tenantId);
        assert.match(String(version.content_digest), /^[0-9a-f]{64}$/);
        assert.ok(version.signing_envelope_id, '签名信封必须在导入期落库');
    } finally {
        await cleanupSkill(name);
    }
});

test('个人 SKILL 草稿与个人发布无需组织签名，管理员共享发布自动批准并组织签名', skipWithoutDatabase, async () => {
    const tenantId = await ensureTenant(`pivot-tenant-personal-skill-${suffix}`);
    const user = { ...(await ensureUser(`pivot_personal_skill_${suffix}`, 'admin')), tenant_id: tenantId };
    const name = `personal-skill-${suffix}`;
    const manifest = {
        schemaVersion: 1, id: `integration.${name}`, name, version: '1.0.0',
        title: '个人技能', capabilities: ['knowledge.search'], tools: ['rag.search'], inputs: {}, outputs: {}
    };
    const previousPublic = process.env.AGENT_SKILL_PUBLIC_KEY;
    const previousPrivate = process.env.AGENT_SKILL_ORGANIZATION_PRIVATE_KEY_BASE64;
    const previousKeyId = process.env.AGENT_SKILL_ORGANIZATION_KEY_ID;
    let envelopeId = 0;
    try {
        delete process.env.AGENT_SKILL_PUBLIC_KEY;
        delete process.env.AGENT_SKILL_ORGANIZATION_PRIVATE_KEY_BASE64;
        const version = await createSkillVersion(user, { manifest, strictSpec: true, requireSignature: false });
        const personalValidation = await validateSkillVersion(version.id, user, { strictSpec: true, requireSignature: false });
        assert.equal(personalValidation.passed, true, '个人草稿验证不应被组织签名配置阻断');
        const personalRelease = await publishSkillVersion(version.id, user, { scope: 'personal' });
        assert.equal(personalRelease.rollout_scope, 'personal');

        const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
        process.env.AGENT_SKILL_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' });
        process.env.AGENT_SKILL_ORGANIZATION_PRIVATE_KEY_BASE64 = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');
        process.env.AGENT_SKILL_ORGANIZATION_KEY_ID = `org-test-${suffix}`;
        const organizationRelease = await publishSkillVersion(version.id, user, { scope: 'organization' });
        assert.equal(organizationRelease.rollout_scope, 'organization');
        assert.equal(organizationRelease.autoApproved, true, '管理员共享发布应自动完成批准');
        assert.match(String(organizationRelease.organizationSigningKeyId || ''), /^org-test-/);
        const signedVersion = await pool().query('SELECT signing_envelope_id FROM agent_skill_versions WHERE id = $1', [version.id]);
        envelopeId = Number(signedVersion.rows[0]?.signing_envelope_id || 0);
        assert.ok(envelopeId, '自动共享发布必须写入组织签名信封');
    } finally {
        if (previousPublic === undefined) delete process.env.AGENT_SKILL_PUBLIC_KEY; else process.env.AGENT_SKILL_PUBLIC_KEY = previousPublic;
        if (previousPrivate === undefined) delete process.env.AGENT_SKILL_ORGANIZATION_PRIVATE_KEY_BASE64; else process.env.AGENT_SKILL_ORGANIZATION_PRIVATE_KEY_BASE64 = previousPrivate;
        if (previousKeyId === undefined) delete process.env.AGENT_SKILL_ORGANIZATION_KEY_ID; else process.env.AGENT_SKILL_ORGANIZATION_KEY_ID = previousKeyId;
        await cleanupSkill(name);
        if (envelopeId) await pool().query('DELETE FROM agent_skill_signing_envelopes WHERE id = $1', [envelopeId]);
    }
});

test('普通用户不能借共享发布路径自动批准或自签名', skipWithoutDatabase, async () => {
    const tenantId = await ensureTenant(`pivot-tenant-no-auto-approval-${suffix}`);
    const user = { ...(await ensureUser(`pivot_no_auto_approval_${suffix}`, 'user')), tenant_id: tenantId };
    const name = `no-auto-approval-${suffix}`;
    try {
        const version = await createSkillVersion(user, { manifest: unsignedManifest(name), strictSpec: true, requireSignature: false });
        assert.equal((await validateSkillVersion(version.id, user, { strictSpec: true, requireSignature: false })).passed, true);
        await assert.rejects(
            () => publishSkillVersion(version.id, user, { scope: 'organization' }),
            error => Number(error.status) === 409 && error.code === 'SKILL_SHARED_SIGNATURE_REQUIRED'
        );
    } finally {
        await cleanupSkill(name);
    }
});

test('签名信封按内容寻址复用且不允许原地覆盖', skipWithoutDatabase, async () => {
    const digest = crypto.randomBytes(32).toString('hex');
    const keyId = `test-key-${suffix}`;
    let envelopeId = 0;
    try {
        const first = await recordSigningEnvelope({ contentDigest: digest, keyId, signatureForm: 'detached', signature: 'first-signature' });
        envelopeId = Number(first.id);
        const second = await recordSigningEnvelope({ contentDigest: digest, keyId, signatureForm: 'detached', signature: 'replacement-signature' });
        assert.equal(Number(second.id), envelopeId);
        assert.equal(second.signature, 'first-signature', '已登记信封不得被后续调用原地覆盖');
    } finally {
        if (envelopeId) await pool().query('DELETE FROM agent_skill_signing_envelopes WHERE id = $1', [envelopeId]);
    }
});

test('分离式兼容包签名会随版本持久化，并在后续验证时复用包摘要', skipWithoutDatabase, async () => {
    const tenantId = await ensureTenant(`pivot-tenant-detached-${suffix}`);
    const user = { ...(await ensureUser(`pivot_detached_${suffix}`)), tenant_id: tenantId };
    const name = `detached-skill-${suffix}`;
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const packageDigest = crypto.randomBytes(32).toString('hex');
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(packageDigest);
    signer.end();
    const packageSignature = signer.sign(privateKey).toString('base64');
    try {
        const version = await createSkillVersion(user, {
            manifest: unsignedManifest(name),
            packageSignature,
            packageDigest,
            requireSignature: true,
            strictSpec: true,
            publicKey: publicKey.export({ type: 'spki', format: 'pem' })
        });
        assert.equal(String(version.digest), `sha256:${packageDigest}`);
        const validation = await validateSkillVersion(version.id, user, {
            requireSignature: true,
            strictSpec: true,
            publicKey: publicKey.export({ type: 'spki', format: 'pem' })
        });
        assert.equal(validation.passed, true, `分离式签名应能复验，实际错误：${validation.error_message || ''}`);
        assert.equal(validation.signature.signatureForm, 'detached');
    } finally {
        await cleanupSkill(name);
    }
});

test('技能验证不执行包内脚本，已验证版本的制品不可原地修改', skipWithoutDatabase, async () => {
    const tenantId = await ensureTenant(`pivot-tenant-a-${suffix}`);
    const user = { ...(await ensureUser(`pivot_owner_${suffix}`)), tenant_id: tenantId };
    const name = `integration-immutable-${suffix}`;
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
    try {
        const version = await createSkillVersion(user, { manifest: signedManifest(name, privateKey), requireSignature: true, publicKey: publicKeyPem });
        const validated = await validateSkillVersion(version.id, user, { publicKey: publicKeyPem });
        assert.equal(validated.passed, true, `验证应通过，实际错误：${JSON.stringify(validated.declarative?.errors || [])}`);
        assert.equal(validated.declarative.scriptsExecuted, false);
        assert.equal(validated.sandbox.packageScriptsExecuted, false);
        assert.equal(validated.signature.verified, true);
        await assert.rejects(
            () => pool().query('UPDATE agent_skill_versions SET instructions_md = $1 WHERE id = $2', ['被篡改', version.id]),
            /不可修改/
        );
    } finally {
        await cleanupSkill(name);
    }
});

test('技能目录与发布解析都以租户为首个访问条件，跨租户读取返回空', skipWithoutDatabase, async () => {
    const tenantA = await ensureTenant(`pivot-tenant-a-${suffix}`);
    const tenantB = await ensureTenant(`pivot-tenant-b-${suffix}`);
    const teamA = await ensureTeam(tenantA, `team-a-${suffix}`);
    const publisher = { ...(await ensureUser(`pivot_pub_${suffix}`, 'admin')), tenant_id: tenantA };
    const outsider = { ...(await ensureUser(`pivot_out_${suffix}`, 'user')), tenant_id: tenantB };
    await joinTeam(teamA, publisher.id, 'admin');
    const name = `integration-tenant-${suffix}`;
    let signing = null;
    try {
        const version = await createSkillVersion(publisher, { manifest: unsignedManifest(name), strictSpec: true, requireSignature: false });
        const validated = await validateSkillVersion(version.id, publisher, { requireSignature: false });
        assert.equal(validated.passed, true);
        signing = await approveSharedVersion(version.id, publisher);
        assert.equal(signing.result.validation.passed, true);
        const release = await publishSkillVersion(version.id, publisher, { scope: 'organization' });
        assert.equal(release.status, 'published');
        assert.equal(release.owner_key, `org:${tenantA}`);
        assert.equal(Number(release.tenant_id), tenantA);

        const resolvedForPublisher = await resolvePublishedSkill(name, publisher);
        assert.ok(resolvedForPublisher, '同租户用户必须能解析到组织范围发布');
        const resolvedForOutsider = await resolvePublishedSkill(name, outsider);
        assert.equal(resolvedForOutsider, null, '跨租户用户必须解析不到');

        const catalogForPublisher = await listAgentSkillsForUser(publisher);
        assert.ok(catalogForPublisher.some(item => item.name === name));
        const catalogForOutsider = await listAgentSkillsForUser(outsider);
        assert.equal(catalogForOutsider.some(item => item.name === name), false, '技能目录不得跨租户可见');
    } finally {
        await cleanupSkill(name);
        if (signing?.result?.envelope?.id) await pool().query('DELETE FROM agent_skill_signing_envelopes WHERE id = $1', [signing.result.envelope.id]);
        signing?.restore();
    }
});

test('技能 release ACL 的显式 deny 同时拦截运行时解析与目录投影', skipWithoutDatabase, async () => {
    const tenantId = await ensureTenant(`pivot-tenant-acl-${suffix}`);
    const teamId = await ensureTeam(tenantId, `team-acl-${suffix}`);
    const publisher = { ...(await ensureUser(`pivot_acl_pub_${suffix}`, 'admin')), tenant_id: tenantId };
    const consumer = { ...(await ensureUser(`pivot_acl_user_${suffix}`, 'user')), tenant_id: tenantId };
    await joinTeam(teamId, publisher.id, 'admin');
    await joinTeam(teamId, consumer.id, 'member');
    const name = `integration-acl-${suffix}`;
    let releaseId = 0;
    let permissionId = 0;
    let signing = null;
    try {
        const version = await createSkillVersion(publisher, { manifest: unsignedManifest(name), strictSpec: true, requireSignature: false });
        assert.equal((await validateSkillVersion(version.id, publisher, { requireSignature: false })).passed, true);
        signing = await approveSharedVersion(version.id, publisher);
        assert.equal(signing.result.validation.passed, true);
        const release = await publishSkillVersion(version.id, publisher, { scope: 'organization' });
        releaseId = Number(release.id);
        assert.ok(await resolvePublishedSkill(name, consumer), '同租户组织成员默认可使用发布');
        const permission = await upsertSkillReleasePermission(releaseId, publisher, {
            subjectType: 'user', subjectId: consumer.id, action: 'use', effect: 'deny'
        });
        permissionId = Number(permission.id);
        const permissions = await listSkillReleasePermissions(releaseId, publisher);
        assert.ok(permissions.permissions.some(item => Number(item.id) === permissionId), '管理员必须能查看已写入的 release ACL');
        assert.equal(await resolvePublishedSkill(name, consumer), null, '显式 deny 必须在运行时解析处生效');
        const catalog = await listAgentSkillsForUser(consumer);
        assert.equal(catalog.some(item => item.name === name), false, '目录投影不得绕过 release ACL');
    } finally {
        if (releaseId && permissionId) await deleteSkillReleasePermission(releaseId, permissionId, publisher);
        await cleanupSkill(name);
        if (signing?.result?.envelope?.id) await pool().query('DELETE FROM agent_skill_signing_envelopes WHERE id = $1', [signing.result.envelope.id]);
        signing?.restore();
    }
});

test('二进制 CAS 支持小于与大于 64KB 的对象，跨租户与非属主读取一律拒绝', skipWithoutDatabase, async () => {
    const tenantA = await ensureTenant(`pivot-tenant-a-${suffix}`);
    const tenantB = await ensureTenant(`pivot-tenant-b-${suffix}`);
    const owner = await ensureUser(`pivot_cas_owner_${suffix}`);
    const other = await ensureUser(`pivot_cas_other_${suffix}`);
    const small = Buffer.from(JSON.stringify({ ir: '小对象', at: suffix }), 'utf8');
    const large = Buffer.alloc(128 * 1024, 0x41);
    const objects = [];
    try {
        for (const payload of [small, large]) {
            const stored = await putBuffer({ buffer: payload, mimeType: 'application/octet-stream', tenantId: tenantA, ownerUserId: owner.id, kind: 'document_ir' });
            objects.push(stored.objectId);
            const loaded = await readBuffer({ ref: buildCasRef(stored.objectId), tenantId: tenantA, userId: owner.id });
            assert.equal(loaded.buffer.length, payload.length, '不同大小的对象都必须完整可恢复');
            assert.equal(loaded.buffer.equals(payload), true);
            const again = await putBuffer({ buffer: payload, mimeType: 'application/octet-stream', tenantId: tenantA, ownerUserId: owner.id, kind: 'document_ir' });
            assert.equal(again.reused, true, '同租户同内容必须复用');
            await assert.rejects(
                () => readBuffer({ objectId: stored.objectId, tenantId: tenantB, userId: owner.id }),
                error => Number(error.status) === 403 || Number(error.status) === 404
            );
            await assert.rejects(
                () => readBuffer({ objectId: stored.objectId, tenantId: tenantA, userId: other.id }),
                error => Number(error.status) === 403
            );
        }
        const [first] = objects;
        await incrementRefCount(first, 1);
        assert.equal((await deleteIfUnreferenced(first)).deleted, false, '仍被引用的对象不得删除');
        await incrementRefCount(first, -1);
        assert.equal((await deleteIfUnreferenced(first)).deleted, true);
        objects.shift();
    } finally {
        for (const objectId of objects) {
            await pool().query('UPDATE agent_artifact_objects SET ref_count = 0 WHERE id = $1', [objectId]);
            await deleteIfUnreferenced(objectId);
        }
    }
});

test('CAS 流式读取会在发送前复算摘要并拒绝同长度篡改', skipWithoutDatabase, async () => {
    const tenantId = await ensureTenant(`pivot-tenant-cas-integrity-${suffix}`);
    const owner = await ensureUser(`pivot_cas_integrity_${suffix}`);
    const payload = Buffer.from('原始二进制产物', 'utf8');
    let objectId = '';
    try {
        const stored = await putBuffer({ buffer: payload, mimeType: 'application/octet-stream', tenantId, ownerUserId: owner.id, kind: 'document_ir' });
        objectId = stored.objectId;
        const row = await pool().query('SELECT storage_key FROM agent_artifact_objects WHERE id = $1', [objectId]);
        const absolute = require('../server/services/agent-artifact-cas-store').resolveStoragePath(row.rows[0].storage_key);
        const tampered = Buffer.from(payload);
        tampered[0] ^= 0x01;
        require('node:fs').writeFileSync(absolute, tampered);
        await assert.rejects(
            () => openReadStream({ ref: buildCasRef(objectId), tenantId, userId: owner.id }),
            error => error.code === 'ARTIFACT_CAS_DIGEST_MISMATCH'
        );
    } finally {
        if (objectId) {
            await pool().query('UPDATE agent_artifact_objects SET ref_count = 0 WHERE id = $1', [objectId]);
            await deleteIfUnreferenced(objectId);
        }
    }
});

test('同 IR 同格式同渲染器版本的渲染幂等，缺少工具调用标识即拒绝渲染', skipWithoutDatabase, async () => {
    const tenantId = await ensureTenant(`pivot-tenant-a-${suffix}`);
    const user = { ...(await ensureUser(`pivot_render_${suffix}`)), tenant_id: tenantId };
    const { runId, artifactId } = await createRunAndArtifact(user);
    try {
        await assert.rejects(
            () => createRendition({ user, artifactId, runId, toolCallId: '', ir: documentIr(), format: 'docx' }),
            error => error.code === 'ARTIFACT_RENDITION_TOOL_CALL_REQUIRED'
        );
        const first = await createRendition({ user, artifactId, runId, toolCallId: `${runId}:1`, ir: documentIr(), format: 'docx' });
        assert.equal(first.reused, false);
        assert.match(first.rendition.content_digest, /^[0-9a-f]{64}$/);
        assert.match(first.rendition.ir_ref, /^artifact-cas:\/\//);
        const second = await createRendition({ user, artifactId, runId, toolCallId: `${runId}:2`, ir: documentIr(), format: 'docx' });
        assert.equal(second.reused, true, '同 IR 同格式重复渲染必须幂等');
        assert.equal(second.rendition.id, first.rendition.id);
        assert.equal(second.rendition.content_digest, first.rendition.content_digest);
        const longCallId = `${runId}:3:call_${'c'.repeat(100)}`;
        const normalized = require('../server/services/agent-tool-call-identity').normalizeAgentStepId(longCallId);
        assert.equal(require('../server/services/agent-tools-artifacts').resolveToolCallId({ stepId: longCallId }), normalized);
        const md = await createRendition({ user, artifactId, runId, toolCallId: longCallId, ir: documentIr(), format: 'md' });
        assert.notEqual(md.rendition.id, first.rendition.id, '不同格式必须产生新行');
        assert.equal(md.rendition.tool_call_id, normalized);

        const issued = await issueDownloadToken(user, first.rendition.id);
        assert.match(issued.token, /^[0-9a-f]{64}$/);
        const consumed = await consumeDownloadToken(user, issued.token);
        assert.equal(consumed.id, first.rendition.id);
        await assert.rejects(
            () => consumeDownloadToken(user, issued.token),
            error => error.code === 'ARTIFACT_DOWNLOAD_TOKEN_INVALID'
        );
    } finally {
        await pool().query('DELETE FROM agent_artifact_delivery_events WHERE run_id = $1', [runId]);
        await pool().query('DELETE FROM agent_artifact_renditions WHERE run_id = $1', [runId]);
        await pool().query('DELETE FROM agent_artifacts WHERE id = $1', [artifactId]);
        await pool().query('DELETE FROM agent_runs WHERE id = $1', [runId]);
    }
});

test('独立文档 Artifact 可渲染且删除 rendition 会释放二进制 CAS 引用', skipWithoutDatabase, async () => {
    const tenantId = await ensureTenant(`pivot-tenant-standalone-${suffix}`);
    const user = { ...(await ensureUser(`pivot_standalone_${suffix}`)), tenant_id: tenantId };
    let artifactId = 0;
    let renditionId = 0;
    try {
        const artifact = await createStandaloneArtifact(user, { type: 'official_writing', title: '独立公文', content: '独立公文正文' });
        artifactId = Number(artifact.id);
        assert.equal(artifact.run_id, null);
        const result = await createRendition({ user, artifactId, toolCallId: 'user:standalone:1', ir: documentIr('独立公文'), format: 'docx' });
        renditionId = Number(result.rendition.id);
        assert.equal(result.rendition.run_id, `standalone-artifact:${artifactId}`);
        const refs = [result.rendition.ir_ref, result.rendition.storage_ref].map(ref => ref.slice('artifact-cas://'.length));
        const before = await pool().query('SELECT id, ref_count FROM agent_artifact_objects WHERE id = ANY($1::text[]) ORDER BY id', [refs]);
        assert.equal(before.rows.length, 2);
        assert.ok(before.rows.every(row => Number(row.ref_count) >= 1));
        await pool().query('DELETE FROM agent_artifact_renditions WHERE id = $1', [renditionId]);
        renditionId = 0;
        const after = await pool().query('SELECT id, ref_count FROM agent_artifact_objects WHERE id = ANY($1::text[]) ORDER BY id', [refs]);
        assert.ok(after.rows.every(row => Number(row.ref_count) === 0), '级联前删除 rendition 必须释放两个 CAS 引用');
        for (const ref of refs) await deleteIfUnreferenced(ref);
    } finally {
        if (renditionId) await pool().query('DELETE FROM agent_artifact_renditions WHERE id = $1', [renditionId]);
        if (artifactId) await pool().query('DELETE FROM agent_artifacts WHERE id = $1', [artifactId]);
    }
});

async function registerTestDevice(user, deviceId) {
    const keys = crypto.generateKeyPairSync('ed25519');
    const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' });
    const sign = payload => crypto.sign(null, Buffer.from(payload, 'utf8'), keys.privateKey).toString('base64');
    const challenge = await issueDeviceChallenge(user, { purpose: 'register', deviceId });
    const device = await registerLocalDevice(user, {
        deviceId,
        deviceName: '集成测试设备',
        publicKeyPem,
        nonce: challenge.nonce,
        signature: sign(`register:${challenge.nonce}:${deviceId}`)
    });
    return { device, sign, publicKeyPem, keys };
}

test('设备身份必须由私钥签名证明，冒用已注册 deviceId 的客户端一律被拒', skipWithoutDatabase, async () => {
    const tenantId = await ensureTenant(`pivot-tenant-a-${suffix}`);
    const user = { ...(await ensureUser(`pivot_device_${suffix}`)), tenant_id: tenantId };
    const deviceId = `device-${suffix}-attest`;
    try {
        const { sign } = await registerTestDevice(user, deviceId);
        const attestChallenge = await issueDeviceChallenge(user, { purpose: 'attest', deviceId });
        const attested = await attestLocalDevice(user, {
            deviceId,
            nonce: attestChallenge.nonce,
            signature: sign(`attest:${attestChallenge.nonce}:${deviceId}`)
        });
        assert.ok(attested.last_attested_at);
        // 同一用户会话但不持有设备私钥：签名由另一把密钥生成，必须拒绝。
        const impostor = crypto.generateKeyPairSync('ed25519');
        const forgedChallenge = await issueDeviceChallenge(user, { purpose: 'attest', deviceId });
        await assert.rejects(
            () => attestLocalDevice(user, {
                deviceId,
                nonce: forgedChallenge.nonce,
                signature: crypto.sign(null, Buffer.from(`attest:${forgedChallenge.nonce}:${deviceId}`, 'utf8'), impostor.privateKey).toString('base64')
            }),
            error => error.code === 'AGENT_DEVICE_ATTESTATION_FAILED'
        );
        // nonce 一次性：同一挑战值不可重放。
        const replayChallenge = await issueDeviceChallenge(user, { purpose: 'attest', deviceId });
        await attestLocalDevice(user, { deviceId, nonce: replayChallenge.nonce, signature: sign(`attest:${replayChallenge.nonce}:${deviceId}`) });
        await assert.rejects(
            () => attestLocalDevice(user, { deviceId, nonce: replayChallenge.nonce, signature: sign(`attest:${replayChallenge.nonce}:${deviceId}`) }),
            error => error.code === 'AGENT_DEVICE_NONCE_EXPIRED'
        );

        // 已存在设备的密钥轮换必须由旧私钥证明；仅持会话、拿新公钥的攻击者不能接管 deviceId。
        const attacker = crypto.generateKeyPairSync('ed25519');
        const rotationChallenge = await issueDeviceChallenge(user, { purpose: 'register', deviceId });
        await assert.rejects(
            () => registerLocalDevice(user, {
                deviceId,
                deviceName: '被冒用设备',
                publicKeyPem: attacker.publicKey.export({ type: 'spki', format: 'pem' }),
                nonce: rotationChallenge.nonce,
                signature: crypto.sign(null, Buffer.from(`register:${rotationChallenge.nonce}:${deviceId}`, 'utf8'), attacker.privateKey).toString('base64')
            }),
            error => error.code === 'AGENT_DEVICE_ATTESTATION_FAILED'
        );
    } finally {
        await pool().query('DELETE FROM agent_local_device_nonces WHERE device_id = $1', [deviceId]);
        await pool().query('DELETE FROM agent_local_devices WHERE device_id = $1', [deviceId]);
    }
});

test('同一设备的并发首次注册以同一公钥幂等收敛为一条记录', skipWithoutDatabase, async () => {
    const tenantId = await ensureTenant(`pivot-tenant-device-race-${suffix}`);
    const user = { ...(await ensureUser(`pivot_device_race_${suffix}`)), tenant_id: tenantId };
    const deviceId = `device-${suffix}-race`;
    const keys = crypto.generateKeyPairSync('ed25519');
    const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' });
    const sign = payload => crypto.sign(null, Buffer.from(payload, 'utf8'), keys.privateKey).toString('base64');
    try {
        const [first, second] = await Promise.all([
            issueDeviceChallenge(user, { purpose: 'register', deviceId }),
            issueDeviceChallenge(user, { purpose: 'register', deviceId })
        ]);
        const registrations = await Promise.all([
            registerLocalDevice(user, { deviceId, deviceName: '并发测试设备', publicKeyPem, nonce: first.nonce, signature: sign(`register:${first.nonce}:${deviceId}`) }),
            registerLocalDevice(user, { deviceId, deviceName: '并发测试设备', publicKeyPem, nonce: second.nonce, signature: sign(`register:${second.nonce}:${deviceId}`) })
        ]);
        assert.equal(registrations[0].device_id, deviceId);
        assert.equal(registrations[1].device_id, deviceId);
        const rows = await pool().query('SELECT device_id FROM agent_local_devices WHERE device_id = $1', [deviceId]);
        assert.equal(rows.rowCount, 1);
    } finally {
        await pool().query('DELETE FROM agent_local_device_nonces WHERE device_id = $1', [deviceId]);
        await pool().query('DELETE FROM agent_local_devices WHERE device_id = $1', [deviceId]);
    }
});

test('并发设备轮询只共享在途租约回收，各自查询任务，下一轮仍能回收', { ...skipWithoutDatabase, timeout: 15000 }, async t => {
    const tenantId = await ensureTenant(`pivot-tenant-poll-${suffix}`);
    const user = { ...(await ensureUser(`pivot_poll_${suffix}`)), tenant_id: tenantId };
    const devices = [`poll-${suffix}-a`, `poll-${suffix}-b`];
    const db = pool(), query = db.query.bind(db);
    t.after(async () => {
        await query('DELETE FROM agent_local_device_nonces WHERE device_id=ANY($1::text[])', [devices]);
        await query('DELETE FROM agent_local_devices WHERE device_id=ANY($1::text[])', [devices]);
    });
    for (const device of devices) await registerTestDevice(user, device);
    for (const [claim, table] of [[claimConnectorTask, 'agent_local_connector_tasks'], [claimDeliveryIntent, 'agent_artifact_delivery_intents']]) {
        let updates = 0, checks = 0, release;
        const bothChecked = new Promise(resolve => { release = resolve; });
        const lookups = [];
        const mock = t.mock.method(db, 'query', async (sql, params) => {
            const result = await query(sql, params);
            if (sql.includes('SELECT * FROM agent_local_devices WHERE device_id')) {
                if (++checks === 2) release();
                await bothChecked;
            }
            if (sql.includes('UPDATE ' + table)) updates++;
            if (sql.includes('SELECT * FROM ' + table)) lookups.push(params[2]);
            return result;
        });
        try {
            const results = await Promise.all(devices.map(deviceId => claim(user, { deviceId })));
            assert.ok(results.every(item => item.status === 'idle'));
            assert.deepEqual(lookups.sort(), devices);
            assert.equal(updates, 3);
            await claim(user, { deviceId: devices[0] });
            assert.equal(updates, 6);
        } finally { mock.mock.restore(); }
    }
});

test('持久化桌面连接器按显式设备领取只读任务，服务端重查结果而非依赖内存 Promise', skipWithoutDatabase, async () => {
    const tenantId = await ensureTenant(`pivot-tenant-connector-${suffix}`);
    const user = { ...(await ensureUser(`pivot_connector_${suffix}`)), tenant_id: tenantId };
    const deviceId = `device-${suffix}-connector`;
    let taskId = '';
    try {
        await registerTestDevice(user, deviceId);
        const grant = { authorized: true, pathHint: 'reports/out', label: '报表目录' };
        const heartbeat = item => heartbeatConnector(user, { deviceId, grants: { local_report_dir: item } });
        assert.equal((await heartbeat(grant)).grantsChanged, true);
        assert.equal((await heartbeat(grant)).grantsChanged, false);
        assert.equal((await heartbeat({ ...grant, label: '其他目录' })).grantsChanged, true);
        assert.equal((await heartbeat({ authorized: false })).grantsChanged, true);
        assert.equal((await heartbeat({ authorized: false })).grantsChanged, false);
        assert.equal((await heartbeat(grant)).grantsChanged, true);
        const created = await createConnectorTask('reports.list_files', { deviceId, limit: 10 }, user);
        taskId = created.id;
        const claimed = await claimConnectorTask(user, { deviceId });
        assert.equal(claimed.status, 'claimed');
        assert.equal(claimed.task.id, taskId);
        assert.equal(claimed.task.input.deviceId, undefined, '设备选择不应回传给本机工具输入');
        await completeConnectorTask(user, taskId, { deviceId, claimToken: claimed.claimToken, success: true, result: { files: ['a.xlsx'] } });
        assert.deepEqual(await waitForConnectorTask(taskId, user, 1000), { files: ['a.xlsx'] });
    } finally {
        if (taskId) await pool().query('DELETE FROM agent_local_connector_tasks WHERE id = $1', [taskId]);
        await pool().query('DELETE FROM agent_local_connector_grants WHERE device_id = $1', [deviceId]);
        await pool().query('DELETE FROM agent_local_device_nonces WHERE device_id = $1', [deviceId]);
        await pool().query('DELETE FROM agent_local_devices WHERE device_id = $1', [deviceId]);
    }
});

test('交互适配器绑定设备、任务、实时授权与领取租约，失联后不能重放', skipWithoutDatabase, async () => {
    const { checkConnectorTask } = require('../server/services/agent-local-connector');
    const tenantId = await ensureTenant('pivot-tenant-adapter-' + suffix);
    const user = { ...(await ensureUser('pivot_adapter_' + suffix)), tenant_id: tenantId };
    const deviceId = 'device-' + suffix + '-adapter';
    const runId = 'adapter-' + suffix;
    const previous = process.env.PIVOT_AGENT_EXECUTION_GRANT_SECRET;
    process.env.PIVOT_AGENT_EXECUTION_GRANT_SECRET = crypto.randomBytes(32).toString('hex');
    const browser = { authorized: true, sessionVersion: 2, activationId: '1'.repeat(32),
        browsers: [{ id: 'edge', label: '测试浏览器', engine: 'chromium' }], allowedOrigins: ['https://oa.example.internal'] };
    const grants = { local_browser: browser, local_blender: { authorized: true, adapterVersion: 1, activationId: '2'.repeat(32) } };
    try {
        await registerTestDevice(user, deviceId);
        await pool().query("INSERT INTO agent_runs (id, user_id, goal, status, created_at, updated_at) VALUES ($1, $2, '交互测试', 'executing', NOW(), NOW())", [runId, user.id]);
        await heartbeatConnector(user, { deviceId, grants });
        const tools = await listCachedMcpTools(0, user);
        for (const name of ['browser.start', 'browser.fill', 'blender.inspect', 'blender.export']) {
            const tool = tools.find(item => item.fullName === 'mcp.0.' + name);
            assert.ok(tool?.requiresApproval, name);
            assert.deepEqual(tool.input_schema.properties.deviceId.enum, [deviceId]);
        }
        const signed = { deviceId, browserRuns: [runId, 'gone'] };
        assert.deepEqual((await claimConnectorTask(user, signed)).liveBrowserRuns, [runId]);
        await assert.rejects(claimConnectorTask(user, { deviceId, browserRuns: Array(5).fill(runId) }));
        const { formatToolList } = require('../server/services/agent-tool-catalog');
        const { executeToolByName } = require('../server/services/agent-tool-runtime');
        const { captureToolApprovalBinding } = require('../server/services/tool-approval-binding');
        const catalog = await formatToolList(user, { toolPolicy: 'all' });
        const run = { id: runId, user_id: user.id, tenant_id: tenantId, status: 'executing', tool_policy: 'all',
            approval_policy: 'safe_mcp_auto', metadata: {} };
        for (const name of ['mcp.0.browser.wait', 'mcp.0.browser.tabs']) {
            const tool = catalog.find(entry => entry.name === name);
            assert.equal(tool.side_effect, false);
            assert.equal(tool.approval_required, false);
            assert.equal(tool.risk_level, 3);
        }
        for (const [name, params] of [
            ['mcp.0.browser.fill', { deviceId, browserId: 'edge', url: browser.allowedOrigins[0], sessionId: '3'.repeat(32),
                target: { selector: '#field' }, value: '非敏感字段' }],
            ['mcp.0.blender.export', { deviceId, shape: 'sphere', dimensions: [1, 2, 3], format: 'glb' }]
        ]) {
            const tool = catalog.find(entry => entry.name === name);
            const binding = await captureToolApprovalBinding(run, tool, params, user);
            const approvalKey = crypto.randomUUID();
            run.metadata.approvalGrants = [{ tool: name, binding, key: approvalKey, inputHash: binding.inputHash, hashVersion: 2 }];
            await pool().query('UPDATE agent_runs SET metadata=$1 WHERE id=$2', [JSON.stringify(run.metadata), run.id]);
            let done = false;
            const invocation = executeToolByName(name, params, user, catalog, {
                run, approvalKey, stepId: approvalKey, stepIndex: 1, autonomous: true, approvalGranted: true, allowApproval: true
            }).finally(() => { done = true; });
            const poll = async () => {
                while (!done) {
                    const { task, claimToken } = await claimConnectorTask(user, { deviceId });
                    if (!task) { await new Promise(resolve => setTimeout(resolve, 50)); continue; }
                    assert.equal('mcp.0.' + task.toolName, name);
                    await checkConnectorTask(user, task.id, { deviceId, claimToken });
                    await completeConnectorTask(user, task.id, { deviceId, claimToken, result: { action: task.toolName, testReceipt: true } });
                    return;
                }
            };
            const [receipt] = await Promise.all([invocation, poll()]);
            assert.equal(receipt.structuredContent.testReceipt, true);
            assert.ok(run.metadata.approvalGrants[0].consumedAt);
        }
        const input = { deviceId, browserId: 'edge', url: browser.allowedOrigins[0], sessionId: '3'.repeat(32),
            target: { selector: '#name' }, value: '本机任务' };
        const options = { workspaceRunId: runId };
        await assert.rejects(createConnectorTask('browser.fill', input, user, {
            ...options, localActivations: [[deviceId, 'b'.repeat(32)]]
        }), { code: 'AGENT_APPROVAL_STALE' });
        await assert.rejects(createConnectorTask('browser.fill', input, user, options), { code: 'AGENT_EXECUTION_GRANT_REQUIRED' });
        const grant = issueExecutionGrant({ runId, userId: user.id, tenantId, tool: 'mcp.0.browser.fill', input,
            workspace: { scopeId: 'run:' + runId, mode: 'rw', target: '/workspace' }, policy: { approvalGranted: true } });
        await registerExecutionGrant(grant);
        options.executionGrant = grant.token;
        await assert.rejects(createConnectorTask('browser.fill', { ...input, value: '变化' }, user, options));
        const task = await createConnectorTask('browser.fill', input, user, options);
        await assert.rejects(createConnectorTask('browser.fill', input, user, options));
        const claimed = await claimConnectorTask(user, { deviceId });
        assert.ok(claimed.task.input.sessionOwner);
        const credentials = { deviceId, claimToken: claimed.claimToken };
        await checkConnectorTask(user, task.id, credentials);
        await heartbeatConnector(user, { deviceId, grants: { ...grants, local_browser: { ...browser, activationId: '4'.repeat(32) } } });
        await assert.rejects(checkConnectorTask(user, task.id, credentials), { code: 'LOCAL_CONNECTOR_GRANT_REQUIRED' });
        await assert.rejects(completeConnectorTask(user, task.id, { ...credentials, result: {} }), { code: 'LOCAL_CONNECTOR_GRANT_REQUIRED' });
        await pool().query("UPDATE agent_local_connector_tasks SET lease_expires_at=NOW()-INTERVAL '1 minute' WHERE id=$1", [task.id]);
        await reclaimConnectorTasks();
        assert.equal((await claimConnectorTask(user, { deviceId })).status, 'idle');
        await assert.rejects(waitForConnectorTask(task.id, user, 1000), { code: 'LOCAL_CONNECTOR_EXECUTION_UNCERTAIN' });
        const read = await createConnectorTask('blender.inspect', { deviceId }, user, options);
        const second = await claimConnectorTask(user, { deviceId });
        await checkConnectorTask(user, read.id, { deviceId, claimToken: second.claimToken });
        await pool().query("UPDATE agent_runs SET status='cancelled' WHERE id=$1", [runId]);
        assert.deepEqual((await claimConnectorTask(user, signed)).liveBrowserRuns, []);
        await assert.rejects(checkConnectorTask(user, read.id, { deviceId, claimToken: second.claimToken }), { code: 'LOCAL_CONNECTOR_RUN_STOPPED' });
    } finally {
        if (previous === undefined) delete process.env.PIVOT_AGENT_EXECUTION_GRANT_SECRET;
        else process.env.PIVOT_AGENT_EXECUTION_GRANT_SECRET = previous;
        await pool().query('DELETE FROM agent_local_connector_tasks WHERE device_id=$1', [deviceId]);
        await pool().query('DELETE FROM agent_execution_grants WHERE run_id=$1', [runId]);
        await pool().query('DELETE FROM agent_runs WHERE id=$1', [runId]);
        await pool().query('DELETE FROM agent_local_connector_grants WHERE device_id=$1', [deviceId]);
        await pool().query('DELETE FROM agent_local_device_nonces WHERE device_id=$1', [deviceId]);
        await pool().query('DELETE FROM agent_local_devices WHERE device_id=$1', [deviceId]);
    }
});

test('本机浏览器连接器要求设备、授权浏览器和精确站点白名单', skipWithoutDatabase, async () => {
    const tenantId = await ensureTenant(`pivot-tenant-local-browser-${suffix}`);
    const user = { ...(await ensureUser(`pivot_local_browser_${suffix}`)), tenant_id: tenantId };
    const deviceId = `device-${suffix}-browser`;
    let taskId = '';
    try {
        await registerTestDevice(user, deviceId);
        await heartbeatConnector(user, {
            deviceId,
            grants: {
                local_browser: {
                    authorized: true,
                    label: '2 个已授权浏览器',
                    browsers: [
                        { id: 'edge-local-test', label: 'Microsoft Edge', engine: 'chromium' },
                        { id: 'firefox-local-test', label: 'Firefox', engine: 'firefox' }
                    ],
                    allowedOrigins: ['http://10.12.0.20:3000']
                }
            }
        });
        await assert.rejects(
            () => createConnectorTask('browser.inspect', { deviceId, browserId: 'edge-local-test', url: 'http://10.12.0.21:3000/' }, user),
            error => error.code === 'LOCAL_BROWSER_ORIGIN_FORBIDDEN'
        );
        const created = await createConnectorTask('browser.inspect', { browserId: 'firefox-local-test', url: 'http://10.12.0.20:3000/portal' }, user);
        taskId = created.id;
        const listedTools = await listCachedMcpTools(0, user);
        const browserTool = listedTools.find(tool => tool.fullName === 'mcp.0.browser.inspect' && tool.localDevice?.devices?.some(device => device.deviceId === deviceId));
        assert.ok(browserTool, '已授权设备必须在工具目录中公开本机浏览器工具');
        assert.deepEqual(browserTool.input_schema.properties.browserId.enum, ['edge-local-test', 'firefox-local-test']);
        assert.deepEqual(browserTool.input_schema.properties.deviceId.enum, [deviceId]);
        const chatCatalogTool = (await listCachedMcpTools(null, user)).find(tool => tool.fullName === 'mcp.0.browser.inspect');
        assert.ok(chatCatalogTool, '聊天与 Agent 工具目录也必须公开已授权本机浏览器工具');
        assert.deepEqual(chatCatalogTool.input_schema.properties.deviceId.enum, [deviceId]);
        const claimed = await claimConnectorTask(user, { deviceId });
        assert.equal(claimed.status, 'claimed');
        assert.equal(claimed.task.toolName, 'browser.inspect');
        assert.equal(claimed.task.input.browserId, 'firefox-local-test');
        assert.equal(claimed.task.input.deviceId, undefined, '设备选择不得下发给本机浏览器执行输入');
        assert.ok(new Date(claimed.leaseExpiresAt).getTime() - Date.now() > 8 * 60 * 1000, '本机浏览器登录任务需要长租约');
        await completeConnectorTask(user, taskId, { deviceId, claimToken: claimed.claimToken, success: true, result: { title: '内网门户', text: '已读取' } });
        assert.equal((await waitForConnectorTask(taskId, user, 1000)).title, '内网门户');
    } finally {
        if (taskId) await pool().query('DELETE FROM agent_local_connector_tasks WHERE id = $1', [taskId]);
        await pool().query('DELETE FROM agent_local_connector_grants WHERE device_id = $1', [deviceId]);
        await pool().query('DELETE FROM agent_local_device_nonces WHERE device_id = $1', [deviceId]);
        await pool().query('DELETE FROM agent_local_devices WHERE device_id = $1', [deviceId]);
    }
});

test('离线设备不显示为在线且不能接收显式指定的桌面操作', skipWithoutDatabase, async () => {
    const tenantId = await ensureTenant(`pivot-tenant-desktop-online-${suffix}`);
    const user = { ...(await ensureUser(`pivot_desktop_online_${suffix}`)), tenant_id: tenantId };
    const deviceId = `device-${suffix}-desktop-online`; let taskId;
    try {
        await registerTestDevice(user, deviceId);
        await heartbeatConnector(user, { deviceId, grants: { local_desktop_control: { authorized: true, windowTitle: '测试应用', processName: 'fixture.exe' } } });
        await pool().query("UPDATE agent_local_devices SET last_seen_at=NOW()-INTERVAL '5 minutes' WHERE device_id=$1", [deviceId]);
        assert.ok(!(await listConnectorDevices(user)).some(device => device.deviceId === deviceId));
        await assert.rejects(() => createConnectorTask('desktop.inspect', { deviceId }, user), { code: 'LOCAL_CONNECTOR_DEVICE_OFFLINE' });
        await pool().query('UPDATE agent_local_devices SET last_seen_at=NOW() WHERE device_id=$1', [deviceId]);
        assert.ok((await listConnectorDevices(user)).some(device => device.deviceId === deviceId));
        taskId = (await createConnectorTask('desktop.inspect', { deviceId }, user)).id;
    } finally {
        if (taskId) await pool().query('DELETE FROM agent_local_connector_tasks WHERE id=$1', [taskId]);
        await pool().query('DELETE FROM agent_local_connector_grants WHERE device_id=$1', [deviceId]);
        await pool().query('DELETE FROM agent_local_device_nonces WHERE device_id=$1', [deviceId]);
        await pool().query('DELETE FROM agent_local_devices WHERE device_id=$1', [deviceId]);
    }
});

test('原生桌面操作租约失效后不自动重放，普通只读任务仍可恢复', skipWithoutDatabase, async () => {
    const tenantId = await ensureTenant(`pivot-tenant-desktop-lease-${suffix}`);
    const user = { ...(await ensureUser(`pivot_desktop_lease_${suffix}`)), tenant_id: tenantId };
    const deviceId = `device-${suffix}-desktop-lease`, ids = ['desktop', 'readonly'].map(name => `${name}-${suffix}`);
    try {
        await registerTestDevice(user, deviceId);
        const oldToken = 'desktop-old-claim-token', tokenHash = crypto.createHash('sha256').update(oldToken).digest('hex');
        for (const [index, grantType, toolName] of [[0, 'local_desktop_control', 'desktop.click'], [1, 'local_report_dir', 'reports.list_files']]) {
            await pool().query(`INSERT INTO agent_local_connector_tasks
                (id, tenant_id, user_id, device_id, grant_type, tool_name, input_digest, state, attempt_count, claim_token_hash, lease_expires_at, expires_at)
                VALUES ($1,$2,$3,$4,$5,$6,$7,'claimed',1,$7,NOW()-INTERVAL '1 minute',NOW()+INTERVAL '2 minutes')`,
            [ids[index], tenantId, user.id, deviceId, grantType, toolName, tokenHash]);
        }
        await assert.rejects(() => completeConnectorTask(user, ids[0], { deviceId, claimToken: oldToken, success: true, result: {} }), { code: 'LOCAL_CONNECTOR_CLAIM_INVALID' });
        await assert.rejects(() => completeConnectorTask(user, ids[0], { deviceId, claimToken: oldToken, success: false, error: { message: '迟到错误' } }), { code: 'LOCAL_CONNECTOR_CLAIM_INVALID' });
        await reclaimConnectorTasks();
        const rows = await pool().query('SELECT id, state, failure_code, claim_token_hash FROM agent_local_connector_tasks WHERE id = ANY($1)', [ids]);
        const desktop = rows.rows.find(row => row.id === ids[0]), readonly = rows.rows.find(row => row.id === ids[1]);
        assert.equal(desktop.state, 'failed');
        assert.equal(desktop.failure_code, 'LOCAL_CONNECTOR_EXECUTION_UNCERTAIN');
        assert.equal(desktop.claim_token_hash, null);
        assert.equal(readonly.state, 'pending');
        await assert.rejects(() => completeConnectorTask(user, ids[0], { deviceId, claimToken: oldToken, success: true, result: {} }), { code: 'LOCAL_CONNECTOR_CLAIM_INVALID' });
    } finally {
        await pool().query('DELETE FROM agent_local_connector_tasks WHERE id = ANY($1)', [ids]);
        await pool().query('DELETE FROM agent_local_device_nonces WHERE device_id = $1', [deviceId]);
        await pool().query('DELETE FROM agent_local_devices WHERE device_id = $1', [deviceId]);
    }
});

test('本机代码工作区与原生桌面控制通过签名连接器发现、领取和回执', skipWithoutDatabase, async () => {
    const tenantId = await ensureTenant(`pivot-tenant-w18-${suffix}`);
    const user = { ...(await ensureUser(`pivot_w18_${suffix}`)), tenant_id: tenantId };
    const deviceId = `device-${suffix}-w18`;
    const taskIds = [];
    const grantIds = [];
    const grantRunIds = [`connector-${suffix}-workspace`, `connector-${suffix}-desktop`];
    const previousGrantSecret = process.env.PIVOT_AGENT_EXECUTION_GRANT_SECRET;
    const executionGrantSecret = 'pivot-delivery-control-execution-grant-secret-0123456789';
    process.env.PIVOT_AGENT_EXECUTION_GRANT_SECRET = executionGrantSecret;
    try {
        await registerTestDevice(user, deviceId);
        await pool().query(
            "INSERT INTO agent_runs (id, user_id, title, goal, status, metadata, created_at, updated_at) VALUES ($1, $2, '连接器授权测试', '验证一次性连接器授权', 'queued', '{}', NOW(), NOW()), ($3, $2, '桌面授权测试', '验证一次性连接器授权', 'queued', '{}', NOW(), NOW())",
            [grantRunIds[0], user.id, grantRunIds[1]]
        );
        await heartbeatConnector(user, {
            deviceId,
            grants: {
                local_workspace: { authorized: true, label: '项目仓库', pathHint: 'workspace/project', gitProvider: 'github_cli', projectVersion: 3 },
                local_desktop_control: { authorized: true, label: 'ERP', windowTitle: 'ERP 工作台', processName: 'erp-client.exe' }
            }
        });
        const tools = await listCachedMcpTools(0, user);
        const workspaceTool = tools.find(tool => tool.fullName === 'mcp.0.workspace.git_pr');
        const desktopTool = tools.find(tool => tool.fullName === 'mcp.0.desktop.click');
        assert.ok(workspaceTool);
        assert.ok(desktopTool);
        assert.equal(workspaceTool.localWorkspaceConnector, true);
        assert.equal(desktopTool.localDesktopControl, true);
        assert.equal(workspaceTool.requiresApproval, true);
        assert.equal(desktopTool.requiresApproval, true);
        assert.equal(workspaceTool.input_schema.properties.deviceId.default, deviceId);
        const workspaceInput = { deviceId, title: '受控 PR', base: 'main' };
        const workspaceGrant = issueExecutionGrant({
            runId: `connector-${suffix}-workspace`, userId: user.id, tenantId, tool: 'mcp.0.workspace.git_pr',
            capability: 'workspace.execute', input: workspaceInput,
            policy: { decision: 'allow', approvalGranted: true },
            workspace: { scopeId: `connector:${deviceId}:workspace`, mode: 'rw', target: '/workspace' },
            network: { mode: 'deny', allowOrigins: [] }, resources: { timeoutMs: 30000 }
        }, { secret: executionGrantSecret });
        await registerExecutionGrant({ token: workspaceGrant.token, payload: workspaceGrant.payload });
        grantIds.push(workspaceGrant.payload.grantId);
        const desktopInput = { deviceId };
        const desktopGrant = issueExecutionGrant({
            runId: `connector-${suffix}-desktop`, userId: user.id, tenantId, tool: 'desktop.inspect',
            capability: 'desktop.control', input: desktopInput,
            policy: { decision: 'allow', approvalGranted: true },
            workspace: { scopeId: `connector:${deviceId}:desktop`, mode: 'rw', target: '/workspace' },
            network: { mode: 'deny', allowOrigins: [] }, resources: { timeoutMs: 30000 }
        }, { secret: executionGrantSecret });
        await registerExecutionGrant({ token: desktopGrant.token, payload: desktopGrant.payload });
        grantIds.push(desktopGrant.payload.grantId);
        const workspaceTask = await createConnectorTask('workspace.git_pr', workspaceInput, user, {
            executionGrant: workspaceGrant.token,
            executionGrantExpected: { runId: workspaceGrant.payload.runId, tool: 'mcp.0.workspace.git_pr', workspaceScopeId: workspaceGrant.payload.workspace.scopeId }
        });
        const desktopTask = await createConnectorTask('desktop.inspect', desktopInput, user, {
            executionGrant: desktopGrant.token,
            executionGrantExpected: { runId: desktopGrant.payload.runId, tool: 'desktop.inspect', workspaceScopeId: desktopGrant.payload.workspace.scopeId }
        });
        taskIds.push(workspaceTask.id, desktopTask.id);
        const claimedNames = new Set();
        for (let index = 0; index < 2; index += 1) {
            const claimed = await claimConnectorTask(user, { deviceId });
            claimedNames.add(claimed.task.toolName);
            assert.equal(claimed.task.input.deviceId, undefined);
            if (claimed.task.toolName === 'workspace.git_pr') {
                assert.equal(claimed.task.input.action, 'workspace.git_pr');
                await completeConnectorTask(user, claimed.task.id, { deviceId, claimToken: claimed.claimToken, success: true, result: { url: 'https://example.invalid/pr/1', workspace: { revision: 'a'.repeat(64) } } });
                const sourceEvent = await pool().query(`
                    SELECT source_ref, event_type, source_revision
                    FROM workspace_memory_source_events WHERE device_id = $1
                `, [deviceId]);
                assert.deepEqual(sourceEvent.rows.map(row => ({
                    sourceRef: row.source_ref, eventType: row.event_type, sourceRevision: row.source_revision
                })), [{ sourceRef: `workspace:${deviceId}:primary`, eventType: 'source_changed', sourceRevision: 'a'.repeat(64) }]);
            } else {
                assert.equal(claimed.task.toolName, 'desktop.inspect');
                assert.equal(claimed.task.input.grant.processName, 'erp-client.exe');
                await completeConnectorTask(user, claimed.task.id, { deviceId, claimToken: claimed.claimToken, success: true, result: { controls: [] } });
            }
        }
        assert.deepEqual(claimedNames, new Set(['workspace.git_pr', 'desktop.inspect']));
    } finally {
        if (taskIds.length) await pool().query('DELETE FROM agent_local_connector_tasks WHERE id = ANY($1)', [taskIds]);
        if (grantIds.length) await pool().query('DELETE FROM agent_execution_grants WHERE grant_id = ANY($1)', [grantIds]);
        await pool().query('DELETE FROM agent_runs WHERE id = ANY($1)', [grantRunIds]);
        await pool().query('DELETE FROM agent_local_connector_grants WHERE device_id = $1', [deviceId]);
        await pool().query('DELETE FROM agent_local_device_nonces WHERE device_id = $1', [deviceId]);
        await pool().query('DELETE FROM agent_local_devices WHERE device_id = $1', [deviceId]);
        if (previousGrantSecret === undefined) delete process.env.PIVOT_AGENT_EXECUTION_GRANT_SECRET;
        else process.env.PIVOT_AGENT_EXECUTION_GRANT_SECRET = previousGrantSecret;
    }
});

test('工作区来源 outbox 仅将版本摘要交给记忆失效器，不暴露本机路径', async () => {
    const calls = [];
    const result = await handleWorkspaceMemorySourceEvent({
        user_id: 7, source_ref: 'workspace:device-7:primary', event_type: 'source_changed', source_revision: 'b'.repeat(64)
    }, {
        memory: {
            sourceFingerprint: input => { calls.push(['fingerprint', input]); return 'c'.repeat(64); },
            markMemoriesForChangedSource: async (...args) => { calls.push(['changed', args]); return { reviewed: 2 }; }
        }
    });
    assert.equal(result.reviewed, 2);
    assert.deepEqual(calls[0], ['fingerprint', {
        sourceKind: 'workspace', sourceRef: 'workspace:device-7:primary', content: 'b'.repeat(64), version: 'b'.repeat(64)
    }]);
    assert.equal(calls[1][1][1].sourceFingerprint, 'c'.repeat(64));
});

test('移除受控工作树会撤销该工作树关联的记忆来源', async () => {
    const calls = [];
    const result = await handleWorkspaceMemorySourceEvent({
        user_id: 7, source_ref: 'workspace:device-7:review-tree', event_type: 'source_removed', source_revision: ''
    }, {
        memory: {
            revokeMemoriesForSourceReference: async (...args) => { calls.push(args); return { revoked: 1, evidenceRemoved: 1 }; }
        }
    });
    assert.equal(result.revoked, 1);
    assert.deepEqual(calls[0], [7, 'workspace', 'workspace:device-7:review-tree', { reason: 'workspace_worktree_removed' }]);
});

test('本机交付四条件缺一即拒，领取回执与摘要不一致处置符合状态机', skipWithoutDatabase, async t => {
    const tenantId = await ensureTenant(`pivot-tenant-a-${suffix}`);
    const user = { ...(await ensureUser(`pivot_delivery_${suffix}`)), tenant_id: tenantId };
    const { runId, artifactId } = await createRunAndArtifact(user);
    const deviceId = `device-${suffix}-delivery`;
    try {
        const { sign } = await registerTestDevice(user, deviceId);
        const rendered = await createRendition({ user, artifactId, runId, toolCallId: `${runId}:1`, ir: documentIr(), format: 'docx' });
        const renditionId = rendered.rendition.id;

        // 缺目录授权：拒绝。
        await assert.rejects(
            () => createDeliveryIntent(user, { renditionId, channel: 'local_device', deviceId }),
            error => error.code === 'ARTIFACT_DELIVERY_GRANT_REQUIRED'
        );
        // 缺设备：拒绝。
        await assert.rejects(
            () => createDeliveryIntent(user, { renditionId, channel: 'local_device' }),
            error => error.code === 'AGENT_DEVICE_ID_INVALID'
        );
        // Agent 不得创建交付意图。
        await assert.rejects(
            () => createDeliveryIntent(user, { renditionId, channel: 'web_download', actorType: 'agent' }),
            error => error.code === 'ARTIFACT_DELIVERY_ACTOR_FORBIDDEN'
        );

        const grantChallenge = await issueDeviceChallenge(user, { purpose: 'grant', deviceId });
        const pathHint = '交付测试目录';
        const grant = await registerOutputGrant(user, {
            deviceId,
            pathHint,
            allowedFormats: ['docx'],
            nonce: grantChallenge.nonce,
            signature: sign(`grant:${grantChallenge.nonce}:${deviceId}:${pathHint}`)
        });
        assert.ok(grant.id);

        const created = await createDeliveryIntent(user, {
            renditionId,
            channel: 'local_device',
            deviceId,
            targetDirGrant: grant.id,
            targetFilename: '年度核查通知'
        });
        assert.equal(created.reused, false);
        assert.equal(created.intent.state, 'pending');
        assert.equal(created.intent.target_filename, '年度核查通知.docx');
        const duplicated = await createDeliveryIntent(user, {
            renditionId,
            channel: 'local_device',
            deviceId,
            targetDirGrant: grant.id,
            targetFilename: '年度核查通知'
        });
        assert.equal(duplicated.reused, true, '服务端唯一键必须使重复创建返回既有意图');
        assert.equal(duplicated.intent.id, created.intent.id);

        const claimed = await claimDeliveryIntent(user, { deviceId, workerId: 'integration-worker' });
        assert.equal(claimed.status, 'claimed');
        assert.equal(claimed.intent.id, created.intent.id);
        assert.match(claimed.claimToken, /^[0-9a-f]{64}$/);
        assert.equal(claimed.rendition.contentDigest, rendered.rendition.content_digest);
        assert.ok(claimed.downloadToken, '领取时必须签发一次性下载令牌');

        // 旧 claim token 之外的凭据不能确认交付。
        await assert.rejects(
            () => confirmDelivery(user, { intentId: created.intent.id, claimToken: 'f'.repeat(64), confirmedDigest: rendered.rendition.content_digest }),
            error => error.code === 'ARTIFACT_DELIVERY_CLAIM_INVALID'
        );
        // 摘要不一致：记 failed 且不重试。
        await assert.rejects(
            () => confirmDelivery(user, { intentId: created.intent.id, claimToken: claimed.claimToken, confirmedDigest: 'a'.repeat(64) }),
            error => error.code === 'ARTIFACT_DELIVERY_DIGEST_MISMATCH'
        );
        const afterMismatch = await pool().query('SELECT state, failure_code FROM agent_artifact_delivery_intents WHERE id = $1', [created.intent.id]);
        assert.equal(afterMismatch.rows[0].state, 'failed');
        assert.equal(afterMismatch.rows[0].failure_code, 'digest_mismatch');

        // 重新发起一条意图完成正向交付。
        const second = await createDeliveryIntent(user, {
            renditionId,
            channel: 'local_device',
            deviceId,
            targetDirGrant: grant.id,
            targetFilename: '年度核查通知-第二次'
        });
        const secondClaim = await claimDeliveryIntent(user, { deviceId, workerId: 'integration-worker' });
        assert.equal(secondClaim.intent.id, second.intent.id);
        const express = require('express');
        const { auditRequests, logAction } = require('../server/services/operation-audit');
        const app = express();
        app.use(express.json(), require('../server/services/critical-write-response').criticalWriteResponse, auditRequests);
        app.use('/api', require('../server/routes/agent-delivery').createAgentDeliveryRouter({
            logAction, authMiddleware(req, _res, next) { req.user = user; next(); }
        }));
        const server = app.listen(0,'127.0.0.1');
        await require('node:events').once(server,'listening');
        t.after(() => new Promise(resolve => server.close(resolve)));
        const sendReceipt = async (claim, action, extra = {}) => {
            const { nonce } = await issueDeviceChallenge(user, { deviceId, purpose:'ack' });
            const { intent, claimToken } = claim;
            const signature = sign(`ack:${nonce}:${deviceId}:${intent.id}:${claimToken}`);
            const response = await fetch(`http://127.0.0.1:${server.address().port}/api/agents/deliveries/${intent.id}/${action}`, {
                method:'POST', headers:{'Content-Type':'application/json'},
                body:JSON.stringify({ ...extra, deviceId, claimToken, nonce, signature })
            });
            assert.equal(response.status,200);
            await require('../server/services/db-write-queue').flushAllWrites();
            return response.json();
        };
        const confirmed = await sendReceipt(secondClaim, 'confirm', {
            confirmedDigest: rendered.rendition.content_digest,
            pathHint: '年度核查通知-第二次.docx'
        });
        assert.equal(confirmed.intent.state, 'delivered');
        // 已 delivered 的意图再次回执直接返回既有结果，不重复写文件。
        const replay = await confirmDelivery(user, { intentId: second.intent.id, claimToken: secondClaim.claimToken, confirmedDigest: rendered.rendition.content_digest });
        assert.equal(replay.reused, true);

        // 回执对应的交付结果要与通用审计和跨来源事件一致。
        const retry = await createDeliveryIntent(user, {
            renditionId, channel: 'local_device', deviceId, targetDirGrant: grant.id, targetFilename: '交付重试'
        });
        const firstTry = await claimDeliveryIntent(user, { deviceId });
        const retrying = await sendReceipt(firstTry, 'fail');
        assert.equal(retrying.intent.state, 'pending');
        const lastTry = await claimDeliveryIntent(user, { deviceId });
        await pool().query('UPDATE agent_artifact_delivery_intents SET attempt_count = 10 WHERE id=$1', [retry.intent.id]);
        const failed = await sendReceipt(lastTry, 'fail');
        assert.equal(failed.intent.state, 'failed');
        const { listAuditRecords } = require('../server/repositories/audit-records');
        const inspector = { role:'admin', username:require('../server/permissions').SUPER_ADMIN_USERNAME };
        const filter = { objectType:'delivery', objectId:String(retry.intent.id) };
        const confirmations = await listAuditRecords(inspector,{...filter,objectId:String(second.intent.id),action:'确认文件交付'});
        assert.equal(confirmations.data[0].audit_meta.result,'success');
        const receipts = (await listAuditRecords(inspector,{...filter,source:'web'})).data;
        assert.deepEqual(receipts.map(row=>row.audit_meta.result),['failed','pending']);
        const events = (await listAuditRecords(inspector, { ...filter, dataset:'delivery' })).data;
        assert.ok(events.some(row => row.details === 'retry_wait' && row.audit_meta.result === 'pending'));
        assert.ok(events.some(row => row.details === 'failed' && row.audit_meta.result === 'failed'));
        assert.ok((await listAuditRecords(inspector,filter)).data.some(row =>
            row.audit_meta.code === 'agent_artifact_delivery_intents.retry_wait' && row.audit_meta.result === 'pending'));

        // 租约到期回收：把租约时间改到过去后回收，意图回到 pending 且 attempt_count 增加。
        const third = await createDeliveryIntent(user, {
            renditionId, channel: 'local_device', deviceId, targetDirGrant: grant.id, targetFilename: '年度核查通知-第三次'
        });
        const thirdClaim = await claimDeliveryIntent(user, { deviceId, workerId: 'integration-worker' });
        assert.equal(thirdClaim.intent.id, third.intent.id);
        await pool().query("UPDATE agent_artifact_delivery_intents SET lease_expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1", [third.intent.id]);
        const reclaimed = await reclaimDeliveryIntents();
        assert.ok(reclaimed.reclaimed >= 1);
        const afterReclaim = await pool().query('SELECT state, attempt_count FROM agent_artifact_delivery_intents WHERE id = $1', [third.intent.id]);
        assert.equal(afterReclaim.rows[0].state, 'pending');
        assert.ok(Number(afterReclaim.rows[0].attempt_count) >= 2);
        // 旧 claim token 在重新回到 pending 后必须失效。
        await assert.rejects(
            () => failDelivery(user, { intentId: third.intent.id, claimToken: thirdClaim.claimToken, failureCode: 'stale' }),
            error => error.code === 'ARTIFACT_DELIVERY_STATE_CONFLICT'
        );

        // 撤销目录授权：该授权下的 pending 意图立即 cancelled。
        await revokeOutputGrant(user, grant.id);
        const afterGrantRevoke = await pool().query('SELECT state, failure_code FROM agent_artifact_delivery_intents WHERE id = $1', [third.intent.id]);
        assert.equal(afterGrantRevoke.rows[0].state, 'cancelled');
        assert.equal(afterGrantRevoke.rows[0].failure_code, 'grant_revoked');

        // 审计链可按摘要反查到 rendition 与格式。
        const admin = { ...user, role: 'admin' };
        const trace = await traceDeliveryChain(admin, { contentDigest: rendered.rendition.content_digest });
        assert.ok(trace.length >= 2);
        assert.ok(trace.some(item => item.event_type === 'delivered'));
        assert.ok(trace.every(item => !String(item.path_hint || '').includes(':')), '审计事件不得保存终端完整绝对路径');

        // 撤销设备：其名下在途意图立即 cancelled。
        const fourthGrantChallenge = await issueDeviceChallenge(user, { purpose: 'grant', deviceId });
        const secondGrant = await registerOutputGrant(user, {
            deviceId, pathHint: pathHint, allowedFormats: ['docx'],
            nonce: fourthGrantChallenge.nonce,
            signature: sign(`grant:${fourthGrantChallenge.nonce}:${deviceId}:${pathHint}`)
        });
        const fourth = await createDeliveryIntent(user, {
            renditionId, channel: 'local_device', deviceId, targetDirGrant: secondGrant.id, targetFilename: '年度核查通知-第四次'
        });
        await revokeLocalDevice(user, deviceId);
        const afterDeviceRevoke = await pool().query('SELECT state, failure_code FROM agent_artifact_delivery_intents WHERE id = $1', [fourth.intent.id]);
        assert.equal(afterDeviceRevoke.rows[0].state, 'cancelled');
        assert.equal(afterDeviceRevoke.rows[0].failure_code, 'device_revoked');
        // 设备撤销后不能再领取。
        await assert.rejects(
            () => claimDeliveryIntent(user, { deviceId }),
            error => error.code === 'AGENT_DEVICE_NOT_REGISTERED'
        );
    } finally {
        await pool().query('DELETE FROM agent_artifact_delivery_events WHERE run_id = $1', [runId]);
        await pool().query('DELETE FROM agent_artifact_delivery_intents WHERE run_id = $1', [runId]);
        await pool().query('DELETE FROM agent_artifact_renditions WHERE run_id = $1', [runId]);
        await pool().query('DELETE FROM agent_local_output_grants WHERE device_id = $1', [deviceId]);
        await pool().query('DELETE FROM agent_local_device_nonces WHERE device_id = $1', [deviceId]);
        await pool().query('DELETE FROM agent_local_devices WHERE device_id = $1', [deviceId]);
        await pool().query('DELETE FROM agent_artifacts WHERE id = $1', [artifactId]);
        await pool().query('DELETE FROM agent_runs WHERE id = $1', [runId]);
    }
});

test('企业访问开启且用户无租户归属时，共享解析与交付令牌全部拒绝', skipWithoutDatabase, async () => {
    const user = await ensureUser(`pivot_notenant_${suffix}`, 'user');
    const previous = process.env.PIVOT_ENTERPRISE_ACCESS;
    process.env.PIVOT_ENTERPRISE_ACCESS = 'true';
    try {
        const catalog = await listAgentSkillsForUser(user);
        assert.ok(Array.isArray(catalog), '目录查询必须降级为仅本人技能而不是抛错');
        assert.equal(catalog.some(item => item.scope === 'shared' || item.scope === 'global'), false);
        await assert.rejects(
            () => createSkillVersion(user, { manifest: { id: 'x.y', name: 'x', version: '1.0.0' }, requireSignature: false }),
            error => error.code === 'SKILL_TENANT_UNRESOLVED'
        );
        await assert.rejects(
            () => getRenditionForUser(1, user),
            error => error.code === 'SKILL_TENANT_UNRESOLVED'
        );
    } finally {
        if (previous === undefined) delete process.env.PIVOT_ENTERPRISE_ACCESS;
        else process.env.PIVOT_ENTERPRISE_ACCESS = previous;
    }
});
