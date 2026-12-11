'use strict';

function decodeKnowledgeCursor(value) {
    if (!value) return null;
    try {
        if (typeof value !== 'string' || value.length > 256 || !/^[\w-]+$/u.test(value)) throw new Error();
        const cursor = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
        if (!Array.isArray(cursor) || cursor.length !== 2 || typeof cursor[0] !== 'string'
            || !Number.isFinite(Date.parse(cursor[0])) || !/^\d{1,18}$/u.test(String(cursor[1]))) throw new Error();
        return cursor;
    } catch (_) {
        throw Object.assign(new Error('分页位置已失效，请重新打开列表。'), { status: 400 });
    }
}

function encodeKnowledgeCursor(row) {
    return Buffer.from(JSON.stringify([row.cursor_updated_at, String(row.id)])).toString('base64url');
}

module.exports = { decodeKnowledgeCursor, encodeKnowledgeCursor };
