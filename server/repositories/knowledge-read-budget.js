'use strict';

const { queryWithStatementTimeout } = require('../db/client');
const { getScopedSession } = require('../db/scoped-session');

function readKnowledgeRows(sql, params, budgetMs) {
    const configured = Number.parseInt(process.env.PG_STATEMENT_TIMEOUT_MS, 10);
    const timeoutMs = configured > 0 ? Math.min(budgetMs, configured) : budgetMs;
    return queryWithStatementTimeout(sql, params, getScopedSession() ? 0 : timeoutMs);
}

// 同一路召回的补查和兼容回退共用截止时间，剩余时间不足时不能传 0 关闭数据库超时。
function createKnowledgeReadBudget(totalMs, signal, read = readKnowledgeRows) {
    const deadline = Date.now() + totalMs;
    return async (sql, params, perQueryMs = totalMs) => {
        signal?.throwIfAborted();
        const remaining = Math.min(deadline - Date.now(), perQueryMs);
        if (remaining <= 0) throw Object.assign(new Error('知识库查询超时，请缩小范围后重试。'), { code: 'KNOWLEDGE_READ_TIMEOUT', status: 503 });
        const rows = await read(sql, params, remaining);
        signal?.throwIfAborted();
        return rows;
    };
}

module.exports = { createKnowledgeReadBudget, readKnowledgeRows };
