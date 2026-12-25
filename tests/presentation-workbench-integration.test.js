const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

const skipWithoutDatabase = { skip: !process.env.DATABASE_URL };
const {
    createPresentation,
    addPresentationCollaborator,
    createPresentationExport,
    createPresentationTemplateImportJob,
    getPresentationTemplateImportJob,
    runPresentationTemplateImportJob,
    cancelPresentationTemplateImportJob,
    deletePresentation,
    restoreArchivedPresentation,
    getPresentation,
    listPresentations,
    listPresentationExports,
    listPresentationVersions,
    reviewPresentationSlide,
    savePresentationContent
} = require('../server/services/presentations/presentation-service');
const { readBuffer } = require('../server/services/agent-artifact-cas');

function pool() {
    return require('../server/db/pg-connection').getPgPool();
}

async function createTenantScopedUser() {
    const suffix = crypto.randomBytes(6).toString('hex');
    const tenant = await pool().query(
        "INSERT INTO organizations (name, slug, status) VALUES ($1, $2, 'active') RETURNING id",
        ['PPT 集成测试组织 ' + suffix, 'ppt-integration-' + suffix]
    );
    const username = 'ppt_integration_' + suffix;
    const user = await pool().query(
        "INSERT INTO users (username, password_hash, nickname, unit, role, status, created_at) VALUES ($1, 'hash', $1, 'QA', 'admin', 'active', NOW()) RETURNING id",
        [username]
    );
    return {
        tenantId: Number(tenant.rows[0].id),
        user: { id: Number(user.rows[0].id), username, role: 'admin', tenant_id: Number(tenant.rows[0].id) }
    };
}

test('真实导出路由使用当前内容摘要确认敏感内容，同版本草稿变化后须重新确认', skipWithoutDatabase, async () => {
    const express = require('express'), { createPresentationsRouter } = require('../server/routes/apps/presentations');
    const { user } = await createTenantScopedUser();
    const initial = await createPresentation(user, { title: '敏感内容导出回归', templateId: 'executive-clean' });
    const content = JSON.parse(JSON.stringify(initial.content));
    content.slides[0].speakerNotes = '访问令牌：演示专用占位内容';
    const sensitive = await savePresentationContent(user, initial.id, { baseVersion: initial.version, content, title: initial.title, autoSave: true });
    const app = express();
    const passthrough = (_req, _res, next) => next();
    app.use(express.json(), createPresentationsRouter({ authMiddleware: (req, _res, next) => { req.user = user; next(); },
        upload: { single: () => passthrough }, uploadLimiter: passthrough, writeLog: () => {} }));
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ code: error.code, error: error.message }));
    const server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    const send = async approval => fetch(`http://127.0.0.1:${server.address().port}/apps/presentations/${initial.id}/export`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ format: 'pptx', ...approval })
    });
    const approval = { allowSensitiveExport: true, baseVersion: sensitive.version, baseDigest: sensitive.contentDigest };
    try {
        const denied = await send({});
        assert.equal(denied.status, 409);
        assert.equal((await denied.json()).code, 'PRESENTATION_SENSITIVE_EXPORT_CONFIRMATION_REQUIRED');
        const allowed = await send(approval), result = await allowed.json();
        assert.equal(allowed.status, 201, JSON.stringify(result));
        assert.equal(result.rendition.format, 'pptx');
        content.slides[0].speakerNotes += '，内容已更新。';
        const changed = await savePresentationContent(user, initial.id, { baseVersion: sensitive.version, content, title: sensitive.title, autoSave: true });
        assert.equal(changed.version, sensitive.version);
        assert.notEqual(changed.contentDigest, sensitive.contentDigest);
        const stale = await send(approval);
        assert.equal(stale.status, 409);
        assert.equal((await stale.json()).code, 'PRESENTATION_SENSITIVE_EXPORT_VERSION_CHANGED');
        const ordinary = await send({ baseVersion: sensitive.version, baseDigest: sensitive.contentDigest });
        assert.equal(ordinary.status, 409);
        assert.equal((await ordinary.json()).code, 'PRESENTATION_EXPORT_VERSION_CHANGED');
    } finally {
        await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
        await deletePresentation(user, initial.id);
    }
});

test('同一里程碑上的两个编辑者自动保存时保留先提交的正文，冲突后可基于最新草稿合并', skipWithoutDatabase, async () => {
    const { tenantId, user: owner } = await createTenantScopedUser();
    const username = 'ppt_editor_' + crypto.randomBytes(6).toString('hex');
    const member = await pool().query(
        "INSERT INTO users (username, password_hash, nickname, unit, role, status) VALUES ($1, 'hash', $1, 'QA', 'user', 'active') RETURNING id",
        [username]
    );
    const editor = { id: Number(member.rows[0].id), username, role: 'user', tenant_id: tenantId };
    const original = await createPresentation(owner, { title: '共同编辑', templateId: 'executive-clean' });
    await addPresentationCollaborator(owner, original.id, { username, role: 'editor' });
    const shared = await getPresentation(editor, original.id);
    assert.equal(shared.collaboratorRole, 'editor');
    const ownerContent = JSON.parse(JSON.stringify(original.content)), editorContent = JSON.parse(JSON.stringify(shared.content));
    ownerContent.slides[0].elements.find(element => element.type === 'text' && !element.locked).content.text = '所有者编辑的正文';
    editorContent.slides[0].speakerNotes = '编辑者补充的讲稿';
    const baseline = { baseVersion: original.version, baseDigest: original.contentDigest, autoSave: true };
    const first = await savePresentationContent(owner, original.id, { ...baseline, content: ownerContent });
    assert.equal(first.version, original.version);
    assert.notEqual(first.contentDigest, original.contentDigest);
    await assert.rejects(savePresentationContent(editor, original.id, { ...baseline, content: editorContent }),
        { status: 409, code: 'PRESENTATION_VERSION_CONFLICT' });
    const latest = await getPresentation(editor, original.id);
    latest.content.slides[0].speakerNotes = editorContent.slides[0].speakerNotes;
    const merged = await savePresentationContent(editor, original.id, { ...baseline, baseDigest: latest.contentDigest, content: latest.content });
    assert.equal(merged.content.slides[0].speakerNotes, '编辑者补充的讲稿');
    assert.equal(merged.isOwner, false);
    assert.equal(merged.collaboratorRole, 'editor');
    assert.equal(merged.content.slides[0].elements.find(element => element.type === 'text' && !element.locked).content.text, '所有者编辑的正文');
    assert.equal((await listPresentationVersions(owner, original.id)).length, 1);
    assert.equal(await deletePresentation(editor, original.id), false);
    assert.equal(await deletePresentation(owner, original.id), true);
    assert.equal(await getPresentation(editor, original.id), null);
    const archived = async actor => (await listPresentations(actor, { page: 1, status: 'archived', includeMasterDrafts: true })).presentations;
    assert.deepEqual(await archived(editor), []);
    assert.equal((await archived(owner))[0].id, original.id);
    await assert.rejects(restoreArchivedPresentation(editor, original.id), { code: 'PRESENTATION_NOT_FOUND' });
    assert.equal(await restoreArchivedPresentation(owner, original.id), true);
    assert.deepEqual(await archived(owner), []);
    assert.equal((await getPresentation(editor, original.id)).collaboratorRole, 'editor');
});

test('统一文稿库后端分页显示超过 100 条的记录并将超范围请求定位到末页', skipWithoutDatabase, async () => {
    const { user } = await createTenantScopedUser();
    const title = '分页验收样本';
    const oldest = await createPresentation(user, { title: title + ' 001', templateId: 'executive-clean' });
    for (let index = 2; index <= 101; index++) {
        await createPresentation(user, { title: title + ' ' + index, templateId: 'executive-clean' });
    }
    const options = { limit: 100, search: title, includeMasterDrafts: true };
    const first = await listPresentations(user, { ...options, page: 1 });
    const last = await listPresentations(user, { ...options, page: '99' });
    assert.equal(first.total, 101);
    assert.equal(first.presentations.length, 100);
    assert.equal(last.page, 2);
    assert.deepEqual(last.presentations.map(item => item.id), [oldest.id]);
    const empty = await listPresentations(user, { ...options, page: 3, search: '无匹配的标题' });
    assert.deepEqual(empty, { page: 1, total: 0, limit: 100, presentations: [] });
});

test('历史里程碑仍可自动保存，单页导出按 ID 解析并拒绝删除的页面', skipWithoutDatabase, async () => {
    const { user } = await createTenantScopedUser();
    const original = await createPresentation(user, { title: '历史文稿恢复测试', templateId: 'executive-clean' });
    await pool().query('UPDATE presentation_documents SET content_json=NULL WHERE client_id=$1', [original.id]);
    const legacy = await getPresentation(user, original.id);
    assert.equal(legacy.contentDigest, original.contentDigest);
    const cover = legacy.content.slides[0];
    const second = JSON.parse(JSON.stringify(cover));
    second.id = 'second_page';
    second.index = 0;
    second.elements.find(element => element.type === 'text' && !element.locked).content.text = '调整到第一页的演示内容';
    cover.index = 1;
    cover.elements.find(element => element.type === 'text' && !element.locked).content.text = '按页面标识选中的封面';
    legacy.content.slides = [second, cover];
    const saved = await savePresentationContent(user, original.id, { baseVersion: legacy.version, baseDigest: legacy.contentDigest, content: legacy.content, autoSave: true });
    assert.notEqual(saved.contentDigest, legacy.contentDigest);
    const options = { baseVersion: saved.version, baseDigest: saved.contentDigest };
    const { rendition } = await createPresentationExport(user, saved.id, 'svg', { ...options, slideIndex: 0, slideId: cover.id });
    const { buffer } = await readBuffer({ ref: rendition.storage_ref, tenantId: rendition.tenant_id, userId: user.id, tenantScoped: true });
    assert.match(buffer.toString('utf8'), /按页面标识选中的封面/);
    await assert.rejects(createPresentationExport(user, saved.id, 'png', { ...options, slideId: 'removed_page' }),
        { code: 'PRESENTATION_SLIDE_NOT_FOUND' });
});

test('PPT 文稿服务在 PostgreSQL 中保存版本、渲染受控产物并保持所有者隔离', skipWithoutDatabase, async () => {
    const { tenantId, user } = await createTenantScopedUser();
    let presentation;
    try {
        presentation = await createPresentation(user, {
            title: 'PPT 服务集成验证', templateId: 'executive-clean',
            planApproval: { outline: { title: 'PPT 服务集成验证', outline: [{ section: '概览', slides: [{ title: '封面', purpose: '说明主题', layoutHint: 'cover', keyPoints: [], sourceRefs: [] }] }] } }
        });
        assert.equal(presentation.title, 'PPT 服务集成验证');
        assert.equal(presentation.version, 1);
        assert.ok(presentation.artifactId);
        assert.equal(presentation.content.metadata.planApproval.status, 'approved');
        assert.equal(presentation.content.metadata.planApproval.approvedBy, String(user.id));

        // 验证自动保存草稿行为：静默更新草稿，不自增版本号，不增加 presentation_versions 快照
        const draftContent = JSON.parse(JSON.stringify(presentation.content));
        const draftSubtitle = draftContent.slides[0].elements.find(item => item.id === 'subtitle') || draftContent.slides[0].elements.find(item => item.type === 'text' && item.id !== 'title');
        draftSubtitle.content.text = '草稿自动同步临时文字';
        const autoSaved = await savePresentationContent(user, presentation.id, {
            baseVersion: presentation.version,
            title: 'PPT 服务集成验证',
            content: draftContent,
            autoSave: true,
            note: '自动保存'
        });
        assert.equal(autoSaved.version, 1, '自动保存草稿不自增版本号');
        const versionsAfterAutoSave = await listPresentationVersions(user, presentation.id);
        assert.equal(versionsAfterAutoSave.length, 1, '自动保存草稿不生成冗余版本记录');
        const loadedDraft = await getPresentation(user, presentation.id);
        const loadedDraftSubtitle = loadedDraft.content.slides[0].elements.find(item => item.id === 'subtitle') || loadedDraft.content.slides[0].elements.find(item => item.type === 'text' && item.id !== 'title');
        assert.equal(loadedDraftSubtitle?.content?.text, '草稿自动同步临时文字', '读取文稿时应能立即读取到草稿同步的内容');

        const changed = JSON.parse(JSON.stringify(presentation.content));
        const subtitleEl = changed.slides[0].elements.find(item => item.id === 'subtitle') || changed.slides[0].elements.find(item => item.type === 'text' && item.id !== 'title');
        assert.ok(subtitleEl && subtitleEl.content, '封面页应包含可编辑副标题或正文元素');
        subtitleEl.content.text = '已保存到 PostgreSQL 的结构化演示文稿，请填写发布范围';
        const saved = await savePresentationContent(user, presentation.id, {
            baseVersion: presentation.version,
            title: 'PPT 服务集成验证',
            content: changed,
            note: '集成测试保存版本'
        });
        assert.equal(saved.version, 2);

        const versions = await listPresentationVersions(user, presentation.id);
        assert.deepEqual(versions.map(item => item.version), [2, 1]);
        const loaded = await getPresentation(user, presentation.id);
        const loadedSubtitle = loaded.content.slides[0].elements.find(item => item.id === 'subtitle') || loaded.content.slides[0].elements.find(item => item.type === 'text' && item.id !== 'title');
        assert.equal(loadedSubtitle?.content?.text, '已保存到 PostgreSQL 的结构化演示文稿，请填写发布范围');
        assert.equal(loaded.content.metadata.planApproval.approvedBy, String(user.id));

        const slideId = loaded.content.slides[0].id;
        const reviewed = await reviewPresentationSlide(user, presentation.id, slideId, true);
        assert.equal(reviewed.content.slides[0].review.status, 'approved');
        const tampered = JSON.parse(JSON.stringify(reviewed.content));
        tampered.slides[0].review = { status: 'draft', approvedAt: '', approvedBy: '' };
        const resaved = await savePresentationContent(user, presentation.id, { baseVersion: reviewed.version, title: reviewed.title, content: tampered, note: '普通保存不得解除批准' });
        assert.equal(resaved.content.slides[0].review.status, 'approved');

        const exported = await createPresentationExport(user, presentation.id, 'pptx');
        assert.equal(exported.reused, false);
        assert.equal(exported.rendition.format, 'pptx');
        assert.equal(exported.rendition.status, 'ready');
        const exports = await listPresentationExports(user, presentation.id);
        assert.equal(exports.length, 1);
        assert.equal(exports[0].renditionId, Number(exported.rendition.id));

        const presentationRow = await pool().query('SELECT tenant_id, owner_user_id, current_version FROM presentation_documents WHERE client_id = $1', [presentation.id]);
        assert.equal(Number(presentationRow.rows[0].tenant_id), tenantId);
        assert.equal(Number(presentationRow.rows[0].owner_user_id), user.id);
        assert.equal(Number(presentationRow.rows[0].current_version), 3);
        const renditionRow = await pool().query('SELECT format, storage_ref, ir_ref FROM agent_artifact_renditions WHERE id = $1', [exported.rendition.id]);
        assert.equal(renditionRow.rows[0].format, 'pptx');
        assert.match(renditionRow.rows[0].storage_ref, /^artifact-cas:\/\/[0-9a-f]{16,64}$/);
        assert.match(renditionRow.rows[0].ir_ref, /^artifact-cas:\/\/[0-9a-f]{16,64}$/);
        const deliveryEvent = await pool().query('SELECT decision_reason FROM agent_artifact_delivery_events WHERE rendition_id = $1 AND event_type = $2', [exported.rendition.id, 'presentation_render']);
        assert.match(String(deliveryEvent.rows[0].decision_reason || ''), /建议修复项/);

        const packageBuffer = Buffer.from(JSON.stringify({
            schemaVersion: '2.0', kind: 'pivot-presentation-template',
            template: {
                name: '集成测试导入模板', aspectRatio: '16:9',
                definition: { schemaVersion: '2.0', theme: {}, masters: [{ id: 'master_1', background: { fill: '#FFFFFF' }, decorations: [] }], layouts: [{ id: 'layout_1', masterId: 'master_1', slots: ['title'], placeholders: [{ id: 'slot_title', role: 'title', kind: 'text', x: 80, y: 80, width: 1000, height: 100, style: { fontSize: 32, color: '#1F2937' }, required: true }] }] }
            }
        }));
        const importJob = await createPresentationTemplateImportJob(user, packageBuffer, { filename: '集成测试模板.json', mimeType: 'application/json', scope: 'private' });
        assert.equal(importJob.status, 'queued');
        const completedJob = await runPresentationTemplateImportJob(user, importJob.id);
        assert.equal(completedJob.status, 'completed');
        assert.ok(completedJob.templateId);
        assert.equal((await getPresentationTemplateImportJob(user, importJob.id)).template?.definition?.schemaVersion, '2.0');

        const cancelledJob = await createPresentationTemplateImportJob(user, packageBuffer, { filename: '取消导入模板.json', mimeType: 'application/json', scope: 'private' });
        assert.equal((await cancelPresentationTemplateImportJob(user, cancelledJob.id)).status, 'cancelled');

        const otherUser = { ...user, id: user.id + 999999 };
        assert.equal(await getPresentation(otherUser, presentation.id), null);
    } finally {
        // 业务删除是软删除；测试需要删除关联 export/version 行后再清理 Artifact，
        // 否则 rendition 的 RESTRICT 外键会刻意阻止直接删除审计产物。
        if (presentation?.id) {
            await deletePresentation(user, presentation.id).catch(() => {});
            await pool().query('DELETE FROM presentation_documents WHERE client_id = $1', [presentation.id]);
        }
        await pool().query('DELETE FROM presentation_template_import_jobs WHERE tenant_id = $1', [tenantId]);
        await pool().query('DELETE FROM presentation_templates WHERE tenant_id = $1', [tenantId]);
        await pool().query('DELETE FROM agent_artifacts WHERE user_id = $1', [user.id]);
        await pool().query('DELETE FROM agent_artifact_objects WHERE owner_user_id = $1', [user.id]);
        // 独立保留的审计版本可引用测试创建者；账号清理不应掩盖正文断言结果。
        await pool().query('UPDATE agent_artifact_versions SET created_by = NULL WHERE created_by = $1', [user.id]);
        await pool().query('DELETE FROM users WHERE id = $1', [user.id]);
        await pool().query('DELETE FROM organizations WHERE id = $1', [tenantId]);
    }
});
