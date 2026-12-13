'use strict';

const { query } = require('../db/client');
const { previewRunFilterSql } = require('./agent-runs');

const RUN_FIELDS = `r.id, r.title, r.goal, r.status, r.run_mode, r.schedule_id, r.updated_at, r.created_at,
    pivot_json_extract(r.metadata::text, '{chatBridge,application}') AS chat_application,
    COALESCE(cm.name, m.name) AS model_name`;
const RUN_MODELS = 'LEFT JOIN models m ON m.id = r.model_id LEFT JOIN models cm ON cm.id = r.chosen_model_id';
const RUN_SEARCH = `(? = '' OR strpos(lower(COALESCE(r.title,'')), lower(?)) > 0
    OR strpos(lower(r.goal), lower(?)) > 0 OR strpos(lower(COALESCE(cm.name,m.name,'')), lower(?)) > 0)`;
const RUN_TIME = "COALESCE(r.updated_at, r.created_at, '-infinity'::timestamptz)";
const exactOrderTime = name => `CASE WHEN isfinite(${name}) THEN (extract(epoch FROM ${name}) * 1000000)::bigint::text END`;

function candidateJobsSql(liveOnly) {
    const liveSource = `SELECT item_type, item_id, parent_id, title, updated_at FROM pivot_user_work_item_sources
        WHERE user_id = ? AND NOT is_deleted AND item_type = ANY(?::text[])`;
    if (liveOnly) return liveSource;
    return `WITH mode AS (
        SELECT EXISTS (SELECT 1 FROM user_work_item_reconciliation WHERE last_pass_at IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'user_work_items.read_mode' AND value = 'live') AS projected
    ) SELECT item_type, item_id, parent_id, title, updated_at FROM user_work_items
        WHERE user_id = ? AND deleted_at IS NULL AND item_type = ANY(?::text[])
            AND (SELECT projected FROM mode)
        UNION ALL ${liveSource}
            AND NOT (SELECT projected FROM mode)`;
}

async function listCandidates(userId, { types, search, after, limit, liveOnly, includeRuns }) {
    const jobParams = liveOnly ? [userId, types] : [userId, types, userId, types];
    const cursor = after ? [after.at, after.type, after.id] : ['infinity', '', ''];
    const runs = includeRuns ? `UNION ALL
        SELECT 'run', r.id, ${RUN_TIME}, ${RUN_SEARCH}
        FROM agent_runs r ${RUN_MODELS}
        WHERE r.user_id = ? AND r.deleted_at IS NULL AND ${previewRunFilterSql('r')}` : '';
    return query(`WITH jobs AS (${candidateJobsSql(liveOnly)}), candidates AS (
        SELECT item_type, item_id, updated_at, (? = '' OR strpos(lower(title), lower(?)) > 0) AS own_match FROM jobs
        ${runs}
    )
    SELECT item_type, item_id, updated_at::text AS cursor_at
    FROM candidates
    WHERE (updated_at, item_type, item_id) < (?::timestamptz, ?, ?)
      AND own_match
    ORDER BY updated_at DESC, item_type DESC, item_id DESC LIMIT ?`, [
        ...jobParams, search, search, ...(includeRuns ? [search, search, search, search, userId] : []), ...cursor, limit
    ]);
}

function getRuns(userId, ids) {
    if (!ids.length) return [];
    return query(`SELECT ${RUN_FIELDS}, ${exactOrderTime(RUN_TIME)} AS order_time FROM agent_runs r ${RUN_MODELS}
        WHERE r.user_id = ? AND r.id = ANY(?::text[]) AND r.deleted_at IS NULL AND ${previewRunFilterSql('r')}`, [userId, ids]);
}

function getLiveJobs(userId, candidates, runIds, types) {
    if (!types.length || (!candidates.length && !runIds.length)) return [];
    const documentIds = candidates.filter(row => row.item_type !== 'transcription').map(row => row.item_id);
    const speechIds = candidates.filter(row => row.item_type === 'transcription').map(row => row.item_id);
    return query(`SELECT source.*, ${exactOrderTime('source.updated_at')} AS order_time,
            (source.session_id IS NULL OR EXISTS (SELECT 1 FROM sessions s WHERE s.id = source.session_id
                AND s.user_id = source.user_id AND s.deleted_at IS NULL)) AS session_current,
            pivot_json_extract(j.config_json::text, '{sourceFileIds}') AS source_file_ids,
            (SELECT COALESCE(CASE WHEN source.item_type = 'pdf-tools' THEN
                bool_and(COALESCE(o.status = 'ready', FALSE) AND (o.expires_at IS NULL OR o.expires_at > NOW()))
                ELSE bool_or(o.status = 'ready' AND (o.expires_at IS NULL OR o.expires_at > NOW())) END, FALSE)
                FROM document_outputs o WHERE o.user_id = source.user_id AND o.job_id = source.document_id) AS output_ready
        FROM pivot_user_work_item_sources source
        LEFT JOIN document_jobs j ON j.id = source.document_id
        WHERE source.user_id = ? AND source.item_type = ANY(?::text[]) AND NOT source.is_deleted
            AND (source.document_id = ANY(?::bigint[]) OR source.transcription_id = ANY(?::uuid[]) OR source.parent_id = ANY(?::text[])
                OR source.parent_id IN (SELECT j.chat_run_id FROM document_jobs j WHERE j.user_id = ? AND j.id = ANY(?::bigint[])))
            AND EXISTS (SELECT 1 FROM users WHERE id = source.user_id AND COALESCE(status, 'active') <> 'disabled' AND deleted_at IS NULL)
        ORDER BY source.updated_at DESC, source.item_type DESC, source.item_id DESC`, [userId, types, documentIds, speechIds, runIds, userId, documentIds]);
}

function getLiveFileIds(userId, ids) {
    if (!ids.length) return [];
    return query('SELECT id FROM document_files WHERE user_id = ? AND id = ANY(?::bigint[]) AND deleted_at IS NULL', [userId, ids]);
}

module.exports = { getLiveFileIds, getLiveJobs, getRuns, listCandidates };
