'use strict';
const shared = require('./shared');
// 只加载已授权字段到受限连接；调用方只能运行内部生成的固定查询。
async function withDatasetColumns(user, datasetId, keys, operation, { rowNumbers = false } = {}) {
    const dataset = await shared.getDatasetForUser(user, datasetId);
    const columns = [...new Set(keys)].map(key => shared.getColumn(dataset, key));
    await require('./governance').assertDatasetFieldsAccessible(user, dataset, columns.map(column => column.key));
    return withParquetColumns(user, shared.getDatasetPaths(dataset).parquetPath, columns,
        connection => operation({ dataset, columns, connection }), { rowNumbers });
}

async function withParquetColumns(user, parquetPath, columns, operation, { rowNumbers = false } = {}) {
    return shared.withAnalysisSlot(async () => {
        const { instance, connection, spillDirectory, cleanupSpill } = await shared.createDuckConnection({ privateSpill: true });
        let cleanupSandbox;
        try {
            const selected = columns.map(column => shared.sqlIdent(column.key));
            if (rowNumbers) selected.push('file_row_number + 1 AS source_row');
            const path = shared.sqlLiteral(parquetPath);
            await shared.withDuckTimeout(connection, () => connection.run(`CREATE TABLE source AS SELECT ${selected.join(',')} FROM read_parquet(${path}${rowNumbers ? ', file_row_number=true' : ''})`));
            cleanupSandbox = await require('./duckdb-sandbox').lockDuckExternalAccess(connection, { spillDirectory });
            return await shared.withDuckTimeout(connection, () => operation(connection));
        } finally { connection.closeSync(); instance.closeSync(); await cleanupSandbox?.(); await cleanupSpill(); }
    }, { userId: user.id });
}
module.exports = { withDatasetColumns, withParquetColumns };
