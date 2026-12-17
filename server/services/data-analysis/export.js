
const fs = require('fs');
const { pipeline } = require('node:stream/promises');
const XLSX = require('@e965/xlsx');
const {
    exportRoot,
    tempRoot,
    MAX_QUERY_LIMIT,
    ensureAnalysisDirs,
    getDatasetForUser,
    resolveAnalysisUser,
    getDatasetPaths,
    resolveInside,
    analysisId,
    sqlIdent,
    sqlLiteral,
    createDuckConnection,
    parquetToRows,
    withAnalysisSlot,
    bestEffortRemove,
    recordArtifact
} = require('./shared');

// 用 DuckDB 直接把 parquet COPY 成临时 CSV（带表头），再以流式方式在前面补 UTF-8 BOM
// \u5199\u5165\u6700\u7EC8\u6587\u4EF6\uFF0C\u5168\u7A0B\u5E38\u91CF\u5185\u5B58\uFF0C\u907F\u514D\u628A\u6574\u8868\u884C\u8F7D\u5165 JS \u540E\u518D\u62FC\u5B57\u7B26\u4E32\u3002
async function duckCopyToCsv(parquetPath, columns, targetPath) {
    const selectList = columns.map(column => `${sqlIdent(column.key)} AS ${sqlIdent(column.name)}`).join(', ');
    return copySelectCsv(`SELECT ${selectList} FROM read_parquet(${sqlLiteral(parquetPath)})`, targetPath);
}

async function copySelectCsv(select, targetPath) {
    const sql = `COPY (${select}) TO ${sqlLiteral(targetPath)} (FORMAT CSV, HEADER, DELIMITER ',')`;
    const { instance, connection } = await createDuckConnection();
    try {
        await connection.run(sql);
    } finally {
        connection.closeSync();
        instance.closeSync();
    }
}

function prependBomStream(sourcePath, targetPath) {
    const input = fs.createReadStream(sourcePath);
    const out = fs.createWriteStream(targetPath, { encoding: 'utf8' });
    out.write('\uFEFF');
    return pipeline(input, out);
}

// 直接把整张数据集的 parquet 拷贝为新的 parquet 导出文件，全程在 DuckDB 内完成。
async function duckCopyToParquet(parquetPath, columns, targetPath) {
    const selectList = columns.length
        ? columns.map(column => `${sqlIdent(column.key)} AS ${sqlIdent(column.name)}`).join(', ')
        : '*';
    const sql = `
        COPY (
            SELECT ${selectList}
            FROM read_parquet(${sqlLiteral(parquetPath)})
        ) TO ${sqlLiteral(targetPath)} (FORMAT PARQUET, COMPRESSION ZSTD)
    `;
    const { instance, connection } = await createDuckConnection();
    try {
        await connection.run(sql);
    } finally {
        connection.closeSync();
        instance.closeSync();
    }
}

// 写 XLSX：以 MAX_QUERY_LIMIT 为页大小从 parquet 分页读出整表，累积为 AOA 后一次性成表写盘。
// 列名使用人类可读显示名。对工作台量级（默认 ≤20 万行）内存可接受。
async function duckWriteXlsx(parquetPath, columns, targetPath, displayName) {
    const pageSize = MAX_QUERY_LIMIT;
    let offset = 0;
    const aoa = [];
    if (columns.length) aoa.push(columns.map(column => column.name));
    for (;;) {
        const page = await parquetToRows(parquetPath, { limit: pageSize, offset });
        if (!page.length) break;
        if (offset + page.length > 1048575) throw Object.assign(new Error('数据超过 Excel 单表行数上限，请改用 CSV。'), { status: 422 });
        // parquet 列以 c_N 为键（createParquetFromRows），表头用显示名、取值用 key。
        page.forEach(record => {
            aoa.push(columns.length ? columns.map(column => record[column.key] ?? '') : Object.values(record));
        });
        offset += pageSize;
        if (page.length < pageSize) break;
    }
    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet(aoa);
    const sheetName = String(displayName || 'Sheet1').replace(/[\\/?*[\]:]/g, '_').slice(0, 31) || 'Sheet1';
    XLSX.utils.book_append_sheet(workbook, sheet, sheetName);
    await fs.promises.writeFile(targetPath, XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }));
    return aoa.length - (columns.length ? 1 : 0);
}

async function withQueryCsv(userId, source, deliver) {
    return withSelectCsv(userId, `SELECT * FROM read_parquet(${sqlLiteral(source)})`, deliver);
}

async function withSelectCsv(userId, select, deliver) {
    await ensureAnalysisDirs();
    const raw = resolveInside(tempRoot, `${analysisId('query')}.csv`);
    const file = resolveInside(tempRoot, `${analysisId('query')}.csv`);
    try {
        await withAnalysisSlot(async () => {
            await copySelectCsv(select, raw);
            await prependBomStream(raw, file);
        }, { userId });
        return await deliver(file);
    } finally {
        await Promise.all([bestEffortRemove(raw), bestEffortRemove(file)]);
    }
}

const EXPORT_FORMATS = {
    csv: { ext: 'csv' },
    xlsx: { ext: 'xlsx' },
    parquet: { ext: 'parquet' }
};

async function exportDataset(userId, datasetId, format = 'csv') {
    await ensureAnalysisDirs();
    const fmt = String(format || 'csv').toLowerCase();
    if (!EXPORT_FORMATS[fmt]) {
        const err = new Error('仅支持导出 CSV、XLSX 或 Parquet 格式。');
        err.status = 400;
        throw err;
    }
    const actor = await resolveAnalysisUser(userId);
    if (!actor) throw Object.assign(new Error('当前账号不可用。'), { status: 401 });
    const row = await getDatasetForUser(actor, datasetId);
    // 共享数据集导出只能包含调用者获授权的字段，机密/受限字段不会被导出到临时文件。
    const columns = await require('./governance').getAccessibleDatasetColumns(actor, row);
    if (!columns.length) throw Object.assign(new Error('当前共享权限没有可导出字段，请联系数据集所有者。'), { status: 403, code: 'ANALYSIS_FIELD_ACCESS_DENIED' });
    if (fmt === 'xlsx' && Number(row.row_count) > 1048575) {
        throw Object.assign(new Error('单张 Excel 表最多容纳 1,048,575 条数据，请使用 CSV 或 Parquet 导出。'), { status: 422 });
    }
    const { parquetPath } = getDatasetPaths(row);
    const exportDir = resolveInside(exportRoot, String(actor.id));
    await fs.promises.mkdir(exportDir, { recursive: true });
    const baseName = row.name.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').slice(0, 80);
    const ext = EXPORT_FORMATS[fmt].ext;
    const fileName = `${baseName}-${Date.now()}.${ext}`;
    const filePath = resolveInside(exportDir, fileName);
    await withAnalysisSlot(async () => {
        if (fmt === 'csv') {
            const tmpPath = resolveInside(tempRoot, `${analysisId('csv')}.csv`);
            try {
                await duckCopyToCsv(parquetPath, columns, tmpPath);
                await prependBomStream(tmpPath, filePath);
            } finally {
                bestEffortRemove(tmpPath);
            }
        } else if (fmt === 'parquet') {
            await duckCopyToParquet(parquetPath, columns, filePath);
        } else {
            await duckWriteXlsx(parquetPath, columns, filePath, row.name);
        }
    }, { userId: Number(userId?.id || userId) });
    await recordArtifact({
        userId: actor.id,
        datasetId,
        type: 'export',
        title: fileName,
        filePath,
        metadata: { format: fmt, rows: row.row_count }
    });
    return { filePath, fileName };
}

// 兼容旧入口：保留 exportDatasetCsv 作为 exportDataset(..., 'csv') 的薄封装。
async function exportDatasetCsv(userId, datasetId) {
    return exportDataset(userId, datasetId, 'csv');
}

module.exports = {
    exportDataset,
    exportDatasetCsv,
    withQueryCsv,
    withSelectCsv
};
