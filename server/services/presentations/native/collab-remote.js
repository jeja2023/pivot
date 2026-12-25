'use strict';

/** 原生 PPTX 原稿协作者管理、评论批注、在线状态与远程投屏服务。 */
const crypto = require('node:crypto');
const { query, queryOne, execute, transaction } = require('../../../db/client');
const { assertTenantContext } = require('../../agent-tenant-context');
const { candidates, activeOrganizationMember } = require('../../../repositories/presentation-collaboration-directory');
const { isEnterpriseAccessEnabled } = require('../../enterprise-access');
const cas = require('../../agent-artifact-cas');
const { isAdmin } = require('../../../permissions');
const documents = require('./documents');
const { pptError: error } = require('../presentation-errors');

function remoteTokenHash(token) {
    return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function assertOwnerOrAdmin(user, doc, message) {
    if (Number(doc.owner_user_id) !== Number(user.id) && !isAdmin(user)) {
        throw error(message, 'PRESENTATION_COLLABORATOR_ADMIN_REQUIRED', 403);
    }
}

async function listComments(user, documentId, options = {}) {
    const doc = await documents.get(user, documentId);
    const slideId = options.slideId !== undefined ? String(options.slideId).trim() : null;
    const status = ['open', 'resolved'].includes(String(options.status)) ? String(options.status) : null;
    const conditions = ['c.document_id = ?', 'c.deleted_at IS NULL'];
    const params = [doc.id];
    if (slideId) { conditions.push('c.slide_id = ?'); params.push(slideId); }
    if (status) { conditions.push('c.status = ?'); params.push(status); }
    const rows = await query(`
        SELECT c.*, COALESCE(NULLIF(u.nickname, ''), u.username) AS user_name, u.username,
               COALESCE(NULLIF(ru.nickname, ''), ru.username) AS resolved_by_name
        FROM presentation_native_comments c
        LEFT JOIN users u ON u.id = c.user_id
        LEFT JOIN users ru ON ru.id = c.resolved_by
        WHERE ${conditions.join(' AND ')}
        ORDER BY c.created_at ASC, c.id ASC
    `, params);
    const roots = [];
    const replyMap = new Map();
    for (const r of rows) {
        const item = {
            id: Number(r.id),
            presentationId: doc.id,
            slideId: r.slide_id,
            userId: Number(r.user_id),
            userName: r.user_name || '用户',
            username: r.username || '',
            content: r.content,
            status: r.status,
            parentId: r.parent_id ? Number(r.parent_id) : null,
            resolvedBy: r.resolved_by ? Number(r.resolved_by) : null,
            resolvedByName: r.resolved_by_name || null,
            resolvedAt: r.resolved_at,
            createdAt: r.created_at,
            updatedAt: r.updated_at,
            replies: []
        };
        if (item.parentId) {
            const list = replyMap.get(item.parentId) || [];
            list.push(item);
            replyMap.set(item.parentId, list);
        } else {
            roots.push(item);
        }
    }
    for (const root of roots) root.replies = replyMap.get(root.id) || [];
    return { comments: roots, total: rows.length };
}

async function createComment(user, documentId, body = {}) {
    const doc = await documents.get(user, documentId);
    documents.assertCommenter(user, doc);
    const content = String(body.content || '').trim();
    if (!content) throw error('评论内容不能为空。', 'PRESENTATION_COMMENT_EMPTY', 400);
    if (content.length > 2000) throw error('评论内容不能超过 2000 个字符。', 'PRESENTATION_COMMENT_TOO_LONG', 400);
    const slideId = String(body.slideId || '').trim().slice(0, 64);
    const parentId = body.parentId ? Number.parseInt(body.parentId, 10) : null;
    if (parentId) {
        const parent = await queryOne('SELECT id FROM presentation_native_comments WHERE id = ? AND document_id = ? AND deleted_at IS NULL', [parentId, doc.id]);
        if (!parent) throw error('回复的评论不存在。', 'PRESENTATION_COMMENT_PARENT_NOT_FOUND', 404);
    }
    const row = await queryOne(`
        INSERT INTO presentation_native_comments (tenant_id, document_id, slide_id, user_id, parent_id, content, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'open', NOW(), NOW()) RETURNING *
    `, [doc.tenant_id, doc.id, slideId, user.id, parentId, content]);
    return {
        id: Number(row.id),
        presentationId: doc.id,
        slideId: row.slide_id,
        userId: Number(row.user_id),
        userName: user.nickname || user.username || '我',
        username: user.username || '',
        content: row.content,
        status: row.status,
        parentId: row.parent_id ? Number(row.parent_id) : null,
        resolvedBy: null,
        resolvedByName: null,
        resolvedAt: null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        replies: []
    };
}

async function resolveComment(user, documentId, commentId) {
    const doc = await documents.get(user, documentId);
    // 管理员仍可处理评论，原稿内容的版本写入仅允许所有者或编辑者。
    if (!isAdmin(user)) documents.assertEditor(user, doc);
    const id = Number(commentId);
    if (!Number.isSafeInteger(id) || id < 1) throw error('评论标识无效。');
    const comment = await queryOne('SELECT * FROM presentation_native_comments WHERE id = ? AND document_id = ? AND deleted_at IS NULL', [id, doc.id]);
    if (!comment) throw error('评论不存在。', 'PRESENTATION_COMMENT_NOT_FOUND', 404);
    const nextStatus = comment.status === 'open' ? 'resolved' : 'open';
    const resolvedBy = nextStatus === 'resolved' ? user.id : null;
    const row = await queryOne(`
        UPDATE presentation_native_comments
        SET status = ?, resolved_by = ?, resolved_at = ${nextStatus === 'resolved' ? 'NOW()' : 'NULL'}, updated_at = NOW()
        WHERE id = ? RETURNING *
    `, [nextStatus, resolvedBy, id]);
    return { id: Number(row.id), status: row.status, resolvedBy: row.resolved_by ? Number(row.resolved_by) : null, resolvedAt: row.resolved_at };
}

async function deleteComment(user, documentId, commentId) {
    const doc = await documents.get(user, documentId);
    const id = Number(commentId);
    if (!Number.isSafeInteger(id) || id < 1) throw error('评论标识无效。');
    const comment = await queryOne('SELECT * FROM presentation_native_comments WHERE id = ? AND document_id = ? AND deleted_at IS NULL', [id, doc.id]);
    if (!comment) throw error('评论不存在。', 'PRESENTATION_COMMENT_NOT_FOUND', 404);
    if (Number(comment.user_id) !== Number(user.id) && Number(doc.owner_user_id) !== Number(user.id) && !isAdmin(user)) {
        throw error('无权删除该评论。', 'PRESENTATION_COMMENT_FORBIDDEN', 403);
    }
    await execute('UPDATE presentation_native_comments SET deleted_at = NOW() WHERE id = ? OR parent_id = ?', [id, id]);
    return { success: true, id };
}

async function listCollaborators(user, documentId) {
    const doc = await documents.get(user, documentId);
    const owner = await queryOne("SELECT id, username, nickname, COALESCE(NULLIF(unit, ''), '未分配单位') AS unit FROM users WHERE id = ?", [doc.owner_user_id]);
    const rows = await query(`
        SELECT pc.*, COALESCE(NULLIF(u.nickname, ''), u.username) AS user_name, u.username,
               COALESCE(NULLIF(u.unit, ''), '未分配单位') AS unit
        FROM presentation_native_collaborators pc
        JOIN users u ON u.id = pc.user_id
        WHERE pc.document_id = ?
        ORDER BY pc.created_at ASC
    `, [doc.id]);
    return {
        owner: {
            userId: Number(owner?.id || doc.owner_user_id),
            userName: owner?.nickname || owner?.username || '所有人',
            username: owner?.username || '',
            unit: owner?.unit || '未分配单位'
        },
        collaborators: rows.map(r => ({
            id: Number(r.id),
            userId: Number(r.user_id),
            userName: r.user_name || '协作者',
            username: r.username || '',
            unit: r.unit || '未分配单位',
            role: r.role,
            createdAt: r.created_at
        }))
    };
}

async function listCollaboratorCandidates(user, documentId, options) {
    return candidates(user, await documents.get(user, documentId), options);
}

async function addCollaborator(user, documentId, body = {}) {
    const doc = await documents.get(user, documentId);
    assertOwnerOrAdmin(user, doc, '只有原稿所有者或管理员可以添加协作者。');
    const role = ['editor', 'viewer', 'commenter'].includes(String(body.role)) ? String(body.role) : 'editor';
    const targetUnits = Array.isArray(body.units)
        ? body.units.map(u => String(u || '').trim()).filter(Boolean)
        : (body.unit ? [String(body.unit).trim()].filter(Boolean) : []);
    if (targetUnits.length > 0) {
        const members = await candidates(user, doc, { units: targetUnits });
        let addedCount = 0;
        for (const member of members) {
            if (Number(member.id) === Number(doc.owner_user_id)) continue;
            await execute(`
                INSERT INTO presentation_native_collaborators (tenant_id, document_id, user_id, role, invited_by, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, NOW(), NOW())
                ON CONFLICT (document_id, user_id) DO UPDATE SET role = EXCLUDED.role, updated_at = NOW()
            `, [doc.tenant_id, doc.id, member.id, role, user.id]);
            addedCount += 1;
        }
        return { batch: true, units: targetUnits, addedCount, role, username: targetUnits.join('、') };
    }
    const [target] = await candidates(user, doc, { target: body.username || body.userId || '' });
    if (!target) throw error('未找到指定用户，请确认用户名是否正确。', 'PRESENTATION_COLLABORATOR_USER_NOT_FOUND', 404);
    if (Number(target.id) === Number(doc.owner_user_id)) throw error('原稿所有者已拥有最高权限，无需重复添加。', 'PRESENTATION_COLLABORATOR_OWNER', 400);
    await execute(`
        INSERT INTO presentation_native_collaborators (tenant_id, document_id, user_id, role, invited_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, NOW(), NOW())
        ON CONFLICT (document_id, user_id) DO UPDATE SET role = EXCLUDED.role, updated_at = NOW()
    `, [doc.tenant_id, doc.id, target.id, role, user.id]);
    return {
        userId: Number(target.id),
        username: target.username,
        userName: target.nickname || target.username,
        unit: target.unit || '未分配单位',
        role
    };
}

async function removeCollaborator(user, documentId, targetUserId) {
    const doc = await documents.get(user, documentId);
    const id = Number(targetUserId);
    if (!Number.isSafeInteger(id) || id < 1) throw error('协作者标识无效。');
    if (Number(doc.owner_user_id) !== Number(user.id) && !isAdmin(user) && Number(user.id) !== id) {
        throw error('无权移除该协作者。', 'PRESENTATION_COLLABORATOR_FORBIDDEN', 403);
    }
    await transaction(async trx => {
        await trx.execute('DELETE FROM presentation_native_collaborators WHERE document_id=? AND user_id=?', [doc.id, id]);
        await trx.execute('DELETE FROM presentation_native_presence WHERE document_id=? AND user_id=?', [doc.id, id]);
        await trx.execute("UPDATE presentation_native_remote_sessions SET status='closed',closed_at=NOW(),updated_at=NOW() WHERE document_id=? AND owner_user_id=? AND status='active'", [doc.id, id]);
    });
    return { success: true, userId: id };
}

async function listPresence(user, documentId) {
    const doc = await documents.get(user, documentId);
    const rows = await query(`
        SELECT p.user_id, u.username, COALESCE(NULLIF(u.nickname, ''), u.username, '用户') AS display_name,
               p.slide_id, to_char(p.last_seen_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS') AS last_seen_at
        FROM presentation_native_presence p
        JOIN presentation_native_documents d ON d.id = p.document_id AND d.deleted_at IS NULL
        JOIN users u ON u.id = p.user_id AND u.deleted_at IS NULL AND COALESCE(u.status, 'active') = 'active'
        WHERE p.document_id = ? AND p.last_seen_at > NOW() - INTERVAL '45 seconds'
          AND (d.owner_user_id = p.user_id OR EXISTS (SELECT 1 FROM presentation_native_collaborators c WHERE c.document_id = d.id AND c.user_id = p.user_id))
        ORDER BY p.user_id
    `, [doc.id]);
    const list = rows.map(row => ({
        userId: Number(row.user_id),
        username: String(row.username || '').slice(0, 60),
        displayName: String(row.display_name || '用户').slice(0, 60),
        slideId: row.slide_id,
        lastSeenAt: row.last_seen_at
    }));
    return { activeCollaborators: list, presences: list };
}

async function recordPresence(user, documentId, body = {}) {
    const doc = await documents.get(user, documentId);
    const slideId = String(body.slideId || body.activeSlideId || '').trim().slice(0, 64);
    await execute(`
        INSERT INTO presentation_native_presence (document_id, user_id, slide_id, last_seen_at)
        VALUES (?, ?, ?, NOW())
        ON CONFLICT (document_id, user_id) DO UPDATE SET slide_id = EXCLUDED.slide_id, last_seen_at = NOW()
    `, [doc.id, user.id, slideId]);
    return listPresence(user, doc.id);
}

async function leavePresence(user, documentId) {
    const doc = await documents.get(user, documentId);
    await execute('DELETE FROM presentation_native_presence WHERE document_id = ? AND user_id = ?', [doc.id, user.id]);
    return listPresence(user, doc.id);
}

async function createRemoteSession(user, documentId, options = {}) {
    const doc = await documents.get(user, documentId, options.version ? Number(options.version) : null);
    assertOwnerOrAdmin(user, doc, '只有原稿所有者或管理员可以创建远程演示。');
    const tenant = await assertTenantContext(user);
    const token = crypto.randomBytes(32).toString('base64url');
    const id = 'nremote_' + crypto.randomUUID().replace(/-/g, '');
    const ttlMinutes = Math.max(5, Math.min(Number.parseInt(options.ttlMinutes || options.ttl_minutes, 10) || 60, 24 * 60));
    const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000).toISOString();
    const initialSlide = Math.max(0, Math.min(Number.parseInt(options.slideIndex, 10) || 0, Math.max(0, (doc.manifest_json.slides?.length || 1) - 1)));
    const row = await queryOne(`
        INSERT INTO presentation_native_remote_sessions (id, tenant_id, document_id, version, owner_user_id, token_hash, current_slide_index, status, expires_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, NOW(), NOW()) RETURNING *
    `, [id, tenant.tenantId, doc.id, Number(doc.version), user.id, remoteTokenHash(token), initialSlide, expiresAt]);
    return { id: row.id, token, expiresAt: row.expires_at, currentSlideIndex: Number(row.current_slide_index || 0), documentId: doc.id, version: Number(doc.version) };
}

const eligibleHost = `(d.owner_user_id=rs.owner_user_id OR (host.role='admin' AND EXISTS (
    SELECT 1 FROM presentation_native_collaborators pc WHERE pc.document_id=d.id AND pc.user_id=host.id
))) AND (NOT ?::boolean OR ${activeOrganizationMember('host.id', 'rs.tenant_id')})`;
const activeHost = "JOIN users host ON host.id=rs.owner_user_id AND host.deleted_at IS NULL AND COALESCE(host.status,'active')='active'";

async function setRemoteSlide(user, sessionId, slideIndex) {
    const tenant = await assertTenantContext(user);
    const index = Math.max(0, Math.min(Number.parseInt(slideIndex, 10) || 0, 199));
    const row = await queryOne(`
        UPDATE presentation_native_remote_sessions rs
        SET current_slide_index = ?, updated_at = NOW()
        FROM presentation_native_documents d, users host
        WHERE rs.id=? AND rs.tenant_id=? AND rs.status='active' AND rs.expires_at>NOW()
          AND d.id=rs.document_id AND d.tenant_id=rs.tenant_id AND d.deleted_at IS NULL
          AND host.id=rs.owner_user_id AND host.deleted_at IS NULL AND COALESCE(host.status,'active')='active'
          AND (rs.owner_user_id=? OR d.owner_user_id=? OR ?::boolean) AND ${eligibleHost}
        RETURNING rs.*
    `, [index, sessionId, tenant.tenantId, user.id, user.id, isAdmin(user), tenant.enterpriseAccess]);
    if (!row) throw error('远程演示会话不存在、已过期或无权控制。', 'PRESENTATION_REMOTE_SESSION_NOT_FOUND', 404);
    return { id: row.id, currentSlideIndex: Number(row.current_slide_index || 0) };
}

async function closeRemoteSession(user, sessionId) {
    const tenant = await assertTenantContext(user);
    const row = await queryOne(`
        UPDATE presentation_native_remote_sessions rs
        SET status='closed', closed_at=NOW(), updated_at=NOW()
        FROM presentation_native_documents d WHERE d.id=rs.document_id AND d.tenant_id=rs.tenant_id
          AND rs.id=? AND rs.tenant_id=? AND rs.status='active' AND (d.owner_user_id=? OR ?::boolean)
        RETURNING rs.*
    `, [sessionId, tenant.tenantId, user.id, isAdmin(user)]);
    if (!row) throw error('远程演示会话不存在或无权关闭。', 'PRESENTATION_REMOTE_SESSION_NOT_FOUND', 404);
    return { id: row.id, status: 'closed' };
}

async function getRemoteState(token) {
    const hash = remoteTokenHash(token);
    const row = await queryOne(`
        SELECT rs.*, d.title, v.manifest_json
        FROM presentation_native_remote_sessions rs
        JOIN presentation_native_documents d ON d.id=rs.document_id AND d.tenant_id=rs.tenant_id AND d.deleted_at IS NULL
        ${activeHost}
        JOIN presentation_native_versions v ON v.document_id = d.id AND v.version = rs.version
        WHERE rs.token_hash = ? AND rs.status = 'active' AND rs.expires_at > NOW() AND ${eligibleHost}
        LIMIT 1
    `, [hash, isEnterpriseAccessEnabled()]);
    if (!row) return null;
    const manifest = typeof row.manifest_json === 'string' ? JSON.parse(row.manifest_json || '{}') : (row.manifest_json || {});
    const slides = Array.isArray(manifest.slides) ? manifest.slides : [];
    const safeToken = encodeURIComponent(String(token || ''));
    return {
        mode: 'native',
        documentId: row.document_id,
        title: row.title,
        version: Number(row.version || 1),
        revision: `${row.document_id}:v${row.version}`,
        width: Number(manifest.width || 1280),
        height: Number(manifest.height || 720),
        currentSlideIndex: Math.max(0, Math.min(Number(row.current_slide_index || 0), Math.max(0, slides.length - 1))),
        expiresAt: row.expires_at,
        slides: slides.map(slide => ({ index: slide.index, previewUrl: `/api/apps/presentations/native/remote/${safeToken}/slides/${slide.index}` }))
    };
}

async function getRemoteSlideImage(token, slideIndex) {
    const hash = remoteTokenHash(token);
    const row = await queryOne(`
        SELECT rs.tenant_id, v.manifest_json
        FROM presentation_native_remote_sessions rs
        JOIN presentation_native_documents d ON d.id=rs.document_id AND d.tenant_id=rs.tenant_id AND d.deleted_at IS NULL
        ${activeHost}
        JOIN presentation_native_versions v ON v.document_id = d.id AND v.version = rs.version
        WHERE rs.token_hash = ? AND rs.status = 'active' AND rs.expires_at > NOW() AND ${eligibleHost}
        LIMIT 1
    `, [hash, isEnterpriseAccessEnabled()]);
    if (!row) return null;
    const manifest = typeof row.manifest_json === 'string' ? JSON.parse(row.manifest_json || '{}') : (row.manifest_json || {});
    const index = Number.parseInt(slideIndex, 10);
    const slide = Number.isInteger(index) && index >= 0 ? manifest.slides?.[index] : null;
    if (!slide?.previewRef) return null;
    const loaded = await cas.readBuffer({ ref: slide.previewRef, tenantId: row.tenant_id, tenantScoped: true });
    return loaded.buffer;
}

module.exports = {
    listComments, createComment, resolveComment, deleteComment,
    listCollaborators, listCollaboratorCandidates, addCollaborator, removeCollaborator,
    listPresence, recordPresence, leavePresence,
    createRemoteSession, setRemoteSlide, closeRemoteSession, getRemoteState, getRemoteSlideImage
};
