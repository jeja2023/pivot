'use strict';

const { query, queryOne } = require('../db/client');

async function getActiveAttachmentById(id) {
    const safeId = Number(id);
    if (!Number.isSafeInteger(safeId) || safeId <= 0) return null;
    return await queryOne('SELECT * FROM attachments WHERE id = ? AND deleted_at IS NULL', [safeId]);
}

async function getActiveAttachmentByFilePath(filePath) {
    const safePath = String(filePath || '').trim();
    if (!safePath) return null;
    return await queryOne('SELECT * FROM attachments WHERE file_path = ? AND deleted_at IS NULL', [safePath]);
}

function getOwnedAttachmentByFilePath(filePath, userId, sessionId) {
    return queryOne(`
        SELECT id, file_type, file_name, expires_at, pdf_text_coverage
        FROM attachments
        WHERE user_id = ? AND session_id = ? AND file_path = ? AND deleted_at IS NULL
    `, [userId, sessionId, filePath]);
}

function listCurrentOwnedAttachments(filePaths, userId, sessionId) {
    if (!filePaths.length) return Promise.resolve([]);
    return query(`
        SELECT id, file_path, file_type FROM attachments
        WHERE user_id = ? AND session_id = ? AND file_path = ANY(?::text[]) AND deleted_at IS NULL
          AND (expires_at IS NULL OR expires_at > NOW())
    `, [userId, sessionId, filePaths]);
}

module.exports = {
    getActiveAttachmentById,
    getActiveAttachmentByFilePath,
    getOwnedAttachmentByFilePath,
    listCurrentOwnedAttachments
};

