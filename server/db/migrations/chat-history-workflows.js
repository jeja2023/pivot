'use strict';

module.exports = [{
    id: '202612110003_chat_history_workflows',
    description: '保存对话续接状态、跨设备草稿、模型候选和按账号授权的会话快照。',
    async upPg(client) {
        await client.query(`
            ALTER TABLE chat_conversation_turns ADD COLUMN IF NOT EXISTS resumable BOOLEAN NOT NULL DEFAULT FALSE;
            ALTER TABLE chat_conversation_turns ADD COLUMN IF NOT EXISTS stop_requested BOOLEAN NOT NULL DEFAULT FALSE;
            ALTER TABLE chat_conversation_turns ADD COLUMN IF NOT EXISTS pending_edit JSONB;
            ALTER TABLE sessions ADD COLUMN IF NOT EXISTS fork_source_round INTEGER;
            CREATE TABLE IF NOT EXISTS chat_session_drafts (
                session_id VARCHAR(128) PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
                user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                revision INTEGER NOT NULL,
                payload JSONB NOT NULL,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
            CREATE TABLE IF NOT EXISTS chat_reply_candidates (
                id VARCHAR(80) PRIMARY KEY,
                message_id BIGINT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
                base_revision INTEGER NOT NULL,
                snapshot JSONB NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
            CREATE INDEX IF NOT EXISTS idx_chat_reply_candidates_message ON chat_reply_candidates(message_id, created_at DESC);
            CREATE TABLE IF NOT EXISTS chat_session_shares (
                id UUID PRIMARY KEY,
                session_id VARCHAR(128) NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                owner_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                recipient_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                title TEXT NOT NULL,
                messages JSONB NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                revoked_at TIMESTAMPTZ
            );
            CREATE INDEX IF NOT EXISTS idx_chat_session_shares_owner ON chat_session_shares(owner_id, session_id, created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_chat_session_shares_recipient ON chat_session_shares(recipient_id, created_at DESC);
            DO $$
            DECLARE table_name text;
            BEGIN
                FOREACH table_name IN ARRAY ARRAY['chat_session_drafts','chat_reply_candidates','chat_session_shares'] LOOP
                    EXECUTE format('DROP TRIGGER IF EXISTS pivot_common_recovery_write ON %I', table_name);
                    EXECUTE format('CREATE TRIGGER pivot_common_recovery_write BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION pivot_common_recovery_write_barrier()', table_name);
                END LOOP;
            END $$;
        `);
    }
}, {
    id: '202612120001_chat_sidebar',
    description: '记录收到的对话分享是否已展示，加速同一账号的会话分支判断。',
    async upPg(client) {
        await client.query(`
            ALTER TABLE chat_session_shares ADD COLUMN IF NOT EXISTS seen_at TIMESTAMPTZ;
            CREATE INDEX IF NOT EXISTS idx_sessions_live_branch_root
                ON sessions(user_id, (COALESCE(fork_root_session_id, parent_session_id, id)), id) WHERE deleted_at IS NULL;
        `);
    },
    async downPg(client) {
        await client.query(`
            DROP INDEX IF EXISTS idx_sessions_live_branch_root;
            ALTER TABLE chat_session_shares DROP COLUMN IF EXISTS seen_at;
        `);
    }
}];
