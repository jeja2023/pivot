'use strict';

// 原始资料、图谱、Wiki 与检索缓存之间的失效不能依赖“尽力而为”的散落调用。
// 此模块采用可领取、可重试的 outbox；写资料状态的事务只负责入队，后台负责将
// 同一来源事件投递给所有派生读模型。
const crypto = require('crypto');
const { execute, queryOne, transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { logger } = require('../logger');
const { clearRagCacheForUser } = require('./rag-cache');

const DEFAULT_POLL_MS = 1000;
const DEFAULT_CLAIM_LIMIT = 30;
const MAX_LIFECYCLE_ATTEMPTS = 10;
const CLAIM_TIMEOUT_MS = 90 * 1000;
const GRAPH_INVALIDATING_EVENTS = new Set(['source_deleted', 'source_disabled', 'source_expired', 'source_archived']);

function normalizeId(value) {
    const id = Number.parseInt(value, 10);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function parseJson(value, fallback = {}) {
    if (value && typeof value === 'object') return value;
    try { return JSON.parse(String(value || '')); } catch (_) { return fallback; }
}

function normalizeWorkerId(value = '') {
    return String(value || '').trim().slice(0, 120) || `knowledge-lifecycle-${process.pid}`;
}

function lifecycleEventKey({ legacyDocId, documentId, eventType, payload = {} }) {
    const identity = JSON.stringify({
        legacyDocId: normalizeId(legacyDocId),
        documentId: normalizeId(documentId),
        eventType: String(eventType || '').trim().slice(0, 80),
        versionId: normalizeId(payload?.versionId ?? payload?.version_id),
        sourceHash: String(payload?.sourceHash ?? payload?.source_hash ?? '').slice(0, 160),
        revision: String(payload?.revision ?? payload?.reason ?? '').slice(0, 160)
    });
    return 'sha256:' + crypto.createHash('sha256').update(identity).digest('hex');
}

function knowledgeMemorySourceReference(event = {}) {
    const documentId = normalizeId(event.document_id ?? event.documentId);
    const legacyDocId = normalizeId(event.legacy_doc_id ?? event.legacyDocId);
    return documentId ? `knowledge_document:${documentId}` : legacyDocId ? `knowledge_legacy_document:${legacyDocId}` : '';
}

function knowledgeMemorySourceFingerprintInput(event = {}, payload = {}) {
    const sourceRef = knowledgeMemorySourceReference(event);
    const sourceHash = String(payload?.sourceHash ?? payload?.source_hash ?? '').trim().slice(0, 160);
    const version = String(payload?.versionId ?? payload?.version_id ?? '').trim().slice(0, 80);
    return { sourceKind: 'knowledge_document', sourceRef, content: sourceHash, version };
}

async function enqueueKnowledgeSourceLifecycleEventsBatch(events = [], deps = {}) {
    if (!Array.isArray(events) || events.length === 0) return [];
    const now = getBeijingTimestamp();
    const deduped = new Map();
    for (const item of events) {
        if (!item) continue;
        const safeUserId = normalizeId(item.userId);
        const safeLegacyDocId = normalizeId(item.legacyDocId);
        const safeDocumentId = normalizeId(item.documentId);
        const safeType = String(item.eventType || 'source_changed').trim().slice(0, 80);
        if (!safeUserId || !safeType || (!safeLegacyDocId && !safeDocumentId)) continue;
        const payload = item.payload && typeof item.payload === 'object' ? item.payload : {};
        const eventKey = lifecycleEventKey({
            legacyDocId: safeLegacyDocId,
            documentId: safeDocumentId,
            eventType: safeType,
            payload
        });
        deduped.set(eventKey, {
            id: crypto.randomUUID(),
            eventKey,
            userId: safeUserId,
            legacyDocId: safeLegacyDocId,
            documentId: safeDocumentId,
            eventType: safeType,
            payloadJson: JSON.stringify(payload)
        });
    }
    const items = [...deduped.values()];
    if (items.length === 0) return [];
    const runner = deps.trx || null;
    const insertBatch = async db => {
        const inserted = [];
        for (let offset = 0; offset < items.length; offset += 100) {
            const chunk = items.slice(offset, offset + 100);
            const valuesSql = chunk.map(() => "(?, ?, ?, ?, ?, ?, ?::jsonb, 'pending', 0, ?, ?, ?)").join(', ');
            const params = chunk.flatMap(entry => [
                entry.id,
                entry.eventKey,
                entry.userId,
                entry.legacyDocId,
                entry.documentId,
                entry.eventType,
                entry.payloadJson,
                now,
                now,
                now
            ]);
            const sql = `
                INSERT INTO knowledge_source_lifecycle_outbox (
                    id, event_key, user_id, legacy_doc_id, document_id, event_type, payload_json,
                    status, attempts, available_at, created_at, updated_at
                ) VALUES ${valuesSql}
                ON CONFLICT (event_key) DO UPDATE
                SET payload_json = EXCLUDED.payload_json,
                    status = 'pending', attempts = 0, available_at = EXCLUDED.available_at,
                    locked_by = '', locked_at = NULL, handled_at = NULL, last_error = '',
                    created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at
                RETURNING *
            `;
            if (typeof db.query === 'function') {
                const rows = await db.query(sql, params);
                if (Array.isArray(rows) && rows.length) inserted.push(...rows);
            } else if (chunk.length === 1 && typeof db.queryOne === 'function') {
                const row = await db.queryOne(sql, params);
                if (row) inserted.push(row);
            } else {
                throw new TypeError('事务对象缺少 query/queryOne 方法');
            }
        }
        return inserted;
    };
    if (runner) return await insertBatch(runner);
    const transactionFn = deps.transaction || transaction;
    return await transactionFn(insertBatch);
}

async function enqueueKnowledgeSourceLifecycleEvent({
    userId,
    legacyDocId = null,
    documentId = null,
    eventType = 'source_changed',
    payload = {}
} = {}, deps = {}) {
    const rows = await enqueueKnowledgeSourceLifecycleEventsBatch([{
        userId,
        legacyDocId,
        documentId,
        eventType,
        payload
    }], deps);
    return rows[0] || null;
}

async function claimKnowledgeSourceLifecycleEvents({ workerId = '', limit = DEFAULT_CLAIM_LIMIT } = {}, deps = {}) {
    const claimId = `${normalizeWorkerId(workerId).slice(0, 80)}:${crypto.randomUUID()}`;
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || DEFAULT_CLAIM_LIMIT, 1), 200);
    const now = getBeijingTimestamp();
    const staleBefore = getBeijingTimestamp(new Date(Date.now() - CLAIM_TIMEOUT_MS));
    const maxAttempts = Math.max(1, Number(deps.maxAttempts || MAX_LIFECYCLE_ATTEMPTS));
    const transactionFn = deps.transaction || transaction;
    return await transactionFn(async trx => {
        await trx.execute(`
            UPDATE knowledge_source_lifecycle_outbox
            SET status = CASE WHEN attempts >= ? THEN 'failed' ELSE 'pending' END,
                last_error = CASE WHEN attempts >= ? THEN '生命周期任务已达重试上限，请复核来源状态。' ELSE last_error END,
                locked_at = NULL, locked_by = '', available_at = ?, updated_at = ?
            WHERE id IN (
                SELECT id FROM knowledge_source_lifecycle_outbox
                WHERE (status = 'claimed' AND (locked_at IS NULL OR locked_at < ?))
                   OR (status = 'pending' AND attempts >= ?)
                ORDER BY id LIMIT 200 FOR UPDATE SKIP LOCKED
            )
        `, [maxAttempts, maxAttempts, now, now, staleBefore, maxAttempts]);
        const rows = await trx.query(`
            SELECT * FROM knowledge_source_lifecycle_outbox
            WHERE status = 'pending' AND available_at <= ? AND attempts < ?
            ORDER BY created_at ASC
            LIMIT ? FOR UPDATE SKIP LOCKED
        `, [now, maxAttempts, safeLimit]);
        for (const row of rows) {
            await trx.execute(`
                UPDATE knowledge_source_lifecycle_outbox
                SET status = 'claimed', attempts = attempts + 1, locked_by = ?, locked_at = ?, updated_at = ?
                WHERE id = ?
            `, [claimId, now, now, row.id]);
        }
        return rows.map(row => ({
            ...row,
            attempts: Number(row.attempts || 0) + 1,
            status: 'claimed',
            locked_by: claimId,
            payload: parseJson(row.payload_json, {})
        }));
    });
}

async function completeKnowledgeSourceLifecycleEvent(id, workerId = '', deps = {}) {
    const now = getBeijingTimestamp();
    return await (deps.execute || execute)(`
        UPDATE knowledge_source_lifecycle_outbox
        SET status = 'completed', handled_at = ?, locked_at = NULL, locked_by = '', last_error = '', updated_at = ?
        WHERE id = ? AND status = 'claimed' AND locked_by = ?
    `, [now, now, id, normalizeWorkerId(workerId)]);
}

async function failKnowledgeSourceLifecycleEvent(id, workerId = '', error, deps = {}) {
    const now = getBeijingTimestamp();
    const attempts = Math.max(1, Number(error?.attempts || 1));
    const maxAttempts = Math.max(1, Number(deps.maxAttempts || MAX_LIFECYCLE_ATTEMPTS));
    const exhausted = attempts >= maxAttempts;
    const delayMs = Math.min(5 * 60 * 1000, 1000 * (2 ** Math.min(attempts, 8)));
    const retryAt = getBeijingTimestamp(new Date(Date.now() + delayMs));
    return await (deps.execute || execute)(`
        UPDATE knowledge_source_lifecycle_outbox
        SET status = ?, available_at = ?, locked_at = NULL, locked_by = '',
            last_error = ?, updated_at = ?
        WHERE id = ? AND status = 'claimed' AND locked_by = ?
    `, [
        exhausted ? 'failed' : 'pending',
        exhausted ? now : retryAt,
        String(error?.message || error || 'lifecycle dispatch failed').slice(0, 1000),
        now,
        id,
        normalizeWorkerId(workerId)
    ]);
}

async function handleKnowledgeSourceLifecycleEvent(event, deps = {}) {
    const graph = deps.graph || require('./knowledge-graph');
    const wiki = deps.wiki || require('./knowledge-wiki');
    const clearCache = deps.clearRagCacheForUser || clearRagCacheForUser;
    const payload = event?.payload || parseJson(event?.payload_json, {});
    const eventType = String(event?.event_type || '').trim();
    const legacyDocId = normalizeId(event?.legacy_doc_id);
    const documentId = normalizeId(event?.document_id);
    let graphInvalidated = 0;
    if (eventType === 'graph_repair') {
        // 单独补建派生图谱，不再次触发 Wiki、记忆失效或生成新的资料版本。
        const versionId = normalizeId(payload.versionId);
        if (!legacyDocId || !documentId || !versionId) throw new Error('图谱补建缺少资料版本，请重新索引。');
        const result = await graph.rebuildGraphForDocument({ userId: event.user_id, docId: legacyDocId,
            repair: { documentId, versionId, eventId: event.id, workerId: event.locked_by } });
        if (result) clearCache?.(event.user_id);
        return { repaired: Boolean(result) };
    }
    if (GRAPH_INVALIDATING_EVENTS.has(eventType) && legacyDocId) {
        const result = await graph.invalidateKnowledgeGraphSources({ userId: event.user_id, docId: legacyDocId, reason: eventType }, { ...deps, lifecycle: true });
        graphInvalidated = Number(result?.relations || 0) + Number(result?.mentions || 0);
    }
    if (eventType === 'source_archived' && payload?.supersededByLegacyDocId) {
        // 旧版投影被新版本替代时仅失效旧版图谱与缓存，避免误撤销仍有效文档的记忆或重复标脏 Wiki。
        clearCache?.(event.user_id);
        return { graphInvalidated, wikiResult: { stalePages: 0 }, memoryResult: { reviewed: 0, revoked: 0, skipped: true } };
    }
    if (['source_enabled', 'manual_version_published'].includes(eventType) && legacyDocId) {
        const rebuilt = await graph.rebuildGraphForDocument({ userId: event.user_id, docId: legacyDocId, requireEnabled: true });
        graphInvalidated = Number(rebuilt?.entities || 0) + Number(rebuilt?.relations || 0);
    }
    const wikiResult = await wiki.markWikiPagesStaleForDocument({
        documentId,
        legacyDocId,
        reason: eventType || payload.reason || 'source_changed'
    }, deps);
    const sourceRef = knowledgeMemorySourceReference(event);
    let memoryResult = { reviewed: 0, revoked: 0, skipped: !sourceRef };
    if (sourceRef && event?.user_id) {
        const memory = deps.memory || require('./long-term-memory');
        if (['source_deleted', 'source_archived'].includes(eventType)) {
            memoryResult = await memory.revokeMemoriesForSourceReference(event.user_id, 'knowledge_document', sourceRef, {
                reason: `knowledge_${eventType}`
            });
        } else if (['source_disabled', 'source_expired'].includes(eventType)) {
            memoryResult = await memory.markMemoriesForSourceReview(event.user_id, {
                sourceKind: 'knowledge_document', sourceRef, reason: `knowledge_${eventType}`
            });
        } else {
            const input = knowledgeMemorySourceFingerprintInput(event, payload);
            const fingerprint = memory.sourceFingerprint(input);
            memoryResult = fingerprint
                ? await memory.markMemoriesForChangedSource(event.user_id, {
                    sourceKind: input.sourceKind, sourceRef: input.sourceRef, sourceFingerprint: fingerprint,
                    reason: `knowledge_${eventType || 'source_changed'}`
                })
                : { reviewed: 0, revoked: 0, skipped: true, reason: 'fingerprint_secret_missing' };
        }
    }
    clearCache?.(event.user_id);
    return { graphInvalidated, wikiResult: wikiResult || { stalePages: 0 }, memoryResult };
}

async function dispatchKnowledgeSourceLifecycleBatch({ workerId = '', limit = DEFAULT_CLAIM_LIMIT } = {}, deps = {}) {
    const safeWorkerId = normalizeWorkerId(workerId);
    const events = await claimKnowledgeSourceLifecycleEvents({ workerId: safeWorkerId, limit }, deps);
    let completed = 0;
    for (const event of events) {
        try {
            const result = await handleKnowledgeSourceLifecycleEvent(event, deps);
            if (result?.repaired || await completeKnowledgeSourceLifecycleEvent(event.id, event.locked_by, deps)) completed += 1;
        } catch (error) {
            await failKnowledgeSourceLifecycleEvent(event.id, event.locked_by, {
                message: error?.message || String(error || 'lifecycle dispatch failed'),
                attempts: event.attempts
            }, deps).catch(() => {});
            logger.warn({ err: error?.message || String(error), eventId: event.id, eventType: event.event_type }, '知识来源生命周期事件投递失败');
        }
    }
    return { claimed: events.length, completed };
}

function createKnowledgeSourceLifecycleWorker({ workerId = '', pollIntervalMs = DEFAULT_POLL_MS, logger: log = logger, deps = {} } = {}) {
    const safeWorkerId = normalizeWorkerId(workerId);
    const interval = Math.min(Math.max(Number.parseInt(pollIntervalMs, 10) || DEFAULT_POLL_MS, 250), 60000);
    let timer = null;
    let running = false;
    let inFlight = null;
    const runOnce = async () => {
        if (running) return null;
        running = true;
        try { return await dispatchKnowledgeSourceLifecycleBatch({ workerId: safeWorkerId }, deps); }
        catch (error) { log.warn?.({ err: error.message }, '知识来源生命周期 Worker 执行失败'); return null; }
        finally { running = false; }
    };
    const trackedRun = () => {
        if (inFlight) return inFlight;
        inFlight = Promise.resolve().then(runOnce).finally(() => { inFlight = null; });
        return inFlight;
    };
    return {
        start() {
            if (timer) return { workerId: safeWorkerId, started: true };
            timer = setInterval(() => { void trackedRun(); }, interval);
            timer.unref?.();
            void trackedRun();
            return { workerId: safeWorkerId, started: true };
        },
        async stop() { if (timer) clearInterval(timer); timer = null; if (inFlight) await inFlight; },
        runOnce: trackedRun,
        getRuntimeStatus: () => ({ workerId: safeWorkerId, started: Boolean(timer), running })
    };
}

async function getKnowledgeSourceLifecycleMetrics(userId, { lookbackDays = 30 } = {}, deps = {}) {
    const safeUserId = normalizeId(userId);
    if (!safeUserId) return null;
    const days = Math.min(Math.max(Number.parseInt(lookbackDays, 10) || 30, 1), 3650);
    const row = await (deps.queryOne || queryOne)(`
        SELECT COUNT(*) AS total,
               COUNT(*) FILTER (WHERE status = 'completed') AS completed,
               COUNT(*) FILTER (WHERE status = 'pending' OR status = 'claimed') AS pending,
               COUNT(*) FILTER (WHERE status = 'failed') AS failed,
               COUNT(*) FILTER (WHERE status IN ('pending', 'claimed') AND created_at <= CURRENT_TIMESTAMP - INTERVAL '5 minutes') AS overdue,
               COALESCE(percentile_cont(0.95) WITHIN GROUP (
                   ORDER BY EXTRACT(EPOCH FROM (handled_at - created_at))
               ) FILTER (WHERE status = 'completed' AND handled_at IS NOT NULL), 0) AS p95_seconds
        FROM knowledge_source_lifecycle_outbox
        WHERE user_id = ? AND created_at >= CURRENT_TIMESTAMP - (?::integer * INTERVAL '1 day')
    `, [safeUserId, days]);
    const p95LatencySeconds = Number(row?.p95_seconds || 0);
    const completed = Number(row?.completed || 0);
    const failed = Number(row?.failed || 0);
    const overdue = Number(row?.overdue || 0);
    return {
        lookbackDays: days,
        total: Number(row?.total || 0), completed, pending: Number(row?.pending || 0), failed, overdue,
        p95LatencySeconds,
        slo: {
            targetP95Seconds: 300,
            met: failed || overdue ? false : completed ? p95LatencySeconds <= 300 : null
        }
    };
}

module.exports = {
    createKnowledgeSourceLifecycleWorker,
    enqueueKnowledgeSourceLifecycleEvent,
    enqueueKnowledgeSourceLifecycleEventsBatch,
    getKnowledgeSourceLifecycleMetrics,
    handleKnowledgeSourceLifecycleEvent,
    knowledgeMemorySourceFingerprintInput,
    knowledgeMemorySourceReference,
    lifecycleEventKey
};
