const { query, queryOne, transaction } = require('../../db/client');
const { getBeijingTimestamp } = require('../../time');
const { logger } = require('../../logger');

const {
    MEMORY_SETTING_KEY,
    MEMORY_STATUS,
    MEMORY_ORIGINS,
    MEMORY_ASSERTED_BY,
    MEMORY_TYPES,
    MEMORY_TYPE_LABELS,
    MIN_MEMORY_CONTENT_CHARS,
    EXTRACTION_TIMEOUT_MS,
    MEMORY_JOB_STATUS,
    clamp,
    normalizeMemoryType,
    normalizeMemoryScope,
    normalizeMemoryOrigin,
    normalizeMemoryAssertedBy,
    normalizeScopeReference,
    normalizeFactKey,
    normalizeMemoryContent,
    normalizeSourceMessageIds,
    parseJsonArray,
    hasSensitiveContent,
    hasUnsafeMemoryInstruction,
    fingerprintMemory,
    legacyFingerprintMemory,
    createMemoryValidationError,
    normalizeOptionalTimestamp,
    normalizeMemoryIds
} = require('./memory-utils');

const { assertRestorable, cancelReplacement, changeStatuses, confirmVersion, conflict, lockCurrent, rescheduleReplacement, retireVersion } = require('./memory-versions');
const { serializeMemory } = require('./memory-serialization');
const { createMemoryExporter } = require('./memory-export');
const { createMemorySnapshotExporter } = require('./memory-export-snapshot');
const {
    extractMemoryCandidatesWithModel,
    extractMemoryCandidatesFromMessages,
    isModelExtractionTimeoutError,
    isModelExtractionCircuitOpen,
    markModelExtractionTimeout,
    clearModelExtractionCooldown
} = require('./memory-extraction');
const { mergeMemoryContent } = require('./memory-merge');
const { shouldIgnoreStaleCandidate } = require('./memory-candidate-policy');
const { ensureMemoryVectorIndex } = require('./memory-vector-index');
const {
    buildLongTermMemoryContextMessage,
    injectLongTermMemoryBeforeLatestUser
} = require('./memory-retrieval');
const { resolveMemoryGovernance } = require('../memory-governance');
const {
    getMemorySummary,
    getMemoryJobSummary,
    getMemoryMergeSuggestions,
    getMemoryQualitySummary,
    invalidateMemoryQualityCache
} = require('./memory-quality');
const {
    getMemoryOutcomeMetrics,
    getMemoryOutcomeReadiness,
    listMemoryOutcomePeriods,
    snapshotMemoryOutcomePeriod,
    createMemoryOutcomeMetricsRunner
} = require('./memory-outcome-metrics');

const {
    isLongTermMemoryEnabled,
    setLongTermMemoryEnabled,
    lockMemoryGateState,
    assertMemoryWriteGate,
    bumpMemoryRevision
} = require('./memory-gate');

const {
    embeddingDimensions,
    maybeGenerateMemoryEmbedding,
    archiveExpiredMemories,
    startLongTermMemoryMaintenanceRunner
} = require('./memory-maintenance');

const {
    recordMemoryUsage,
    compareMemoryRetrievalShadow,
    getMemoryUsage
} = require('./memory-usage');

const {
    getMemorySource,
    revokeMemoriesForSourceMessages,
    revokeMemoriesForSourceSession,
    revokeMemoriesForSourceReference
} = require('./memory-sources');

const { retrieveLongTermMemories } = require('./memory-retrieval-query');
const {
    attachKnowledgeDocumentSource,
    attachMemorySourceEvidence,
    attachWorkflowSource,
    attachWorkspaceSource,
    approveKnowledgeDocumentSourceReview,
    approveWorkflowSourceReview,
    approveWorkspaceSourceReview,
    approveMemorySourceReview,
    markMemoriesForChangedSource,
    markMemoriesForSourceReview,
    refreshMessageSourceFingerprints,
    sourceFingerprint
} = require('./memory-source-fingerprints');

const {
    setRunMemoryExtractionHandler,
    assertJobLease,
    cancelMemoryExtractionJobs,
    enqueueMemoryExtractionJob,
    scheduleMemoryExtraction,
    processMemoryExtractionJobs,
    listMemoryExtractionJobs,
    retryFailedMemoryExtractionJobs,
    cleanupMemoryExtractionJobs
} = require('./memory-jobs');

async function getMemoryRow(userId, memoryId, options = {}) {
    const id = Number.parseInt(memoryId, 10);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const includeDeleted = options.includeDeleted === true;
    return await queryOne(`
        SELECT *
        FROM memories
        WHERE id = ? AND user_id = ?${includeDeleted ? '' : ' AND status != ?'}
    `, includeDeleted ? [id, userId] : [id, userId, MEMORY_STATUS.deleted]);
}

async function getMemoryById(userId, memoryId, options = {}) {
    const row = await getMemoryRow(userId, memoryId, options);
    return row ? serializeMemory(row) : null;
}

function createMemoryGateError(gate) {
    const error = new Error(!gate.enabled ? '长期记忆已关闭。' : '长期记忆状态已变更，请重试。');
    error.code = !gate.enabled ? 'MEMORY_DISABLED' : 'MEMORY_REVISION_CHANGED';
    error.statusCode = 409;
    return error;
}

async function assertLockedMemoryWriteGate(trx, userId, expectedRevision) {
    const gate = await lockMemoryGateState(userId, trx);
    if (!gate.enabled || Number(gate.revision) !== Number(expectedRevision)) {
        throw createMemoryGateError(gate);
    }
    return gate;
}

async function listMemories(userId, options = {}) {
    const status = String(options.status || MEMORY_STATUS.active);
    const type = options.type ? normalizeMemoryType(options.type) : '';
    const limit = Math.max(1, Math.min(Number.parseInt(options.limit, 10) || 100, 500));
    const offset = Math.max(0, Number.parseInt(options.offset, 10) || 0);
    const search = normalizeMemoryContent(options.search || '').slice(0, 120);
    const where = ['user_id = ?'];
    const params = [userId];
    if (status !== 'all') {
        where.push('status = ?');
        params.push(status);
    }
    if (type) {
        where.push('type = ?');
        params.push(type);
    }
    if (search) {
        where.push('(content LIKE ? OR source_session_id LIKE ?)');
        params.push(`%${search}%`, `%${search}%`);
    }
    const rows = await query(`
        SELECT m.*, EXISTS (
            SELECT 1 FROM memory_source_evidence e
            WHERE e.memory_id = m.id AND e.user_id = m.user_id
        ) AS has_source_evidence
        FROM memories m
        WHERE ${where.join(' AND ')}
        ORDER BY
            CASE status WHEN 'active' THEN 0 ELSE 1 END,
            salience DESC,
            COALESCE(last_used_at, updated_at, created_at) DESC,
            m.id DESC
        LIMIT ? OFFSET ?
    `, [...params, limit, offset]);
    const totalRow = await queryOne(`SELECT COUNT(*) AS count FROM memories WHERE ${where.join(' AND ')}`, params);
    const total = Number(totalRow?.count || 0);
    const enabled = await isLongTermMemoryEnabled(userId);
    return {
        enabled,
        total,
        memories: rows.map(serializeMemory)
    };
}

async function upsertMemorySuppression(trx, userId, memory, reason = 'user_forget') {
    const fingerprint = fingerprintMemory(memory.type, memory.content);
    await trx.execute(`
        INSERT INTO memory_suppressions (
            user_id, fingerprint, fingerprint_version, source_session_id, source_message_ids, reason, created_at, released_at, released_by
        ) VALUES (?, ?, 2, ?, COALESCE((
            SELECT jsonb_agg(DISTINCT message_id) FROM memory_source_evidence
            WHERE user_id=? AND memory_id=? AND message_id IS NOT NULL
        ), ?::jsonb), ?, ?, NULL, '')
        ON CONFLICT(user_id, fingerprint) DO UPDATE SET
            fingerprint_version = 2,
            source_session_id = excluded.source_session_id,
            source_message_ids = excluded.source_message_ids,
            reason = excluded.reason,
            created_at = excluded.created_at,
            released_at = NULL,
            released_by = ''
    `, [
        Number(userId),
        fingerprint,
        memory.source_session_id || null,
        Number(userId), memory.id,
        JSON.stringify(parseJsonArray(memory.source_message_ids)),
        String(reason || 'user_forget').slice(0, 80),
        getBeijingTimestamp()
    ]);
    return fingerprint;
}

async function softDeleteMemory(userId, memoryId, options = {}) {
    const id = Number.parseInt(memoryId, 10);
    if (!Number.isSafeInteger(id) || id <= 0) return false;
    invalidateMemoryQualityCache(userId);
    const now = getBeijingTimestamp();
    let deleted = false;
    await transaction(async trx => {
        await lockMemoryGateState(userId, trx);
        const memory = await trx.queryOne(`
            SELECT * FROM memories
            WHERE id = ? AND user_id = ? AND status != ?
            FOR UPDATE
        `, [id, Number(userId), MEMORY_STATUS.deleted]);
        if (!memory) return;
        if (options.requireActive && memory.status !== MEMORY_STATUS.active) throw conflict();
        await cancelReplacement(trx, memory);
        await bumpMemoryRevision(userId, trx);
        if (options.suppress !== false) {
            await upsertMemorySuppression(trx, userId, memory, options.reason || 'user_forget');
        }
        await trx.execute(`
            UPDATE memories
            SET status = ?, revoked_at = ?, revocation_reason = ?, updated_at = ?
            WHERE id = ? AND user_id = ? AND status != ?
        `, [
            MEMORY_STATUS.deleted,
            now,
            String(options.reason || 'user_forget').slice(0, 80),
            now,
            id,
            Number(userId),
            MEMORY_STATUS.deleted
        ]);
        deleted = true;
    });
    return deleted;
}

async function updateMemoryStatus(userId, memoryId, status) {
    if (status === MEMORY_STATUS.deleted) return softDeleteMemory(userId, memoryId);
    return (await changeStatuses(userId, [memoryId], status, true)).updated > 0;
}

async function updateMemoryStatuses(userId, memoryIds = [], status = MEMORY_STATUS.active) {
    if (status !== MEMORY_STATUS.deleted) return changeStatuses(userId, memoryIds, status);
    const ids = normalizeMemoryIds(memoryIds);
    let updated = 0;
    for (const id of ids) if (await softDeleteMemory(userId, id)) updated++;
    return { updated, ids };
}

const legacyExportMemories = createMemoryExporter({ listMemories, getMemorySummary, getTimestamp: getBeijingTimestamp });
const exportMemorySnapshot = createMemorySnapshotExporter({ transaction, serializeMemory, normalizeMemoryType, normalizeMemoryContent, memoryStatus: MEMORY_STATUS, isLongTermMemoryEnabled, getTimestamp: getBeijingTimestamp });
const exportMemories = async (userId, options = {}) => options.snapshot === true ? await exportMemorySnapshot(userId, options) : await legacyExportMemories(userId, options);

async function updateMemory(userId, memoryId, updates = {}, options = {}) {
    invalidateMemoryQualityCache(userId);
    const writeGate = await assertMemoryWriteGate(userId);
    if (!writeGate.allowed) throw createMemoryGateError(writeGate.gate);
    const existing = await getMemoryRow(userId, memoryId);
    if (!existing) return null;
    const hasContent = Object.prototype.hasOwnProperty.call(updates, 'content');
    const content = hasContent ? normalizeMemoryContent(updates.content) : existing.content;
    if (content.length < MIN_MEMORY_CONTENT_CHARS) {
        throw createMemoryValidationError('Memory content is too short');
    }
    if (hasSensitiveContent(content) || hasUnsafeMemoryInstruction(content)) {
        throw createMemoryValidationError('Sensitive or instruction-like content cannot be stored as long-term memory', 'UNSAFE_MEMORY');
    }
    const type = Object.prototype.hasOwnProperty.call(updates, 'type') ? normalizeMemoryType(updates.type) : normalizeMemoryType(existing.type);
    const scope = Object.prototype.hasOwnProperty.call(updates, 'scope') ? normalizeMemoryScope(updates.scope) : normalizeMemoryScope(existing.scope);
    const scopeReference = Object.prototype.hasOwnProperty.call(updates, 'scopeReference')
        ? normalizeScopeReference(updates.scopeReference)
        : normalizeScopeReference(existing.scope_reference);
    const projectId = Object.prototype.hasOwnProperty.call(updates, 'projectId')
        ? normalizeScopeReference(updates.projectId)
        : normalizeScopeReference(existing.project_id);
    const factKey = Object.prototype.hasOwnProperty.call(updates, 'factKey')
        ? normalizeFactKey(updates.factKey, type, content)
        : normalizeFactKey(existing.fact_key, type, content);
    const salience = Object.prototype.hasOwnProperty.call(updates, 'salience')
        ? clamp(updates.salience, 0, 1, Number(existing.salience || 0.5))
        : Number(existing.salience || 0.5);
    const confidence = Object.prototype.hasOwnProperty.call(updates, 'confidence')
        ? clamp(updates.confidence, 0, 1, Number(existing.confidence || 0.6))
        : Number(existing.confidence || 0.6);
    const status = Object.prototype.hasOwnProperty.call(updates, 'status') && Object.values(MEMORY_STATUS).includes(updates.status)
        ? updates.status
        : existing.status;
    if (status === MEMORY_STATUS.deleted) {
        throw createMemoryValidationError('Use delete endpoint to remove a memory');
    }
    if (status === MEMORY_STATUS.active) assertRestorable(existing);
    if (status !== existing.status && !['active', 'disabled'].includes(status)) throw conflict();
    if (existing.status === MEMORY_STATUS.reviewRequired && status !== existing.status) throw conflict();
    if (existing.revocation_reason?.startsWith('source_missing:')) assertRestorable(existing);
    const expiresAt = Object.prototype.hasOwnProperty.call(updates, 'expiresAt') || Object.prototype.hasOwnProperty.call(updates, 'expires_at')
        ? normalizeOptionalTimestamp(updates.expiresAt ?? updates.expires_at)
        : existing.expires_at;
    const validFrom = Object.prototype.hasOwnProperty.call(updates, 'validFrom') || Object.prototype.hasOwnProperty.call(updates, 'valid_from')
        ? normalizeOptionalTimestamp(updates.validFrom ?? updates.valid_from)
        : existing.valid_from;
    const now = getBeijingTimestamp();
    const embedding = hasContent && content !== existing.content
        ? (options.skipEmbedding ? null : await maybeGenerateMemoryEmbedding(content, userId, options.user || null))
        : existing.embedding;
    const revisionChanged = content !== existing.content
        || type !== normalizeMemoryType(existing.type)
        || factKey !== normalizeFactKey(existing.fact_key, existing.type, existing.content);
    const checkEdit = async trx => {
        await assertLockedMemoryWriteGate(trx, userId, writeGate.gate.revision);
        const row = await lockCurrent(trx, existing, options.requireActive);
        if (row.revocation_reason === 'superseded' || row.superseded_at) throw conflict();
        if (status === MEMORY_STATUS.active) {
            assertRestorable(row);
            if (row.status !== status || type !== row.type || factKey !== row.fact_key || scope !== row.scope
                || scopeReference !== (row.scope_reference || '') || projectId !== (row.project_id || '')) {
                await confirmVersion(trx, { ...row, type, scope, scope_reference: scopeReference, project_id: projectId, fact_key: factKey, valid_from: validFrom }, now);
            }
        }
        if (existing.status === 'active' && status !== 'active') await cancelReplacement(trx, row);
        else if (!revisionChanged && row.supersedes_id && validFrom !== row.valid_from) await rescheduleReplacement(trx, row, validFrom, now);
        await bumpMemoryRevision(userId, trx);
    };
    if (revisionChanged) {
        const updated = await transaction(async trx => {
            await checkEdit(trx);
            const replacingActive = status === 'active' && existing.status === 'active';
            const prior = replacingActive ? await retireVersion(trx, existing, validFrom, now)
                : existing.status === 'pending' ? existing.supersedes_id : existing.id;
            const inserted = await trx.queryOne(`
                INSERT INTO memories (
                    user_id, scope, scope_reference, project_id, type, governance_class, retention_mode,
                    sensitive, origin, asserted_by, fact_key, supersedes_id, review_return_status, content, embedding, embedding_status,
                    embedding_dimensions, search_content, salience, confidence, source_session_id, source_message_ids,
                    status, valid_from, expires_at, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
            `, [
                Number(userId), scope, scopeReference, projectId, type,
                existing.governance_class || 'fact', existing.retention_mode || 'persistent',
                existing.sensitive === true || existing.sensitive === 1,
                normalizeMemoryOrigin(existing.origin), normalizeMemoryAssertedBy(existing.asserted_by),
                factKey, prior, existing.review_return_status, content, embedding, embedding ? 'ready' : 'lexical_ready', embeddingDimensions(embedding), content,
                salience, confidence, existing.source_session_id || null,
                JSON.stringify(parseJsonArray(existing.source_message_ids)), status, validFrom, expiresAt, now, now
            ]);
            await trx.execute(`
                INSERT INTO memory_source_evidence (
                    memory_id, user_id, session_id, message_id, source_kind, source_ref, source_fingerprint, asserted_by, evidence_excerpt,
                    review_required_at, reviewed_at, reviewed_by_user_id, created_at
                )
                SELECT ?, user_id, session_id, message_id, source_kind, source_ref, source_fingerprint, asserted_by, evidence_excerpt,
                       review_required_at, reviewed_at, reviewed_by_user_id, ?
                FROM memory_source_evidence WHERE memory_id = ? AND user_id = ?
                ON CONFLICT(memory_id, message_id) DO NOTHING
            `, [inserted.id, now, existing.id, Number(userId)]);
            if (!replacingActive) await trx.execute(`
                UPDATE memories
                SET status = ?, revocation_reason = ?, updated_at = ?
                WHERE id = ? AND user_id = ?
            `, [MEMORY_STATUS.disabled, 'superseded', now, existing.id, Number(userId)]);
            return inserted;
        });
        return serializeMemory(updated);
    }
    const updated = await transaction(async trx => {
        await checkEdit(trx);
        await trx.execute(`
            UPDATE memories
            SET scope = ?,
                scope_reference = ?,
                project_id = ?,
                type = ?,
                fact_key = ?,
                content = ?,
                embedding = ?,
                embedding_status = ?,
                embedding_dimensions = ?,
                search_content = ?,
                salience = ?,
                confidence = ?,
                status = ?,
                valid_from = ?,
                expires_at = ?,
                updated_at = ?
            WHERE id = ? AND user_id = ?
        `, [
            scope,
            scopeReference,
            projectId,
            type,
            factKey,
            content,
            embedding,
            embedding ? 'ready' : 'lexical_ready',
            embeddingDimensions(embedding),
            content,
            salience,
            confidence,
            status,
            validFrom,
            expiresAt,
            now,
            existing.id,
            userId
        ]);
        return await trx.queryOne('SELECT * FROM memories WHERE id = ? AND user_id = ?', [existing.id, userId]);
    });
    return serializeMemory(updated);
}

async function mergeMemories(userId, targetId, sourceId, options = {}) {
    const normalizedTargetId = Number.parseInt(targetId, 10);
    const normalizedSourceId = Number.parseInt(sourceId, 10);
    if (!Number.isSafeInteger(normalizedTargetId) || !Number.isSafeInteger(normalizedSourceId) || normalizedTargetId === normalizedSourceId) {
        throw createMemoryValidationError('Invalid memory merge target');
    }
    const target = await getMemoryRow(userId, normalizedTargetId);
    const source = await getMemoryRow(userId, normalizedSourceId);
    if (!target || !source) return null;
    if (normalizeMemoryType(target.type) !== normalizeMemoryType(source.type)) {
        throw createMemoryValidationError('Only memories of the same type can be merged');
    }
    if (normalizeMemoryScope(target.scope) !== normalizeMemoryScope(source.scope)
        || normalizeScopeReference(target.scope_reference) !== normalizeScopeReference(source.scope_reference)
        || normalizeScopeReference(target.project_id) !== normalizeScopeReference(source.project_id)) {
        throw createMemoryValidationError('Only memories in the same scope can be merged', 'MEMORY_SCOPE_MISMATCH');
    }
    const writeGate = await assertMemoryWriteGate(userId);
    if (!writeGate.allowed) throw createMemoryGateError(writeGate.gate);
    const now = getBeijingTimestamp();
    const content = mergeMemoryContent(target, source);
    if (hasSensitiveContent(content) || hasUnsafeMemoryInstruction(content)) {
        throw createMemoryValidationError('Sensitive or instruction-like content cannot be stored as long-term memory', 'UNSAFE_MEMORY');
    }
    const sourceMessageIds = [...new Set([
        ...parseJsonArray(target.source_message_ids),
        ...parseJsonArray(source.source_message_ids)
    ])].slice(-20);
    const embedding = options.skipEmbedding
        ? (content === target.content ? target.embedding : null)
        : await maybeGenerateMemoryEmbedding(content, userId, options.user || null);

    await transaction(async (trx) => {
        await assertLockedMemoryWriteGate(trx, userId, writeGate.gate.revision);
        await lockCurrent(trx, target, true);
        await lockCurrent(trx, source, true);
        if (target.superseded_at || source.superseded_at) throw conflict();
        await bumpMemoryRevision(userId, trx);
        await trx.execute(`
            UPDATE memories
            SET content = ?, search_content = ?,
                embedding = ?,
                embedding_status = ?,
                embedding_dimensions = ?,
                salience = ?,
                confidence = ?,
                source_session_id = COALESCE(source_session_id, ?),
                source_message_ids = ?,
                updated_at = ?
            WHERE id = ? AND user_id = ?
        `, [
            content, content,
            embedding,
            embedding ? 'ready' : 'lexical_ready',
            embeddingDimensions(embedding),
            Math.max(Number(target.salience || 0), Number(source.salience || 0)),
            Math.max(Number(target.confidence || 0), Number(source.confidence || 0)),
            source.source_session_id || null,
            JSON.stringify(sourceMessageIds),
            now,
            target.id,
            userId
        ]);
        await trx.execute(`
                INSERT INTO memory_source_evidence (
                memory_id, user_id, session_id, message_id, source_kind, source_ref, source_fingerprint, asserted_by, evidence_excerpt,
                review_required_at, reviewed_at, reviewed_by_user_id, created_at
            )
            SELECT ?, user_id, session_id, message_id, source_kind, source_ref, source_fingerprint, asserted_by, evidence_excerpt,
                   review_required_at, reviewed_at, reviewed_by_user_id, ?
            FROM memory_source_evidence WHERE memory_id = ? AND user_id = ?
            ON CONFLICT(memory_id, message_id) DO NOTHING
        `, [target.id, now, source.id, Number(userId)]);
        await trx.execute(`
            UPDATE memories
            SET status = ?, updated_at = ?
            WHERE id = ? AND user_id = ?
        `, [MEMORY_STATUS.deleted, now, source.id, userId]);
    });

    invalidateMemoryQualityCache(userId);
    const updatedTarget = await queryOne('SELECT * FROM memories WHERE id = ? AND user_id = ?', [target.id, userId]);
    return {
        merged: true,
        target: serializeMemory(updatedTarget),
        deletedSourceId: source.id
    };
}

async function findSimilarMemory(userId, type, content, factKey = '', scope = {}, executor = { query }) {
    const fingerprint = fingerprintMemory(type, content);
    const normalizedScope = normalizeMemoryScope(scope.scope);
    const scopeReference = normalizeScopeReference(scope.scopeReference || scope.scope_reference);
    const projectId = normalizeScopeReference(scope.projectId || scope.project_id);
    const rows = await executor.query(`
        SELECT *
        FROM memories
        WHERE user_id = ? AND type = ? AND status = ? AND superseded_at IS NULL
          AND scope = ?
          AND COALESCE(scope_reference, '') = ?
          AND COALESCE(project_id, '') = ?
        ORDER BY updated_at DESC, id DESC
    `, [userId, type, MEMORY_STATUS.active, normalizedScope, scopeReference, projectId]);
    const exact = rows.find(row => fingerprintMemory(row.type, row.content) === fingerprint) || null;
    const sameFact = factKey
        ? rows.find(row => String(row.fact_key || '') === String(factKey) && !exact) || null
        : null;
    return { exact, sameFact };
}

async function areCandidateSourcesActive(userId, candidate = {}, origin = MEMORY_ORIGINS.automatic) {
    if (![MEMORY_ORIGINS.automatic, MEMORY_ORIGINS.learning].includes(normalizeMemoryOrigin(origin))) return true;
    const sessionId = normalizeScopeReference(candidate.sourceSessionId || candidate.source_session_id);
    if (sessionId) {
        const session = await queryOne('SELECT id FROM sessions WHERE id = ? AND user_id = ? AND deleted_at IS NULL', [sessionId, Number(userId)]);
        if (!session) return false;
    }
    const sourceMessageIds = normalizeSourceMessageIds(candidate.sourceMessageIds);
    if (!sourceMessageIds.length) return true;
    const row = await queryOne(`
        SELECT COUNT(*) AS count
        FROM messages
        WHERE user_id = ? AND deleted_at IS NULL AND id IN (${sourceMessageIds.map(() => '?').join(',')})
    `, [Number(userId), ...sourceMessageIds]);
    return Number(row?.count || 0) === sourceMessageIds.length;
}

async function findActiveMemorySuppression(userId, fingerprint, candidate, legacy) {
    const sessionId = normalizeScopeReference(candidate.sourceSessionId || candidate.source_session_id);
    const ids = normalizeSourceMessageIds(candidate.sourceMessageIds);
    return queryOne(`
        SELECT id FROM memory_suppressions
        WHERE user_id = ? AND released_at IS NULL AND (
            fingerprint = ? OR (fingerprint_version = 1 AND fingerprint = ?) OR
            (? <> '' AND source_session_id = ? AND source_message_ids::jsonb = '[]'::jsonb) OR
            EXISTS (SELECT 1 FROM jsonb_array_elements_text(source_message_ids::jsonb) AS src(id)
                    WHERE src.id = ANY(?::text[]))
        ) ORDER BY id DESC LIMIT 1
    `, [userId, fingerprint, legacy, sessionId, sessionId, ids.map(String)]);
}

async function ignoredSource(userId, type, content, candidate, factKey, scope, scopeReference, projectId) {
    const ids = normalizeSourceMessageIds(candidate.sourceMessageIds);
    const runId = String(candidate.sourceRunId || '');
    if (!ids.length && !runId) return false;
    const duplicate = await queryOne(`SELECT 1 FROM memories m
        WHERE user_id=? AND type=? AND scope=? AND COALESCE(scope_reference,'')=? AND COALESCE(project_id,'')=?
        AND status IN ('disabled','review_required') AND (fact_key=? OR content=?)
        AND (EXISTS (SELECT 1 FROM memory_source_evidence e WHERE e.memory_id=m.id
                    AND (e.message_id=ANY(?::bigint[]) OR (e.source_kind='agent_run' AND e.source_ref=?)))
            OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(m.source_message_ids::jsonb) ids(id) WHERE id=ANY(?::text[])))
        LIMIT 1`,
    [userId, type, scope, scopeReference, projectId, factKey, content, ids, 'agent_run:' + runId, ids.map(String)]);
    return Boolean(duplicate);
}

async function writeMemoryEvidence(trx, memoryId, userId, candidate = {}, origin = MEMORY_ORIGINS.automatic, assertedBy = MEMORY_ASSERTED_BY.user) {
    const sourceMessageIds = normalizeSourceMessageIds(candidate.sourceMessageIds);
    const sessionId = String(candidate.sourceSessionId || '').trim() || null;
    const excerpts = new Map((Array.isArray(candidate.sourceEvidence) ? candidate.sourceEvidence : [])
        .map(item => [Number(item?.messageId ?? item?.message_id), normalizeMemoryContent(item?.excerpt || item?.evidenceExcerpt || '').slice(0, 400)])
        .filter(([messageId, excerpt]) => Number.isSafeInteger(messageId) && messageId > 0 && excerpt));
    if (origin === MEMORY_ORIGINS.learning && candidate.sourceRunId) {
        const run = await trx.queryOne('SELECT id, session_id FROM agent_runs WHERE id=? AND user_id=? AND deleted_at IS NULL',
            [candidate.sourceRunId, Number(userId)]);
        if (!run || (run.session_id || null) !== sessionId) throw conflict('学习来源已变化，请重新选择任务。');
        await trx.execute(`INSERT INTO memory_source_evidence
            (memory_id,user_id,session_id,source_kind,source_ref,asserted_by,created_at)
            VALUES (?,?,?,'agent_run',?,?,?) ON CONFLICT DO NOTHING`,
        [Number(memoryId),Number(userId),sessionId,'agent_run:' + run.id,assertedBy,getBeijingTimestamp()]);
    }
    if (sourceMessageIds.length === 0) return;
    const sourceRows = await trx.query(`
        SELECT id, content FROM messages
        WHERE user_id = ? AND id IN (${sourceMessageIds.map(() => '?').join(',')}) AND deleted_at IS NULL
    `, [Number(userId), ...sourceMessageIds]);
    const contentById = new Map(sourceRows.map(row => [Number(row.id), String(row.content || '')]));
    for (const messageId of sourceMessageIds) {
        const ref = `message:${messageId}`;
        await trx.execute(`
            INSERT INTO memory_source_evidence (
                memory_id, user_id, session_id, message_id, source_kind, source_ref, source_fingerprint, asserted_by, evidence_excerpt, review_required_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
            ON CONFLICT(memory_id, message_id) DO UPDATE SET
                session_id = COALESCE(excluded.session_id, memory_source_evidence.session_id),
                source_kind = excluded.source_kind,
                source_ref = excluded.source_ref,
                source_fingerprint = excluded.source_fingerprint,
                asserted_by = excluded.asserted_by,
                evidence_excerpt = CASE
                    WHEN excluded.evidence_excerpt <> '' THEN excluded.evidence_excerpt
                    ELSE memory_source_evidence.evidence_excerpt
                END
        `, [
            Number(memoryId),
            Number(userId),
            sessionId,
            messageId,
            'message',
            ref,
            sourceFingerprint({ sourceKind: 'message', sourceRef: ref, content: contentById.get(messageId) || '' }),
            normalizeMemoryAssertedBy(assertedBy),
            excerpts.get(messageId) || '',
            getBeijingTimestamp()
        ]);
    }
}

async function stagePendingMemory(userId, candidate, options, fields = {}) {
    const now = getBeijingTimestamp();
    const row = await transaction(async trx => {
        const lockedGate = await lockMemoryGateState(userId, trx);
        if (!lockedGate.enabled || lockedGate.revision !== Number(options.memoryRevision || 0)) {
            const error = new Error('记忆写入门禁状态已变化。');
            error.code = !lockedGate.enabled ? 'MEMORY_DISABLED' : 'MEMORY_REVISION_CHANGED';
            throw error;
        }
        await assertJobLease(trx, options.lease);
        const versions = await trx.query(`SELECT * FROM memories
            WHERE user_id=? AND type=? AND fact_key=? AND status IN ('active','pending')
              AND scope=? AND COALESCE(scope_reference,'')=? AND COALESCE(project_id,'')=? AND superseded_at IS NULL
            ORDER BY id DESC FOR UPDATE`, [Number(userId), fields.type, fields.factKey, fields.scope, fields.scopeReference, fields.projectId]);
        const current = versions.find(item => item.status === 'active');
        const pending = versions.find(item => item.status === 'pending');
        const latest = pending || current;
        if (latest && fingerprintMemory(latest.type, latest.content) === fingerprintMemory(fields.type, fields.content)) {
            if (pending) await writeMemoryEvidence(trx, pending.id, userId, candidate, fields.origin, fields.assertedBy);
            return { id: latest.id, deduped: true };
        }
        if (shouldIgnoreStaleCandidate(latest, candidate, fields.origin)) return { stale: true };
        if (pending) await trx.execute("UPDATE memories SET status='disabled', revocation_reason='superseded', updated_at=? WHERE id=?", [now,pending.id]);
        const inserted = await trx.queryOne(`
            INSERT INTO memories (
                user_id, scope, scope_reference, project_id, type, governance_class, retention_mode,
                sensitive, origin, asserted_by, fact_key, supersedes_id, content, embedding, embedding_dimensions, embedding_status,
                search_content, salience, confidence, source_session_id, source_message_ids,
                status, valid_from, expires_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, FALSE, ?, ?, ?, ?, ?, NULL, 0, 'lexical_ready', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            RETURNING id
        `, [
            Number(userId),
            fields.scope,
            fields.scopeReference,
            fields.projectId,
            fields.type,
            fields.governance.category,
            fields.governance.retentionMode,
            fields.origin,
            fields.assertedBy,
            fields.factKey,
            current?.id || null,
            fields.content,
            fields.content,
            fields.salience,
            fields.confidence,
            candidate.sourceSessionId || null,
            JSON.stringify(fields.sourceMessageIds),
            MEMORY_STATUS.pending,
            normalizeOptionalTimestamp(candidate.validFrom || candidate.valid_from) || now,
            candidate.expiresAt || null,
            now,
            now
        ]);
        await writeMemoryEvidence(trx, inserted.id, userId, candidate, fields.origin, fields.assertedBy);
        return inserted;
    });
    invalidateMemoryQualityCache(userId);
    if (row.stale || row.deduped) return { skipped: true, id: row.id, deduped: Boolean(row.deduped), reason: row.stale ? 'newer_memory_exists' : 'duplicate' };
    return { staged: true, id: row?.id, deduped: row?.deduped === true, reason: 'confirmation_required' };
}

async function upsertMemory(userId, candidate, options = {}) {
    const content = normalizeMemoryContent(candidate.content);
    if (content.length < MIN_MEMORY_CONTENT_CHARS || hasSensitiveContent(content) || hasUnsafeMemoryInstruction(content)) {
        return { skipped: true, reason: 'invalid_or_sensitive' };
    }
    const gate = await assertMemoryWriteGate(userId, options);
    if (!gate.allowed) return { skipped: true, reason: gate.reason };
    const type = normalizeMemoryType(candidate.type);
    const origin = normalizeMemoryOrigin(candidate.origin || options.origin);
    const assertedBy = normalizeMemoryAssertedBy(candidate.assertedBy || options.assertedBy,
        origin === MEMORY_ORIGINS.learning ? MEMORY_ASSERTED_BY.system : MEMORY_ASSERTED_BY.user);
    if (options.requireActiveSources === true && !(await areCandidateSourcesActive(userId, candidate, origin))) {
        return { skipped: true, reason: 'source_revoked' };
    }
    const governance = await resolveMemoryGovernance(userId, {
        type,
        category: candidate.governanceClass || candidate.category,
        content,
        retentionMode: candidate.retentionMode,
        origin,
        explicit: origin === MEMORY_ORIGINS.explicit
    }, options);
    const scope = normalizeMemoryScope(candidate.scope);
    const scopeReference = normalizeScopeReference(candidate.scopeReference || candidate.scope_reference);
    const projectId = normalizeScopeReference(candidate.projectId || candidate.project_id);
    const salience = clamp(candidate.salience, 0, 1, 0.5);
    const confidence = clamp(candidate.confidence, 0, 1, 0.6);
    const sourceMessageIds = normalizeSourceMessageIds(candidate.sourceMessageIds);
    const factKey = normalizeFactKey(candidate.factKey || candidate.fact_key, type, content);
    const validFrom = normalizeOptionalTimestamp(candidate.validFrom || candidate.valid_from) || getBeijingTimestamp();
    const pending = governance.reason === 'confirmation_required' && options.stagePending === true;
    if (!governance.allowed && !pending) return { skipped: true, reason: governance.reason || 'memory_policy_blocked' };
    const fingerprint = fingerprintMemory(type, content);
    const suppression = await findActiveMemorySuppression(userId, fingerprint, candidate, legacyFingerprintMemory(type, content));
    const explicit = origin === MEMORY_ORIGINS.explicit && options.confirmed === true;
    if (!explicit && suppression) return { skipped: true, reason: 'suppressed_by_user' };
    if (!explicit && await ignoredSource(userId, type, content, candidate, factKey, scope, scopeReference, projectId)) {
        return { skipped: true, reason: 'source_inactive' };
    }
    if (pending) return stagePendingMemory(userId, candidate, { ...options, memoryRevision: gate.gate.revision }, {
        type, origin, assertedBy, governance, scope, scopeReference, projectId,
        salience, confidence, sourceMessageIds, factKey, content
    });
    const now = getBeijingTimestamp();
    const similar = await findSimilarMemory(userId, type, content, factKey, {
        scope,
        scopeReference,
        projectId
    });
    const existing = similar.exact;

    const embedding = existing || options.skipEmbedding ? null : await maybeGenerateMemoryEmbedding(content, userId, options.user || null);
    const dimensions = embeddingDimensions(embedding);
    const finalGate = await assertMemoryWriteGate(userId, { ...options, memoryRevision: gate.gate.revision });
    if (!finalGate.allowed) return { skipped: true, reason: finalGate.reason };
    const result = await transaction(async trx => {
        const lockedGate = await lockMemoryGateState(userId, trx);
        if (!lockedGate.enabled || lockedGate.revision !== gate.gate.revision) {
            const error = new Error('记忆写入门禁状态已变化。');
            error.code = !lockedGate.enabled ? 'MEMORY_DISABLED' : 'MEMORY_REVISION_CHANGED';
            throw error;
        }
        await assertJobLease(trx, options.lease);
        // 用户级门禁锁持有期间重新查重，多个抽取任务不能同时写入相同偏好。
        const current = await findSimilarMemory(userId, type, content, factKey, { scope, scopeReference, projectId }, trx);
        if (current.exact) {
            const item = current.exact;
            const mergedMessageIds = [...new Set([...parseJsonArray(item.source_message_ids), ...sourceMessageIds])].slice(-20);
            await trx.execute(`
                UPDATE memories
                SET salience = ?, confidence = ?, source_message_ids = ?, updated_at = ?
                WHERE id = ? AND user_id = ?
            `, [Math.max(Number(item.salience || 0), salience), Math.max(Number(item.confidence || 0), confidence),
                JSON.stringify(mergedMessageIds), now, item.id, userId]);
            await writeMemoryEvidence(trx, item.id, userId, candidate, origin, assertedBy);
            return { merged: true, id: item.id };
        }
        if (shouldIgnoreStaleCandidate(current.sameFact, candidate, origin)) return { skipped: true, reason: 'newer_memory_exists' };
        if (suppression && origin === MEMORY_ORIGINS.explicit && options.confirmed === true) {
            await trx.execute(`
                UPDATE memory_suppressions
                SET released_at = ?, released_by = ?
                WHERE id = ? AND user_id = ?
            `, [now, 'user', suppression.id, Number(userId)]);
        }
        const prior = await retireVersion(trx, current.sameFact, validFrom, now);
        const inserted = await trx.queryOne(`
            INSERT INTO memories (
                user_id, scope, scope_reference, project_id, type, governance_class, retention_mode,
                sensitive, origin, asserted_by, fact_key, supersedes_id, content, embedding, embedding_status,
                embedding_dimensions, search_content, salience, confidence, source_session_id, source_message_ids,
                status, valid_from, expires_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, FALSE, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            RETURNING id
        `, [
            userId,
            scope,
            scopeReference,
            projectId,
            type,
            governance.category,
            governance.retentionMode,
            origin,
            assertedBy,
            factKey,
            prior || null,
            content,
            embedding,
            embedding ? 'ready' : 'lexical_ready',
            dimensions,
            content,
            salience,
            confidence,
            candidate.sourceSessionId || null,
            JSON.stringify(sourceMessageIds),
            MEMORY_STATUS.active,
            validFrom,
            candidate.expiresAt || null,
            now,
            now
        ]);
        await writeMemoryEvidence(trx, inserted.id, userId, candidate, origin, assertedBy);
        return { inserted: true, id: inserted?.id, supersededId: prior || null };
    });
    invalidateMemoryQualityCache(userId);
    if (dimensions > 0) void ensureMemoryVectorIndex(dimensions).catch(error => logger.warn({ userId, err: error.message }, '长期记忆向量索引检查失败'));
    return result;
}

async function runMemoryExtraction({ userId, sessionId, projectId = '', messageIds = [], user = null, modelCfg = null, memoryRevision, lease } = {}) {
    const ids = normalizeSourceMessageIds(messageIds);
    const gate = await assertMemoryWriteGate(userId, { memoryRevision });
    if (!gate.allowed || ids.length === 0) return { skipped: true, reason: !gate.allowed ? gate.reason : 'missing_context' };
    const placeholders = ids.map(() => '?').join(',');
    const messages = await query(`
        SELECT id, session_id, role, content
        FROM messages
        WHERE user_id = ? AND session_id = ? AND id IN (${placeholders}) AND deleted_at IS NULL
        ORDER BY id ASC
    `, [userId, sessionId, ...ids]);
    let extractor = 'heuristic';
    let candidates = [];
    let modelFallbackReason = null;
    let modelCompleted = false;
    if (modelCfg?.url && !isModelExtractionCircuitOpen(modelCfg)) {
        try {
            const extracted = await extractMemoryCandidatesWithModel(messages, { sessionId, projectId, user, modelCfg });
            candidates = extracted.candidates || [];
            modelCompleted = extracted.completed === true;
            if (!modelCompleted) modelFallbackReason = extracted.reason || 'invalid_response';
            extractor = 'model';
            clearModelExtractionCooldown(modelCfg);
        } catch (err) {
            const timedOut = isModelExtractionTimeoutError(err);
            modelFallbackReason = timedOut ? 'timeout' : 'error';
            if (timedOut) markModelExtractionTimeout(modelCfg);
            const logContext = {
                userId,
                sessionId,
                modelId: modelCfg.id || null,
                timeoutMs: require('../model-timeouts').auxiliaryTimeoutMs(),
                errorCode: err.code || null,
                err: err.message
            };
            if (timedOut) logger.debug(logContext, '长期记忆模型抽取超时，已回退到启发式规则');
            else logger.warn(logContext, '长期记忆模型抽取失败，已回退到启发式规则');
        }
    } else if (modelCfg?.url) {
        modelFallbackReason = 'cooldown';
    }
    // 模型合法返回空候选代表明确“不保存”；只有服务或熔断异常才允许使用
    // 受限的规则兜底。
    if (!modelCompleted && candidates.length === 0) {
        candidates = extractMemoryCandidatesFromMessages(messages, { sessionId, projectId });
        extractor = 'heuristic';
    }
    const startedAt = Date.now();
    const results = [];
    for (const candidate of candidates) {
        if (Date.now() - startedAt > EXTRACTION_TIMEOUT_MS) break;
        results.push(await upsertMemory(userId, candidate, {
            user,
            lease,
            memoryRevision: gate.gate.revision,
            origin: MEMORY_ORIGINS.automatic,
            assertedBy: MEMORY_ASSERTED_BY.user,
            stagePending: true,
            skipEmbedding: true,
            requireActiveSources: true
        }));
    }
    return {
        candidates: candidates.length,
        extractor,
        modelCompleted,
        modelFallbackReason,
        inserted: results.filter(item => item.inserted).length,
        staged: results.filter(item => item.staged).length,
        merged: results.filter(item => item.merged).length,
        skippedCount: results.filter(item => item.skipped).length,
        skipped: results.filter(item => item.skipped).length
    };
}

// 连接后台工作线程
setRunMemoryExtractionHandler(runMemoryExtraction);

module.exports = {
    attachKnowledgeDocumentSource,
    attachMemorySourceEvidence,
    approveKnowledgeDocumentSourceReview,
    approveWorkflowSourceReview,
    approveWorkspaceSourceReview,
    attachWorkflowSource,
    attachWorkspaceSource,
    approveMemorySourceReview,
    MEMORY_SETTING_KEY,
    MEMORY_JOB_STATUS,
    MEMORY_STATUS,
    MEMORY_TYPES,
    MEMORY_TYPE_LABELS,
    buildLongTermMemoryContextMessage,
    archiveExpiredMemories,
    cancelMemoryExtractionJobs,
    cleanupMemoryExtractionJobs,
    compareMemoryRetrievalShadow,
    enqueueMemoryExtractionJob,
    exportMemories,
    extractMemoryCandidatesFromMessages,
    getMemoryJobSummary,
    getMemoryById,
    getMemoryMergeSuggestions,
    getMemoryQualitySummary,
    getMemoryOutcomeMetrics,
    getMemoryOutcomeReadiness,
    getMemorySummary,
    getMemorySource,
    getMemoryUsage,
    injectLongTermMemoryBeforeLatestUser,
    isLongTermMemoryEnabled,
    listMemoryExtractionJobs,
    listMemoryOutcomePeriods,
    listMemories,
    mergeMemories,
    markMemoriesForChangedSource,
    markMemoriesForSourceReview,
    processMemoryExtractionJobs,
    recordMemoryUsage,
    refreshMessageSourceFingerprints,
    retrieveLongTermMemories,
    retryFailedMemoryExtractionJobs,
    revokeMemoriesForSourceMessages,
    revokeMemoriesForSourceReference,
    revokeMemoriesForSourceSession,
    runMemoryExtraction,
    scheduleMemoryExtraction,
    setLongTermMemoryEnabled,
    snapshotMemoryOutcomePeriod,
    createMemoryOutcomeMetricsRunner,
    sourceFingerprint,
    startLongTermMemoryMaintenanceRunner,
    softDeleteMemory,
    updateMemory,
    updateMemoryStatus,
    updateMemoryStatuses,
    upsertMemory
};
