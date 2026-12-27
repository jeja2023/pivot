const { buildGraphQualitySignals } = require('./knowledge-graph-quality');
const { query, queryOne, execute, transaction, isPgStatementTimeout } = require('../db/client');
const { runWithOptionalPgAdvisoryLock } = require('../db/advisory-lock');
const graphQueries = require('../repositories/knowledge-graph-queries');
const { expandGraphRelations, findGraphClaims } = require('../repositories/knowledge-graph-traversal');
const { createKnowledgeReadBudget } = require('../repositories/knowledge-read-budget');
const { getRequestId } = require('./request-context');
const { logger } = require('../logger');
const { getBeijingTimestamp } = require('../time');
const { buildRagSearchTerms } = require('./rag-tokenizer');
const knowledgeRepository = require('../repositories/knowledge');
const { limitKnowledgeLockWait } = require('../repositories/knowledge-ingestion-lease');
const { isSuperAdmin } = require('../permissions');
const { normalizeKnowledgeUser } = require('./knowledge-access');
const { normalizeGraphRelationType } = require('./knowledge-graph-ontology');
const {
    captureActiveManualGraphSources,
    invalidateGraphClaimEvidenceForDocument,
    rejectGraphClaimEvidenceByRelation,
    restoreActiveManualGraphSources,
    setGraphClaimManualReview,
    upsertGraphClaimEvidence
} = require('./knowledge-graph-facts');
const {
    listKnowledgeGraphMergeAudits,
    mergeKnowledgeGraphEntities,
    revertKnowledgeGraphEntityMerge
} = require('./knowledge-graph-merge');
const {
    scoreKnowledgeEntityResolutionCandidates,
    syncKnowledgeEntityAliases,
    updateEntity
} = require('./knowledge-entity-resolution');
const { indexKnowledgeGraphBatch } = require('./knowledge-graph-indexer');

const GRAPH_CONTEXT_ENTITY_LIMIT = 6;
const GRAPH_CONTEXT_RELATION_LIMIT = 12;
const LOW_CONFIDENCE_THRESHOLD = 0.6;
const GRAPH_EXTRACTION_MODE = 'rule_heuristic';
const GRAPH_EXTRACTOR_VERSION = 'rule-heuristic-v1';
const GRAPH_QUALITY_NOTICE = '知识图谱由规则和启发式抽取生成，适合作为 Graph-RAG 辅助线索；生产问答前建议确认低可信关系、合并重复实体，并结合来源文档校验。';

function buildGraphEntityAccessFilter(userOrId, alias = 'e') {
    const user = normalizeKnowledgeUser(userOrId);
    if (isSuperAdmin(userOrId)) return { sql: '1 = 1', params: [] };
    return {
        sql: `${alias}.user_id = ?`,
        params: [user.id]
    };
}

function buildGraphRelationAccessFilter(userOrId, alias = 'r') {
    const user = normalizeKnowledgeUser(userOrId);
    if (isSuperAdmin(userOrId)) return { sql: '1 = 1', params: [] };
    return {
        sql: `${alias}.user_id = ?`,
        params: [user.id]
    };
}

function buildGraphMentionAccessFilter(userOrId, alias = 'm') {
    const user = normalizeKnowledgeUser(userOrId);
    if (isSuperAdmin(userOrId)) return { sql: '1 = 1', params: [] };
    return {
        sql: `${alias}.user_id = ?`,
        params: [user.id]
    };
}

function buildGraphDocumentAccessFilter(userOrId, alias = 'd') {
    const user = normalizeKnowledgeUser(userOrId);
    if (isSuperAdmin(userOrId)) return { sql: '1 = 1', params: [] };
    return {
        sql: `${alias}.user_id = ?`,
        params: [user.id]
    };
}

function graphDocumentReadySql(alias = 'd') {
    return `${alias}.deleted_at IS NULL
        AND (${alias}.is_enabled = 1 OR ${alias}.is_enabled IS NULL)
        AND ${alias}.status IN ('ready', 'lexical_ready')
        AND COALESCE(${alias}.lifecycle_status, 'published') NOT IN ('expired', 'archived')`;
}

function graphRelationEvidenceReadySql(relationAlias = 'r', docAlias = 'd') {
    return `COALESCE(${relationAlias}.source_state, 'active') = 'active'
        AND ${relationAlias}.source_doc_id IS NOT NULL
        AND EXISTS (
            SELECT 1 FROM knowledge_docs ${docAlias}
            WHERE ${docAlias}.id = ${relationAlias}.source_doc_id
              AND ${graphDocumentReadySql(docAlias)}
        )`;
}

function graphEntityEvidenceReadySql(entityAlias = 'e', mentionAlias = 'm', docAlias = 'd') {
    return `EXISTS (
        SELECT 1 FROM knowledge_entity_mentions ${mentionAlias}
        JOIN knowledge_docs ${docAlias} ON ${docAlias}.id = ${mentionAlias}.doc_id
        WHERE ${mentionAlias}.entity_id = ${entityAlias}.id
          AND (${mentionAlias}.source_state = 'active' OR ${mentionAlias}.source_state IS NULL)
          AND ${graphDocumentReadySql(docAlias)}
    )`;
}

function normalizeGraphScopeIds(value, max = 50) {
    const values = Array.isArray(value) ? value : [value];
    return [...new Set(values
        .map(item => Number.parseInt(item, 10))
        .filter(item => Number.isSafeInteger(item) && item > 0))]
        .slice(0, max);
}

function normalizeGraphScopeTags(value, max = 20) {
    const values = Array.isArray(value) ? value : [value];
    return [...new Set(values
        .flatMap(item => String(item || '').split(/[,，;；\s\n]+/))
        .map(item => item.trim().replace(/^#+/, '').replace(/\s+/g, ' ').slice(0, 40))
        .filter(Boolean))]
        .slice(0, max);
}

function normalizeGraphScope(scope = {}) {
    const raw = scope && typeof scope === 'object' ? scope : {};
    return {
        docIds: normalizeGraphScopeIds(raw.docIds ?? raw.documentIds ?? raw.docId, 100),
        collectionIds: normalizeGraphScopeIds(raw.collectionIds ?? raw.collectionId),
        tagNames: normalizeGraphScopeTags(raw.tagNames ?? raw.tagName ?? raw.tag)
    };
}

function buildGraphDocScopeClauses(normalized, docAlias, ownerExpression = 'e.user_id') {
    const clauses = [`${docAlias}.user_id = ${ownerExpression}`, `${docAlias}.deleted_at IS NULL`];
    const params = [];
    if (normalized.docIds.length) {
        clauses.push(`${docAlias}.id IN (${normalized.docIds.map(() => '?').join(',')})`);
        params.push(...normalized.docIds);
    }
    if (normalized.collectionIds.length) {
        clauses.push(`${docAlias}.collection_id IN (${normalized.collectionIds.map(() => '?').join(',')})`);
        params.push(...normalized.collectionIds);
    }
    if (normalized.tagNames.length) {
        clauses.push(`EXISTS (
            SELECT 1
            FROM knowledge_doc_tags tag_scope
            WHERE tag_scope.doc_id = ${docAlias}.id
              AND tag_scope.user_id = ${docAlias}.user_id
              AND tag_scope.tag IN (${normalized.tagNames.map(() => '?').join(',')})
        )`);
        params.push(...normalized.tagNames);
    }
    return { clauses, params };
}

function buildGraphEntityScopeSql(scope) {
    const normalized = normalizeGraphScope(scope);
    if (!normalized.docIds.length && !normalized.collectionIds.length && !normalized.tagNames.length) return { sql: '', params: [] };
    const mentionDocScope = buildGraphDocScopeClauses(normalized, 'd_scope');
    const sourceDocScope = buildGraphDocScopeClauses(normalized, 'sd_scope');
    const docPushdownMentions = normalized.docIds.length ? ` AND m_scope.doc_id IN (${normalized.docIds.map(() => '?').join(',')})` : '';
    const docPushdownSource = normalized.docIds.length ? `e.source_doc_id IN (${normalized.docIds.map(() => '?').join(',')}) AND ` : '';
    return {
        sql: ` AND (EXISTS (SELECT 1 FROM knowledge_entity_mentions m_scope JOIN knowledge_docs d_scope ON d_scope.id = m_scope.doc_id WHERE m_scope.entity_id = e.id${docPushdownMentions} AND COALESCE(m_scope.source_state, 'active') = 'active' AND ${graphDocumentReadySql('d_scope')} AND ${mentionDocScope.clauses.join(' AND ')}) OR (${docPushdownSource}EXISTS (SELECT 1 FROM knowledge_docs sd_scope WHERE sd_scope.id = e.source_doc_id AND ${graphDocumentReadySql('sd_scope')} AND ${sourceDocScope.clauses.join(' AND ')})))`,
        params: [
            ...(normalized.docIds.length ? normalized.docIds : []),
            ...mentionDocScope.params,
            ...(normalized.docIds.length ? normalized.docIds : []),
            ...sourceDocScope.params
        ]
    };
}

function buildGraphRelationScopeSql(scope, docAlias = 'd', relationAlias = 'r') {
    const normalized = normalizeGraphScope(scope);
    if (!normalized.docIds.length && !normalized.collectionIds.length && !normalized.tagNames.length) return { sql: '', params: [] };
    const scoped = buildGraphDocScopeClauses(normalized, docAlias, `${relationAlias}.user_id`);
    return { sql: ` AND ${scoped.clauses.join(' AND ')}`, params: scoped.params };
}

function buildGraphRelationRecordScopeSql(scope, relationAlias = 'r') {
    const normalized = normalizeGraphScope(scope);
    if (!normalized.docIds.length && !normalized.collectionIds.length && !normalized.tagNames.length) return { sql: '', params: [] };
    const scoped = buildGraphDocScopeClauses(normalized, 'd_scope', `${relationAlias}.user_id`);
    const docPushdown = normalized.docIds.length ? ` AND ${relationAlias}.source_doc_id IN (${normalized.docIds.map(() => '?').join(',')})` : '';
    return {
        sql: `${docPushdown} AND EXISTS (SELECT 1 FROM knowledge_docs d_scope WHERE d_scope.id = ${relationAlias}.source_doc_id AND ${scoped.clauses.join(' AND ')})`,
        params: [...(normalized.docIds.length ? normalized.docIds : []), ...scoped.params]
    };
}

function buildGraphMentionScopeSql(scope, mentionAlias = 'm') {
    const normalized = normalizeGraphScope(scope);
    if (!normalized.docIds.length && !normalized.collectionIds.length && !normalized.tagNames.length) return { sql: '', params: [] };
    const scoped = buildGraphDocScopeClauses(normalized, 'd_scope', `${mentionAlias}.user_id`);
    const docPushdown = normalized.docIds.length ? ` AND ${mentionAlias}.doc_id IN (${normalized.docIds.map(() => '?').join(',')})` : '';
    return {
        sql: `${docPushdown} AND EXISTS (SELECT 1 FROM knowledge_docs d_scope WHERE d_scope.id = ${mentionAlias}.doc_id AND ${scoped.clauses.join(' AND ')})`,
        params: [...(normalized.docIds.length ? normalized.docIds : []), ...scoped.params]
    };
}

function hasGraphScope(scope) {
    const normalized = normalizeGraphScope(scope);
    return normalized.docIds.length > 0 || normalized.collectionIds.length > 0 || normalized.tagNames.length > 0;
}

const { cleanEntityName, extractEntitiesFromText, extractKnowledgeGraph, extractRelationsFromText, normalizeEntityName, relationStatusForConfidence } = require('./knowledge-graph-extraction');
async function upsertEntity({ userId, name, type = 'concept', confidence = 0.7, sourceDocId = null, description = '', origin = 'auto' }, deps = {}) {
    const normalized = normalizeEntityName(name);
    if (!normalized) return null;
    const now = getBeijingTimestamp();
    const row = await (deps.queryOne || queryOne)(`
        INSERT INTO knowledge_entities (
            user_id, name, normalized_name, type, description, confidence, source_doc_id,
            origin, evidence_count, last_evidence_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
        ON CONFLICT(user_id, normalized_name) DO UPDATE SET
            name = CASE WHEN knowledge_entities.frozen THEN knowledge_entities.name
                WHEN LENGTH(EXCLUDED.name) > LENGTH(knowledge_entities.name) THEN EXCLUDED.name ELSE knowledge_entities.name END,
            type = CASE WHEN knowledge_entities.frozen THEN knowledge_entities.type
                WHEN knowledge_entities.type = 'concept' THEN EXCLUDED.type ELSE knowledge_entities.type END,
            confidence = CASE WHEN knowledge_entities.frozen THEN knowledge_entities.confidence
                ELSE GREATEST(knowledge_entities.confidence, EXCLUDED.confidence) END,
            origin = CASE WHEN knowledge_entities.origin = 'manual' THEN 'manual' ELSE EXCLUDED.origin END,
            updated_at = EXCLUDED.updated_at,
            deleted_at = NULL
        RETURNING *
    `, [userId, cleanEntityName(name), normalized, type, description, confidence, sourceDocId,
        String(origin || 'auto').slice(0, 40), now, now, now]);
    if (row) await syncKnowledgeEntityAliases(row, deps);
    return row;
}

async function _recordMention({ userId, entityId, docId, chunkId, snippet = '' }, deps = {}) {
    const now = getBeijingTimestamp();
    await (deps.execute || execute)(`
        INSERT INTO knowledge_entity_mentions (
            user_id, entity_id, doc_id, chunk_id, snippet, source_state, extractor_version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)
        ON CONFLICT(entity_id, chunk_id) DO UPDATE
        SET doc_id = EXCLUDED.doc_id, snippet = EXCLUDED.snippet, source_state = 'active',
            extractor_version = EXCLUDED.extractor_version, updated_at = EXCLUDED.updated_at
    `, [userId, entityId, docId, chunkId, String(snippet || '').slice(0, 500), GRAPH_EXTRACTOR_VERSION, now, now]);
}

async function _upsertRelation({
    userId, sourceEntityId, targetEntityId, relationType, description = '', confidence = 0.6,
    sourceDocId = null, sourceChunkId = null, origin = 'rule', snippet = '', locator = {}
}, deps = {}) {
    if (!sourceEntityId || !targetEntityId || sourceEntityId === targetEntityId) return null;
    const now = getBeijingTimestamp();
    const normalizedRelationType = normalizeGraphRelationType(relationType);
    const status = relationStatusForConfidence(confidence);
    const row = await (deps.queryOne || queryOne)(`
        INSERT INTO knowledge_relations (
            user_id, source_entity_id, target_entity_id, relation_type, description,
            confidence, source_doc_id, source_chunk_id, status, origin, source_state,
            extractor_version, last_evidence_at, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
        ON CONFLICT(user_id, source_entity_id, target_entity_id, relation_type, source_chunk_id) DO UPDATE SET
            description = CASE WHEN knowledge_relations.frozen OR EXCLUDED.description = ''
                THEN knowledge_relations.description ELSE EXCLUDED.description END,
            confidence = CASE WHEN knowledge_relations.frozen THEN knowledge_relations.confidence
                ELSE GREATEST(knowledge_relations.confidence, EXCLUDED.confidence) END,
            origin = CASE WHEN knowledge_relations.origin = 'manual' THEN 'manual' ELSE EXCLUDED.origin END,
            source_state = 'active', extractor_version = EXCLUDED.extractor_version,
            last_evidence_at = EXCLUDED.last_evidence_at,
            status = CASE
                WHEN knowledge_relations.status = 'deleted' THEN EXCLUDED.status
                WHEN knowledge_relations.status = 'active' THEN 'active'
                ELSE EXCLUDED.status
            END,
            updated_at = EXCLUDED.updated_at
        RETURNING *
    `, [userId, sourceEntityId, targetEntityId, normalizedRelationType, description, confidence, sourceDocId, sourceChunkId,
        status, String(origin || 'rule').slice(0, 40), GRAPH_EXTRACTOR_VERSION, now, now, now]);
    if (!row) return null;
    const claim = await upsertGraphClaimEvidence({
        userId, sourceEntityId, targetEntityId, relationType: normalizedRelationType, description, confidence, origin,
        legacyRelationId: row.id, sourceDocId, sourceChunkId, snippet: snippet || description,
        locator, extractorVersion: GRAPH_EXTRACTOR_VERSION,
        extractionMethod: origin === 'heuristic' ? 'co_occurrence' : 'rule_heuristic'
    }, deps);
    if (claim) await (deps.execute || execute)(`
        UPDATE knowledge_relations SET evidence_count = ?, last_evidence_at = ? WHERE id = ?
    `, [Number(claim.evidence_count || 0), claim.last_evidence_at || null, row.id]);
    return row;
}

async function indexKnowledgeGraphForChunks({ userId, docId, chunks, deps = {}, deferGraphRefresh = false, signal }) {
    const result = await indexKnowledgeGraphBatch({ userId, docId, chunks, signal }, deps);
    // 暂存文档尚未对外生效，切换时一次性汇总新旧索引涉及的实体。
    if (!deferGraphRefresh) await refreshGraphEntityEvidenceForDocument(docId, deps);
    return result;
}

async function clearKnowledgeGraphForDocument(docId, deps = {}) {
    if (!deps.query) return transaction(trx => clearKnowledgeGraphForDocument(docId, graphTrxDeps(trx)));
    const q = deps.query || query, exec = deps.execute || execute;
    await invalidateKnowledgeGraphSources({ docId, reason: 'source_rebuilt' }, deps);
    const chunkIds = ((await q('SELECT id FROM knowledge_chunks WHERE doc_id = ?', [docId])) || []).map(row => row.id);
    for (let index = 0; index < chunkIds.length; index += 200) {
        const batch = chunkIds.slice(index, index + 200), placeholders = batch.map(() => '?').join(',');
        await exec(`DELETE FROM knowledge_relations WHERE source_chunk_id IN (${placeholders}) AND COALESCE(frozen, FALSE) = FALSE AND origin <> 'manual'`, batch);
        await exec(`DELETE FROM knowledge_entity_mentions WHERE chunk_id IN (${placeholders})`, batch);
    }
}

async function refreshGraphEntityEvidenceForDocument(docId, deps = {}) {
    const safeDocId = Number.parseInt(docId, 10);
    if (!Number.isSafeInteger(safeDocId) || safeDocId <= 0) return { entities: 0 };
    const exec = deps.execute || execute;
    const now = getBeijingTimestamp();
    // 切换时原分块已删除，需包含仅出现在旧版本的实体。
    const switching = Array.isArray(deps.affectedEntityIds);
    const targets = switching
        ? 'SELECT unnest(?::bigint[]) AS entity_id'
        : 'SELECT DISTINCT entity_id FROM knowledge_entity_mentions WHERE doc_id = ?';
    // 批量写入后统计信息可能低估实体数，物化汇总可避免嵌套循环为每个实体重新聚合。
    const updatedCount = await exec(`
        WITH target_entities AS (
            ${targets}
        ),
        stats AS MATERIALIZED (
            SELECT target.entity_id,
                   COUNT(document.id) AS ev_count,
                   MAX(mention.updated_at) FILTER (WHERE document.id IS NOT NULL) AS last_at
            FROM target_entities target
            LEFT JOIN knowledge_entity_mentions mention
              ON mention.entity_id = target.entity_id AND COALESCE(mention.source_state, 'active') = 'active'
            LEFT JOIN knowledge_docs document
              ON document.id = mention.doc_id AND document.index_stage_of IS NULL AND ${graphDocumentReadySql('document')}
            GROUP BY target.entity_id
        )
        UPDATE knowledge_entities entity
        SET evidence_count = CASE WHEN stats.last_at IS NULL THEN 0 ELSE COALESCE(stats.ev_count, 0) END,
            last_evidence_at = stats.last_at,
            deleted_at = CASE WHEN ?::boolean AND entity.origin = 'auto' AND stats.last_at IS NOT NULL
                AND stats.ev_count > 0 THEN NULL ELSE entity.deleted_at END,
            updated_at = CASE WHEN entity.origin = 'auto' THEN ? ELSE entity.updated_at END
        FROM stats
        WHERE entity.id = stats.entity_id
    `, [switching ? deps.affectedEntityIds : safeDocId, switching, now]);
    return { entities: Number(updatedCount || 0) };
}

async function garbageCollectKnowledgeGraph({ userId = null, limit = 500 } = {}, deps = {}) {
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 500, 1), 5000);
    const exec = deps.execute || execute;
    const ownerSql = userId ? 'AND user_id = ?' : '';
    const params = userId ? [Number(userId), safeLimit] : [safeLimit];
    const deleted = await exec(`
        UPDATE knowledge_entities entity
        SET deleted_at = ?, updated_at = ?
        WHERE entity.id IN (
            SELECT id FROM knowledge_entities candidate
            WHERE candidate.deleted_at IS NULL AND candidate.origin = 'auto' AND candidate.frozen = FALSE
              AND COALESCE(candidate.evidence_count, 0) = 0 ${ownerSql.replace('user_id', 'candidate.user_id')}
              AND NOT EXISTS (
                  SELECT 1 FROM knowledge_entity_mentions mention
                  JOIN knowledge_docs doc ON doc.id = mention.doc_id
                  WHERE mention.entity_id = candidate.id AND doc.deleted_at IS NULL
                    AND (doc.status = 'processing' OR doc.index_stage_of IS NOT NULL)
              )
            ORDER BY candidate.updated_at ASC LIMIT ?
        )
    `, [getBeijingTimestamp(), getBeijingTimestamp(), ...params]);
    return { deleted: Number(deleted || 0) };
}

function createKnowledgeGraphMaintenanceRunner({
    intervalMs = 6 * 60 * 60 * 1000,
    initialDelayMs = 0,
    logger: log = logger,
    deps = {},
    advisoryLock = null,
    useAdvisoryLock = true,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout
} = {}) {
    const interval = Math.min(Math.max(Number.parseInt(intervalMs, 10) || 6 * 60 * 60 * 1000, 60 * 1000), 24 * 60 * 60 * 1000);
    const initialDelay = Math.max(0, Number.parseInt(initialDelayMs, 10) || 0);
    let timer = null;
    let initialTimer = null;
    let running = false;
    let inFlight = null;
    const runOnce = async () => {
        if (running) return null;
        running = true;
        try {
            const enabled = useAdvisoryLock !== false && !deps.execute && !deps.query && Boolean(process.env.DATABASE_URL);
            return await runWithOptionalPgAdvisoryLock('knowledge_graph_gc', () => garbageCollectKnowledgeGraph({}, deps), { enabled, advisoryLock });
        } catch (error) { log.warn?.({ err: error.message }, '知识图谱自动实体清理失败'); return null; }
        finally { running = false; }
    };
    const trackedRun = () => {
        if (inFlight) return inFlight;
        inFlight = Promise.resolve().then(runOnce).finally(() => { inFlight = null; });
        return inFlight;
    };
    const installInterval = () => {
        timer = setInterval(() => { void trackedRun(); }, interval);
        timer.unref?.();
    };
    return {
        start() {
            if (timer || initialTimer) return { started: true };
            if (initialDelay > 0) {
                initialTimer = setTimeoutFn(() => {
                    initialTimer = null;
                    installInterval();
                    void trackedRun();
                }, initialDelay);
                initialTimer?.unref?.();
                return { started: true };
            }
            installInterval();
            void trackedRun();
            return { started: true };
        },
        async stop() {
            if (initialTimer) clearTimeoutFn(initialTimer);
            initialTimer = null;
            if (timer) clearInterval(timer);
            timer = null;
            if (inFlight) await inFlight;
        },
        runOnce: trackedRun,
        getRuntimeStatus: () => ({ started: Boolean(timer || initialTimer), running })
    };
}

async function invalidateKnowledgeGraphSources({ userId = null, docId, reason = 'source_changed' } = {}, deps = {}) {
    const safeDocId = Number.parseInt(docId, 10);
    if (!Number.isSafeInteger(safeDocId) || safeDocId <= 0) return { relations: 0, mentions: 0, claims: 0 };
    if (!deps.query) {
        return (deps.transaction || transaction)(async trx => {
            await limitKnowledgeLockWait(trx);
            const doc = await trx.queryOne(`SELECT user_id, deleted_at, is_enabled, lifecycle_status FROM knowledge_docs
                WHERE id = ? AND index_stage_of IS NULL FOR UPDATE`, [safeDocId]);
            const inactive = doc && (doc.deleted_at || Number(doc.is_enabled ?? 1) === 0 || ['expired', 'archived'].includes(doc.lifecycle_status));
            if (!doc || (userId && Number(doc.user_id) !== Number(userId)) ||
                (deps.lifecycle && !inactive)) return { relations: 0, mentions: 0, claims: 0, skipped: true };
            return invalidateKnowledgeGraphSources({ docId: safeDocId, userId: doc.user_id, reason }, graphTrxDeps(trx));
        }, { statementTimeoutMs: 60000 });
    }
    const exec = deps.execute;
    const relationParams = userId ? [getBeijingTimestamp(), safeDocId, Number(userId)] : [getBeijingTimestamp(), safeDocId];
    const relationUserSql = userId ? ' AND user_id = ?' : '';
    const mentions = await exec(`
        UPDATE knowledge_entity_mentions SET source_state = 'inactive', updated_at = ?
        WHERE doc_id = ?${relationUserSql} AND source_state IS DISTINCT FROM 'inactive'
    `, relationParams);
    const relations = await exec(`
        UPDATE knowledge_relations SET source_state = 'inactive',
            status = CASE WHEN COALESCE(frozen, FALSE) = FALSE AND origin <> 'manual' THEN 'deleted' ELSE status END,
            updated_at = ?
        WHERE source_doc_id = ?${relationUserSql} AND source_state IS DISTINCT FROM 'inactive'
    `, relationParams);
    const facts = await invalidateGraphClaimEvidenceForDocument({ docId: safeDocId, userId }, deps);
    await refreshGraphEntityEvidenceForDocument(safeDocId, deps);
    return { relations: Number(relations || 0), mentions: Number(mentions || 0), claims: Number(facts?.claims || 0), reason };
}

async function getGraphSummaryAsync(userOrId, scope = {}) {
    const normalizedUser = normalizeKnowledgeUser(userOrId);
    const entityAccess = buildGraphEntityAccessFilter(userOrId, 'e');
    const relationAccess = buildGraphRelationAccessFilter(userOrId, 'r');
    const entityScope = buildGraphEntityScopeSql(scope);
    const relationScope = buildGraphRelationRecordScopeSql(scope, 'r');
    const mentionScope = buildGraphMentionScopeSql(scope, 'm');
    const mentionAccess = buildGraphMentionAccessFilter(userOrId, 'm');
    const counts = await knowledgeRepository.getGraphSummaryCounts({
        entityAccess, entityScope, relationAccess, relationScope, mentionAccess, mentionScope,
        documentReadySql: graphDocumentReadySql('d'), entityEvidenceSql: graphEntityEvidenceReadySql('e'),
        lowConfidenceThreshold: LOW_CONFIDENCE_THRESHOLD
    });
    const entityCount = Number(counts.entities || 0);
    const relationCount = Number(counts.relations);
    const pendingRelationCount = Number(counts.pending);
    const mentionCount = Number(counts.mentions);
    const orphanEntities = Number(counts.orphans || 0);
    const lowConfidenceRelations = Number(counts.low_confidence);
    const sourceLessRelations = Number(counts.source_less);
    let partialPhase = counts.capped ? 'counts' : '';
    let duplicateSuggestions = [];
    if (!partialPhase && !hasGraphScope(scope) && entityCount > 1) {
        try {
            duplicateSuggestions = await suggestDuplicateEntities(normalizedUser.id, 5);
        } catch (error) {
            if (!isPgStatementTimeout(error)) throw error;
            partialPhase = 'duplicates';
        }
    }
    const quality = partialPhase ? null : buildGraphQualitySignals({ entityCount, relationCount, mentionCount, pendingRelationCount, orphanEntities, lowConfidenceRelations, sourceLessRelations, duplicateSuggestions });
    let scopedDoc = null;
    const normalizedScope = normalizeGraphScope(scope);
    if (normalizedScope.docIds.length === 1) {
        const documentAccess = buildGraphDocumentAccessFilter(userOrId, 'd');
        [scopedDoc] = await graphQueries.query(`
            SELECT d.id, d.name, d.user_id
            FROM knowledge_docs d
            WHERE d.id = ? AND d.deleted_at IS NULL AND ${documentAccess.sql}
        `, [normalizedScope.docIds[0], ...documentAccess.params]);
    }
    if (partialPhase) logger.warn({ requestId: getRequestId(), phase: partialPhase, code: '57014', docId: scopedDoc?.id }, '知识图谱统计超时，已返回基础计数');
    return {
        extractionMode: GRAPH_EXTRACTION_MODE, qualityNotice: GRAPH_QUALITY_NOTICE,
        entities: entityCount, relations: relationCount, pendingRelations: pendingRelationCount,
        mentions: mentionCount, topTypes: counts.top_types || [], quality,
        ...(partialPhase ? { partial: true, capped: counts.capped || {} } : {}),
        suggestions: quality?.recommendations || [], duplicateSuggestions,
        doc: scopedDoc ? { id: scopedDoc.id, name: scopedDoc.name, can_edit: Number(scopedDoc.user_id) === Number(normalizedUser.id) } : null
    };
}

const getGraphSummary = getGraphSummaryAsync;

// 图谱列表在三十万实体、百万关系规模下不能先全量聚合再分页：
// 候选按已维护的证据数索引截取，度数与总数都设上限，避免超过请求看门狗。
const GRAPH_ENTITY_DEGREE_CAP = 1000;
const GRAPH_ENTITY_CANDIDATE_MIN = 240;
const GRAPH_ENTITY_CANDIDATE_MAX = 1000;

async function listEntities({ userId, user = null, query: queryText = '', type = '', quality = '', scope = {}, limit = 50, offset = 0 }) {
    const entityAccess = buildGraphEntityAccessFilter(user || userId, 'e'), entityScope = buildGraphEntityScopeSql(scope);
    const mentionScope = buildGraphMentionScopeSql(scope, 'm'), relationScope1 = buildGraphRelationRecordScopeSql(scope, 'r1');
    const relationScope2 = buildGraphRelationRecordScopeSql(scope, 'r2'), orphanRelationScope = buildGraphRelationRecordScopeSql(scope, 'r');
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 50, 1), 200), safeOffset = Math.max(Number.parseInt(offset, 10) || 0, 0);
    const where = [entityAccess.sql, 'e.deleted_at IS NULL', graphEntityEvidenceReadySql('e')], params = [...entityAccess.params, ...entityScope.params];
    if (entityScope.sql) where.push(entityScope.sql.replace(/^\s*AND\s+/i, ''));
    const normalizedQuery = normalizeEntityName(queryText);
    if (normalizedQuery) { where.push('(e.normalized_name LIKE ? OR e.name LIKE ?)'); params.push(`%${normalizedQuery}%`, `%${String(queryText).trim()}%`); }
    if (type) { where.push('e.type = ?'); params.push(type); }
    if (quality === 'orphan') {
        // 两个方向分别走端点索引，避免对每个实体重复遍历整份关系集合。
        for (const endpoint of ['source_entity_id', 'target_entity_id']) {
            where.push(`NOT EXISTS (SELECT 1 FROM knowledge_relations r WHERE r.user_id = e.user_id
                AND r.${endpoint} = e.id AND r.status IN ('active', 'pending')
                AND ${graphRelationEvidenceReadySql('r')} ${orphanRelationScope.sql})`);
            params.push(...orphanRelationScope.params);
        }
    }
    if (quality === 'low') { where.push('e.confidence < ?'); params.push(0.62); }
    const whereSql = where.join(' AND ');
    const relationAccess1 = buildGraphRelationAccessFilter(user || userId, 'r1'), relationAccess2 = buildGraphRelationAccessFilter(user || userId, 'r2');
    const pageEnd = safeOffset + safeLimit;
    const actorUser = normalizeKnowledgeUser(user || userId);
    const overCandidateCap = pageEnd > GRAPH_ENTITY_CANDIDATE_MAX;
    const candidateLimit = overCandidateCap
        ? 0
        : Math.min(Math.max(pageEnd * 3, GRAPH_ENTITY_CANDIDATE_MIN), GRAPH_ENTITY_CANDIDATE_MAX);
    const { rows, ...counted } = await knowledgeRepository.listGraphEntityCandidates({
        whereSql, params, candidateLimit, degreeCap: GRAPH_ENTITY_DEGREE_CAP, limit: safeLimit, offset: safeOffset,
        skipLateral: overCandidateCap,
        mentionScope, relationAccess1, relationScope1, relationAccess2, relationScope2,
        relationEvidenceReady1: graphRelationEvidenceReadySql('r1'),
        relationEvidenceReady2: graphRelationEvidenceReadySql('r2')
    });
    if (counted.partial) return {
        data: (rows || []).map(row => ({ ...row, can_edit: Number(row.user_id) === Number(actorUser.id) })),
        ...counted, limit: safeLimit, offset: safeOffset
    };
    const ranked = (rows || []).map(({ source_relation_count: sourceCount, target_relation_count: targetCount, ...row }) => {
        const source = Number(sourceCount || 0), target = Number(targetCount || 0), mentions = Number(row.mention_count || 0);
        return {
            ...row,
            can_edit: Number(row.user_id) === Number(actorUser.id),
            mention_count: mentions,
            mention_count_capped: mentions >= GRAPH_ENTITY_DEGREE_CAP,
            relation_count: source + target,
            relation_count_capped: source >= GRAPH_ENTITY_DEGREE_CAP || target >= GRAPH_ENTITY_DEGREE_CAP
        };
    }).sort((a, b) => b.relation_count - a.relation_count
        || b.mention_count - a.mention_count
        || (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0)
        || Number(b.id) - Number(a.id));
    return { data: ranked.slice(safeOffset, pageEnd), ...counted, limit: safeLimit, offset: safeOffset };
}

async function getEntityGraph({ userId, user = null, entityId, depth = 1, limit = 80, status = 'active', relationType = '', minConfidence = null, scope = {} }) {
    const entityAccess = buildGraphEntityAccessFilter(user || userId, 'e'), entityScope = buildGraphEntityScopeSql(scope);
    const read = createKnowledgeReadBudget(8500);
    const [entity] = await read(`SELECT * FROM knowledge_entities e WHERE e.id = ? AND ${entityAccess.sql} AND e.deleted_at IS NULL AND ${graphEntityEvidenceReadySql('e')} ${entityScope.sql}`, [entityId, ...entityAccess.params, ...entityScope.params], 1500);
    if (!entity) return null;
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 80, 10), 300);
    const safeDepth = Math.min(Math.max(Number.parseInt(depth, 10) || 1, 1), 2);
    const statusList = normalizeRelationStatusFilter(status);
    const relationAccess = buildGraphRelationAccessFilter(user || userId, 'r');
    const relationScope = buildGraphRelationRecordScopeSql(scope, 'r');
    const visitedEntityIds = new Set([Number(entity.id)]);
    const relationMap = new Map();
    let partial = false;
    let frontier = [Number(entity.id)];
    for (let hop = 0; hop < safeDepth && frontier.length && relationMap.size < safeLimit; hop += 1) {
        const baseWhere = [
            relationAccess.sql,
            `r.status IN (${statusList.map(() => '?').join(',')})`,
            graphRelationEvidenceReadySql('r')
        ];
        const baseParams = [...relationAccess.params, ...statusList];
        const visitedRelations = [...relationMap.keys()];
        if (visitedRelations.length) {
            baseWhere.push(`r.id NOT IN (${visitedRelations.map(() => '?').join(',')})`);
            baseParams.push(...visitedRelations);
        }
        if (relationScope.sql) { baseWhere.push(relationScope.sql.replace(/^\s*AND\s+/i, '')); baseParams.push(...relationScope.params); }
        if (relationType) { baseWhere.push('r.relation_type = ?'); baseParams.push(String(relationType).trim()); }
        const min = Number(minConfidence);
        if (Number.isFinite(min)) { baseWhere.push('r.confidence >= ?'); baseParams.push(Math.min(Math.max(min, 0), 1)); }
        const baseWhereSql = baseWhere.join(' AND ');
        const limitNeeded = safeLimit - relationMap.size;
        let rows;
        try {
            rows = await expandGraphRelations({ read, frontier, baseWhereSql, baseParams, limitNeeded });
        } catch (error) {
            if (!hop || !isPgStatementTimeout(error) && error.code !== 'KNOWLEDGE_READ_TIMEOUT') throw error;
            partial = true;
            logger.warn({ requestId: getRequestId(), phase: 'second_hop', code: error.code }, '图谱二跳展开超时，保留直接关系');
            break;
        }
        const next = new Set();
        for (const row of rows || []) {
            relationMap.set(Number(row.id), row);
            [Number(row.source_entity_id), Number(row.target_entity_id)].forEach(id => {
                if (!visitedEntityIds.has(id)) { visitedEntityIds.add(id); next.add(id); }
            });
            if (relationMap.size >= safeLimit) break;
        }
        frontier = [...next];
    }
    const actorUser = normalizeKnowledgeUser(user || userId);
    const relations = [...relationMap.values()].map(row => ({ ...row, can_edit: Number(row.user_id) === Number(actorUser.id) }));
    const center = { ...entity, can_edit: Number(entity.user_id) === Number(actorUser.id) };
    const nodeMap = new Map([[center.id, center]]);
    (relations || []).forEach(row => {
        if (!nodeMap.has(row.source_entity_id)) nodeMap.set(row.source_entity_id, { id: row.source_entity_id, name: row.source_name, type: row.source_type, can_edit: row.can_edit });
        if (!nodeMap.has(row.target_entity_id)) nodeMap.set(row.target_entity_id, { id: row.target_entity_id, name: row.target_name, type: row.target_type, can_edit: row.can_edit });
    });
    return { center, depth: partial ? 1 : safeDepth, partial, nodes: Array.from(nodeMap.values()), relations };
}

function normalizeRelationStatusFilter(status = 'active') {
    const raw = String(status || 'active').trim();
    if (raw === 'all') return ['active', 'pending'];
    if (raw === 'pending') return ['pending'];
    if (raw === 'deleted') return ['deleted'];
    return ['active'];
}

async function listRelations({ userId, user = null, entityId = null, relationType = '', status = 'active', minConfidence = null, docId = null, scope = {}, limit = 100, offset = 0 }) {
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 100, 1), 300), safeOffset = Math.max(Number.parseInt(offset, 10) || 0, 0);
    const statusList = normalizeRelationStatusFilter(status), relationAccess = buildGraphRelationAccessFilter(user || userId, 'r');
    const where = [relationAccess.sql, `r.status IN (${statusList.map(() => '?').join(',')})`];
    if (!statusList.includes('deleted')) where.push(graphRelationEvidenceReadySql('r'));
    const params = [...relationAccess.params, ...statusList];
    const relationScope = buildGraphRelationRecordScopeSql({ ...scope, docId: docId || scope?.docId }, 'r');
    if (relationScope.sql) { where.push(relationScope.sql.replace(/^\s*AND\s+/i, '')); params.push(...relationScope.params); }
    const safeEntityId = Number.parseInt(entityId, 10);
    if (Number.isSafeInteger(safeEntityId) && safeEntityId > 0) { where.push('(r.source_entity_id = ? OR r.target_entity_id = ?)'); params.push(safeEntityId, safeEntityId); }
    if (relationType) { where.push('r.relation_type = ?'); params.push(String(relationType).trim()); }
    const min = Number(minConfidence);
    if (Number.isFinite(min)) { where.push('r.confidence >= ?'); params.push(Math.min(Math.max(min, 0), 1)); }
    const whereSql = where.join(' AND ');
    const data = await graphQueries.query(`
        SELECT r.*, s.name AS source_name, s.type AS source_type, t.name AS target_name, t.type AS target_type,
               d.name AS doc_name, c.content AS chunk_text
        FROM knowledge_relations r
        JOIN knowledge_entities s ON s.id = r.source_entity_id AND s.deleted_at IS NULL
        JOIN knowledge_entities t ON t.id = r.target_entity_id AND t.deleted_at IS NULL
        LEFT JOIN knowledge_docs d ON d.id = r.source_doc_id
        LEFT JOIN knowledge_chunks c ON c.id = r.source_chunk_id
        WHERE ${whereSql}
        ORDER BY r.confidence DESC, r.updated_at DESC, r.id DESC
        LIMIT ? OFFSET ?
    `, [...params, safeLimit, safeOffset], 6500);
    const counted = await knowledgeRepository.countGraphRowsBounded(`
        FROM knowledge_relations r
        JOIN knowledge_entities s ON s.id = r.source_entity_id AND s.deleted_at IS NULL
        JOIN knowledge_entities t ON t.id = r.target_entity_id AND t.deleted_at IS NULL
        WHERE ${whereSql}
    `, params, { known: data.length ? safeOffset + data.length : 0,
        complete: data.length < safeLimit && (safeOffset === 0 || data.length > 0), phase: 'relation_total' });
    const actorUser = normalizeKnowledgeUser(user || userId);
    const annotated = (data || []).map(row => ({ ...row, can_edit: Number(row.user_id) === Number(actorUser.id) }));
    return { data: annotated, ...counted, limit: safeLimit, offset: safeOffset };
}

async function suggestDuplicateEntities(userId, limit = 20) {
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 20, 1), 100);
    const rows = await graphQueries.query(`
        SELECT id, name, normalized_name, type, aliases, confidence, updated_at
        FROM knowledge_entities
        WHERE user_id = ? AND deleted_at IS NULL AND ${graphEntityEvidenceReadySql('knowledge_entities')}
        ORDER BY evidence_count DESC, updated_at DESC, id DESC
        LIMIT 250
    `, [userId]);
    return await scoreKnowledgeEntityResolutionCandidates(rows || [], { limit: safeLimit }, graphQueries);
}

// 在 JS 打分前，最多从 SQL 拉取的候选实体数量上限。
const QUERY_ENTITY_CANDIDATE_LIMIT = 200;

async function findQueryEntities(userId, queryText, limit = GRAPH_CONTEXT_ENTITY_LIMIT, options = {}) {
    const terms = buildRagSearchTerms(queryText, 20);
    if (terms.length === 0) return [];
    const scopeFilter = buildGraphEntityScopeSql(options.scope);
    const access = buildGraphEntityAccessFilter(options.user || userId, 'e');
    const lookupTerms = [...new Set(terms.map(normalizeEntityName).filter(Boolean))].slice(0, 8);
    if (!lookupTerms.length) return [];
    const nameClauses = [];
    const aliasClauses = [];
    const likeParams = [];
    lookupTerms.forEach(term => {
        const escaped = term.replace(/[!%_]/g, '!$&');
        likeParams.push(`%${escaped}%`);
        nameClauses.push("e.normalized_name LIKE ? ESCAPE '!'");
        aliasClauses.push("alias.normalized_alias LIKE ? ESCAPE '!'");
    });
    const aliasAccess = buildGraphEntityAccessFilter(options.user || userId, 'alias');
    const read = options.read || createKnowledgeReadBudget(3500, options.signal);
    // 在统计提及和合并别名前截取候选。精确名称与别名命中优先，权限、来源及文档过滤在截取前执行。
    const rows = await read(`
        WITH matched_ids AS (
            SELECT e.id, e.normalized_name = ? AS exact_match FROM knowledge_entities e
            WHERE e.deleted_at IS NULL AND (${nameClauses.join(' OR ')}) AND ${access.sql}
            UNION ALL
            SELECT alias.entity_id AS id, alias.normalized_alias = ? AS exact_match FROM knowledge_entity_aliases alias
            WHERE (${aliasClauses.join(' OR ')}) AND ${aliasAccess.sql}
        ), candidates AS MATERIALIZED (
            SELECT e.id, BOOL_OR(hit.exact_match) AS exact_match
            FROM matched_ids hit JOIN knowledge_entities e ON e.id = hit.id
            WHERE e.deleted_at IS NULL AND ${access.sql} AND ${graphEntityEvidenceReadySql('e')} ${scopeFilter.sql}
            GROUP BY e.id
            ORDER BY exact_match DESC, e.evidence_count DESC, e.confidence DESC, e.id ASC LIMIT ?
        )
        SELECT e.*, mention_stats.mention_count, COALESCE(alias_stats.matched_aliases, '') AS matched_aliases
        FROM candidates hit JOIN knowledge_entities e ON e.id = hit.id
        CROSS JOIN LATERAL (
            SELECT COUNT(*) AS mention_count FROM knowledge_entity_mentions m
            JOIN knowledge_docs md ON md.id = m.doc_id
            WHERE m.entity_id = e.id AND COALESCE(m.source_state, 'active') = 'active'
              AND ${graphDocumentReadySql('md')}
        ) mention_stats
        CROSS JOIN LATERAL (
            SELECT STRING_AGG(DISTINCT alias.alias, ' ') AS matched_aliases FROM knowledge_entity_aliases alias
            WHERE alias.entity_id = e.id AND alias.user_id = e.user_id
        ) alias_stats
        ORDER BY hit.exact_match DESC, mention_stats.mention_count DESC, e.evidence_count DESC, e.confidence DESC, e.id ASC
    `, [
        normalizeEntityName(queryText), ...likeParams, ...access.params,
        normalizeEntityName(queryText), ...likeParams, ...aliasAccess.params,
        ...access.params, ...scopeFilter.params, QUERY_ENTITY_CANDIDATE_LIMIT
    ], 3000);
    return (rows || [])
        .map(row => {
            const haystack = `${row.name} ${row.normalized_name} ${row.aliases || ''} ${row.matched_aliases || ''}`.toLowerCase();
            const score = terms.reduce((acc, term) => acc + (haystack.includes(String(term).toLowerCase()) ? Math.min(String(term).length, 6) : 0), 0);
            return { ...row, graphScore: score };
        })
        .filter(row => row.graphScore > 0)
        .sort((a, b) => b.graphScore - a.graphScore || Number(b.mention_count || 0) - Number(a.mention_count || 0))
        .slice(0, limit);
}

async function getGraphContextForQuery(userId, queryText, options = {}) {
    const read = createKnowledgeReadBudget(5000, options.signal);
    const entityLimit = Math.min(50, Math.max(1, Number.parseInt(options.entityLimit, 10) || GRAPH_CONTEXT_ENTITY_LIMIT));
    const entities = await findQueryEntities(userId, queryText, entityLimit, { ...options, read });
    if (!entities.length) return { entities: [], relations: [], chunkIds: [], context: '' };
    const relations = await findGraphClaims({
        read, entityIds: entities.map(entity => entity.id),
        scope: buildGraphRelationScopeSql(options.scope, 'd', 'claim'),
        access: buildGraphRelationAccessFilter(options.user || userId, 'claim'),
        ready: graphDocumentReadySql('d'),
        limit: Math.min(100, Math.max(1, Number.parseInt(options.relationLimit, 10) || GRAPH_CONTEXT_RELATION_LIMIT))
    });
    const chunkIds = [...new Set(relations.map(row => row.source_chunk_id).filter(Boolean))];
    return {
        entities,
        relations,
        chunkIds,
        context: formatGraphContext({ entities, relations })
    };
}

async function queryKnowledgeGraph({ userId, user = null, query, entityLimit = GRAPH_CONTEXT_ENTITY_LIMIT, relationLimit = GRAPH_CONTEXT_RELATION_LIMIT, scope = {} }) {
    const graphContext = await getGraphContextForQuery(userId, query, { entityLimit, relationLimit, scope, user });
    const entities = graphContext.entities;
    const paths = graphContext.relations.map(row => ({
        relationId: row.id,
        source: row.source_name,
        relationType: row.relation_type,
        target: row.target_name,
        confidence: row.confidence,
        docName: row.doc_name || '',
        chunkId: row.source_chunk_id || null,
        description: row.description || '',
        locator: typeof row.locator_json === 'object' ? row.locator_json : (() => {
            try { return JSON.parse(row.locator_json || '{}'); } catch (_) { return {}; }
        })()
    }));
    const sourceDocIds = [...new Set(graphContext.relations.map(row => row.source_doc_id).filter(Boolean))];
    return {
        query: String(query || ''),
        extractionMode: GRAPH_EXTRACTION_MODE,
        qualityNotice: GRAPH_QUALITY_NOTICE,
        entities,
        relations: graphContext.relations,
        paths,
        chunkIds: graphContext.chunkIds,
        sourceDocIds,
        context: graphContext.context,
        answerHint: paths.length
            ? '已找到可解释关系路径，可结合来源文档回答。'
            : '未找到明确关系路径，建议补充资料或使用文本召回。'
    };
}

function formatGraphContext({ entities = [], relations = [] }) {
    if (!entities.length && !relations.length) return '';
    const entityText = entities
        .slice(0, GRAPH_CONTEXT_ENTITY_LIMIT)
        .map(entity => `${entity.name}(${entity.type || 'concept'})`)
        .join('、');
    const relationText = relations
        .slice(0, GRAPH_CONTEXT_RELATION_LIMIT)
        .map((row, index) => `[关系 ${index + 1} | 来源: ${row.doc_name || '知识图谱'}]: ${row.source_name} -${row.relation_type}-> ${row.target_name}${row.description ? `；依据: ${String(row.description).slice(0, 120)}` : ''}${row.excerpt_text ? `；原文: ${String(row.excerpt_text).slice(0, 240)}` : ''}`)
        .join('\n');
    return `\n\n【参考知识图谱信息如下】：\n相关实体：${entityText || '-'}\n${relationText}\n请结合上述实体关系与知识库引用回答；如果实体关系不足以支撑结论，请明确说明依据不足。\n`;
}

async function mergeEntities({ userId, sourceEntityId, targetEntityId }) {
    const result = await mergeKnowledgeGraphEntities({ userId, sourceEntityId, targetEntityId });
    if (!result) return null;
    const target = await queryOne('SELECT * FROM knowledge_entities WHERE id = ? AND user_id = ?', [result.targetId, userId]);
    if (target) await syncKnowledgeEntityAliases(target);
    return await getEntityGraph({ userId, entityId: result.targetId });
}

async function revertEntityMerge({ userId, auditId }) {
    const restored = await revertKnowledgeGraphEntityMerge({ userId, auditId });
    if (!restored) return null;
    return { ...restored, graph: await getEntityGraph({ userId, entityId: restored.sourceId }) };
}

async function listGraphMergeAudits({ userId, limit = 50 }) {
    return await listKnowledgeGraphMergeAudits({ userId, limit });
}

function graphTrxDeps(trx) {
    return { query: trx.query.bind(trx), queryOne: trx.queryOne.bind(trx), execute: trx.execute.bind(trx) };
}

async function updateRelation({ userId, relationId, patch }) {
    return await transaction(async trx => {
        const trxDeps = graphTrxDeps(trx);
        const current = await trxDeps.queryOne("SELECT * FROM knowledge_relations WHERE id = ? AND user_id = ? AND status IN ('active', 'pending') FOR UPDATE", [relationId, userId]);
        if (!current) return null;
        const explicitStatus = ['active', 'pending'].includes(String(patch.status || '').trim()) ? String(patch.status).trim() : '';
        const isContradiction = patch.stance === 'contradicts';
        const nextStatus = isContradiction ? 'pending' : (explicitStatus || relationStatusForConfidence(patch.confidence ?? current.confidence));
        const nextFrozen = patch.frozen === undefined ? true : patch.frozen === true;
        await trxDeps.execute(
            'UPDATE knowledge_relations SET relation_type = ?, description = ?, confidence = ?, status = ?, origin = \'manual\', frozen = ?, updated_at = ? WHERE id = ? AND user_id = ?',
            [normalizeGraphRelationType(patch.relationType || current.relation_type || 'related_to'), String(patch.description ?? current.description ?? '').slice(0, 1000),
                Math.min(Math.max(Number(patch.confidence ?? current.confidence ?? 0.6), 0), 1), nextStatus, nextFrozen, getBeijingTimestamp(), relationId, userId]
        );
        const updated = await trxDeps.queryOne('SELECT * FROM knowledge_relations WHERE id = ? AND user_id = ?', [relationId, userId]);
        if (updated) {
            // 人工改写关系类型后，旧 claim 的 evidence 不能继续代表新语义；先撤销
            // 旧证据，再以同一来源创建/冻结新的规范断言。
            await rejectGraphClaimEvidenceByRelation(updated.id, trxDeps);
            await upsertGraphClaimEvidence({
                userId, sourceEntityId: updated.source_entity_id, targetEntityId: updated.target_entity_id,
                relationType: updated.relation_type, description: updated.description, confidence: updated.confidence,
                origin: 'manual', legacyRelationId: updated.id, sourceDocId: updated.source_doc_id, sourceChunkId: updated.source_chunk_id,
                snippet: updated.description, extractionMethod: 'manual', extractorVersion: 'manual-v1',
                stance: isContradiction ? 'contradicts' : 'supports'
            }, trxDeps);
            await setGraphClaimManualReview({
                legacyRelationId: updated.id, status: updated.status, confidence: updated.confidence, description: updated.description, frozen: updated.frozen === true
            }, trxDeps);
        }
        return updated;
    });
}

async function deleteRelation({ userId, relationId }) {
    return transaction(async trx => {
        const deleted = Number(await trx.execute("UPDATE knowledge_relations SET status = 'deleted', origin = 'manual', frozen = TRUE, updated_at = ? WHERE id = ? AND user_id = ?", [
            getBeijingTimestamp(), relationId, userId
        ]) || 0) > 0;
        if (deleted) await rejectGraphClaimEvidenceByRelation(relationId, graphTrxDeps(trx));
        return deleted;
    });
}

async function confirmRelation({ userId, relationId }) {
    return await transaction(async trx => {
        const trxDeps = graphTrxDeps(trx);
        const current = await trxDeps.queryOne(`SELECT * FROM knowledge_relations relation
            WHERE relation.id = ? AND relation.user_id = ? AND relation.status = 'pending' AND NOT EXISTS (
                SELECT 1 FROM knowledge_graph_claim_evidence evidence WHERE evidence.legacy_relation_id = relation.id
                    AND evidence.user_id = relation.user_id AND evidence.stance = 'contradicts' AND evidence.source_state = 'active'
            ) FOR UPDATE`, [relationId, userId]);
        if (!current) return null;
        await trxDeps.execute("UPDATE knowledge_relations SET status = 'active', origin = 'manual', frozen = TRUE, confidence = GREATEST(confidence, ?), updated_at = ? WHERE id = ? AND user_id = ?", [
            LOW_CONFIDENCE_THRESHOLD, getBeijingTimestamp(), relationId, userId
        ]);
        const confirmed = await trxDeps.queryOne('SELECT * FROM knowledge_relations WHERE id = ? AND user_id = ?', [relationId, userId]);
        if (confirmed) await setGraphClaimManualReview({ legacyRelationId: confirmed.id, status: 'active', confidence: confirmed.confidence, frozen: true }, trxDeps);
        return confirmed;
    });
}

async function rebuildGraphForDocument({ userId, docId, requireEnabled = false, repair = null }) {
    const { lockGraphRebuild, finishGraphRepair } = require('../repositories/knowledge-graph-repair');
    return transaction(async trx => {
        await limitKnowledgeLockWait(trx);
        const doc = await lockGraphRebuild(trx, { userId, docId, requireEnabled, repair });
        if (!doc) return null;
        const deps = { ...graphTrxDeps(trx), getDocumentName: async () => doc, rebuild: {} };
        const retained = await captureActiveManualGraphSources(trx, userId, docId);
        await clearKnowledgeGraphForDocument(docId, deps);
        await restoreActiveManualGraphSources(trx, userId, retained);
        const result = { docId, entities: 0, relations: 0 };
        let processed = 0;
        for await (const chunks of knowledgeRepository.documentChunkPages(trx, docId)) {
            const batch = await indexKnowledgeGraphBatch({ userId, docId, chunks }, deps);
            processed += chunks.length;
            result.entities += batch.entities;
            result.relations += batch.relations;
        }
        if (!processed || processed !== Number(doc.chunk_count)) throw new Error('分块不完整，请重新索引资料。');
        await refreshGraphEntityEvidenceForDocument(docId, deps);
        await finishGraphRepair(trx, doc, userId, docId);
        return result;
    }, { statementTimeoutMs: 60000 });
}

async function safeIndexKnowledgeGraphForChunks(payload) {
    if (!payload.deferGraphRefresh) return indexKnowledgeGraphForChunks(payload);
    try {
        // 批次内的实体、关系和证据一起提交。失败后允许发布正文，在发布事务中登记补建。
        return await transaction(async trx => {
            await limitKnowledgeLockWait(trx);
            const deps = { ...graphTrxDeps(trx), getDocumentName: async () => ({ name: payload.docName }) };
            const result = await indexKnowledgeGraphForChunks({ ...payload, deps });
            payload.signal?.throwIfAborted();
            return result;
        });
    } catch (error) {
        payload.signal?.throwIfAborted();
        if (error.code === 'KNOWLEDGE_JOB_LEASE_LOST') throw error;
        logger.warn({ code: error.code, stageId: payload.docId }, '暂存图谱写入失败，正文发布时将安排补建');
        return { incomplete: true };
    }
}

module.exports = {
    clearKnowledgeGraphForDocument,
    confirmRelation,
    deleteRelation,
    createKnowledgeGraphMaintenanceRunner,
    extractEntitiesFromText,
    GRAPH_EXTRACTION_MODE,
    GRAPH_QUALITY_NOTICE,
    extractKnowledgeGraph,
    extractRelationsFromText,
    findQueryEntities,
    formatGraphContext,
    getEntityGraph,
    getGraphContextForQuery,
    getGraphSummary,
    getGraphSummaryAsync,
    indexKnowledgeGraphForChunks,
    invalidateKnowledgeGraphSources,
    listEntities,
    listGraphMergeAudits,
    listRelations,
    mergeEntities,
    garbageCollectKnowledgeGraph,
    normalizeEntityName,
    queryKnowledgeGraph,
    refreshGraphEntityEvidenceForDocument,
    rebuildGraphForDocument,
    revertEntityMerge,
    suggestDuplicateEntities,
    safeIndexKnowledgeGraphForChunks,
    updateEntity,
    updateRelation,
    upsertEntity
};
