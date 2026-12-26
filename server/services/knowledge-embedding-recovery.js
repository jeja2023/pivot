'use strict';

const { getPgPoolSnapshot } = require('./runtime-diagnostics');
const { poolBusy } = require('./database-poll');
const { isPgStatementTimeout } = require('../db/client');
const { logger } = require('../logger');

const DEFAULT_RECOVERY_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_RECOVERY_MAX_BACKOFF_MS = 60 * 60 * 1000;
let pausedProfile = '';
let pausedUntil = 0;
let failures = 0;

function isEmbeddingRecoveryPaused(profile, now = Date.now()) {
    return pausedProfile === profile && now < pausedUntil;
}

function noteEmbeddingRecoveryResult(profile, success, now = Date.now()) {
    if (success || profile !== pausedProfile) {
        failures = 0;
        pausedUntil = 0;
        pausedProfile = profile;
    }
    if (!success && ++failures >= 3) {
        pausedUntil = computeNextRetryAt(now, failures - 2, DEFAULT_RECOVERY_COOLDOWN_MS, DEFAULT_RECOVERY_MAX_BACKOFF_MS);
    }
}

function computeNextRetryAt(now, attempts, cooldownMs, maxBackoffMs) {
    const base = Math.max(0, Number(cooldownMs) || 0);
    if (!base) return now;
    const cap = Math.max(base, Number(maxBackoffMs) || base);
    const delay = Math.min(cap, base * (2 ** Math.max(0, attempts - 1)));
    return now + delay;
}

// 一页失败资料仍保留旧的更新时间。按主键轮转，避免它们占满下次巡检名额。
function createRecoveryScan(maxBackoffMs) {
    const backoff = new Map();
    let cursor = 0;
    let pageSize = Infinity;
    return {
        backoff,
        reset() { backoff.clear(); cursor = 0; pageSize = Infinity; },
        async readRecoveryPage(query, sql, buildParams, limit, now, candidates) {
            const size = Math.min(limit, pageSize);
            try {
                const rows = await query(sql, [...buildParams(size), cursor, size + 1]);
                pageSize = size === limit ? Infinity : size * 2;
                return this.page(rows, size, now);
            } catch (error) {
                if (!isPgStatementTimeout(error)) throw error;
                // 一轮最多尝试一次重查询。先缩页，单份仍超时才跳到下一份，回绕后再试。
                pageSize = Math.max(1, Math.floor(size / 2));
                if (size === 1) {
                    const ids = await query(`${candidates} AND d.id > ? ORDER BY d.id LIMIT 2`, [cursor]);
                    cursor = ids.length > 1 ? Number(ids[0].id) : 0;
                    logger.warn({ docId: ids[0]?.id, code: error.code }, '向量巡检已暂缓超时资料，下轮检查后续资料');
                }
                throw error;
            }
        },
        page(rows, limit, now) {
            cursor = rows.length > limit ? Number(rows[limit - 1].id) : 0;
            for (const [id, state] of backoff) {
                if (state.nextRetryAt + maxBackoffMs < now) backoff.delete(id);
            }
            return rows.slice(0, limit);
        }
    };
}

function createLexicalReadyScheduler({
    query,
    scheduleKnowledgeDocumentIndexing,
    getSystemEmbeddingConfig = null,
    getEmbeddingProfile = null,
    nowFn = () => Date.now(),
    cooldownMs = DEFAULT_RECOVERY_COOLDOWN_MS,
    maxBackoffMs = DEFAULT_RECOVERY_MAX_BACKOFF_MS
}) {
    const scan = createRecoveryScan(maxBackoffMs);
    let lastProfile = null;
    return async function scheduleLexicalReadyKnowledgeDocuments({ limit = 50 } = {}) {
        const safeLimit = Math.max(1, Math.min(Number.parseInt(limit, 10) || 50, 500));
        let currentProfile = '';
        if (typeof getSystemEmbeddingConfig === 'function') {
            const config = getSystemEmbeddingConfig();
            if (!String(config?.http?.url || '').trim()) {
                return { total: 0, scheduled: 0, alreadyProcessing: 0, skippedBackoff: 0 };
            }
            if (typeof getEmbeddingProfile === 'function') {
                currentProfile = `${String(config?.http?.url || '').trim()}|${getEmbeddingProfile(config)}`;
                if (lastProfile !== null && lastProfile !== currentProfile) {
                    scan.reset();
                }
                lastProfile = currentProfile;
                if (isEmbeddingRecoveryPaused(currentProfile, nowFn())) {
                    return { total: 0, scheduled: 0, alreadyProcessing: 0, skippedBackoff: 0, paused: true };
                }
            }
        }
        const candidates = `
            SELECT d.id, d.user_id
            FROM knowledge_docs d
            WHERE status = 'lexical_ready'
              AND deleted_at IS NULL
              AND index_stage_of IS NULL
              AND status <> 'source_staging'
              AND COALESCE(lifecycle_status, 'published') NOT IN ('archived', 'expired')
              AND source_path IS NOT NULL
              AND source_path != ''`;
        const now = nowFn();
        const rows = await scan.readRecoveryPage(query, `${candidates} AND d.id > ? ORDER BY d.id LIMIT ?`, () => [], safeLimit, now, candidates);
        let scheduled = 0;
        let alreadyProcessing = 0;
        let skippedBackoff = 0;
        for (const row of rows) {
            const docId = Number(row.id);
            const state = scan.backoff.get(docId);
            if (state && now < state.nextRetryAt) {
                skippedBackoff += 1;
                continue;
            }
            const result = await scheduleKnowledgeDocumentIndexing({ docId: row.id, userId: row.user_id, priority: -10, recoverEmbeddings: true });
            if (result.started) {
                scheduled += 1;
                const attempts = (state?.attempts || 0) + 1;
                scan.backoff.set(docId, {
                    attempts,
                    nextRetryAt: computeNextRetryAt(now, attempts, cooldownMs, maxBackoffMs)
                });
            }
            if (result.reason === 'already_processing') alreadyProcessing += 1;
        }
        return { total: rows.length, scheduled, alreadyProcessing, skippedBackoff };
    };
}

// 必须在检查分块前截取文档页。全部向量都已就绪时，游标也要越过本页。
function createEmbeddingProfileScan({ query, manual = false, maxBackoffMs = DEFAULT_RECOVERY_MAX_BACKOFF_MS }) {
    const scan = createRecoveryScan(maxBackoffMs);
    let lastProfile = null;
    const candidates = manual ? `
        SELECT d.id, d.user_id FROM knowledge_docs d
        JOIN knowledge_documents product ON product.id = d.product_document_id AND product.deleted_at IS NULL
        JOIN knowledge_sources source ON source.id = product.source_id AND source.deleted_at IS NULL
        WHERE source.kind = 'manual' AND product.lifecycle_status = 'published' AND product.legacy_doc_id = d.id
          AND d.deleted_at IS NULL AND d.index_stage_of IS NULL AND d.status IN ('ready', 'lexical_ready')
    ` : `
        SELECT d.id, d.user_id FROM knowledge_docs d
        WHERE d.status = 'ready' AND d.deleted_at IS NULL AND d.index_stage_of IS NULL
          AND COALESCE(d.lifecycle_status, 'published') NOT IN ('archived', 'expired')
          AND d.source_path IS NOT NULL AND d.source_path != ''
    `;
    return {
        backoff: scan.backoff,
        async readProfilePage({ profileKey, expected, limit, now }) {
            if (lastProfile !== profileKey) scan.reset();
            lastProfile = profileKey;
            return scan.readRecoveryPage(query, `
                SELECT page.id, page.user_id, CASE WHEN row_number() OVER (ORDER BY page.id) <= ? THEN (
                    SELECT TRUE FROM knowledge_chunks chunk WHERE chunk.doc_id = page.id
                      AND (chunk.embedding IS NULL OR COALESCE(chunk.embedding_profile, '') <> ?)
                    LIMIT 1
                ) IS TRUE ELSE FALSE END AS needs_embedding
                FROM (${candidates} AND d.id > ? ORDER BY d.id LIMIT ?) page
                ORDER BY page.id
            `, size => [size, expected], limit, now, candidates);
        }
    };
}

function createEmbeddingProfileMismatchScheduler({
    query,
    scheduleKnowledgeDocumentIndexing,
    getSystemEmbeddingConfig,
    getEmbeddingProfile,
    nowFn = () => Date.now(),
    cooldownMs = DEFAULT_RECOVERY_COOLDOWN_MS,
    maxBackoffMs = DEFAULT_RECOVERY_MAX_BACKOFF_MS
}) {
    const scan = createEmbeddingProfileScan({ query, maxBackoffMs });
    return async function scheduleEmbeddingProfileMismatchedDocuments({ limit = 50 } = {}) {
        const safeLimit = Math.max(1, Math.min(Number.parseInt(limit, 10) || 50, 500));
        const config = getSystemEmbeddingConfig();
        if (!String(config?.http?.url || '').trim()) {
            return { scanned: 0, scheduled: 0, upToDate: 0, skippedBackoff: 0 };
        }
        const expected = getEmbeddingProfile(config);
        const profileKey = `${String(config?.http?.url || '').trim()}|${expected}`;
        const now = nowFn();
        if (isEmbeddingRecoveryPaused(profileKey, now)) {
            return { scanned: 0, scheduled: 0, upToDate: 0, skippedBackoff: 0, paused: true };
        }
        const rows = await scan.readProfilePage({ profileKey, expected, limit: safeLimit, now });
        let scheduled = 0;
        let skippedBackoff = 0;
        let upToDate = 0;
        for (const row of rows) {
            if (!row.needs_embedding) {
                upToDate += 1;
                continue;
            }
            const docId = Number(row.id);
            const state = scan.backoff.get(docId);
            if (state && now < state.nextRetryAt) {
                skippedBackoff += 1;
                continue;
            }
            const result = await scheduleKnowledgeDocumentIndexing({ docId: row.id, userId: row.user_id, priority: -20, recoverEmbeddings: true });
            if (result.started) {
                scheduled += 1;
                const attempts = (state?.attempts || 0) + 1;
                scan.backoff.set(docId, {
                    attempts,
                    nextRetryAt: computeNextRetryAt(now, attempts, cooldownMs, maxBackoffMs)
                });
            }
        }
        return { scanned: rows.length, scheduled, upToDate, skippedBackoff };
    };
}

async function runEmbeddingRecoveryChecks({ freshness, lexical, mismatched, manual, logger, poolSnapshot = getPgPoolSnapshot }) {
    // 先处理到期资料，再逐项巡检。单项失败不提前释放本轮占用，也不掩盖其他项的结果。
    const result = { scheduled: 0 };
    for (const [phase, check] of Object.entries({ freshness, lexical, mismatched, manual })) {
        if (poolBusy(poolSnapshot)) break;
        try {
            const stats = await check();
            result[phase] = stats;
            result.scheduled += Number(stats.scheduled || stats.ready || 0);
        } catch (error) {
            logger.warn({ phase, code: error.code, err: error.message }, '知识库向量补齐巡检失败');
        }
    }
    return result;
}

function createKnowledgeEmbeddingRecoveryRunner({
    intervalMs = Math.max(60 * 1000, Number.parseInt(process.env.KNOWLEDGE_EMBEDDING_RECOVERY_INTERVAL_MS || '300000', 10) || 300000),
    initialDelayMs = 0,
    recover,
    logger,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout
} = {}) {
    if (typeof recover !== 'function') throw new TypeError('知识库向量补齐巡检必须提供 recover 函数');
    const initialDelay = Math.max(0, Number.parseInt(initialDelayMs, 10) || 0);
    let timer = null;
    let initialTimer = null;
    let stopped = false;
    let inFlight = null;
    const tick = () => {
        if (stopped || inFlight || poolBusy()) return inFlight;
        inFlight = Promise.resolve().then(recover).then(result => {
            if (Number(result.scheduled || 0) > 0) logger.info(result, '知识库关键词降级文档已加入向量补齐队列');
        }).catch(error => logger.warn({ code: error.code, err: error.message }, '知识库向量补齐巡检失败'))
            .finally(() => { inFlight = null; });
        return inFlight;
    };
    return {
        async start() {
            if (timer || initialTimer) return;
            stopped = false;
            if (initialDelay > 0) {
                initialTimer = setTimeoutFn(() => {
                    initialTimer = null;
                    if (stopped) return;
                    void tick();
                    timer = setIntervalFn(() => { void tick(); }, intervalMs);
                    timer?.unref?.();
                }, initialDelay);
                initialTimer?.unref?.();
                return;
            }
            await tick();
            if (stopped) return;
            timer = setIntervalFn(() => { void tick(); }, intervalMs);
            timer?.unref?.();
        },
        async stop() {
            stopped = true;
            if (initialTimer) clearTimeoutFn(initialTimer);
            initialTimer = null;
            if (timer) clearIntervalFn(timer);
            timer = null;
            if (inFlight) await inFlight;
        },
        tick
    };
}

module.exports = {
    computeNextRetryAt,
    isEmbeddingRecoveryPaused,
    noteEmbeddingRecoveryResult,
    createEmbeddingProfileScan,
    createEmbeddingProfileMismatchScheduler,
    runEmbeddingRecoveryChecks,
    createKnowledgeEmbeddingRecoveryRunner,
    createLexicalReadyScheduler
};
