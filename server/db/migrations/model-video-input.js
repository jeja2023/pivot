'use strict';

module.exports = {
    id: '202612080002_model_video_input',
    description: '记录模型端点是否已通过聊天视频输入验证。',
    async upPg(client) {
        await client.query('ALTER TABLE models ADD COLUMN IF NOT EXISTS supports_video BIGINT NOT NULL DEFAULT 0');
    },
    async downPg(client) {
        await client.query('ALTER TABLE models DROP COLUMN IF EXISTS supports_video');
    }
};
