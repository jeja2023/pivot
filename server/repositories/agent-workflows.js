/**
 * server/repositories/agent-workflows.js
 * 智能体工作流 PostgreSQL 数据访问层。
 */
const { query, queryOne } = require('../db/client');
const { nowOffsetExpr } = require('../db/dialect');
const { exactCsvTokenSql } = require('../services/unit-visibility');

function normalizeWorkflowId(workflowId) {
    const normalized = Number.parseInt(workflowId, 10);
    return Number.isInteger(normalized) && normalized > 0 ? normalized : null;
}

async function getWorkflowById(workflowId, { includeDeleted = false } = {}) {
    const normalizedId = normalizeWorkflowId(workflowId);
    if (!normalizedId) return null;
    const row = await queryOne(`
        SELECT *
        FROM agent_workflows
        WHERE id = ? ${includeDeleted ? '' : 'AND deleted_at IS NULL'}
    `, [normalizedId]);
    return row || null;
}

async function getOwnedWorkflow(workflowId, userId, { includeDeleted = false } = {}) {
    const normalizedId = normalizeWorkflowId(workflowId);
    if (!normalizedId || !userId) return null;
    const row = await queryOne(`
        SELECT *
        FROM agent_workflows
        WHERE id = ? AND user_id = ? ${includeDeleted ? '' : 'AND deleted_at IS NULL'}
    `, [normalizedId, userId]);
    return row || null;
}

async function getWorkflowForUser(workflowId) {
    const normalizedId = normalizeWorkflowId(workflowId);
    if (!normalizedId) return null;
    const row = await queryOne(`
        SELECT
            w.*,
            COALESCE(NULLIF(u.nickname, ''), NULLIF(u.deleted_username, ''), u.username) AS owner_name,
            v.version AS current_version,
            v.dag_spec AS current_dag_spec,
            v.note AS current_note,
            v.created_at AS version_created_at,
            pv.version AS published_version,
            pv.dag_spec AS published_dag_spec,
            pv.note AS published_note,
            pv.created_at AS published_version_created_at
        FROM agent_workflows w
        LEFT JOIN users u ON u.id = w.user_id
        LEFT JOIN agent_workflow_versions v ON v.id = w.current_version_id
        LEFT JOIN agent_workflow_versions pv ON pv.id = w.published_version_id
        WHERE w.id = ? AND w.deleted_at IS NULL
    `, [normalizedId]);
    return row || null;
}

function listPublishedOwnedWorkflowSummaries(userId, limit = 3) {
    return query(`
        SELECT w.id, w.name, pv.version AS published_version
        FROM agent_workflows w
        JOIN agent_workflow_versions pv ON pv.id = w.published_version_id AND pv.workflow_id = w.id
        WHERE w.user_id = ? AND w.deleted_at IS NULL
        ORDER BY w.published_at DESC NULLS LAST, w.id DESC
        LIMIT ?
    `, [userId, Math.min(10, Math.max(1, Number.parseInt(limit, 10) || 3))]);
}

function listWorkflowsForUser(userId, limit = 200, search = '', { publishedOnly = false, userUnit = '', page = 1 } = {}) {
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 200, 1), 200);
    const searchText = String(search || '').trim();
    const params = [userId];
    const sharedClause = `(w.scope = 'shared' AND pv.workflow_id = w.id AND (
        (BTRIM(COALESCE(w.allowed_units, '')) = '' AND BTRIM(COALESCE(w.allowed_user_ids, '')) = '')
        ${userUnit ? `OR EXISTS (SELECT 1 FROM unnest(string_to_array(w.allowed_units, ',')) AS units(name) WHERE btrim(units.name) = ?)` : ''} OR ${exactCsvTokenSql('w.allowed_user_ids')}
    ))`;
    params.push(...(userUnit ? [userUnit] : []), String(userId));
    const searchClause = searchText
        ? `AND (STRPOS(LOWER(COALESCE(w.name, '')), LOWER(?)) > 0
            OR STRPOS(LOWER(COALESCE(w.description, '')), LOWER(?)) > 0
            ${publishedOnly ? '' : 'OR STRPOS(CAST(CASE WHEN w.user_id = ? THEN v.version ELSE pv.version END AS TEXT), ?) > 0 OR STRPOS(CAST(pv.version AS TEXT), ?) > 0'})`
        : '';
    if (searchText) params.push(searchText, searchText, ...(publishedOnly ? [] : [userId, searchText, searchText]));
    params.push(userId, safeLimit, (page - 1) * safeLimit);
    return query(`
        WITH visible AS (
            SELECT w.id, w.updated_at, pv.id AS published_id
            FROM agent_workflows w
            LEFT JOIN agent_workflow_versions v ON v.id = w.current_version_id
            LEFT JOIN agent_workflow_versions pv ON pv.id = w.published_version_id
            WHERE (w.user_id = ? OR ${sharedClause}) AND w.deleted_at IS NULL
              ${publishedOnly ? 'AND pv.workflow_id = w.id' : ''}
              ${searchClause}
        ), selected AS (
            SELECT x.id, row_number() OVER (ORDER BY COALESCE(p.favorite, FALSE) DESC, p.last_used_at DESC NULLS LAST,
                x.updated_at DESC, x.id DESC) AS position
            FROM visible x LEFT JOIN workflow_user_preferences p ON p.workflow_id = x.id AND p.user_id = ?
            ORDER BY position LIMIT ? OFFSET ?
        )
        SELECT
            w.*, totals.visible_count, totals.published_count,
            COALESCE(NULLIF(u.nickname, ''), NULLIF(u.deleted_username, ''), u.username) AS owner_name,
            v.version AS current_version,
            ${publishedOnly ? 'NULL' : 'v.dag_spec'} AS current_dag_spec,
            v.note AS current_note,
            v.created_at AS version_created_at,
            pv.version AS published_version,
            ${publishedOnly ? 'NULL' : 'pv.dag_spec'} AS published_dag_spec,
            pv.note AS published_note,
            pv.created_at AS published_version_created_at
        FROM (SELECT COUNT(*) AS visible_count, COUNT(published_id) AS published_count FROM visible) totals
        LEFT JOIN selected s ON TRUE
        LEFT JOIN agent_workflows w ON w.id = s.id
        LEFT JOIN users u ON u.id = w.user_id
        LEFT JOIN agent_workflow_versions v ON v.id = w.current_version_id
        LEFT JOIN agent_workflow_versions pv ON pv.id = w.published_version_id
        ORDER BY s.position
    `, params);
}

async function getWorkflowVersionContext(workflowId) {
    const normalizedId = normalizeWorkflowId(workflowId);
    if (!normalizedId) return null;
    const row = await queryOne(`
        SELECT
            w.*,
            cv.version AS current_version,
            pv.version AS published_version
        FROM agent_workflows w
        LEFT JOIN agent_workflow_versions cv ON cv.id = w.current_version_id
        LEFT JOIN agent_workflow_versions pv ON pv.id = w.published_version_id
        WHERE w.id = ? AND w.deleted_at IS NULL
    `, [normalizedId]);
    return row || null;
}

function listRunnableWorkflowReleases({ workflowId, userId, tenantId, ownerId, includeOwnerPublications }) {
    return query(`
        SELECT id, workflow_version_id, rollout_percent, target_user_ids, target_units, status, published_by,
               previous_release_id, tool_dependency_stale, tool_dependency_stale_reason
        FROM agent_workflow_releases
        WHERE workflow_id = ? AND status = 'published'
          AND ((rollout_scope = 'personal' AND published_by = ?)
            OR (rollout_scope IN ('team', 'organization') AND tenant_id = ?)
            OR (?::boolean AND rollout_scope = 'personal' AND published_by = ?))
        ORDER BY published_at DESC, id DESC
    `, [workflowId, userId, tenantId, includeOwnerPublications, ownerId]);
}

function getWorkflowReleaseProjection(workflowId, versionId) {
    return queryOne(`
        SELECT status, rollout_scope, published_by, tool_dependency_stale, rollout_percent, target_user_ids, target_units
        FROM agent_workflow_releases WHERE workflow_id = ? AND workflow_version_id = ?
        ORDER BY published_at DESC, id DESC LIMIT 1
    `, [workflowId, versionId]);
}

async function getWorkflowVersionById(workflowId, versionId) {
    const normalizedWorkflowId = normalizeWorkflowId(workflowId);
    const normalizedVersionId = Number.parseInt(versionId, 10);
    if (!normalizedWorkflowId || !Number.isInteger(normalizedVersionId) || normalizedVersionId <= 0) return null;
    const row = await queryOne(`
        SELECT *
        FROM agent_workflow_versions
        WHERE id = ? AND workflow_id = ?
    `, [normalizedVersionId, normalizedWorkflowId]);
    return row || null;
}

async function getWorkflowVersionByNumber(workflowId, version) {
    const normalizedWorkflowId = normalizeWorkflowId(workflowId);
    const normalizedVersion = Number.parseInt(version, 10);
    if (!normalizedWorkflowId || !Number.isInteger(normalizedVersion) || normalizedVersion <= 0) return null;
    const row = await queryOne(`
        SELECT *
        FROM agent_workflow_versions
        WHERE workflow_id = ? AND version = ?
    `, [normalizedWorkflowId, normalizedVersion]);
    return row || null;
}

async function listWorkflowVersions(workflowId) {
    const normalizedId = normalizeWorkflowId(workflowId);
    if (!normalizedId) return [];
    return query(`
        SELECT id, workflow_id, version, dag_spec, note, created_by, created_at
        FROM agent_workflow_versions
        WHERE workflow_id = ?
        ORDER BY version DESC
    `, [normalizedId]);
}

async function getWorkflowDiffContext(workflowId, userId) {
    const normalizedId = normalizeWorkflowId(workflowId);
    if (!normalizedId || !userId) return null;
    const row = await queryOne(`
        SELECT w.*, cv.version AS current_version
        FROM agent_workflows w
        LEFT JOIN agent_workflow_versions cv ON cv.id = w.current_version_id
        WHERE w.id = ? AND w.user_id = ? AND w.deleted_at IS NULL
    `, [normalizedId, userId]);
    return row || null;
}

async function listWorkflowVersionsForDiff(workflowId, fromVersion, toVersion) {
    const normalizedId = normalizeWorkflowId(workflowId);
    if (!normalizedId) return [];
    return query(`
        SELECT version, dag_spec, note, created_at
        FROM agent_workflow_versions
        WHERE workflow_id = ? AND version IN (?, ?)
    `, [normalizedId, fromVersion, toVersion]);
}

async function getRecentlyDeletedOwnedWorkflow(workflowId, userId) {
    const normalizedId = normalizeWorkflowId(workflowId);
    if (!normalizedId || !userId) return null;
    const row = await queryOne(`
        SELECT *
        FROM agent_workflows
        WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL
          AND deleted_at > ${nowOffsetExpr('-30 days')}
    `, [normalizedId, userId]);
    return row || null;
}

module.exports = {
    getWorkflowById,
    getOwnedWorkflow,
    getWorkflowForUser,
    listWorkflowsForUser,
    listPublishedOwnedWorkflowSummaries,
    getWorkflowVersionContext,
    listRunnableWorkflowReleases,
    getWorkflowReleaseProjection,
    getWorkflowVersionById,
    getWorkflowVersionByNumber,
    listWorkflowVersions,
    getWorkflowDiffContext,
    listWorkflowVersionsForDiff,
    getRecentlyDeletedOwnedWorkflow
};
