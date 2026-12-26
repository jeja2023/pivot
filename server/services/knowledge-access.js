const { isSuperAdmin } = require('../permissions');

function normalizeKnowledgeUser(userOrId) {
    if (userOrId && typeof userOrId === 'object') {
        const id = Number(userOrId.id);
        return {
            id: Number.isSafeInteger(id) && id > 0 ? id : null,
            username: String(userOrId.username || '').trim(),
            unit: String(userOrId.unit || '').trim(),
            role: String(userOrId.role || 'user').trim() || 'user',
            isSuperAdmin: isSuperAdmin(userOrId)
        };
    }
    const id = Number(userOrId);
    return {
        id: Number.isSafeInteger(id) && id > 0 ? id : null,
        username: '',
        unit: '',
        role: 'user',
        isSuperAdmin: false
    };
}

function buildCollectionAccessFilter(user, alias = 'c') {
    const normalized = normalizeKnowledgeUser(user);
    if (normalized.isSuperAdmin) return { sql: '1 = 1', params: [] };
    return {
        sql: `${alias}.user_id = ?`,
        params: [normalized.id]
    };
}

function buildDocumentAccessFilter(user, docAlias = 'd', _collectionAlias = 'c') {
    const normalized = normalizeKnowledgeUser(user);
    if (normalized.isSuperAdmin) return { sql: '1 = 1', params: [] };
    return {
        sql: `${docAlias}.user_id = ?`,
        params: [normalized.id]
    };
}

function canReadKnowledgeResource(resource, user) {
    const normalized = normalizeKnowledgeUser(user);
    if (!resource || resource.deleted_at) return false;
    return normalized.isSuperAdmin || Number(resource.user_id) === normalized.id;
}

const VALID_KNOWLEDGE_STATUS_FILTERS = new Set(['ready', 'partial', 'lexical_ready', 'processing', 'error']);

function normalizeKnowledgeStatusFilter(value) {
    const normalized = String(value || '').trim().toLowerCase();
    return VALID_KNOWLEDGE_STATUS_FILTERS.has(normalized) ? normalized : '';
}

function buildKnowledgePartialCondition(docAlias = 'd') {
    return `(COALESCE(${docAlias}.extraction_coverage_json->>'complete', '') = 'false' OR COALESCE(${docAlias}.error_message, '') LIKE '正文未完整索引%')`;
}

function buildKnowledgeStatusCondition(status, docAlias = 'd') {
    const normalized = normalizeKnowledgeStatusFilter(status);
    if (!normalized) return '';
    const partialCondition = buildKnowledgePartialCondition(docAlias);
    if (normalized === 'partial') return `(${docAlias}.status IN ('ready', 'lexical_ready') AND ${partialCondition})`;
    if (normalized === 'ready') return `(${docAlias}.status = 'ready' AND NOT ${partialCondition})`;
    if (normalized === 'lexical_ready') return `(${docAlias}.status = 'lexical_ready' AND NOT ${partialCondition})`;
    if (normalized === 'processing') return `${docAlias}.status = 'processing'`;
    if (normalized === 'error') return `${docAlias}.status = 'error'`;
    return '';
}

function buildActiveKnowledgeDocCondition(docAlias = 'd') {
    return `${docAlias}.deleted_at IS NULL AND ${docAlias}.index_stage_of IS NULL AND ${docAlias}.status NOT IN ('source_staging', 'draft') AND COALESCE(${docAlias}.lifecycle_status, 'published') <> 'archived'`;
}

module.exports = {
    buildActiveKnowledgeDocCondition,
    buildCollectionAccessFilter,
    buildDocumentAccessFilter,
    buildKnowledgePartialCondition,
    buildKnowledgeStatusCondition,
    canReadKnowledgeResource,
    normalizeKnowledgeStatusFilter,
    normalizeKnowledgeUser
};
