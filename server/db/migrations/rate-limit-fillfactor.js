'use strict';

module.exports = [{
    id: '202612270002_rate_limit_fillfactor',
    description: '为高频 UPSERT 限流计数表设置 fillfactor=70 以提升 HOT 原地更新命中率并降低表膨胀。',
    async upPg(client) {
        await client.query('ALTER TABLE rate_limit_counters SET (fillfactor = 70)');
    },
    async checkPg(client) {
        const result = await client.query(`
            SELECT c.reloptions
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = current_schema()
              AND c.relname = 'rate_limit_counters'
        `);
        const options = result?.rows?.[0]?.reloptions;
        return Array.isArray(options) && options.includes('fillfactor=70');
    }
}];
