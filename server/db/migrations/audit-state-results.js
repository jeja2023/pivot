'use strict';

const operationTransitionSql = require('./operation-transition-sql');

module.exports = {
    id: '202612140004_audit_state_results',
    description: '补齐审批等待、设备领取与重试状态，统一交付对象类型',
    async upPg(client) { await client.query(operationTransitionSql(true)); },
    async downPg(client) { await client.query(operationTransitionSql(false)); }
};
