'use strict';

const tables = ['workspace_authorization_policy', 'workspace_authorizations'];
const archivedTables = tables.map(name => `archived_${name}`);

module.exports = {
    id: '202612230003_common_recovery_workspace_authorizations',
    description: '为限时授权和站点策略补齐共同恢复写入保护。',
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
              AND p.proname = 'pivot_common_recovery_write_barrier'`, [[...tables, ...archivedTables]]);
        const names = new Set(result.rows.map(row => row.relname));
        return tables.every(name => names.has(name)) || archivedTables.every(name => names.has(name));
    },
    async downPg(client) {
        for (const table of tables) await client.query(`DROP TRIGGER IF EXISTS pivot_common_recovery_write ON "${table}"`);
    }
};
