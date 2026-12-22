'use strict';

const { query, queryOne, execute } = require('../db/client');

async function listProjectsByUser(userId) {
    return query(
        `SELECT id, name, revision, object_count, updated_at,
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

async function createProject({ id, userId, name, revision, objectCount, versionsJson }) {
    return queryOne(
        `INSERT INTO modeling_3d_projects (id, user_id, name, revision, object_count, versions_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?::jsonb, NOW(), NOW())
         RETURNING id, name, revision, object_count, versions_json, created_at, updated_at`,
        [id, userId, name, revision, objectCount, JSON.stringify(versionsJson)]
    );
}

async function updateProjectWithRevision({ id, userId, expectedRevision, name, revision, objectCount, versionsJson }) {
    return queryOne(
        `UPDATE modeling_3d_projects
         SET name = ?, revision = ?, object_count = ?, versions_json = ?::jsonb, updated_at = NOW()
         WHERE id = ? AND user_id = ? AND revision = ?
         RETURNING id, name, revision, object_count, versions_json, created_at, updated_at`,
        [name, revision, objectCount, JSON.stringify(versionsJson), id, userId, expectedRevision]
    );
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
    createProject,
    updateProjectWithRevision,
    deleteProjectForUser
};
