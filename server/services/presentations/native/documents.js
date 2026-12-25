'use strict';

const repository = require('../../../repositories/presentation-native');
const { assertTenantContext } = require('../../agent-tenant-context');
const { isAdmin } = require('../../../permissions');
const cas = require('../../agent-artifact-cas');
const contract = require('./contract');
const { pptError: error } = require('../presentation-errors');

function assertEditor(user, row) {
    if (!row) throw error('原稿文稿不存在或无权访问。', 'PRESENTATION_NATIVE_NOT_FOUND', 404);
    if (Number(row.owner_user_id) === Number(user.id) || String(row.collaborator_role || '') === 'editor') return;
    throw error('当前协作角色仅允许查看或评论，不能修改原稿。', 'PRESENTATION_EDIT_FORBIDDEN', 403);
}
function assertCommenter(user, row) {
    if (!row) throw error('原稿文稿不存在或无权访问。', 'PRESENTATION_NATIVE_NOT_FOUND', 404);
    if (isAdmin(user) || Number(row.owner_user_id) === Number(user.id) || ['editor', 'commenter'].includes(String(row.collaborator_role || ''))) return;
    throw error('当前协作角色仅允许查看，不能发表评论。', 'PRESENTATION_COMMENT_FORBIDDEN', 403);
}
async function get(user, id, version = null) {
    const tenant = await assertTenantContext(user);
    const row = await repository.read(user, tenant.tenantId, contract.id(id), version === null ? null : contract.version(version));
    if (!row) throw error('原稿文稿不存在或无权访问。', 'PRESENTATION_NATIVE_NOT_FOUND', 404);
    return row;
}
function publicDocument(row) {
    const manifest = JSON.parse(JSON.stringify(row.manifest_json));
    for (const slide of manifest.slides) { delete slide.previewRef; slide.previewUrl = `/api/apps/presentations/native/documents/${row.id}/versions/${row.version}/preview/${slide.index}`; }
    return {
        id: row.id, title: row.title, version: Number(row.version), currentVersion: Number(row.current_version),
        isOwner: row.is_owner !== false, collaboratorRole: String(row.collaborator_role || ''),
        createdAt: row.created_at, updatedAt: row.updated_at, manifest
    };
}
async function list(user) { const tenant = await assertTenantContext(user); return repository.list(user, tenant.tenantId); }
function includesNativeLibrary(options) {
    return (!options.status || ['draft', 'archived'].includes(options.status)) && !options.favorite && !options.tag && !options.templateId;
}
function publicLibraryDocument(row) {
    const isOwner = row.is_owner === true;
    return {
        id: row.id,
        nativeDocument: true,
        nativeShared: !isOwner,
        nativeDocumentId: row.id,
        title: row.title,
        version: Number(row.current_version || 1),
        status: row.deleted_at ? 'archived' : 'draft',
        isOwner,
        collaboratorRole: isOwner ? '' : (row.collaborator_role || 'viewer'),
        ownerName: row.nickname || row.username || '',
        tags: [],
        favorite: false,
        updatedAt: row.updated_at,
        template: { id: 'native-pptx', name: '原生 PPTX' }
    };
}
async function listSharedForLibrary(user, options = {}, deps = {}) {
    if (!includesNativeLibrary(options)) return [];
    const tenant = deps.tenant || await assertTenantContext(user);
    const listRows = deps.listRows || repository.listSharedForLibrary;
    const rows = await listRows(user, tenant.tenantId, options);
    return rows.map(publicLibraryDocument);
}
async function versions(user, id) { const row = await get(user, id); return repository.versions(user, row.tenant_id, row.id); }
async function preview(user, id, version, slideIndex) {
    const row = await get(user, id, version);
    if (!Number.isInteger(slideIndex) || slideIndex < 0 || slideIndex >= row.manifest_json.slides.length) throw error('原稿预览页码不存在。');
    const slide = row.manifest_json.slides[slideIndex];
    return (await cas.readBuffer({ ref: slide.previewRef, tenantId: row.tenant_id, tenantScoped: true })).buffer;
}
async function download(user, id, version = null) {
    const row = await get(user, id, version);
    const loaded = await cas.readBuffer({ ref: row.package_ref, tenantId: row.tenant_id, tenantScoped: true });
    if (require('node:crypto').createHash('sha256').update(loaded.buffer).digest('hex') !== row.package_digest) throw error('原稿版本摘要不一致，已停止下载。');
    return { title: row.title, buffer: loaded.buffer };
}
async function remove(user, id) {
    const row = await get(user, id);
    if (Number(row.owner_user_id) !== Number(user.id)) throw error('只有原稿所有者可以归档移除此文稿。', 'PRESENTATION_NATIVE_FORBIDDEN', 403);
    return repository.remove(user, row.tenant_id, row.id);
}

async function restoreArchive(user, id) {
    const { tenantId } = await assertTenantContext(user);
    if (!await repository.restoreArchive(user, tenantId, contract.id(id))) throw error('没有可恢复的原稿，请刷新文稿库。', 'PRESENTATION_NATIVE_NOT_FOUND', 404);
}
async function purge(user, id) {
    const { tenantId } = await assertTenantContext(user);
    if (!await repository.purge(user, tenantId, contract.id(id))) throw error('未找到可彻底删除的归档原稿，请先归档后再操作。', 'PRESENTATION_NATIVE_NOT_FOUND', 404);
}

module.exports = { get, publicDocument, publicLibraryDocument, includesNativeLibrary, list, listSharedForLibrary, versions, preview, download, remove, restoreArchive, purge, assertEditor, assertCommenter };
