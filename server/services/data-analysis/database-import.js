
const { MAX_UPLOAD_ROWS } = require('./shared');
const { createDatasetFromRows } = require('./datasets');

// db.run_readonly_query 的工具契约与 SQL 治理硬上限均为 1000 行；导入上限必须与之对齐，避免未传 limit 时被 Schema 拒绝。
const DB_TOOL_MAX_ROWS = 1000;
const MAX_DB_IMPORT_ROWS = Math.min(DB_TOOL_MAX_ROWS, MAX_UPLOAD_ROWS, Math.max(1, Number.parseInt(process.env.DATA_ANALYSIS_DB_IMPORT_MAX_ROWS || String(DB_TOOL_MAX_ROWS), 10) || DB_TOOL_MAX_ROWS));

// 从已配置的 MCP 数据库连接导入：执行只读查询（或对整表的 SELECT），把返回行落成数据集。
// 安全：仅复用现有数据库 MCP 工具链（只读校验、白名单治理、脱敏、SSRF 守卫都在其中），
// 本函数不直接连库。limit 受 MAX_DB_IMPORT_ROWS 上限保护。
async function importFromDatabase({ user, mcpServerId, sql, table, schema, limit, name }) {
    // 延迟引入，避免与 mcp-client 之间形成模块加载环。
    const { getAccessibleMcpServer } = require('../mcp-client');
    const { executeMcpTool } = require('../mcp-client');
    const { defaultToolPolicyEngine } = require('../tool-policy-engine');

    const serverId = Number(mcpServerId);
    if (!serverId) {
        const err = new Error('请选择一个服务器可访问数据库。');
        err.status = 400;
        throw err;
    }
    const server = await getAccessibleMcpServer(serverId, user);
    if (!server || String(server.base_url || '').indexOf('pivot-db://') !== 0) {
        const err = new Error('服务器可访问数据库不存在或无权访问。');
        err.status = 404;
        throw err;
    }
    const safeLimit = Math.min(Math.max(Number(limit) || MAX_DB_IMPORT_ROWS, 1), MAX_DB_IMPORT_ROWS);
    let result;
    const invoke = async toolInput => await defaultToolPolicyEngine.invoke({
        actor: user,
        toolName: `mcp.${server.id}.db.run_readonly_query`,
        input: toolInput,
        source: 'data_analysis',
        options: { entrypoint: 'data_analysis_import' }
    }, async evaluation => await executeMcpTool(`mcp.${server.id}.db.run_readonly_query`, evaluation.input, user, { source: 'data-analysis', connectionAccountId: evaluation.connection?.id || null }));
    const trimmedSql = String(sql || '').trim();
    const trimmedTable = String(table || '').trim();
    if (trimmedSql) {
        result = await invoke({ sql: trimmedSql, limit: safeLimit });
    } else if (trimmedTable) {
        // 无显式 SQL 时，对指定表做一次受限的全列 SELECT（由 db.run_readonly_query 内部治理与限行）。
        const safeIdent = `"${trimmedTable.replace(/"/g, '""')}"`;
        const qualified = schema ? `"${String(schema).replace(/"/g, '""')}".${safeIdent}` : safeIdent;
        result = await invoke({ sql: `SELECT * FROM ${qualified}`, limit: safeLimit });
    } else {
        const err = new Error('请提供要导入的 SQL 查询或数据表名。');
        err.status = 400;
        throw err;
    }
    const payload = result?.structuredContent || result;
    const rows = Array.isArray(payload?.rows) ? payload.rows : (Array.isArray(payload) ? payload : []);
    const datasetName = name || trimmedTable || `${server.name || '数据库'}导入`;
    return createDatasetFromRows({
        user,
        name: datasetName,
        rows,
        sourceType: 'database',
        sourceRowCount: payload?.total ?? payload?.rowCount ?? rows.length,
        sourceColumnCount: rows[0] && typeof rows[0] === 'object' ? Object.keys(rows[0]).length : 0,
        truncated: payload?.truncated === true,
        truncationReason: payload?.truncated ? `数据库查询达到导入上限 ${safeLimit} 行` : ''
    });
}

module.exports = {
    MAX_DB_IMPORT_ROWS,
    importFromDatabase
};
