'use strict';

const { query, queryOne, execute, transaction } = require('../db/client');

async function listProjectsByUser(userId) {
    return query(
        `SELECT id, name, revision, object_count, updated_at,
                jsonb_path_query_array(versions_json -> -1, '$.parameters.nodes[*] ? (@.type == "AssetRef" || @.type == "Terrain")') AS refs,
                COALESCE(jsonb_array_length(versions_json), 0) AS version_count
         FROM modeling_3d_projects
         WHERE user_id = ?
         ORDER BY updated_at DESC`,
        [userId]
    );
}

async function getProjectByIdForUser(id, userId) {
    return queryOne(
        `SELECT id, name, revision, object_count, versions_json, created_at, updated_at
         FROM modeling_3d_projects
         WHERE id = ? AND user_id = ?`,
        [id, userId]
    );
}

async function getProjectHead(id, userId) {
    return queryOne(`SELECT id, name, revision, object_count, updated_at, versions_json -> -1 AS latest,
            jsonb_array_length(versions_json) AS version_count FROM modeling_3d_projects
            WHERE id = ? AND user_id = ?`, [id, userId]);
}

async function createProject({ id, userId, name, revision, objectCount, versionsJson }, db = { queryOne }) {
    return db.queryOne(
        `INSERT INTO modeling_3d_projects (id, user_id, name, revision, object_count, versions_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?::jsonb, NOW(), NOW())
         ON CONFLICT (id) DO NOTHING
         RETURNING id, name, revision, object_count, versions_json, created_at, updated_at`,
        [id, userId, name, revision, objectCount, JSON.stringify(versionsJson)]
    );
}

async function updateProjectWithRevision({ id, userId, expectedRevision, name, revision, objectCount, versionsJson }, db = { queryOne }) {
    return db.queryOne(
        `UPDATE modeling_3d_projects
         SET name = ?, revision = ?, object_count = ?, versions_json = ?::jsonb, updated_at = NOW()
         WHERE id = ? AND user_id = ? AND revision = ?
         RETURNING id, name, revision, object_count, versions_json, created_at, updated_at`,
        [name, revision, objectCount, JSON.stringify(versionsJson), id, userId, expectedRevision]
    );
}

async function getReceipt(id, userId, patchId) {
    return queryOne(`SELECT p.digest, p.revision, p.selected_id FROM modeling_3d_patches p
        JOIN modeling_3d_projects m ON m.id = p.project_id AND m.user_id = p.user_id
        WHERE p.project_id = ? AND p.user_id = ? AND p.patch_id = ?`, [id, userId, patchId]);
}

// 修订号比较与回执登记在同一事务中。两个相同请求竞争时，未写入的一方再读取已提交的回执。
async function commitPatch(change, { patchId, digest, selectedId, operations }, audit) {
    return transaction(async trx => {
        await change.authorize?.(trx);
        // 普通补丁只读写当前快照，避免每轮在应用与数据库之间往返全部历史。
        const updated = change.expectedRevision === 0 ? await createProject(change, trx) : await trx.queryOne(`
            UPDATE modeling_3d_projects SET revision = revision + 1, object_count = ?, updated_at = NOW(),
                versions_json = (CASE WHEN jsonb_array_length(versions_json) >= ? THEN versions_json - 0
                    ELSE versions_json END) || ?::jsonb
            WHERE id = ? AND user_id = ? AND revision = ?
            RETURNING revision, versions_json -> -1 AS latest`,
        [change.objectCount, change.maxVersions, JSON.stringify([change.version]), change.id, change.userId, change.expectedRevision]);
        if (updated) await trx.execute(`INSERT INTO modeling_3d_patches
            (project_id, patch_id, user_id, digest, revision, selected_id, operations_json)
            VALUES (?, ?, ?, ?, ?, ?, ?::jsonb)`,
        [change.id, patchId, change.userId, digest, change.revision, selectedId, JSON.stringify(operations)]);
        if (updated && audit) await audit(trx, updated.revision);
        return updated;
    });
}

async function deleteProjectForUser(id, userId) {
    return execute(
        'DELETE FROM modeling_3d_projects WHERE id = ? AND user_id = ?',
        [id, userId]
    );
}

module.exports = {
    listProjectsByUser,
    getProjectByIdForUser,
    getProjectHead,
    createProject,
    getReceipt,
    commitPatch,
    updateProjectWithRevision,
    deleteProjectForUser
};
