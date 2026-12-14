'use strict';

const operationTransitionSql = require('./operation-transition-sql');

module.exports = {
    id: '202612140005_audit_event_time',
    description: '按任务来源时间记录状态事件，未知的历史操作时间不自动补写',
    async upPg(client) {
        await client.query(operationTransitionSql(true, true));
        await client.query('ALTER TABLE audit_logs ALTER COLUMN "timestamp" DROP DEFAULT');
    },
    async downPg(client) {
        await client.query(operationTransitionSql(true));
        await client.query('ALTER TABLE audit_logs ALTER COLUMN "timestamp" SET DEFAULT CURRENT_TIMESTAMP');
    }
};
