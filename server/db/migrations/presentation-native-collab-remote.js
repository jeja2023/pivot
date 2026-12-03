'use strict';

/**
 * 原生 PPTX 原稿协作（协作者、评论批注、在线状态）与远程投屏会话表结构。
 */
const tables = [
    `CREATE TABLE IF NOT EXISTS presentation_native_collaborators (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        tenant_id BIGINT NOT NULL,
        document_id VARCHAR(80) NOT NULL REFERENCES presentation_native_documents(id) ON DELETE CASCADE,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role VARCHAR(32) NOT NULL DEFAULT 'editor',
        invited_by BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (document_id, user_id),
        CONSTRAINT presentation_native_collaborator_role_check CHECK (role IN ('editor', 'viewer', 'commenter'))
    )`,
    `CREATE TABLE IF NOT EXISTS presentation_native_comments (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        tenant_id BIGINT NOT NULL,
        document_id VARCHAR(80) NOT NULL REFERENCES presentation_native_documents(id) ON DELETE CASCADE,
        slide_id VARCHAR(64) NOT NULL DEFAULT '',
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        parent_id BIGINT NULL REFERENCES presentation_native_comments(id) ON DELETE CASCADE,
        content TEXT NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'open',
        resolved_by BIGINT NULL REFERENCES users(id) ON DELETE SET NULL,
        resolved_at TIMESTAMPTZ NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        deleted_at TIMESTAMPTZ NULL,
        CONSTRAINT presentation_native_comment_status_check CHECK (status IN ('open', 'resolved'))
    )`,
    `CREATE TABLE IF NOT EXISTS presentation_native_presence (
        document_id VARCHAR(80) NOT NULL REFERENCES presentation_native_documents(id) ON DELETE CASCADE,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        slide_id VARCHAR(64) NOT NULL DEFAULT '',
        last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (document_id, user_id)
    )`,
    `CREATE TABLE IF NOT EXISTS presentation_native_remote_sessions (
        id VARCHAR(96) PRIMARY KEY,
        tenant_id BIGINT NOT NULL,
        document_id VARCHAR(80) NOT NULL REFERENCES presentation_native_documents(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        owner_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash CHAR(64) NOT NULL UNIQUE,
        current_slide_index INTEGER NOT NULL DEFAULT 0,
        status VARCHAR(24) NOT NULL DEFAULT 'active',
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        closed_at TIMESTAMPTZ NULL,
        CONSTRAINT presentation_native_remote_status_check CHECK (status IN ('active', 'closed', 'expired'))
    )`
];

const indexes = [
    'CREATE INDEX IF NOT EXISTS idx_presentation_native_collab_user ON presentation_native_collaborators(user_id, document_id)',
    'CREATE INDEX IF NOT EXISTS idx_presentation_native_comments_doc ON presentation_native_comments(document_id, slide_id, deleted_at, created_at ASC)',
    'CREATE INDEX IF NOT EXISTS idx_presentation_native_presence_seen ON presentation_native_presence(last_seen_at)',
    'CREATE INDEX IF NOT EXISTS idx_presentation_native_remote_owner ON presentation_native_remote_sessions(tenant_id, owner_user_id, status, expires_at DESC)'
];

const tableNames = [
    'presentation_native_collaborators',
    'presentation_native_comments',
    'presentation_native_presence',
    'presentation_native_remote_sessions'
];

async function attachCommonRecoveryTriggers(client) {
    for (const table of tableNames) {
        await client.query(`DROP TRIGGER IF EXISTS pivot_common_recovery_write ON "${table}";
            CREATE TRIGGER pivot_common_recovery_write BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON "${table}"
            FOR EACH STATEMENT EXECUTE FUNCTION pivot_common_recovery_write_barrier()`);
    }
}

module.exports = [{
    id: '202612030001_presentation_native_collab_remote',
    description: '新增原生 PPTX 原稿协作者、评论批注、在线状态与远程投屏会话表并补齐共同恢复保护。',
    async upPg(client) {
        for (const statement of [...tables, ...indexes]) await client.query(statement);
        await attachCommonRecoveryTriggers(client);
    },
    async checkPg(client) {
        const result = await client.query(`SELECT to_regclass(format('%I.presentation_native_collaborators', current_schema())) IS NOT NULL
            AND to_regclass(format('%I.presentation_native_comments', current_schema())) IS NOT NULL
            AND to_regclass(format('%I.presentation_native_presence', current_schema())) IS NOT NULL
            AND to_regclass(format('%I.presentation_native_remote_sessions', current_schema())) IS NOT NULL AS present`);
        return result.rows[0]?.present === true;
    },
    async downPg(client) {
        await client.query(`
            DROP TABLE IF EXISTS presentation_native_remote_sessions;
            DROP TABLE IF EXISTS presentation_native_presence;
            DROP TABLE IF EXISTS presentation_native_comments;
            DROP TABLE IF EXISTS presentation_native_collaborators;
        `);
    }
}, {
    id: '202612030002_common_recovery_presentation_native_collab',
    description: '为已执行 202612030001 的实例补齐原生 PPTX 协作与远程投屏表共同恢复写入保护触发器。',
    async upPg(client) {
        await attachCommonRecoveryTriggers(client);
    }
}];
module.exports.tables = tables;
module.exports.indexes = indexes;
