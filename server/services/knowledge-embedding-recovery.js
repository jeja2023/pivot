'use strict';

const DEFAULT_RECOVERY_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_RECOVERY_MAX_BACKOFF_MS = 60 * 60 * 1000;

function computeNextRetryAt(now, attempts, cooldownMs, maxBackoffMs) {
    const base = Math.max(0, Number(cooldownMs) || 0);
    if (!base) return now;
    const cap = Math.max(base, Number(maxBackoffMs) || base);
    const delay = Math.min(cap, base * (2 ** Math.max(0, attempts - 1)));
    return now + delay;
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
    const backoffByDoc = new Map();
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
                    backoffByDoc.clear();
                }
                lastProfile = currentProfile;
            }
        }
        const rows = await query(`
            SELECT id, user_id
            FROM knowledge_docs
            WHERE status = 'lexical_ready'
              AND deleted_at IS NULL
              AND index_stage_of IS NULL
              AND status <> 'source_staging'
              AND COALESCE(lifecycle_status, 'published') NOT IN ('archived', 'expired')
              AND source_path IS NOT NULL
              AND source_path != ''
            ORDER BY COALESCE(updated_at, processed_at, created_at) ASC
            LIMIT ?
        `, [safeLimit]);
        const activeIds = new Set(rows.map(row => Number(row.id)));
        for (const docId of backoffByDoc.keys()) {
            if (!activeIds.has(docId)) backoffByDoc.delete(docId);
        }
        const now = nowFn();
        let scheduled = 0;
        let alreadyProcessing = 0;
        let skippedBackoff = 0;
        for (const row of rows) {
            const docId = Number(row.id);
            const state = backoffByDoc.get(docId);
            if (state && now < state.nextRetryAt) {
                skippedBackoff += 1;
                continue;
            }
            const result = await scheduleKnowledgeDocumentIndexing({ docId: row.id, userId: row.user_id, priority: -10 });
            if (result.started) {
                scheduled += 1;
                const attempts = (state?.attempts || 0) + 1;
                backoffByDoc.set(docId, {
                    attempts,
                    nextRetryAt: computeNextRetryAt(now, attempts, cooldownMs, maxBackoffMs)
                });
            }
            if (result.reason === 'already_processing') alreadyProcessing += 1;
        }
        return { total: rows.length, scheduled, alreadyProcessing, skippedBackoff };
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
    const backoffByDoc = new Map();
    let lastExpected = null;
    return async function scheduleEmbeddingProfileMismatchedDocuments({ limit = 50 } = {}) {
        const safeLimit = Math.max(1, Math.min(Number.parseInt(limit, 10) || 50, 500));
        const config = getSystemEmbeddingConfig();
        if (!String(config?.http?.url || '').trim()) {
            return { scanned: 0, scheduled: 0, upToDate: 0, skippedBackoff: 0 };
        }
        const expected = getEmbeddingProfile(config);
        const profileKey = `${String(config?.http?.url || '').trim()}|${expected}`;
        if (lastExpected !== null && lastExpected !== profileKey) {
            backoffByDoc.clear();
        }
        lastExpected = profileKey;
        const rows = await query(`
            SELECT d.id, d.user_id,
                   STRING_AGG(DISTINCT NULLIF(chunk.embedding_profile, ''), CHR(31)) AS embedding_profiles
            FROM knowledge_docs d
            JOIN knowledge_chunks chunk ON chunk.doc_id = d.id
            WHERE d.status = 'ready' AND d.deleted_at IS NULL
              AND d.index_stage_of IS NULL AND d.status <> 'source_staging'
              AND COALESCE(d.lifecycle_status, 'published') NOT IN ('archived', 'expired')
              AND d.source_path IS NOT NULL AND d.source_path != ''
            GROUP BY d.id, d.user_id
            HAVING BOOL_OR(chunk.embedding IS NULL OR COALESCE(chunk.embedding_profile, '') <> ?)
            ORDER BY d.updated_at ASC, d.id ASC LIMIT ?
        `, [expected, safeLimit]);
        const activeIds = new Set(rows.map(row => Number(row.id)));
        for (const docId of backoffByDoc.keys()) {
            if (!activeIds.has(docId)) backoffByDoc.delete(docId);
        }
        const now = nowFn();
        let scheduled = 0;
        let upToDate = 0;
        let skippedBackoff = 0;
        for (const row of rows) {
            const docId = Number(row.id);
            const state = backoffByDoc.get(docId);
            if (state && now < state.nextRetryAt) {
                skippedBackoff += 1;
                continue;
            }
            const profiles = String(row.embedding_profiles || '').split(String.fromCharCode(31)).filter(Boolean);
            const result = await scheduleKnowledgeDocumentIndexing({ docId: row.id, userId: row.user_id, priority: -20, force: true });
            if (result.started) {
                scheduled += 1;
                const attempts = (state?.attempts || 0) + 1;
                backoffByDoc.set(docId, {
                    attempts,
                    nextRetryAt: computeNextRetryAt(now, attempts, cooldownMs, maxBackoffMs)
                });
            } else if (profiles.length === 1 && profiles[0] === expected) {
                upToDate += 1;
            }
        }
        return { scanned: rows.length, scheduled, upToDate, skippedBackoff };
    };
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
        if (stopped || inFlight) return inFlight;
        inFlight = Promise.resolve().then(recover).then(result => {
            if (Number(result.scheduled || 0) > 0) logger.info(result, '知识库关键词降级文档已加入向量补齐队列');
        }).catch(error => logger.warn({ err: error.message }, '知识库向量补齐巡检失败'))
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
    createEmbeddingProfileMismatchScheduler,
    createKnowledgeEmbeddingRecoveryRunner,
    createLexicalReadyScheduler
};
