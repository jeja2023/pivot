'use strict';

module.exports = {
    id: '202612120002_model_user_agent',
    description: '允许模型端点指定 User-Agent，空值沿用默认客户端标识。',
    async upPg(client) {
        await client.query("ALTER TABLE models ADD COLUMN IF NOT EXISTS user_agent VARCHAR(512) NOT NULL DEFAULT ''");
    },
    async downPg(client) {
        await client.query('ALTER TABLE models DROP COLUMN IF EXISTS user_agent');
    }
};
