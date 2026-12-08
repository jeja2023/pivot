'use strict';

module.exports = {
    id: '202612080001_model_thinking_effort',
    description: '为模型配置新增默认思考档位字段（thinking_effort），支持 low / high / xhigh 等思考强度控制。',
    async upPg(client) {
        await client.query(`
            ALTER TABLE models
                ADD COLUMN IF NOT EXISTS thinking_effort VARCHAR(16) NOT NULL DEFAULT ''
        `);
    },
    async downPg(client) {
        await client.query('ALTER TABLE models DROP COLUMN IF EXISTS thinking_effort');
    }
};
