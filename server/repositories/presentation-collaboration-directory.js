'use strict';

const { query } = require('../db/client');
const { assertTenantContext } = require('../services/agent-tenant-context');
const { isAdmin } = require('../permissions');

function directoryError(message, code, status) {
    return Object.assign(new Error(message), { code, status, expose: true });
}

function activeOrganizationMember(userId, tenantId) {
    return `EXISTS (SELECT 1 FROM team_members tm JOIN teams t ON t.id=tm.team_id AND t.status='active'
        JOIN organizations org ON org.id=t.organization_id AND org.status='active'
        WHERE tm.user_id=${userId} AND tm.status='active' AND org.id=${tenantId})`;
}

async function candidates(user, document, { search, unit, offset, target, units } = {}) {
    if (Number(document.owner_user_id) !== Number(user.id) && !isAdmin(user)) {
        throw directoryError('只有文稿所有者或管理员可以管理协作者。', 'PRESENTATION_COLLABORATOR_ADMIN_REQUIRED', 403);
    }
    const tenant = await assertTenantContext(user);
    if (Number(document.tenant_id) !== Number(tenant.tenantId)) {
        throw directoryError('演示文稿不存在或无权访问。', 'PRESENTATION_NOT_FOUND', 404);
    }
    const unitName = "COALESCE(NULLIF(TRIM(u.unit),''),'通用单位')";
    const where = ["u.deleted_at IS NULL", "COALESCE(u.status,'active')='active'", 'u.id<>?'];
    const params = [document.owner_user_id];
    if (tenant.enterpriseAccess) { where.push(activeOrganizationMember('u.id', '?')); params.push(tenant.tenantId); }
    const scope = 'FROM users u WHERE ' + where.join(' AND ');
    if (target !== undefined) {
        const key = String(target).trim().slice(0, 120);
        const id = /^\d+$/u.test(key) && Number.isSafeInteger(Number(key)) ? Number(key) : null;
        if (!key) return [];
        return query(`SELECT u.id,u.username,u.nickname,${unitName} AS unit ${scope} AND (u.username=? OR u.id=?) LIMIT 1`, [...params, key, id]);
    }
    if (units) {
        if (units.length > 100) throw directoryError('请分批选择单位，每次最多 100 个。', 'PRESENTATION_COLLABORATOR_BATCH_LIMIT', 400);
        const rows = await query(`SELECT u.id ${scope} AND ${unitName}=ANY(?::text[]) ORDER BY u.id LIMIT 1001`, [...params, units]);
        if (rows.length > 1000) throw directoryError('所选成员超过 1000 人，请缩小单位范围。', 'PRESENTATION_COLLABORATOR_BATCH_LIMIT', 400);
        return rows;
    }
    const phrase = String(search || '').trim().slice(0, 120).replace(/[\\%_]/gu, '\\$&');
    const groups = await query(`SELECT ${unitName} AS name,count(*)::int AS count ${scope} GROUP BY ${unitName} ORDER BY name LIMIT 500`, params);
    const selected = String(unit || '').trim().slice(0, 120);
    const start = Number(offset);
    const rows = await query(`SELECT u.id,u.username,u.nickname,${unitName} AS unit,count(*) OVER()::int AS total ${scope}
        AND (?::text='' OR ${unitName}=?)
        AND (?::text='' OR u.username ILIKE ? OR COALESCE(u.nickname,'') ILIKE ?)
        ORDER BY ${unitName},COALESCE(NULLIF(u.nickname,''),u.username),u.id LIMIT 200 OFFSET ?`,
    [...params, selected, selected, phrase, '%' + phrase + '%', '%' + phrase + '%', Number.isSafeInteger(start) && start > 0 ? start : 0]);
    return { units: groups, total: rows[0]?.total || 0, users: rows.map(row => ({
        id: Number(row.id), username: row.username, nickname: row.nickname || row.username, unit: row.unit
    })) };
}

module.exports = { candidates, activeOrganizationMember };
