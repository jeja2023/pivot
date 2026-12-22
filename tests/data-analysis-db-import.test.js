'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MAX_DB_IMPORT_ROWS } = require('../server/services/data-analysis/database-import');
const { validateValueAgainstSchema } = require('../server/services/agent-dag-contracts');
const { SQL_TOOL_DEFINITIONS } = require('../server/services/database-mcp/tool-definitions');

test('数据分析数据库导入默认上限不超过 db.run_readonly_query 的 schema maximum (1000)', () => {
    const queryTool = SQL_TOOL_DEFINITIONS.find(item => item.name === 'db.run_readonly_query');
    assert.ok(queryTool, 'db.run_readonly_query 工具定义必须存在');
    const schemaMax = queryTool.inputSchema?.properties?.limit?.maximum;
    assert.equal(schemaMax, 1000);
    assert.ok(MAX_DB_IMPORT_ROWS >= 1 && MAX_DB_IMPORT_ROWS <= schemaMax,
        `MAX_DB_IMPORT_ROWS (${MAX_DB_IMPORT_ROWS}) 必须 <= ${schemaMax}`);
    const issues = validateValueAgainstSchema(
        { sql: 'SELECT * FROM t_demo LIMIT 500', limit: MAX_DB_IMPORT_ROWS },
        queryTool.inputSchema,
        { allowTemplates: false },
        'input',
        []
    );
    assert.deepEqual(issues, []);
});
