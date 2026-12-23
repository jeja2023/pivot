'use strict';

const { randomUUID } = require('node:crypto');
const repo = require('../repositories/modeling-3d-projects');
const patches = require('./modeling-3d-patches');
const { verifySolids } = require('./modeling-3d-solids');
const scene = require('../../client/common/sandbox-model-scene');
const assets = require('./modeling-3d-assets');
const { transaction } = require('../db/client');

const PROJECT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;
const MAX_NAME_LENGTH = 60;
const MAX_VERSIONS = 30;

function projectError(message, status = 400, code = 'MODELING_3D_PROJECT_INVALID') {
    return Object.assign(new Error(message), { status, expose: true, code });
}

function normalizeProjectId(value, { required = true } = {}) {
    if (value != null && typeof value !== 'string') throw projectError('请核对项目标识。');
    const id = String(value || '').trim();
    if (!id) {
        if (required) throw projectError('无效的项目标识，请刷新项目列表后重试。');
        return '';
    }
    if (!PROJECT_ID_PATTERN.test(id)) throw projectError('项目标识格式无效，请刷新项目列表后重试。');
    return id;
}

function normalizeProjectName(value) {
    const name = typeof value === 'string' ? value.trim().slice(0, MAX_NAME_LENGTH) : '';
    if (!name || /[\u0000-\u001f]/.test(name)) throw projectError('请填写有效的项目名称。');
    return name;
}

function toSummaryRow(row) {
    return {
        id: row.id,
        name: row.name,
        updated: row.updated_at instanceof Date ? row.updated_at.getTime() : Date.parse(row.updated_at) || Date.now(),
        revision: Number(row.revision) || 1,
        versionCount: Number(row.version_count) || 0,
        objectCount: Math.max(0, Number(row.object_count) || 0)
    };
}

function toDetailRow(row) {
    const versions = Array.isArray(row.versions_json) ? row.versions_json : [];
    return {
        id: row.id,
        name: row.name,
        revision: Number(row.revision) || 1,
        versions: versions.map(item => ({
            revision: Number(item?.revision) || 1,
            updated: Number(item?.updated) || Date.now(),
            parameters: scene.validate(item.parameters)
        }))
    };
}

async function listProjects(user) {
    const rows = await repo.listProjectsByUser(user.id);
    const visible = new Set(await assets.filterAuthorized(user, rows, row => ({ nodes: row.refs })));
    return { rows: rows.map(row => visible.has(row) ? toSummaryRow(row)
        : { id: row.id, name: row.name, updated: toSummaryRow(row).updated, restricted: true }) };
}

async function readProject(user, id, headOnly = false) {
    const row = headOnly ? await repo.getProjectHead(id, user.id) : await repo.getProjectByIdForUser(id, user.id);
    if (!row) throw projectError('项目不存在或无权访问，请刷新项目列表。', 404, 'MODELING_3D_PROJECT_NOT_FOUND');
    return row;
}

async function openProject(user, idInput) {
    return detail(user, await readProject(user, normalizeProjectId(idInput)));
}

async function detail(user, row) {
    const result = toDetailRow(row);
    result.versions = await assets.filterAuthorized(user, result.versions, version => version.parameters, true);
    return result;
}

function conflict(row) {
    const error = projectError('项目已更新到第 ' + row.revision + ' 版，请保留当前改动并重新打开项目。', 409, 'MODELING_3D_PROJECT_CONFLICT');
    error.current = toSummaryRow({ ...row, version_count: row.version_count ?? row.versions_json.length });
    throw error;
}

async function currentScene(user, id, baseRevision) {
    const row = await readProject(user, normalizeProjectId(id), true);
    if (baseRevision !== row.revision) conflict(row);
    const source = scene.validate(row.latest.parameters);
    await assets.resolve(user, source.nodes);
    return source;
}

function changeFor(row, user, name, parameters, objectCount) {
    const revision = row.revision + 1;
    const versionsJson = [...row.versions_json, { revision, updated: Date.now(), parameters }].slice(-MAX_VERSIONS);
    return { id: row.id, userId: user.id, expectedRevision: row.revision, name, revision, objectCount, versionsJson };
}

function reusedPatch() {
    return projectError('此补丁标识已用于其他内容，请重新生成。', 409, 'MODELING_PATCH_REUSED');
}

async function verifyWrite(user, parameters, signal) {
    const resources = await assets.resolve(user, parameters.nodes);
    const stats = await verifySolids(parameters, signal, new Map([...resources].map(([id, asset]) => [id, asset.stats])));
    // 工作线程运行期间可能已经关闭应用。写入前复核开关及请求生命周期。
    await require('./chat-application-intent').assertChatApplicationEnabled('modeling-3d');
    signal?.throwIfAborted();
    return stats.objects;
}

async function createFromPatch(user, name, patch, signal, audit) {
    const digest = patches.validatePatch(patch);
    const id = patches.initialProjectId(user.id, patch.patchId);
    const retry = async receipt => {
        if (!receipt || receipt.digest !== digest) throw reusedPatch();
        return { ...await openProject(user, id), replayed: true };
    };
    const receipt = await repo.getReceipt(id, user.id, patch.patchId);
    if (receipt) return retry(receipt);
    const empty = scene.create([], () => randomUUID());
    const { parameters, selectedId } = patches.applyPatch(empty, patch);
    scene.check(scene.visible(parameters).length, '请描述要创建的构件。');
    const objects = await verifyWrite(user, parameters, signal);
    const change = changeFor({ id, revision: 0, versions_json: [] }, user, name, parameters, objects);
    const created = await repo.commitPatch(change, { ...patch, digest, selectedId }, audit);
    return created ? toDetailRow(created) : retry(await repo.getReceipt(id, user.id, patch.patchId));
}

async function saveProject(user, input = {}, signal, audit) {
    scene.keys(input, ['id', 'name', 'revision', 'parameters', 'initialPatch']);
    const id = normalizeProjectId(input.id, { required: false });
    const name = normalizeProjectName(input.name);
    if (input.initialPatch !== undefined) {
        scene.check(!id && input.parameters === undefined && input.initialPatch?.baseRevision === 0 && input.revision === undefined);
        return createFromPatch(user, name, input.initialPatch, signal, audit);
    }
    const existing = id ? await readProject(user, id) : null;
    if (existing && input.revision !== existing.revision) conflict(existing);
    const projectId = id || randomUUID();
    const versions = existing ? (await detail(user, existing)).versions : [];
    const { parameters, assigned } = patches.assignIds(input.parameters, versions);
    const objectCount = await verifyWrite(user, parameters, signal);
    signal?.throwIfAborted();
    const write = db => existing
        ? repo.updateProjectWithRevision(changeFor(existing, user, name, parameters, objectCount), db)
        : repo.createProject({ id: projectId, userId: user.id, name, revision: 1, objectCount,
            versionsJson: [{ revision: 1, updated: Date.now(), parameters }] }, db);
    const refs = [...(existing?.versions_json.at(-1).parameters.nodes || []), ...parameters.nodes].filter(scene.resource);
    const updated = refs.length ? await transaction(async db => {
        await assets.resolve(user, refs, db);
        return write(db);
    }) : await write();
    if (!updated) conflict(await readProject(user, projectId));
    return { ...await detail(user, updated), assigned };
}

async function submitPatch(user, idInput, patch, signal, audit) {
    const id = normalizeProjectId(idInput);
    const digest = patches.validatePatch(patch);
    const row = await readProject(user, id, true);
    const replay = async () => {
        const receipt = await repo.getReceipt(id, user.id, patch.patchId);
        if (!receipt) return null;
        if (digest !== receipt.digest) throw reusedPatch();
        const latest = await readProject(user, id);
        const version = latest.versions_json.find(v => v.revision === receipt.revision) || null;
        await assets.resolve(user, [...(version?.parameters.nodes || []), ...(latest.versions_json.at(-1).parameters.nodes || [])]);
        return { patchId: patch.patchId, revision: receipt.revision, replayed: true, selectedId: receipt.selected_id,
            currentRevision: latest.revision, version };
    };
    const prior = await replay();
    if (prior) return prior;
    if (row.revision !== patch.baseRevision) conflict(row);
    const source = scene.validate(row.latest.parameters);
    await assets.resolve(user, source.nodes);
    const { parameters, selectedId } = patches.applyPatch(source, patch);
    const objects = await verifyWrite(user, parameters, signal);
    const revision = row.revision + 1;
    const change = { id, userId: user.id, expectedRevision: row.revision, revision, objectCount: objects,
        authorize: db => assets.resolve(user, source.nodes, db),
        maxVersions: MAX_VERSIONS, version: { revision, updated: Date.now(), parameters } };
    const updated = await repo.commitPatch(change, { ...patch, digest, selectedId }, audit);
    if (!updated) return await replay() || conflict(await readProject(user, id));
    return { patchId: patch.patchId, revision: updated.revision, replayed: false, selectedId,
        currentRevision: updated.revision, version: updated.latest };
}

async function deleteProject(user, idInput) {
    const id = normalizeProjectId(idInput);
    const removed = await repo.deleteProjectForUser(id, user.id);
    if (!removed) throw projectError('项目不存在或已删除，请刷新列表。', 404, 'MODELING_3D_PROJECT_NOT_FOUND');
    return { deleted: true, id };
}

module.exports = {
    listProjects,
    openProject,
    saveProject,
    currentScene,
    submitPatch,
    deleteProject
};
