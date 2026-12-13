'use strict';

module.exports = [{
    id: '202612130001_user_work_items',
    description: '为本人发起的文档与转写作业建立可回填的工作项投影。',
    async upPg(client) {
        await client.query(`
            CREATE SEQUENCE IF NOT EXISTS user_work_item_revision;
            CREATE TABLE IF NOT EXISTS user_work_items (
                user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                item_type TEXT NOT NULL CHECK (item_type IN ('ocr', 'pdf-tools', 'transcription')),
                item_id TEXT NOT NULL,
                parent_id TEXT,
                session_id TEXT,
                title TEXT NOT NULL,
                domain_status TEXT NOT NULL,
                effective_status TEXT NOT NULL,
                actionable BOOLEAN NOT NULL,
                updated_at TIMESTAMPTZ NOT NULL,
                source_revision BIGINT NOT NULL DEFAULT nextval('user_work_item_revision'),
                deleted_at TIMESTAMPTZ,
                PRIMARY KEY (user_id, item_type, item_id)
            );
            CREATE INDEX IF NOT EXISTS idx_user_work_items_recent
                ON user_work_items(user_id, updated_at DESC, item_type DESC, item_id DESC) WHERE deleted_at IS NULL;
            CREATE INDEX IF NOT EXISTS idx_user_work_items_parent
                ON user_work_items(user_id, parent_id) WHERE deleted_at IS NULL AND parent_id IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_user_work_items_runs_recent
                ON agent_runs(user_id, COALESCE(updated_at, created_at, '-infinity'::timestamptz) DESC, id DESC)
                WHERE deleted_at IS NULL;
            CREATE TABLE IF NOT EXISTS user_work_item_reconciliation (
                singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
                owner_id BIGINT NOT NULL DEFAULT 0,
                item_type TEXT NOT NULL DEFAULT '',
                item_id TEXT NOT NULL DEFAULT '',
                last_pass_at TIMESTAMPTZ
            );
            INSERT INTO user_work_item_reconciliation DEFAULT VALUES ON CONFLICT DO NOTHING;

            CREATE OR REPLACE VIEW pivot_user_work_item_sources AS
            SELECT j.user_id, CASE j.source_module WHEN 'ocr_app' THEN 'ocr' ELSE 'pdf-tools' END AS item_type,
                   j.id::text AS item_id, r.id AS parent_id, r.session_id,
                   left(COALESCE(f.original_name, ''), 255) AS title,
                   COALESCE(j.status, 'unknown') AS domain_status,
                   CASE WHEN j.status = 'needs_review' OR (j.status = 'succeeded' AND j.review_state = 'pending') THEN 'needs_review'
                        WHEN j.status = 'succeeded' THEN 'completed' ELSE COALESCE(j.status, 'unknown') END AS effective_status,
                   COALESCE(j.status IN ('needs_review', 'partial_success', 'failed') OR (j.status = 'succeeded' AND j.review_state = 'pending'), FALSE) AS actionable,
                   COALESCE(j.updated_at, j.created_at, '-infinity'::timestamptz) AS updated_at,
                   f.deleted_at IS NOT NULL OR f.id IS NULL AS is_deleted, j.id AS document_id, NULL::uuid AS transcription_id
            FROM document_jobs j
            LEFT JOIN document_files f ON f.id = j.file_id AND f.user_id = j.user_id
            LEFT JOIN agent_runs r ON r.id = j.chat_run_id AND r.user_id = j.user_id
            WHERE j.source_module IN ('ocr_app', 'pdf_tools')
            UNION ALL
            SELECT t.user_id, 'transcription', t.id::text, NULL, NULL, left(t.filename, 255), t.status,
                   CASE WHEN t.status = 'partial' THEN 'partial_success' WHEN review.pending THEN 'needs_review' ELSE t.status END,
                   t.status IN ('partial', 'failed') OR review.pending, t.updated_at, t.deleted_at IS NOT NULL, NULL::bigint, t.id
            FROM transcription_jobs t
            CROSS JOIN LATERAL (SELECT CASE WHEN t.status = 'completed' THEN EXISTS (
                SELECT 1 FROM transcription_segments s WHERE s.job_id = t.id AND s.state = 'ready' AND s.review_needed
            ) ELSE FALSE END AS pending) review;

            CREATE OR REPLACE FUNCTION pivot_sync_user_work_item() RETURNS trigger
            LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
            DECLARE actor_id BIGINT;
            DECLARE job_id TEXT;
            DECLARE job_kind TEXT;
            DECLARE doc_id BIGINT;
            DECLARE speech_id UUID;
            BEGIN
                IF TG_OP = 'DELETE' THEN
                    actor_id := OLD.user_id;
                    job_id := OLD.id::text;
                    IF TG_TABLE_NAME = 'transcription_jobs' THEN job_kind := 'transcription';
                    ELSE job_kind := CASE OLD.source_module WHEN 'ocr_app' THEN 'ocr' WHEN 'pdf_tools' THEN 'pdf-tools' END;
                    END IF;
                    IF job_kind IS NOT NULL AND EXISTS (SELECT 1 FROM users WHERE id = actor_id) THEN
                        INSERT INTO user_work_items(user_id, item_type, item_id, title, domain_status, effective_status, actionable, updated_at, deleted_at)
                        VALUES (actor_id, job_kind, job_id, '', 'deleted', 'deleted', FALSE, clock_timestamp(), clock_timestamp())
                        ON CONFLICT (user_id, item_type, item_id) DO UPDATE
                        SET title = '', domain_status = 'deleted', effective_status = 'deleted', actionable = FALSE,
                            deleted_at = EXCLUDED.deleted_at, source_revision = EXCLUDED.source_revision;
                    END IF;
                    RETURN NULL;
                END IF;
                actor_id := NEW.user_id;
                job_id := NEW.id::text;
                IF TG_TABLE_NAME = 'transcription_jobs' THEN job_kind := 'transcription'; speech_id := NEW.id;
                ELSE job_kind := CASE NEW.source_module WHEN 'ocr_app' THEN 'ocr' WHEN 'pdf_tools' THEN 'pdf-tools' END; doc_id := NEW.id;
                END IF;
                IF job_kind IS NULL OR NOT EXISTS (SELECT 1 FROM users WHERE id = actor_id) THEN RETURN NULL; END IF;
                INSERT INTO user_work_items(user_id, item_type, item_id, parent_id, session_id, title,
                    domain_status, effective_status, actionable, updated_at, deleted_at)
                SELECT user_id, item_type, item_id, parent_id, session_id, CASE WHEN is_deleted THEN '' ELSE title END,
                       domain_status, effective_status, actionable, updated_at, CASE WHEN is_deleted THEN clock_timestamp() END
                FROM pivot_user_work_item_sources WHERE user_id = actor_id AND item_type = job_kind
                    AND (document_id = doc_id OR transcription_id = speech_id)
                ON CONFLICT (user_id, item_type, item_id) DO UPDATE SET
                    parent_id = EXCLUDED.parent_id, session_id = EXCLUDED.session_id, title = EXCLUDED.title,
                    domain_status = EXCLUDED.domain_status, effective_status = EXCLUDED.effective_status,
                    actionable = EXCLUDED.actionable, updated_at = EXCLUDED.updated_at,
                    deleted_at = EXCLUDED.deleted_at, source_revision = EXCLUDED.source_revision;
                RETURN NULL;
            END;
            $$;
            DROP TRIGGER IF EXISTS sync_document_work_item ON document_jobs;
            CREATE TRIGGER sync_document_work_item
                AFTER INSERT OR DELETE OR UPDATE OF status, updated_at, chat_run_id, review_state, file_id ON document_jobs
                FOR EACH ROW EXECUTE FUNCTION pivot_sync_user_work_item();
            DROP TRIGGER IF EXISTS sync_transcription_work_item ON transcription_jobs;
            CREATE TRIGGER sync_transcription_work_item
                AFTER INSERT OR DELETE OR UPDATE OF status, updated_at, deleted_at, filename ON transcription_jobs
                FOR EACH ROW EXECUTE FUNCTION pivot_sync_user_work_item();
        `);
        for (const table of ['user_work_items', 'user_work_item_reconciliation']) {
            await client.query(`DROP TRIGGER IF EXISTS pivot_common_recovery_write ON "${table}";
                CREATE TRIGGER pivot_common_recovery_write BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON "${table}"
                FOR EACH STATEMENT EXECUTE FUNCTION pivot_common_recovery_write_barrier()`);
        }
    },
    async downPg(client) {
        await client.query(`
            DROP TRIGGER IF EXISTS sync_document_work_item ON document_jobs;
            DROP TRIGGER IF EXISTS sync_transcription_work_item ON transcription_jobs;
            DROP FUNCTION IF EXISTS pivot_sync_user_work_item();
            DROP VIEW IF EXISTS pivot_user_work_item_sources;
            DROP TABLE IF EXISTS user_work_item_reconciliation, user_work_items;
            DROP SEQUENCE IF EXISTS user_work_item_revision;
            DROP INDEX IF EXISTS idx_user_work_items_runs_recent;
        `);
    }
}];
