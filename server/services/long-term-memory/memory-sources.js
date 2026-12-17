const { query, queryOne, transaction } = require('../../db/client');
const { getBeijingTimestamp } = require('../../time');
const {
    MEMORY_STATUS,
    MEMORY_ORIGINS,
    normalizeMemoryOrigin,
    normalizeScopeReference,
    normalizeSourceMessageIds,
    parseJsonArray
} = require('./memory-utils');
const { serializeMemory } = require('./memory-serialization');
const { invalidateMemoryQualityCache } = require('./memory-quality');
const { bumpMemoryRevision } = require('./memory-gate');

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

async function getMemorySource(userId, memoryId) {
    const row = await getMemoryRow(userId, memoryId);
    if (!row) return null;
    const sourceIds = parseJsonArray(row.source_message_ids);
    let messages = [];
    if (sourceIds.length > 0) {
        const placeholders = sourceIds.map(() => '?').join(',');
        const rows = await query(`
            SELECT id, session_id, role, content, created_at
            FROM messages
            WHERE user_id = ?
              AND id IN (${placeholders})
              AND deleted_at IS NULL
            ORDER BY id ASC
        `, [userId, ...sourceIds]);
        messages = rows.map(message => ({
            id: message.id,
            sessionId: message.session_id,
            role: message.role,
            content: message.content || '',
            createdAt: message.created_at || null
        }));
    }
    const session = row.source_session_id
        ? await queryOne('SELECT id, title, created_at, updated_at FROM sessions WHERE id = ? AND user_id = ?', [row.source_session_id, userId])
        : null;
    const evidence = await query(`
        SELECT session_id, message_id, source_kind, source_ref, asserted_by, evidence_excerpt,
               review_required_at, reviewed_at, reviewed_by_user_id, created_at
        FROM memory_source_evidence
        WHERE memory_id = ? AND user_id = ?
        ORDER BY created_at ASC, id ASC
    `, [row.id, Number(userId)]);
    return {
        memory: serializeMemory(row),
        session: session ? {
            id: session.id,
            title: session.title || '',
            createdAt: session.created_at || null,
            updatedAt: session.updated_at || null
        } : null,
        messages,
        evidence: evidence.map(item => ({
            sessionId: item.session_id || null,
            messageId: item.message_id ? Number(item.message_id) : null,
            sourceKind: item.source_kind || 'automatic',
            sourceRef: item.source_ref || '',
            assertedBy: item.asserted_by || 'user',
            evidenceExcerpt: item.evidence_excerpt || '',
            reviewRequiredAt: item.review_required_at || null,
            reviewedAt: item.reviewed_at || null,
            reviewedByUserId: item.reviewed_by_user_id ? Number(item.reviewed_by_user_id) : null,
            createdAt: item.created_at || null
        }))
    };
}

async function revokeMemoriesForSource(userId, options = {}, deps = {}) {
    const sessionId = normalizeScopeReference(options.sessionId || options.session_id);
    const messageIds = normalizeSourceMessageIds(options.messageIds || options.message_ids, Infinity);
    const sourceKind = String(options.sourceKind || options.source_kind || '').trim().slice(0, 24);
    const sourceRef = String(options.sourceRef || options.source_ref || '').trim().slice(0, 255);
    const hasSourceReference = Boolean(sourceKind && sourceRef);
    if (!sessionId && messageIds.length === 0 && !hasSourceReference) return { revoked: 0, evidenceRemoved: 0 };
    const where = ['e.user_id = ?'];
    const params = [Number(userId)];
    if (sessionId) {
        where.push('e.session_id = ?');
        params.push(sessionId);
    }
    if (messageIds.length) {
        where.push('e.message_id = ANY(?::bigint[])');
        params.push(messageIds);
    }
    if (hasSourceReference) {
        where.push('e.source_kind = ?', 'e.source_ref = ?');
        params.push(sourceKind, sourceRef);
    }
    // 删除消息、撤销来源证据和取消待处理任务必须由调用方放在同一事务中。
    // 否则后处理抛错会出现“消息已删但 API 返回失败”的假象，或留下仍可被
    // 注入的失效记忆。独立调用仍保留自己的事务边界。
    const run = async trx => {
        // 先推进写入栅栏，避免删除前已校验来源的抽取任务在本次查询之后提交。
        await bumpMemoryRevision(userId, trx);
        // 兼容早期只记录来源会话、没有运行证据的学习结果。
        const legacy = sessionId && !messageIds.length && !hasSourceReference;
        const related = await trx.query(`
            SELECT m.*
            FROM memories m
            WHERE (m.id IN (
                SELECT e.memory_id FROM memory_source_evidence e
                WHERE ${where.join(' AND ')}
            ) OR (?::boolean AND m.origin = 'learning' AND m.source_session_id = ?))
              AND m.user_id = ? AND m.status != ?
            FOR UPDATE
        `, [...params, Boolean(legacy), sessionId, Number(userId), MEMORY_STATUS.deleted]);
        if (related.length === 0) return { revoked: 0, evidenceRemoved: 0 };
        const now = getBeijingTimestamp();
        let revoked = 0;
        let evidenceRemoved = 0;
        for (const memory of related) {
            const before = await trx.query(`
                SELECT id FROM memory_source_evidence
                WHERE memory_id = ? AND user_id = ?
            `, [memory.id, Number(userId)]);
            const removalWhere = ['memory_id = ?', 'user_id = ?'];
            const removalParams = [memory.id, Number(userId)];
            if (sessionId) {
                removalWhere.push('session_id = ?');
                removalParams.push(sessionId);
            }
            if (messageIds.length) {
                removalWhere.push('message_id = ANY(?::bigint[])');
                removalParams.push(messageIds);
            }
            if (hasSourceReference) {
                removalWhere.push('source_kind = ?', 'source_ref = ?');
                removalParams.push(sourceKind, sourceRef);
            }
            evidenceRemoved += await trx.execute(`DELETE FROM memory_source_evidence WHERE ${removalWhere.join(' AND ')}`, removalParams);
            const remaining = await trx.query(`
                SELECT session_id, message_id FROM memory_source_evidence
                WHERE memory_id = ? AND user_id = ? ORDER BY id ASC
            `, [memory.id, Number(userId)]);
            const remainingIds = remaining.map(item => Number(item.message_id)).filter(id => Number.isSafeInteger(id) && id > 0).slice(-20);
            const remainingSession = remaining.find(item => item.session_id)?.session_id || null;
            const automatic = [MEMORY_ORIGINS.automatic, MEMORY_ORIGINS.learning].includes(normalizeMemoryOrigin(memory.origin));
            if (remaining.length === 0 && automatic) {
                await require('./memory-versions').cancelReplacement(trx, memory);
                await trx.execute(`
                    UPDATE memories
                    SET status = ?, revoked_at = ?, revocation_reason = ?, source_session_id = NULL,
                        -- 参数赋值依赖目标列的类型解析：迁移尚未完成的旧 TEXT
                        -- 列会保留 JSON 文本，规范化后的 JSONB 列会解析为数组。
                        source_message_ids = ?, updated_at = ?
                    WHERE id = ? AND user_id = ?
                `, [MEMORY_STATUS.deleted, now, String(options.reason || 'source_deleted').slice(0, 80), JSON.stringify([]), now, memory.id, Number(userId)]);
                revoked += 1;
            } else {
                const partialSourceLoss = before.length > remaining.length;
                const sourceMissing = before.length > 0 && remaining.length === 0;
                const nextStatus = partialSourceLoss && remaining.length > 0
                    ? MEMORY_STATUS.reviewRequired
                    : sourceMissing
                        ? MEMORY_STATUS.disabled
                        : memory.status;
                const nextReason = sourceMissing
                    ? `source_missing:${String(options.reason || 'source_deleted').slice(0, 60)}`
                    : partialSourceLoss
                        ? `source_changed:${String(options.reason || 'source_deleted').slice(0, 60)}`
                        : memory.revocation_reason;
                await trx.execute(`
                    UPDATE memories
                    SET source_session_id = ?, source_message_ids = ?,
                        review_return_status = CASE WHEN status IN ('disabled','pending') THEN status ELSE review_return_status END,
                        status = ?,
                        revocation_reason = ?,
                        updated_at = ?
                    WHERE id = ? AND user_id = ?
                `, [
                    remainingSession, JSON.stringify(remainingIds), nextStatus, nextReason,
                    now, memory.id, Number(userId)
                ]);
                // 删除任一来源会改变其余证据的解释上下文；它们都必须重新由人或受控
                // 连接器确认。否则 memory 已处于 review_required 却不存在可完成的复核项。
                if (partialSourceLoss && remaining.length > 0) {
                    await trx.execute(`
                        UPDATE memory_source_evidence
                        SET review_required_at = ?, reviewed_at = NULL, reviewed_by_user_id = NULL
                        WHERE memory_id = ? AND user_id = ?
                    `, [now, memory.id, Number(userId)]);
                }
            }
        }
        return { revoked, evidenceRemoved };
    };
    const result = deps.executor
        ? await run(deps.executor)
        : await transaction(run);
    if (result.revoked || result.evidenceRemoved) invalidateMemoryQualityCache(userId);
    return result;
}

async function revokeMemoriesForSourceSession(userId, sessionId, options = {}, deps = {}) {
    return revokeMemoriesForSource(userId, { ...options, sessionId, reason: options.reason || 'source_session_deleted' }, deps);
}

async function revokeMemoriesForSourceMessages(userId, messageIds, options = {}, deps = {}) {
    return revokeMemoriesForSource(userId, { ...options, messageIds, reason: options.reason || 'source_message_deleted' }, deps);
}

async function revokeMemoriesForSourceReference(userId, sourceKind, sourceRef, options = {}, deps = {}) {
    return revokeMemoriesForSource(userId, {
        ...options, sourceKind, sourceRef,
        reason: options.reason || 'source_reference_deleted'
    }, deps);
}

module.exports = {
    getMemorySource,
    revokeMemoriesForSourceSession,
    revokeMemoriesForSourceMessages,
    revokeMemoriesForSourceReference
};
