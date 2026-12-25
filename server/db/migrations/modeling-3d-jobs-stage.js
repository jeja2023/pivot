'use strict';

module.exports = {
    id: '202612230005_modeling_3d_jobs_stage',
    description: '补齐 modeling_3d_jobs.stage 列，修复旧库升级后渲染租约清理触发 42703 的问题。',
    async upPg(client) {
        await client.query('ALTER TABLE modeling_3d_jobs ADD COLUMN IF NOT EXISTS stage TEXT');
    },
    async checkPg(client) {
        if (await require('./modeling-3d-retirement').isModeling3dRetired(client)) return true;
        const result = await client.query(`
            SELECT 1
            FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = 'modeling_3d_jobs'
              AND column_name = 'stage'
        `);
        return result.rowCount === 1;
    },
    async downPg(client) {
        await client.query('ALTER TABLE modeling_3d_jobs DROP COLUMN IF EXISTS stage');
    }
};
