'use strict';

module.exports = {
    id: '202612050002_chat_task_active_operation_index',
    description: '为对话执行摘要按操作及尝试核对最新事件补充索引。',
    upPg: client => client.query(`CREATE INDEX IF NOT EXISTS idx_agent_events_chat_operation_seq
        ON agent_events(run_id, user_id, (payload->>'operationKey'), (COALESCE(payload->>'attempt', '1')), event_seq DESC)
        WHERE payload->>'operationKey' <> ''`),
    downPg: client => client.query('DROP INDEX IF EXISTS idx_agent_events_chat_operation_seq')
};
