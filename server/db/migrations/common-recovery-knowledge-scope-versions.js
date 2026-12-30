'use strict';

const tables = ['knowledge_scope_versions'];

module.exports = {
    id: '202612300001_common_recovery_knowledge_scope_versions',
    description: '为 knowledge_scope_versions 补齐共同恢复写入保护。',
    async upPg(client) {
        for (const table of tables) {
            await client.query(`DROP TRIGGER IF EXISTS pivot_common_recovery_write ON "${table}";
                CREATE TRIGGER pivot_common_recovery_write BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON "${table}"
                FOR EACH STATEMENT EXECUTE FUNCTION pivot_common_recovery_write_barrier()`);
        }
    },
    async checkPg(client) {
        const result = await client.query(`SELECT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_proc p ON p.oid = t.tgfoid
            WHERE n.nspname = current_schema() AND c.relname = ANY($1) AND NOT t.tgisinternal
              AND t.tgname = 'pivot_common_recovery_write' AND t.tgenabled = 'O' AND t.tgtype = 62
              AND p.proname = 'pivot_common_recovery_write_barrier'`, [tables]);
        return result.rows.length === tables.length;
    },
    async downPg(client) {
        for (const table of tables) await client.query(`DROP TRIGGER IF EXISTS pivot_common_recovery_write ON "${table}"`);
    }
};
