'use strict';

const { redactAnalysisRows } = require('./shared');

// 按完整记录缩减模型输入，并将模型实际看到的范围同步给查询证据。
function queryObservation(result, columns) {
    const rows = redactAnalysisRows(result.rows.slice(0, 30), columns);
    const scope = { rowCount: result.rowCount, queryTruncated: Boolean(result.truncated),
        visibleRows: rows.length, characterLimited: false, truncated: false };
    let fields = result.columns;
    for (;;) {
        scope.visibleRows = rows.length;
        scope.truncated = scope.queryTruncated || rows.length < result.rowCount;
        const observation = JSON.stringify({ ...scope, columns: fields, rows, sensitiveDataRedacted: true,
            ...(scope.truncated ? { notice: '仅可依据已展示的记录作答，完整统计请重新执行聚合查询。' } : {}) });
        if (observation.length <= 4000) return { observation, scope };
        scope.characterLimited = true;
        if (rows.length) rows.pop();
        else { fields = []; scope.columnsOmitted = true; }
    }
}

module.exports = { queryObservation };
