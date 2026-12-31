'use strict';

module.exports = {
    id: '202612310001_chat_session_tool_preference',
    description: '保存普通对话明确设置的会话工具禁用状态。',
    async upPg(client) {
        await client.query('ALTER TABLE sessions ADD COLUMN IF NOT EXISTS chat_tools_disabled BOOLEAN NOT NULL DEFAULT FALSE');
    },
    async downPg(client) {
        await client.query('ALTER TABLE sessions DROP COLUMN IF EXISTS chat_tools_disabled');
    }
};
