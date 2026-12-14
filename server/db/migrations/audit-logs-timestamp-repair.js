'use strict';

// 保留旧迁移编号。相邻编号、其他用户的 IP 和升级时间都不能证明操作发生的时间或来源。
module.exports = [{
    id: '202610210001_audit_logs_timestamp_repair',
    description: '保留历史审计缺失的时间和来源，停止推算回填。',
    async upPg() {}
}];
