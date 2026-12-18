'use strict';

const { renameDecisionTables } = require('./decision-table-archive');

module.exports = {
    id: '202612180001_decision_history_retirement',
    description: '退役历史决策及执行结果表，原地归档以便回退，保留显式路由偏好和聚合指标。',
    async upPg(client) { await renameDecisionTables(client, 'history'); },
    async downPg(client) { await renameDecisionTables(client, 'history', true); }
};
