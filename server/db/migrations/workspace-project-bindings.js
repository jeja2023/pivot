'use strict';

module.exports = {
    id: '202612190001_workspace_project_bindings',
    description: '将编程会话与原始任务绑定到设备和项目，历史记录初始留空。',
    async upPg(client) {
        await client.query('ALTER TABLE sessions ADD COLUMN IF NOT EXISTS workspace_project_binding VARCHAR(160)');
        await client.query('ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS workspace_project_binding VARCHAR(160)');
    },
    async downPg(client) {
        await client.query('ALTER TABLE agent_runs DROP COLUMN IF EXISTS workspace_project_binding');
        await client.query('ALTER TABLE sessions DROP COLUMN IF EXISTS workspace_project_binding');
    }
};
