'use strict';

/**
 * 历史 PPT-Master 文稿库列表读取（纯 Node + 数据库查询，零 master/ 运行时依赖）。
 */
const repository = require('../../../repositories/presentation-master-tasks');
const { assertTenantContext } = require('../../agent-tenant-context');
const { getRenditionForUser } = require('../../agent-artifact-renditions');
const { getBuiltInTemplate } = require('../presentation-templates');

const LEGACY_TEMPLATE_LABELS = Object.freeze({
    'master-style-consulting-decision': '咨询式简报（历史）',
    'master-style-government-formal': '政企正式（历史）',
    'master-style-training-explain': '培训讲解（历史）'
});

function legacyTemplateName(template) {
    const id = String(template?.id || '');
    if (LEGACY_TEMPLATE_LABELS[id]) return LEGACY_TEMPLATE_LABELS[id];
    const builtIn = id ? getBuiltInTemplate(id) : null;
    return builtIn?.name || '历史 PPT 文稿';
}

async function listDrafts(user, options = {}, {
    list = repository.draftCandidates,
    rendition = getRenditionForUser
} = {}) {
    if (options.status && !['draft', 'archived'].includes(options.status)) return [];
    const { tenantId } = await assertTenantContext(user);
    const match = value => value ? '%' + String(value).replace(/[\\%_]/g, '\\$&') + '%' : '';
    const filters = { ...options, search: match(options.search), createdBy: match(options.createdBy), tag: match(options.tag) };
    const drafts = new Map();
    const append = async row => {
        if (drafts.has(row.id)) return;
        try {
            if (!(await rendition(row.rendition_id, user))) return;
        } catch (error) {
            if ([403, 404].includes(error.status)) return;
            throw error;
        }
        const template = row.request?.template;
        drafts.set(row.id, {
            id: row.id,
            masterDraft: true,
            legacyReadOnly: true,
            title: row.artifact_title,
            status: row.library?.archived ? 'archived' : 'draft',
            updatedAt: row.updated_at,
            ...(row.native_version ? { nativeVersion: Number(row.native_version) } : {}),
            favorite: row.library?.favorite === true,
            tags: row.library?.tags || [],
            ownerName: row.nickname || row.username,
            template: { id: template?.id, name: legacyTemplateName(template) }
        });
    };
    const limit = options.all ? 100 : Math.max(1, Number(filters.limit) || 50);
    for (let offset = 0; ; offset += limit) {
        const rows = await list(user, tenantId, { ...filters, limit, offset });
        for (const row of rows) await append(row);
        if (!options.all || rows.length < limit) break;
    }
    return [...drafts.values()];
}

module.exports = { listDrafts, legacyTemplateName };
