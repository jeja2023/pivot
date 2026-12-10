'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');
const JSZip = require('jszip');
const { normalizePresentation } = require('../server/services/presentations/presentation-schema');
const { renderPresentation } = require('../server/services/presentations/presentation-renderer');
const { parseAiJsonObject } = require('../server/services/presentations/presentation-ai');

test('模型围栏中的字面围栏、复制换行、转场类型与内边距可交付', async () => {
    const payload = JSON.stringify({ title: '正文中的 ``` 字样' });
    assert.equal(parseAiJsonObject('```json\n' + payload + '\n```').title, '正文中的 ``` 字样');
    const deck = normalizePresentation({ title: '兼容样稿', slides: [
        { id: 'page_1', transition: { type: 'split', direction: 'left' }, elements: [
            { id: 'title', type: 'text', x: 100, y: 100, width: 500, height: 200, content: { text: '上段\u000b下段\u000c附录' }, style: { padding: 24 } }
        ] }
    ] });
    assert.equal(deck.slides[0].elements[0].content.text, '上段\n下段\n附录');
    assert.throws(() => require('../server/services/presentations/presentation-pptx-xml').parse('<a/>\u000b'), /不受支持的字符/);
    const png = await renderPresentation(deck, 'png');
    assert.equal(png.buffer.toString('ascii', 1, 4), 'PNG');
    const pptx = await renderPresentation(deck, 'pptx');
    const slide = await (await JSZip.loadAsync(pptx.buffer)).file('ppt/slides/slide1.xml').async('string');
    assert.match(slide, /<p:split\/>/);
    assert.match(slide, /lIns="228600"/);
});

test('PDF 导出真实嵌入 WebP 媒体封面', async () => {
    const sharp = require('sharp');
    const { PDFDocument, PDFName, PDFDict } = require('pdf-lib');
    const poster = 'artifact-cas://0123456789abcdef0123456789abcdef';
    const image = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#1769aa' } }).webp().toBuffer();
    const output = await renderPresentation({ title: '媒体封面', slides: [{ id: 'page_1', elements: [
        { id: 'media', type: 'media', mediaType: 'video', assetRef: 'artifact-cas://11111111111111111111111111111111',
            posterAssetRef: poster, x: 40, y: 100, width: 400, height: 200 }
    ] }] }, 'pdf', { assetResolver: async ref => ref === poster ? { mimeType: 'image/webp', buffer: image } : null });
    const page = (await PDFDocument.load(output.buffer)).getPage(0);
    assert.equal(page.node.Resources().lookup(PDFName.of('XObject'), PDFDict).keys().length, 1);
});

test('临时大纲清理保留同批迁移的已确认稿及原 ID', { skip: !process.env.DATABASE_URL }, async () => {
    const { queryOne, execute } = require('../server/db/client');
    const jobs = require('../server/repositories/presentation-outline-jobs');
    const plans = require('../server/repositories/presentation-outline-plans');
    const migration = require('../server/db/migrations/presentation-task-boundaries');
    const user = await queryOne('SELECT id FROM users ORDER BY id LIMIT 1');
    const { tenantId } = await require('../server/services/agent-tenant-context').assertTenantContext(user);
    const id = () => 'tooltask_' + crypto.randomBytes(24).toString('base64url');
    const planId = id(), jobId = id(), masterId = id();
    for (const [task, input, result] of [
        [planId, {}, { title: '已确认计划', pages: [{ title: '第一页' }], approvedAt: '2026-12-09', digest: '测试摘要' }],
        [jobId, { request: { topic: '临时大纲' } }, { outline: {} }]
    ]) {
        await execute(`INSERT INTO tool_tasks(id,user_id,tenant_id,tool_name,status,input_request,result_json,expires_at,created_at,updated_at)
            VALUES(?,?,?,'presentation.outline','completed',?::jsonb,?::jsonb,NOW()-INTERVAL '1 hour',NOW(),NOW())`,
        [task, user.id, tenantId, JSON.stringify(input), JSON.stringify(result)]);
    }
    await execute(`INSERT INTO tool_tasks(id,user_id,tool_name,status,input_request,expires_at,created_at,updated_at)
        VALUES(?,?,'presentation.master','completed',?::jsonb,NOW()+INTERVAL '1 hour',NOW(),NOW())`,
    [masterId, user.id, JSON.stringify({ outlinePlan: { id: planId } })]);
    const pool = require('../server/db/pg-connection').getPgPool();
    await migration.upPg(pool);
    assert.equal((await plans.read(user, tenantId, planId)).result_json.title, '已确认计划');
    assert.equal(await plans.read(user, tenantId, jobId), null);
    assert.equal(await jobs.read(user, tenantId, planId), null);
    await jobs.cleanup();
    assert.equal(await jobs.read(user, tenantId, jobId), null);
    assert.equal((await plans.read(user, tenantId, planId)).id, planId);
    assert.equal(Number((await queryOne('SELECT tenant_id FROM tool_tasks WHERE id=?', [masterId])).tenant_id), Number(tenantId));
});

test('素材类型按文本实际格式登记，重复上传仅保留一份引用', { skip: !process.env.DATABASE_URL }, async () => {
    const { queryOne } = require('../server/db/client');
    const user = await queryOne('SELECT * FROM users ORDER BY id LIMIT 1');
    const service = require('../server/services/presentations/presentation-service');
    const file = { originalname: '审查素材.txt', mimetype: 'image/png', buffer: Buffer.from('示例 ' + crypto.randomUUID()) };
    await assert.rejects(service.uploadPresentationAsset(user, file, { assetType: 'image' }), { code: 'PRESENTATION_ASSET_TYPE_INVALID' });
    const first = await service.uploadPresentationAsset(user, file);
    const second = await service.uploadPresentationAsset(user, file);
    assert.equal(first.mimeType, 'text/plain');
    assert.equal(first.id, second.id);
    const object = await queryOne('SELECT ref_count FROM agent_artifact_objects WHERE id=?', [first.ref.split('://')[1]]);
    assert.equal(Number(object.ref_count), 1);
});

test('已批准页面拒绝内容变更，确认稿以编辑者提交的摘要为基准', { skip: !process.env.DATABASE_URL }, async () => {
    const { queryOne } = require('../server/db/client');
    const user = await queryOne('SELECT * FROM users ORDER BY id LIMIT 1');
    const service = require('../server/services/presentations/presentation-service');
    const doc = await service.createPresentation(user, { title: '页面审批验收', templateId: 'executive-clean' });
    const id = doc.content.slides[0].id;
    const base = { baseVersion: doc.version, baseDigest: doc.contentDigest };
    doc.content.slides[0].speakerNotes = '落盘后再批准';
    await service.savePresentationContent(user, doc.id, { ...base, content: doc.content, autoSave: true });
    await assert.rejects(service.reviewPresentationSlide(user, doc.id, id, true, base), { code: 'PRESENTATION_VERSION_CONFLICT' });
    const reviewed = await service.reviewPresentationSlide(user, doc.id, id);
    reviewed.content.slides[0].speakerNotes = '跳过批准锁';
    await assert.rejects(service.savePresentationContent(user, doc.id, {
        baseVersion: reviewed.version, baseDigest: reviewed.contentDigest, content: reviewed.content, autoSave: true
    }), { code: 'PRESENTATION_SLIDE_APPROVED' });
});

test('协作候选和邀请共用组织边界，只读账号不能复制标准文稿', { skip: !process.env.DATABASE_URL }, async t => {
    const { queryOne, execute } = require('../server/db/client');
    const service = require('../server/services/presentations/presentation-service');
    const enterprise = process.env.PIVOT_ENTERPRISE_ACCESS;
    process.env.PIVOT_ENTERPRISE_ACCESS = 'true';
    t.after(() => { if (enterprise === undefined) delete process.env.PIVOT_ENTERPRISE_ACCESS; else process.env.PIVOT_ENTERPRISE_ACCESS = enterprise; });
    async function team() {
        const name = 'pptqa-' + crypto.randomUUID();
        const org = await queryOne("INSERT INTO organizations(name,slug,status) VALUES (?,?,'active') RETURNING id", [name, name]);
        const row = await queryOne("INSERT INTO teams(organization_id,name,slug,status) VALUES (?,?,?,'active') RETURNING id", [org.id, name, name]);
        return { id: row.id, tenant: org.id };
    }
    async function member(group, role = 'user', status = 'active') {
        const name = 'pptuser-' + crypto.randomUUID();
        const row = await queryOne("INSERT INTO users(username,password_hash,unit,role,status,created_at) VALUES (?,'fixture','验收组',?,?,NOW()) RETURNING id", [name, role, status]);
        await execute("INSERT INTO team_members(team_id,user_id,role,status) VALUES (?,?,'member','active')", [group.id, row.id]);
        return { id: row.id, username: name, role, tenant_id: group.tenant };
    }
    const local = await team(), outside = await team();
    const owner = await member(local), viewer = await member(local), foreign = await member(outside);
    const disabled = await member(local, 'user', 'disabled');
    const doc = await service.createPresentation(owner, { title: '企业协作验收', templateId: 'executive-clean' });
    const directory = await service.listCollaboratorCandidates(owner, doc.id);
    assert.deepEqual(directory.users.map(row => row.id), [Number(viewer.id)]);
    await assert.rejects(service.addPresentationCollaborator(owner, doc.id, { username: foreign.username }), { status: 404 });
    await assert.rejects(service.addPresentationCollaborator(owner, doc.id, { username: disabled.username }), { status: 404 });
    await service.addPresentationCollaborator(owner, doc.id, { username: viewer.username, role: 'viewer' });
    await assert.rejects(service.listCollaboratorCandidates(viewer, doc.id), { status: 403 });
    await assert.rejects(service.duplicatePresentation(viewer, doc.id), { status: 403 });

    const native = require('../server/services/presentations/native/collab-remote');
    const nativeId = 'native_' + crypto.randomUUID().replace(/-/g, '');
    await execute('INSERT INTO presentation_native_documents(id,tenant_id,owner_user_id,title) VALUES (?,?,?,?)', [nativeId, local.tenant, owner.id, '原稿协作验收']);
    await execute(`INSERT INTO presentation_native_versions(document_id,version,job_id,package_ref,package_digest,manifest_json,created_by)
        VALUES (?,1,?,?,?,?::jsonb,?)`, [nativeId, 'fixture:' + nativeId, 'fixture', 'a'.repeat(64),
        JSON.stringify({ width: 1280, height: 720, slides: [{ index: 0 }] }), owner.id]);
    await native.addCollaborator(owner, nativeId, { userId: viewer.id, role: 'editor' });
    await assert.rejects(native.createRemoteSession(viewer, nativeId), { status: 403 });
    const ownerSession = await native.createRemoteSession(owner, nativeId);
    assert.ok(await native.getRemoteState(ownerSession.token));
    await native.closeRemoteSession(owner, ownerSession.id);
    assert.equal(await native.getRemoteState(ownerSession.token), null);

    const previousToken = crypto.randomUUID();
    const previousId = 'nremote_' + crypto.randomUUID().replace(/-/g, '');
    await execute(`INSERT INTO presentation_native_remote_sessions(id,tenant_id,document_id,version,owner_user_id,token_hash,status,expires_at)
        VALUES (?,?,?,1,?,?,'active',NOW()+INTERVAL '1 hour')`, [previousId, local.tenant, nativeId, viewer.id,
        crypto.createHash('sha256').update(previousToken).digest('hex')]);
    await native.removeCollaborator(owner, nativeId, viewer.id);
    assert.equal(await native.getRemoteState(previousToken), null);
    assert.equal((await queryOne('SELECT status FROM presentation_native_remote_sessions WHERE id=?', [previousId])).status, 'closed');
});
