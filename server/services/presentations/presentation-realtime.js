'use strict';

const { query } = require('../../db/client');
const { publishUserEvent } = require('../realtime-events');
const { activeOrganizationMember } = require('../../repositories/presentation-collaboration-directory');
const { isEnterpriseAccessEnabled } = require('../enterprise-access');

async function presentationAudience(presentationId) {
    const rows = await query(`
        SELECT DISTINCT u.id AS user_id FROM presentation_documents d
        LEFT JOIN presentation_collaborators pc ON pc.presentation_id=d.id AND pc.tenant_id=d.tenant_id
        JOIN users u ON (u.id=d.owner_user_id OR u.id=pc.user_id)
            AND u.deleted_at IS NULL AND COALESCE(u.status,'active')='active'
        WHERE d.id=? AND d.deleted_at IS NULL
          AND (NOT ?::boolean OR ${activeOrganizationMember('u.id', 'd.tenant_id')})
    `, [presentationId, isEnterpriseAccessEnabled()]);
    return [...new Set(rows.map(row => Number(row.user_id)).filter(Number.isSafeInteger))];
}

async function publishPresentationRealtime(presentationId, type, payload = {}) {
    const id = Number.parseInt(presentationId, 10); if (!Number.isSafeInteger(id) || id <= 0) return 0;
    let audience = []; try { audience = await presentationAudience(id); } catch (_) { return 0; }
    let delivered = 0;
    audience.forEach(userId => { delivered += publishUserEvent(userId, type, { presentationId: payload.presentationId || '', presentationInternalId: id, ...payload }); });
    return delivered;
}

module.exports = { publishPresentationRealtime };
