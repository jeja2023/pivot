'use strict';

const { queryOne } = require('../db/client');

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
        SELECT id, file_type, expires_at
        FROM attachments
        WHERE user_id = ? AND session_id = ? AND file_path = ? AND deleted_at IS NULL
    `, [userId, sessionId, filePath]);
}

module.exports = {
    getActiveAttachmentById,
    getActiveAttachmentByFilePath,
    getOwnedAttachmentByFilePath
};

