'use strict';

const { randomUUID } = require('node:crypto');
const { validateModelParameters } = require('./local-blender-tools');
const repo = require('../repositories/modeling-3d-projects');

const PROJECT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;
const MAX_NAME_LENGTH = 60;
const MAX_VERSIONS = 30;
const MAX_IMPORT_BATCH = 50;

function projectError(message, status = 400, code = 'MODELING_3D_PROJECT_INVALID') {
    return Object.assign(new Error(message), { status, expose: true, code });
}

function normalizeProjectId(value, { required = true } = {}) {
    const id = String(value || '').trim();
    if (!id) {
        if (required) throw projectError('无效的项目标识，请刷新项目列表后重试。');
        return '';
    }
    if (!PROJECT_ID_PATTERN.test(id)) throw projectError('项目标识格式无效，请刷新项目列表后重试。');
    return id;
}

function normalizeProjectName(value) {
    const name = String(value || '').trim().slice(0, MAX_NAME_LENGTH);
    if (!name) throw projectError('请填写项目名称。');
    return name;
}

function validateProjectScene(parameters) {
    if (parameters && typeof parameters === 'object' && !Array.isArray(parameters) && parameters.empty === true) {
        return { empty: true };
    }
    return validateModelParameters(parameters, false);
}

function countSceneObjects(parameters) {
    if (parameters?.empty === true) return 0;
    return 1 + (Array.isArray(parameters?.parts) ? parameters.parts.length : 0);
}

function normalizeVersions(rawVersions) {
    if (!Array.isArray(rawVersions)) return [];
    return rawVersions.slice(-MAX_VERSIONS).map(item => ({
        revision: Math.max(1, Number.parseInt(item?.revision, 10) || 1),
        updated: Number.isFinite(Number(item?.updated)) ? Number(item.updated) : Date.now(),
        parameters: validateProjectScene(item?.parameters)
    }));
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
            parameters: validateProjectScene(item?.parameters)
        }))
    };
}

async function listProjects(user) {
    const rows = await repo.listProjectsByUser(user.id);
    return { rows: rows.map(toSummaryRow) };
}

async function openProject(user, idInput) {
    const id = normalizeProjectId(idInput);
    const row = await repo.getProjectByIdForUser(id, user.id);
    if (!row) throw projectError('项目不存在或无权访问，请刷新项目列表。', 404, 'MODELING_3D_PROJECT_NOT_FOUND');
    return toDetailRow(row);
}

async function saveProject(user, input = {}) {
    const id = normalizeProjectId(input.id, { required: false });
    const name = normalizeProjectName(input.name);
    let parameters;
    try {
        parameters = validateProjectScene(input.parameters);
    } catch (_) {
        throw projectError('模型参数不完整或超出范围，请检查对象和布尔工具。');
    }
    const objectCount = countSceneObjects(parameters);
    const now = Date.now();

    if (!id) {
        const newId = randomUUID();
        const versions = [{ revision: 1, updated: now, parameters }];
        const created = await repo.createProject({
            id: newId,
            userId: user.id,
            name,
            revision: 1,
            objectCount,
            versionsJson: versions
        });
        return toDetailRow(created);
    }

    const existing = await repo.getProjectByIdForUser(id, user.id);
    if (!existing) throw projectError('项目不存在或无权修改，请另存为新项目。', 404, 'MODELING_3D_PROJECT_NOT_FOUND');
    const expectedRevision = Number.parseInt(input.revision, 10);
    if (!Number.isInteger(expectedRevision) || expectedRevision !== Number(existing.revision)) {
        throw projectError('项目已在其他窗口或设备更新，请另存为新项目或重新打开。', 409, 'MODELING_3D_PROJECT_CONFLICT');
    }
    const nextRevision = Number(existing.revision) + 1;
    const prevVersions = Array.isArray(existing.versions_json) ? existing.versions_json : [];
    const nextVersions = [...prevVersions, { revision: nextRevision, updated: now, parameters }].slice(-MAX_VERSIONS);
    const updated = await repo.updateProjectWithRevision({
        id,
        userId: user.id,
        expectedRevision: Number(existing.revision),
        name,
        revision: nextRevision,
        objectCount,
        versionsJson: nextVersions
    });
    if (!updated) {
        throw projectError('项目已在其他窗口或设备更新，请另存为新项目或重新打开。', 409, 'MODELING_3D_PROJECT_CONFLICT');
    }
    return toDetailRow(updated);
}

async function deleteProject(user, idInput) {
    const id = normalizeProjectId(idInput);
    const removed = await repo.deleteProjectForUser(id, user.id);
    if (!removed) throw projectError('项目不存在或已删除，请刷新列表。', 404, 'MODELING_3D_PROJECT_NOT_FOUND');
    return { deleted: true, id };
}

async function importProjects(user, input = {}) {
    const items = Array.isArray(input?.projects) ? input.projects : [];
    if (!items.length) return { imported: 0, skipped: 0 };
    if (items.length > MAX_IMPORT_BATCH) throw projectError(`单次最多迁入 ${MAX_IMPORT_BATCH} 个项目。`);
    let imported = 0;
    let skipped = 0;
    for (const item of items) {
        const rawId = normalizeProjectId(item?.id, { required: false }) || randomUUID();
        const name = String(item?.name || '').trim().slice(0, MAX_NAME_LENGTH) || '未命名项目';
        let versions;
        try {
            versions = normalizeVersions(item?.versions);
        } catch (_) {
            skipped += 1;
            continue;
        }
        if (!versions.length) {
            skipped += 1;
            continue;
        }
        const existing = await repo.getProjectByIdForUser(rawId, user.id);
        if (existing) {
            skipped += 1;
            continue;
        }
        const latest = versions.at(-1);
        const revision = Math.max(Number.parseInt(item?.revision, 10) || 1, latest.revision);
        try {
            await repo.createProject({
                id: rawId,
                userId: user.id,
                name,
                revision,
                objectCount: countSceneObjects(latest.parameters),
                versionsJson: versions
            });
            imported += 1;
        } catch (_) {
            skipped += 1;
        }
    }
    return { imported, skipped };
}

module.exports = {
    listProjects,
    openProject,
    saveProject,
    deleteProject,
    importProjects
};
