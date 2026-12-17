'use strict';

const { transaction } = require('../../db/client');
const { getBeijingTimestamp } = require('../../time');
const { normalizeMemoryIds } = require('./memory-utils');
const { lockMemoryGateState, bumpMemoryRevision } = require('./memory-gate');
const { invalidateMemoryQualityCache } = require('./memory-quality');

function conflict(message = '该记忆已变化，请刷新后重试。', code = 'MEMORY_VERSION_CONFLICT') {
    return Object.assign(new Error(message), { code, statusCode: 409, status: 409 });
}

function assertRestorable(row) {
    if (row.status === 'review_required' || row.unreviewed || row.revocation_reason?.startsWith('source_changed:')) {
        throw conflict('来源已变化，请先完成来源复核。', 'MEMORY_SOURCE_REVIEW_REQUIRED');
    }
    if (row.revocation_reason?.startsWith('source_missing:')) {
        throw conflict('原始来源已失效，请使用有效来源重新创建。', 'MEMORY_SOURCE_EVIDENCE_MISSING');
    }
    if (row.status === 'deleted' || row.revocation_reason === 'superseded') throw conflict();
}

async function lockCurrent(trx, row, requireActive = false) {
    const current = await trx.queryOne(`SELECT m.*, EXISTS (
        SELECT 1 FROM memory_source_evidence e WHERE e.memory_id=m.id AND e.review_required_at IS NOT NULL
    ) AS unreviewed FROM memories m WHERE id=? AND user_id=? FOR UPDATE`, [row.id, row.user_id]);
    if (!current || current.status !== row.status || current.updated_at !== row.updated_at
        || current.content !== row.content || current.status === 'deleted'
        || (requireActive && current.status !== 'active')) throw conflict();
    if (requireActive) assertRestorable(current);
    return current;
}

// 未来版本只结束前版的可用窗口，不能提前禁用。取消尚未生效的替代时恢复前版。
async function retireVersion(trx, previous, validFrom, now) {
    if (!previous) return;
    if (previous.supersedes_id && Date.parse(previous.valid_from) > Date.parse(now)) {
        // 改写尚未到期的计划，原始在用版本继续作为前版。
        await rescheduleReplacement(trx, previous, validFrom, now);
        await trx.execute("UPDATE memories SET status='disabled', revocation_reason='superseded', updated_at=? WHERE id=? AND user_id=?", [now,previous.id,previous.user_id]);
        return previous.supersedes_id;
    }
    await trx.execute(`UPDATE memories SET
        status = CASE WHEN ?::timestamptz > NOW() THEN 'active' ELSE 'disabled' END,
        revocation_reason = CASE WHEN ?::timestamptz > NOW() THEN '' ELSE 'superseded' END,
        superseded_at = COALESCE(?::timestamptz,NOW()), updated_at = ?
        WHERE id = ? AND user_id = ? AND status = 'active'`,
    [validFrom, validFrom, validFrom, now, previous.id, previous.user_id]);
    return previous.id;
}

async function cancelReplacement(trx, row) {
    if (!row.supersedes_id) return;
    await trx.execute(`UPDATE memories SET superseded_at = NULL WHERE id=? AND user_id=? AND status='active'
        AND superseded_at > NOW() AND superseded_at = ?::timestamptz`, [row.supersedes_id, row.user_id, row.valid_from]);
}

async function rescheduleReplacement(trx, row, validFrom, now) {
    if (!row.supersedes_id) return;
    const previous = await trx.queryOne(`SELECT id,user_id FROM memories
        WHERE id=? AND user_id=? AND status='active' AND superseded_at > NOW()
        AND superseded_at=?::timestamptz FOR UPDATE`, [row.supersedes_id, row.user_id, row.valid_from]);
    if (previous) await retireVersion(trx, previous, validFrom, now);
}

async function confirmVersion(trx, row, now) {
    if (!row.fact_key) return;
    const current = await trx.queryOne(`SELECT id,user_id,supersedes_id,valid_from FROM memories WHERE user_id=? AND id<>? AND type=? AND fact_key=?
        AND scope=? AND COALESCE(scope_reference,'')=? AND COALESCE(project_id,'')=?
        AND status='active' AND superseded_at IS NULL ORDER BY id DESC LIMIT 1 FOR UPDATE`,
    [row.user_id, row.id, row.type, row.fact_key, row.scope, row.scope_reference || '', row.project_id || '']);
    if (!current) {
        if (row.supersedes_id && row.status === 'pending') throw conflict('待确认的原记录已失效，请重新保存。');
        return;
    }
    if (Number(row.supersedes_id) !== Number(current.id)) throw conflict();
    const prior = await retireVersion(trx, current, row.valid_from, now);
    if (prior !== current.id) await trx.execute('UPDATE memories SET supersedes_id=? WHERE user_id=? AND id=?', [prior,row.user_id,row.id]);
}

async function changeStatuses(userId, values, status, single = false) {
    const ids = normalizeMemoryIds(values).sort((a,b) => a - b);
    const result = { updated: 0, ids, reviewRequiredIds: [], sourceEvidenceMissingIds: [], conflictIds: [] };
    if (!ids.length) return result;
    if (!['active','disabled'].includes(status)) throw conflict('仅可手动启用或禁用记忆。', 'MEMORY_INVALID_TRANSITION');
    await transaction(async trx => {
        const gate = await lockMemoryGateState(userId, trx);
        if (status === 'active' && !gate.enabled) throw conflict('请先开启长期记忆。', 'MEMORY_DISABLED');
        const rows = await trx.query(`SELECT m.*, EXISTS(SELECT 1 FROM memory_source_evidence e
            WHERE e.memory_id=m.id AND e.review_required_at IS NOT NULL) AS unreviewed
            FROM memories m WHERE user_id=? AND id=ANY(?::bigint[]) ORDER BY id FOR UPDATE`, [userId, ids]);
        const now = getBeijingTimestamp();
        for (const row of rows) {
            try {
                if (row.status === 'deleted' || row.revocation_reason === 'superseded') throw conflict();
                if (status === 'active') {
                    assertRestorable(row);
                    if (row.status !== 'active') await confirmVersion(trx, row, now);
                } else if (row.status === 'active') await cancelReplacement(trx, row);
            } catch (error) {
                if (single || error.statusCode !== 409) throw error;
                const blocked = error.code === 'MEMORY_SOURCE_REVIEW_REQUIRED' ? result.reviewRequiredIds
                    : error.code === 'MEMORY_SOURCE_EVIDENCE_MISSING' ? result.sourceEvidenceMissingIds : result.conflictIds;
                blocked.push(Number(row.id));
                continue;
            }
            // 复核前的禁用意愿与证据是否有效分开保存。
            if (row.status === 'review_required') {
                result.updated += await trx.execute("UPDATE memories SET review_return_status='disabled', updated_at=? WHERE id=? AND user_id=?", [now,row.id,userId]);
            } else {
                result.updated += await trx.execute('UPDATE memories SET status=?,updated_at=? WHERE id=? AND user_id=?', [status,now,row.id,userId]);
            }
        }
        if (result.updated) await bumpMemoryRevision(userId, trx);
    });
    invalidateMemoryQualityCache(userId);
    return result;
}

module.exports = { assertRestorable, cancelReplacement, changeStatuses, confirmVersion, conflict, lockCurrent, rescheduleReplacement, retireVersion };
