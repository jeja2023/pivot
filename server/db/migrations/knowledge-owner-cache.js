'use strict';

// 沿用个人文档计数，元数据变化只增加版本；管理员的跨账号检索仍使用全局版本。
module.exports = [{
    id: '202612270004_knowledge_owner_cache',
    description: '为知识检索补齐资料、专题、来源及单位的个人缓存版本。',
    async upPg(client) {
        await client.query(`
            CREATE OR REPLACE FUNCTION trg_ksv_global_docs_fn() RETURNS TRIGGER LANGUAGE plpgsql AS $$
            DECLARE
                old_uid BIGINT;
                new_uid BIGINT;
            BEGIN
                IF TG_TABLE_NAME = 'knowledge_documents' THEN
                    IF TG_OP <> 'INSERT' THEN old_uid := OLD.owner_user_id; END IF;
                    IF TG_OP <> 'DELETE' THEN new_uid := NEW.owner_user_id; END IF;
                ELSIF TG_TABLE_NAME = 'users' THEN
                    new_uid := NEW.id;
                ELSE
                    IF TG_OP <> 'INSERT' THEN old_uid := OLD.user_id; END IF;
                    IF TG_OP <> 'DELETE' THEN new_uid := NEW.user_id; END IF;
                END IF;
                PERFORM bump_knowledge_scope_key('global:knowledge_docs');
                IF old_uid IS NOT NULL THEN
                    PERFORM bump_knowledge_scope_key('user:' || old_uid || ':knowledge_docs');
                END IF;
                IF new_uid IS NOT NULL AND new_uid IS DISTINCT FROM old_uid THEN
                    PERFORM bump_knowledge_scope_key('user:' || new_uid || ':knowledge_docs');
                END IF;
                RETURN NULL;
            END;
            $$;
            DROP TRIGGER IF EXISTS trg_ksv_owner_unit ON users;
            CREATE TRIGGER trg_ksv_owner_unit AFTER UPDATE OF unit, deleted_at ON users
                FOR EACH ROW WHEN (OLD.unit IS DISTINCT FROM NEW.unit OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
                EXECUTE FUNCTION trg_ksv_global_docs_fn();
        `);
    }
}];
