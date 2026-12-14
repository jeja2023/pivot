'use strict';

const { query, queryOne, transaction } = require('../db/client');

function userRecordsQuery({ userId, sessionId, includeDeleted }) {
    const params = [userId];
    let where = "WHERE m.user_id = ? AND m.role = 'user'";
    if (sessionId) {
        where += ' AND m.session_id = ?';
        params.push(sessionId);
    }
    if (!includeDeleted) where += ' AND m.deleted_at IS NULL';

    // 取同一用户、同一会话的下一条回复，遇到下一次提问就停止，避免把后续轮次的回复填入空白记录。
    const sql = `
        SELECT m.id, m.session_id, s.title AS session_title, COALESCE(md.name, am.name, '') AS model_name,
               m.created_at, COALESCE(m.deleted_at, a.deleted_at) AS deleted_at,
               m.content AS user_content, COALESCE(a.content, '') AS assistant_content,
               COALESCE(m.token_count, 0) AS input_tokens, COALESCE(a.token_count, 0) AS output_tokens
        FROM messages m
        LEFT JOIN sessions s ON s.id = m.session_id AND s.user_id = m.user_id
        LEFT JOIN models md ON md.id = m.model_id
        LEFT JOIN LATERAL (
            SELECT r.role, r.content, r.model_id, r.token_count, r.deleted_at
            FROM messages r
            WHERE r.user_id = m.user_id AND r.session_id = m.session_id AND r.id > m.id
              AND r.role IN ('user', 'assistant')
              ${includeDeleted ? '' : "AND (r.role = 'user' OR r.deleted_at IS NULL)"}
            ORDER BY r.id LIMIT 1
        ) a ON a.role = 'assistant'
        LEFT JOIN models am ON am.id = a.model_id
        ${where}`;
    return { where, params, sql };
}

async function listUserRecords(filters, page, limit) {
    const { where, params, sql } = userRecordsQuery(filters);
    const total = await queryOne(`SELECT COUNT(*) AS count FROM messages m ${where}`, params);
    const data = await query(`${sql} ORDER BY m.created_at DESC, m.id DESC LIMIT ? OFFSET ?`,
        [...params, limit, (page - 1) * limit]);
    return { data, total: Number(total.count), page, limit };
}

async function readUserRecordBatches(filters, consume) {
    const { sql, params } = userRecordsQuery(filters);
    const order = filters.sessionId ? 'ASC' : 'DESC';
    return readRecordBatches(`${sql} ORDER BY m.created_at ${order}, m.id ${order}`, params, consume);
}

// 游标固定到同一快照。查询和批大小仅由服务端选择，筛选值始终使用参数绑定。
async function readRecordBatches(sql, params, consume, compact = false) {
    await transaction(async trx => {
        await trx.execute(`DECLARE export_records NO SCROLL CURSOR FOR ${sql}`, params);
        for (;;) {
            const records = await trx.query(`FETCH FORWARD ${compact ? 500 : 50} FROM export_records`);
            if (!records.length) return;
            await consume(records);
        }
    });
}

module.exports = { listUserRecords, readUserRecordBatches, readRecordBatches };
