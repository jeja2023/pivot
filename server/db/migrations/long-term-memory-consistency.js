'use strict';

module.exports = [{
    id: '202612160101_long_term_memory_consistency',
    description: '长期记忆来源、版本与任务租约一致性',
    async upPg(client) {
        await client.query(`
            ALTER TABLE memories ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMPTZ;
            ALTER TABLE memories ADD COLUMN IF NOT EXISTS review_return_status TEXT NOT NULL DEFAULT 'active';
            ALTER TABLE memory_suppressions ADD COLUMN IF NOT EXISTS fingerprint_version SMALLINT NOT NULL DEFAULT 1;
            ALTER TABLE memory_extraction_jobs ADD COLUMN IF NOT EXISTS lease_token TEXT;
            ALTER TABLE memory_evaluation_cases ADD COLUMN IF NOT EXISTS expects_no_memory BOOLEAN NOT NULL DEFAULT FALSE;
            UPDATE memory_source_evidence SET source_kind = 'message', source_ref = 'message:' || message_id::text
            WHERE message_id IS NOT NULL AND source_kind IN ('automatic','explicit','learning','imported');
            -- 已被新版本替代的历史记录不参加普通恢复。
            UPDATE memories m SET revocation_reason = 'superseded'
            WHERE status = 'disabled' AND COALESCE(revocation_reason,'') = ''
                AND EXISTS (SELECT 1 FROM memories n WHERE n.user_id=m.user_id AND n.supersedes_id=m.id);
            UPDATE memories SET status='review_required', review_return_status='disabled'
            WHERE status = 'active' AND (revocation_reason LIKE 'source_changed:%' OR EXISTS (
                SELECT 1 FROM memory_source_evidence e WHERE e.memory_id = memories.id AND e.review_required_at IS NOT NULL
            ));
            UPDATE memories SET search_content = content, embedding = NULL, embedding_dimensions = 0, embedding_status = 'lexical_ready'
            WHERE search_content IS DISTINCT FROM content;
            UPDATE memories SET review_return_status = 'disabled', status = 'review_required'
            WHERE status = 'disabled' AND EXISTS (
                SELECT 1 FROM memory_source_evidence e WHERE e.memory_id = memories.id AND e.review_required_at IS NOT NULL
            );
            UPDATE memory_source_evidence e SET review_required_at = NOW(), reviewed_at = NULL, reviewed_by_user_id = NULL
            WHERE EXISTS (SELECT 1 FROM memories m WHERE m.id = e.memory_id AND m.status = 'review_required')
                AND NOT EXISTS (SELECT 1 FROM memory_source_evidence r WHERE r.memory_id = e.memory_id AND r.review_required_at IS NOT NULL);
            -- 恢复学习结果中可确证的任务关联，不用文本相似度猜测来源。
            INSERT INTO memory_source_evidence(memory_id,user_id,session_id,source_kind,source_ref,asserted_by,created_at)
            SELECT m.id,m.user_id,r.session_id,'agent_run','agent_run:' || r.id,'system',m.created_at
            FROM agent_learning_jobs j JOIN agent_runs r ON r.id=j.source_run_id AND r.user_id=j.user_id
            JOIN memories m ON m.user_id=j.user_id AND m.id::text=(j.result_summary::jsonb->>'memoryId')
            WHERE m.origin='learning' AND m.status<>'deleted' AND j.status='completed'
                AND j.result_summary::jsonb->>'kind'='memory'
            ON CONFLICT DO NOTHING;
            -- 修复旧版漏撤销的整段消息。多来源先隔离再由用户核实剩余依据。
            UPDATE memories m SET status = 'deleted', revoked_at = NOW(), revocation_reason = 'source_deleted',
                source_session_id = NULL, source_message_ids = '[]'
            WHERE m.origin = 'learning' AND m.status <> 'deleted' AND m.source_session_id IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = m.source_session_id AND s.user_id = m.user_id AND s.deleted_at IS NULL)
                AND NOT EXISTS (SELECT 1 FROM memory_source_evidence e WHERE e.memory_id = m.id);
            CREATE TEMP TABLE pivot_invalid_memory_sources ON COMMIT DROP AS
                SELECT e.id, e.memory_id FROM memory_source_evidence e
                LEFT JOIN messages msg ON msg.id = e.message_id AND msg.user_id = e.user_id
                LEFT JOIN agent_runs r ON e.source_kind='agent_run' AND r.id=substring(e.source_ref FROM 11) AND r.user_id=e.user_id
                LEFT JOIN sessions s ON s.id=e.session_id AND s.user_id=e.user_id
                WHERE (e.message_id IS NOT NULL AND (msg.id IS NULL OR msg.deleted_at IS NOT NULL))
                    OR (e.source_kind='agent_run' AND (r.id IS NULL OR r.deleted_at IS NOT NULL))
                    OR (e.session_id IS NOT NULL AND s.deleted_at IS NOT NULL);
            DELETE FROM memory_source_evidence e USING pivot_invalid_memory_sources d WHERE e.id = d.id;
            UPDATE memory_source_evidence SET review_required_at = NOW(), reviewed_at = NULL, reviewed_by_user_id = NULL
            WHERE memory_id IN (SELECT memory_id FROM pivot_invalid_memory_sources);
            WITH affected AS (
                SELECT d.memory_id, COUNT(e.id) AS remaining, MIN(e.session_id) AS session_id,
                    COALESCE(jsonb_agg(e.message_id) FILTER (WHERE e.message_id IS NOT NULL), '[]'::jsonb) AS ids
                FROM (SELECT DISTINCT memory_id FROM pivot_invalid_memory_sources) d
                LEFT JOIN memory_source_evidence e ON e.memory_id = d.memory_id GROUP BY d.memory_id
            )
            UPDATE memories m SET status = CASE WHEN a.remaining > 0 THEN 'review_required'
                    WHEN m.origin IN ('automatic','learning') THEN 'deleted' ELSE 'disabled' END,
                review_return_status = CASE WHEN m.status IN ('pending','disabled') THEN m.status ELSE m.review_return_status END,
                revocation_reason = CASE WHEN a.remaining > 0 THEN 'source_changed:message_deleted' ELSE 'source_missing:message_deleted' END,
                revoked_at = CASE WHEN a.remaining = 0 THEN NOW() ELSE m.revoked_at END,
                source_session_id = a.session_id, source_message_ids = a.ids
            FROM affected a WHERE m.id = a.memory_id AND m.status <> 'deleted';
            DROP TABLE pg_temp.pivot_invalid_memory_sources;
            CREATE INDEX IF NOT EXISTS idx_memory_source_run ON memory_source_evidence(user_id,source_ref)
                WHERE source_kind='agent_run';
            CREATE INDEX IF NOT EXISTS idx_memory_source_review_pending ON memory_source_evidence(memory_id)
                WHERE review_required_at IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_memory_fact_history ON memories(user_id, type, fact_key, status);
            CREATE INDEX IF NOT EXISTS idx_memory_replacement ON memories(supersedes_id) WHERE supersedes_id IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_memory_suppression_source ON memory_suppressions(user_id, source_session_id)
                WHERE released_at IS NULL;
        `);
    }
}];
