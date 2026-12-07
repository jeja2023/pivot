'use strict';

module.exports = {
    id: '202612070001_model_thinking_control_mode',
    description: '为模型配置新增关闭思考控制协议字段（thinking_control_mode），解除对模型名称硬编码的依赖。',
    async upPg(client) {
        await client.query(`
            ALTER TABLE models
                ADD COLUMN IF NOT EXISTS thinking_control_mode VARCHAR(32) NOT NULL DEFAULT 'auto'
        `);
    },
    async downPg(client) {
        await client.query('ALTER TABLE models DROP COLUMN IF EXISTS thinking_control_mode');
    }
};
