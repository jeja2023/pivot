'use strict';

const { query, queryOne } = require('../db/client');
const { encodeAttachmentUrl } = require('../security');
const { attachmentAccessPath } = require('../repositories/attachments');

function ids(value, limit) {
    const list = Array.isArray(value) ? value : [value];
    return [...new Set(list.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))].slice(0, limit);
}

async function validDraftScope(scope, user) {
    const knowledge = require('../repositories/knowledge');
    const collectionIds = ids(scope?.collectionIds ?? scope?.collectionId, 50);
    const docIds = ids(scope?.docIds, 100);
    const [collections, documents] = await Promise.all([
        Promise.all(collectionIds.map(async id => [id, await knowledge.getCollectionForUser(id, user)])),
        docIds.length ? knowledge.listAvailableKnowledgeDocumentIds(docIds, user) : []
    ]);
    const tagNames = Array.isArray(scope?.tagNames)
        ? [...new Set(scope.tagNames.filter(tag => typeof tag === 'string').map(tag => tag.trim()).filter(tag => tag && tag.length <= 80))].slice(0, 20)
        : [];
    return { collectionIds: collections.filter(([, collection]) => collection).map(([id]) => id), docIds: documents.map(row => Number(row.id ?? row)), tagNames };
}

function availableAttachments(sessionId, userId, attachmentIds) {
    if (!attachmentIds.length) return Promise.resolve([]);
    return query(`SELECT id, user_id, session_id, file_path, file_name, file_type, file_size, access_token FROM attachments
        WHERE session_id = ? AND user_id = ? AND id = ANY(?::bigint[]) AND deleted_at IS NULL AND file_path <> ''
            AND (expires_at IS NULL OR expires_at > NOW()) ORDER BY array_position(?::bigint[], id)`,
    [sessionId, userId, attachmentIds, attachmentIds]);
}

async function readDraft(sessionId, user) {
    const row = await queryOne(`SELECT d.revision, d.payload FROM sessions s LEFT JOIN chat_session_drafts d ON d.session_id = s.id
        AND d.user_id = s.user_id WHERE s.id = ? AND s.user_id = ? AND s.deleted_at IS NULL`, [sessionId, user.id]);
    if (!row) return null;
    const value = row.payload || {};
    const [attachments, scope] = await Promise.all([
        availableAttachments(sessionId, user.id, ids(value.attachmentIds, 40)),
        validDraftScope(value.scope, user)
    ]);
    return {
        revision: row.revision || 0, text: value.text || '', scope,
        attachments: attachments.map(item => ({ attachmentId: item.id, name: item.file_name, type: item.file_type,
            size: Number(item.file_size), sessionId, url: encodeAttachmentUrl(attachmentAccessPath(item), item.access_token) }))
    };
}

async function writeDraft(sessionId, user, { revision, text, attachmentIds, scope }) {
    const [attachments, validScope] = await Promise.all([
        availableAttachments(sessionId, user.id, ids(attachmentIds, 40)),
        validDraftScope(scope, user)
    ]);
    const payload = JSON.stringify({ text, attachmentIds: attachments.map(item => item.id), scope: validScope });
    return queryOne(`INSERT INTO chat_session_drafts (session_id, user_id, revision, payload)
        SELECT s.id, s.user_id, 1, ?::jsonb FROM sessions s WHERE s.id = ? AND s.user_id = ? AND s.deleted_at IS NULL
            AND (? = 0 OR EXISTS (SELECT 1 FROM chat_session_drafts d WHERE d.session_id = s.id AND d.revision = ?))
        ON CONFLICT (session_id) DO UPDATE SET revision = chat_session_drafts.revision + 1, payload = EXCLUDED.payload, updated_at = NOW()
            WHERE chat_session_drafts.user_id = EXCLUDED.user_id AND chat_session_drafts.revision = ?
        RETURNING revision`, [payload, sessionId, user.id, revision, revision, revision]);
}

module.exports = { readDraft, writeDraft };
