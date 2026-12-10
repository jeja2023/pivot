'use strict';

module.exports = [{
    id: '202612090011_chat_reply_versions',
    description: '保留同一条助手回复中已被替换的版本。',
    async upPg(client) {
        await client.query(`
            ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_revision INTEGER NOT NULL DEFAULT 0;
            CREATE TABLE IF NOT EXISTS chat_reply_versions (
                message_id BIGINT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
                revision INTEGER NOT NULL,
                turn_id VARCHAR(80) REFERENCES chat_conversation_turns(id) ON DELETE SET NULL,
                snapshot JSONB NOT NULL,
                PRIMARY KEY (message_id, revision)
            );
            DROP TRIGGER IF EXISTS pivot_common_recovery_write ON chat_reply_versions;
            CREATE TRIGGER pivot_common_recovery_write BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON chat_reply_versions
                FOR EACH STATEMENT EXECUTE FUNCTION pivot_common_recovery_write_barrier();
            CREATE OR REPLACE VIEW chat_legacy_message_usage AS
                SELECT id, user_id, model_id, role, token_count, created_at, deleted_at
                FROM messages WHERE NOT usage_recorded_separately
                UNION ALL
                SELECT m.id, m.user_id, (v.snapshot->>'model_id')::bigint, m.role,
                    (v.snapshot->>'token_count')::integer, (v.snapshot->>'created_at')::timestamptz, m.deleted_at
                FROM chat_reply_versions v JOIN messages m ON m.id = v.message_id
                WHERE (v.snapshot->>'usage_recorded_separately')::boolean = FALSE;
        `);
    }
}];
