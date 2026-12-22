'use strict';

const { query, queryOne } = require('../db/client');
const { encodeAttachmentUrl, resolveUploadUrlPath } = require('../security');

// 分支归属使用自己的访问路径。file_path 仍标识共用的原始文件。
const accessPathSql = "('uploads/' || user_id::text || '/' || session_id || '/' || regexp_replace(file_path, '^.*/', ''))";

function attachmentAccessPath(row) {
    return `uploads/${row.user_id}/${row.session_id}/${String(row.file_path).split('/').at(-1)}`;
}

function attachmentFileTarget(row) {
    return row?.file_path ? resolveUploadUrlPath(encodeAttachmentUrl(row.file_path)) : null;
}

function lookupAttachmentPath(userId, sessionId, filePath, { token = null, includeDeleted = false } = {}) {
    return queryOne(`SELECT * FROM attachments WHERE user_id = ? AND session_id = ? AND file_path <> ''
        AND ${accessPathSql} = ? AND (?::boolean OR deleted_at IS NULL)
        AND (?::text IS NULL OR (access_token = ? AND (expires_at IS NULL OR expires_at > NOW())
            AND EXISTS (SELECT 1 FROM users u WHERE u.id = attachments.user_id
                AND u.deleted_at IS NULL AND u.status IS DISTINCT FROM 'disabled')))
        ORDER BY (deleted_at IS NULL) DESC, id DESC LIMIT 1`, [userId, sessionId, filePath, includeDeleted, token, token]);
}

async function getActiveAttachmentById(id) {
    const safeId = Number(id);
    if (!Number.isSafeInteger(safeId) || safeId <= 0) return null;
    return await queryOne('SELECT * FROM attachments WHERE id = ? AND deleted_at IS NULL', [safeId]);
}

async function getOwnedActiveAttachmentById(id, userId, sessionId) {
    const safeId = Number(id);
    if (!Number.isSafeInteger(safeId) || safeId <= 0) return null;
    return queryOne(`SELECT * FROM attachments
        WHERE id = ? AND user_id = ? AND session_id = ? AND deleted_at IS NULL
          AND (expires_at IS NULL OR expires_at > NOW())`, [safeId, userId, sessionId]);
}

async function getActiveAttachmentByFilePath(filePath) {
    const safePath = String(filePath || '').trim();
    const match = /^uploads\/(\d+)\/([^/]+)\/[^/]+$/.exec(safePath);
    if (!match) return null;
    return lookupAttachmentPath(Number(match[1]), match[2], safePath);
}

function getOwnedAttachmentByFilePath(filePath, userId, sessionId) {
    return queryOne(`
        SELECT id, user_id, session_id, file_path, file_type, file_name, file_size, expires_at, pdf_text_coverage
        FROM attachments
        WHERE user_id = ? AND session_id = ? AND (file_path = ? OR ${accessPathSql} = ?) AND deleted_at IS NULL
    `, [userId, sessionId, filePath, filePath]);
}

function listCurrentOwnedAttachments(filePaths, userId, sessionId) {
    if (!filePaths.length) return Promise.resolve([]);
    return query(`
        SELECT id, file_path, file_type, ${accessPathSql} AS access_path FROM attachments
        WHERE user_id = ? AND session_id = ? AND (file_path = ANY(?::text[]) OR ${accessPathSql} = ANY(?::text[])) AND deleted_at IS NULL
          AND (expires_at IS NULL OR expires_at > NOW())
    `, [userId, sessionId, filePaths, filePaths]);
}

module.exports = {
    attachmentAccessPath,
    attachmentFileTarget,
    lookupAttachmentPath,
    getActiveAttachmentById,
    getOwnedActiveAttachmentById,
    getActiveAttachmentByFilePath,
    getOwnedAttachmentByFilePath,
    listCurrentOwnedAttachments
};

