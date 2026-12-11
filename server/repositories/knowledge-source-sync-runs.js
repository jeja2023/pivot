'use strict';

const { randomUUID } = require('node:crypto');
const { transaction } = require('../db/client');

const LEASE_SECONDS = 120;

function lockSyncLease(trx, run) {
    if (!run) return null;
    return trx.queryOne(`SELECT id FROM knowledge_source_sync_runs
        WHERE id = ? AND source_id = ? AND status = 'running' AND lease_id = ? AND lease_until > NOW() FOR UPDATE`,
    [run.id, run.source_id, run.lease_id]);
}

async function assertSyncLease(trx, run) {
    if (!run) return;
    const source = await trx.queryOne("SELECT id FROM knowledge_sources WHERE id = ? AND status = 'active' AND deleted_at IS NULL FOR UPDATE", [run.source_id]);
    if (!source || !await lockSyncLease(trx, run)) {
        throw Object.assign(new Error('同步执行权已失效，请查看数据源运行记录。'), { code: 'KNOWLEDGE_SOURCE_SYNC_LEASE_LOST' });
    }
}

async function enqueueSyncRun({ sourceId, userId, triggerType, approvalId }) {
    return transaction(async trx => {
        const source = await trx.queryOne('SELECT status FROM knowledge_sources WHERE id = ? AND deleted_at IS NULL FOR UPDATE', [sourceId]);
        if (source?.status !== 'active') throw Object.assign(new Error('数据源当前未启用。'), { status: 409 });
        const existing = await trx.queryOne("SELECT * FROM knowledge_source_sync_runs WHERE source_id = ? AND status IN ('queued', 'running')", [sourceId]);
        if (existing) {
            if (Number(existing.approval_id || 0) !== Number(approvalId || 0)) {
                throw Object.assign(new Error('该数据源已有同步任务正在运行，请在完成后重试。'), { status: 409, code: 'KNOWLEDGE_SOURCE_SYNC_RUNNING' });
            }
            return existing;
        }
        return trx.queryOne(`INSERT INTO knowledge_source_sync_runs
            (source_id, initiated_by_user, trigger_type, approval_id, status, summary_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'queued', '{}', NOW(), NOW()) RETURNING *`, [sourceId, userId, triggerType, approvalId]);
    });
}

async function claimSyncRun(runId = null) {
    return transaction(async trx => {
        // 删除审批属于一次性操作。中断后保留记录，重新扫描和审批，避免重放归档。
        await trx.execute(`UPDATE knowledge_source_sync_runs
            SET status = 'failed', completed_at = NOW(), updated_at = NOW(), lease_id = NULL, lease_until = NULL,
                error_message = '同步中断，请重新发起并核对删除预览。'
            WHERE status = 'running' AND COALESCE(lease_until, '-infinity') <= NOW()
              AND (attempts >= 3 OR approval_id IS NOT NULL)`);
        const row = await trx.queryOne(`SELECT id FROM knowledge_source_sync_runs
            WHERE ${runId ? 'id = ? AND' : ''}
                (status = 'queued' OR (status = 'running' AND COALESCE(lease_until, '-infinity') <= NOW()))
            ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`, runId ? [runId] : []);
        if (!row) return null;
        return trx.queryOne(`UPDATE knowledge_source_sync_runs SET status = 'running', lease_id = ?,
            lease_until = NOW() + ? * INTERVAL '1 second', attempts = attempts + 1,
            started_at = COALESCE(started_at, NOW()), updated_at = NOW() WHERE id = ? RETURNING *`, [randomUUID(), LEASE_SECONDS, row.id]);
    });
}

function refreshSyncLease(run) {
    return require('../db/client').execute(`UPDATE knowledge_source_sync_runs AS run
        SET lease_until = NOW() + ? * INTERVAL '1 second', updated_at = NOW()
        WHERE id = ? AND status = 'running' AND lease_id = ? AND lease_until > NOW()
          AND EXISTS (SELECT 1 FROM knowledge_sources source WHERE source.id = run.source_id AND source.status = 'active' AND source.deleted_at IS NULL)`,
    [LEASE_SECONDS, run.id, run.lease_id]);
}

module.exports = { assertSyncLease, claimSyncRun, enqueueSyncRun, lockSyncLease, refreshSyncLease };
