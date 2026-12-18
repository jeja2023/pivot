'use strict';

const { renameDecisionTables } = require('./decision-table-archive');

module.exports = {
    id: '202612080003_decision_learning_retirement',
    description: '归档冻结评测、审核与策略制品表，保留在线路由偏好和历史审计。',
    async upPg(client) { await renameDecisionTables(client, 'learning'); },
    async downPg(client) { await renameDecisionTables(client, 'learning', true); }
};
