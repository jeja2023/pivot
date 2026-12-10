'use strict';

module.exports = {
    id: '202612090010_transcription_workbench',
    description: '建立音视频转写任务、可回听片段、修订历史和分场景纠错词表。',
    async checkPg(client) {
        const { rows: [row] } = await client.query(`
            SELECT (SELECT COUNT(*) FROM information_schema.columns
                WHERE table_schema = current_schema() AND table_name = 'transcription_jobs'
                    AND column_name IN ('request_id', 'source_sha256')) = 2
                AND EXISTS (SELECT 1 FROM pg_indexes
                    WHERE schemaname = current_schema() AND tablename = 'transcription_jobs'
                        AND indexname = 'idx_transcription_job_request') AS ready
        `);
        return row?.ready === true;
    },
    async upPg(client) {
        await client.query(`CREATE TABLE IF NOT EXISTS transcription_jobs (
            id UUID PRIMARY KEY,
            user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            filename VARCHAR(255) NOT NULL,
            extension VARCHAR(8) NOT NULL,
            bytes BIGINT NOT NULL CHECK (bytes > 0),
            language VARCHAR(12) NOT NULL,
            project VARCHAR(60) NOT NULL DEFAULT '',
            status VARCHAR(16) NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued','processing','completed','partial','failed','cancelled')),
            duration_ms INTEGER NOT NULL DEFAULT 0,
            error_message TEXT NOT NULL DEFAULT '',
            lease UUID,
            lease_until TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            deleted_at TIMESTAMPTZ
        );
        ALTER TABLE transcription_jobs
            ADD COLUMN IF NOT EXISTS request_id UUID,
            ADD COLUMN IF NOT EXISTS source_sha256 CHAR(64) NOT NULL DEFAULT '';
        CREATE INDEX IF NOT EXISTS idx_transcription_jobs_owner ON transcription_jobs(user_id,created_at DESC,id DESC)
            WHERE deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_transcription_jobs_queue ON transcription_jobs(status,updated_at,id)
            WHERE deleted_at IS NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_transcription_job_request ON transcription_jobs(user_id,request_id)
            WHERE request_id IS NOT NULL AND deleted_at IS NULL;`);
        await client.query(`CREATE TABLE IF NOT EXISTS transcription_segments (
            job_id UUID NOT NULL REFERENCES transcription_jobs(id) ON DELETE CASCADE,
            ordinal INTEGER NOT NULL,
            start_ms INTEGER NOT NULL,
            end_ms INTEGER NOT NULL CHECK (end_ms > start_ms),
            state VARCHAR(12) NOT NULL DEFAULT 'pending'
                CHECK (state IN ('pending','ready','silence','failed')),
            original_text TEXT NOT NULL DEFAULT '',
            text TEXT NOT NULL DEFAULT '',
            review_needed BOOLEAN NOT NULL DEFAULT FALSE,
            error_message TEXT NOT NULL DEFAULT '',
            revision INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(job_id,ordinal)
        );
        CREATE TABLE IF NOT EXISTS transcription_revisions (
            job_id UUID NOT NULL,
            ordinal INTEGER NOT NULL,
            revision INTEGER NOT NULL,
            text TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY(job_id,ordinal,revision),
            FOREIGN KEY(job_id,ordinal) REFERENCES transcription_segments(job_id,ordinal) ON DELETE CASCADE
        );`);
        await client.query(`CREATE TABLE IF NOT EXISTS transcription_terms (
            id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            project VARCHAR(60) NOT NULL DEFAULT '',
            language VARCHAR(12) NOT NULL,
            wrong VARCHAR(40) NOT NULL,
            correct VARCHAR(40) NOT NULL,
            status VARCHAR(16) NOT NULL DEFAULT 'personal'
                CHECK (status IN ('personal','pending','shared','rejected','disabled')),
            source_job_id UUID REFERENCES transcription_jobs(id) ON DELETE SET NULL,
            source_ordinal INTEGER NOT NULL,
            reviewer_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE(user_id,project,language,wrong,correct)
        );
        CREATE INDEX IF NOT EXISTS idx_transcription_terms_scope ON transcription_terms(language,project,status,user_id);`);
    },
    async downPg(client) {
        await client.query('DROP TABLE IF EXISTS transcription_terms, transcription_revisions, transcription_segments, transcription_jobs');
    }
};
