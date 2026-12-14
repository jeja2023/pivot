'use strict';

module.exports = {
    id: '202612140002_agent_rerun_goal_template_model',
    description: '分开保存整项重跑目标与历史执行目标，保留模板选择的模型。',
    async upPg(client) {
        await client.query(`
            ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS next_run_goal TEXT;
            ALTER TABLE agent_templates ADD COLUMN IF NOT EXISTS model_id BIGINT;
        `);
    },
    async downPg(client) {
        await client.query(`
            ALTER TABLE agent_templates DROP COLUMN IF EXISTS model_id;
            ALTER TABLE agent_runs DROP COLUMN IF EXISTS next_run_goal;
        `);
    }
};
