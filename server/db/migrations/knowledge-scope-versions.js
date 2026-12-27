'use strict';

const REQUIRED_TRIGGERS = [
    'trg_ksv_knowledge_docs',
    'trg_ksv_knowledge_entities',
    'trg_ksv_knowledge_relations',
    'trg_ksv_knowledge_graph_claims',
    'trg_ksv_rag_feedback'
];

module.exports = [{
    id: '202612270003_knowledge_scope_versions',
    description: '新增轻量级 knowledge_scope_versions 版本表与触发器，将 RAG 检索缓存作用域校验从 5 表全库聚合降为 O(1) 主键查询。',
    async upPg(client) {
        await client.query(`
            CREATE TABLE IF NOT EXISTS knowledge_scope_versions (
                scope_key TEXT PRIMARY KEY,
                version BIGINT NOT NULL DEFAULT 1,
                doc_count BIGINT NOT NULL DEFAULT 0,
                chunk_count BIGINT NOT NULL DEFAULT 0,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `);
        await client.query(`
            CREATE OR REPLACE FUNCTION bump_knowledge_scope_key(
                p_key TEXT,
                p_doc_delta BIGINT DEFAULT 0,
                p_chunk_delta BIGINT DEFAULT 0
            ) RETURNS VOID LANGUAGE plpgsql AS $$
            BEGIN
                IF p_key IS NULL OR p_key = '' THEN
                    RETURN;
                END IF;
                INSERT INTO knowledge_scope_versions (scope_key, version, doc_count, chunk_count, updated_at)
                VALUES (p_key, 1, GREATEST(0, p_doc_delta), GREATEST(0, p_chunk_delta), NOW())
                ON CONFLICT (scope_key) DO UPDATE SET
                    version = knowledge_scope_versions.version + 1,
                    doc_count = GREATEST(0, knowledge_scope_versions.doc_count + p_doc_delta),
                    chunk_count = GREATEST(0, knowledge_scope_versions.chunk_count + p_chunk_delta),
                    updated_at = NOW();
            END;
            $$
        `);
        await client.query(`
            CREATE OR REPLACE FUNCTION trg_ksv_knowledge_docs_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
            DECLARE
                old_active BOOLEAN := FALSE;
                new_active BOOLEAN := FALSE;
                old_chunks BIGINT := 0;
                new_chunks BIGINT := 0;
                old_uid BIGINT := NULL;
                new_uid BIGINT := NULL;
                old_d BIGINT := 0;
                new_d BIGINT := 0;
                old_c BIGINT := 0;
                new_c BIGINT := 0;
            BEGIN
                IF TG_OP = 'UPDATE' THEN
                    IF OLD.status IS NOT DISTINCT FROM NEW.status
                       AND OLD.deleted_at IS NOT DISTINCT FROM NEW.deleted_at
                       AND OLD.is_enabled IS NOT DISTINCT FROM NEW.is_enabled
                       AND OLD.chunk_count IS NOT DISTINCT FROM NEW.chunk_count
                       AND OLD.user_id IS NOT DISTINCT FROM NEW.user_id
                       AND OLD.collection_id IS NOT DISTINCT FROM NEW.collection_id
                       AND OLD.updated_at IS NOT DISTINCT FROM NEW.updated_at
                       AND OLD.processed_at IS NOT DISTINCT FROM NEW.processed_at THEN
                        RETURN NEW;
                    END IF;
                END IF;
                IF TG_OP IN ('UPDATE', 'DELETE') THEN
                    old_uid := OLD.user_id;
                    old_active := OLD.deleted_at IS NULL AND OLD.status IN ('ready', 'lexical_ready') AND COALESCE(OLD.is_enabled, 1) = 1;
                    old_chunks := COALESCE(OLD.chunk_count, 0);
                    IF old_active THEN old_d := 1; old_c := old_chunks; END IF;
                END IF;
                IF TG_OP IN ('INSERT', 'UPDATE') THEN
                    new_uid := NEW.user_id;
                    new_active := NEW.deleted_at IS NULL AND NEW.status IN ('ready', 'lexical_ready') AND COALESCE(NEW.is_enabled, 1) = 1;
                    new_chunks := COALESCE(NEW.chunk_count, 0);
                    IF new_active THEN new_d := 1; new_c := new_chunks; END IF;
                END IF;
                PERFORM bump_knowledge_scope_key('global:knowledge_docs', 0, 0);
                IF TG_OP = 'UPDATE' AND old_uid IS NOT DISTINCT FROM new_uid THEN
                    IF new_uid IS NOT NULL THEN
                        PERFORM bump_knowledge_scope_key('user:' || new_uid::text || ':knowledge_docs', new_d - old_d, new_c - old_c);
                    END IF;
                ELSE
                    IF old_uid IS NOT NULL THEN
                        PERFORM bump_knowledge_scope_key('user:' || old_uid::text || ':knowledge_docs', -old_d, -old_c);
                    END IF;
                    IF new_uid IS NOT NULL THEN
                        PERFORM bump_knowledge_scope_key('user:' || new_uid::text || ':knowledge_docs', new_d, new_c);
                    END IF;
                END IF;
                RETURN COALESCE(NEW, OLD);
            END;
            $$
        `);
        await client.query(`
            CREATE OR REPLACE FUNCTION trg_ksv_scoped_table_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
            DECLARE
                old_uid BIGINT := NULL;
                new_uid BIGINT := NULL;
            BEGIN
                IF TG_OP IN ('UPDATE', 'DELETE') THEN old_uid := OLD.user_id; END IF;
                IF TG_OP IN ('INSERT', 'UPDATE') THEN new_uid := NEW.user_id; END IF;
                IF TG_TABLE_NAME <> 'rag_feedback' THEN
                    PERFORM bump_knowledge_scope_key('global:' || TG_TABLE_NAME, 0, 0);
                END IF;
                IF old_uid IS NOT NULL THEN
                    PERFORM bump_knowledge_scope_key('user:' || old_uid::text || ':' || TG_TABLE_NAME, 0, 0);
                END IF;
                IF new_uid IS NOT NULL AND new_uid IS DISTINCT FROM old_uid THEN
                    PERFORM bump_knowledge_scope_key('user:' || new_uid::text || ':' || TG_TABLE_NAME, 0, 0);
                END IF;
                RETURN COALESCE(NEW, OLD);
            END;
            $$
        `);
        await client.query(`
            CREATE OR REPLACE FUNCTION trg_ksv_global_docs_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
            BEGIN
                PERFORM bump_knowledge_scope_key('global:knowledge_docs', 0, 0);
                IF TG_TABLE_NAME = 'knowledge_doc_tags' THEN
                    IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.user_id IS NOT NULL THEN
                        PERFORM bump_knowledge_scope_key('user:' || OLD.user_id::text || ':knowledge_docs', 0, 0);
                    END IF;
                    IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.user_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.user_id IS DISTINCT FROM OLD.user_id) THEN
                        PERFORM bump_knowledge_scope_key('user:' || NEW.user_id::text || ':knowledge_docs', 0, 0);
                    END IF;
                END IF;
                RETURN COALESCE(NEW, OLD);
            END;
            $$
        `);

        // 按现有知识库数据回填每用户 ready 文档与分片计数，保证升级后缓存键立即可用。
        await client.query(`
            INSERT INTO knowledge_scope_versions (scope_key, version, doc_count, chunk_count, updated_at)
            SELECT
                'user:' || user_id::text || ':knowledge_docs',
                1,
                COUNT(*),
                COALESCE(SUM(chunk_count), 0),
                NOW()
            FROM knowledge_docs
            WHERE user_id IS NOT NULL
              AND deleted_at IS NULL
              AND status IN ('ready', 'lexical_ready')
              AND COALESCE(is_enabled, 1) = 1
            GROUP BY user_id
            ON CONFLICT (scope_key) DO NOTHING
        `);
        await client.query(`
            INSERT INTO knowledge_scope_versions (scope_key, version, doc_count, chunk_count, updated_at)
            VALUES
                ('global:knowledge_docs', 1, 0, 0, NOW()),
                ('global:knowledge_entities', 1, 0, 0, NOW()),
                ('global:knowledge_relations', 1, 0, 0, NOW()),
                ('global:knowledge_graph_claims', 1, 0, 0, NOW())
            ON CONFLICT (scope_key) DO NOTHING
        `);

        await client.query('DROP TRIGGER IF EXISTS trg_ksv_knowledge_docs ON knowledge_docs');
        await client.query('CREATE TRIGGER trg_ksv_knowledge_docs AFTER INSERT OR UPDATE OR DELETE ON knowledge_docs FOR EACH ROW EXECUTE FUNCTION trg_ksv_knowledge_docs_fn()');

        for (const table of ['knowledge_entities', 'knowledge_relations', 'knowledge_graph_claims', 'rag_feedback']) {
            const name = `trg_ksv_${table}`;
            await client.query(`DROP TRIGGER IF EXISTS ${name} ON ${table}`);
            await client.query(`CREATE TRIGGER ${name} AFTER INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION trg_ksv_scoped_table_fn()`);
        }

        for (const table of ['knowledge_doc_tags', 'knowledge_collections', 'knowledge_documents', 'knowledge_sources']) {
            const reg = await client.query('SELECT to_regclass($1) AS rel', [table]);
            if (!reg?.rows?.[0]?.rel) continue;
            const name = `trg_ksv_${table}`;
            await client.query(`DROP TRIGGER IF EXISTS ${name} ON ${table}`);
            await client.query(`CREATE TRIGGER ${name} AFTER INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION trg_ksv_global_docs_fn()`);
        }
    },
    async checkPg(client) {
        const tableRes = await client.query("SELECT to_regclass('knowledge_scope_versions') AS rel");
        if (!tableRes?.rows?.[0]?.rel) return false;
        const trigRes = await client.query(`
            SELECT COUNT(*) AS count
            FROM pg_trigger t
            JOIN pg_class c ON c.oid = t.tgrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = current_schema()
              AND t.tgname = ANY($1::text[])
        `, [REQUIRED_TRIGGERS]);
        return Number(trigRes?.rows?.[0]?.count || 0) === REQUIRED_TRIGGERS.length;
    }
}];
