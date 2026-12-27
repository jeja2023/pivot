const { validateUserSql } = require('./sql-validation');

const {
    MAX_PREVIEW_ROWS,
    MAX_QUERY_LIMIT,
    DATA_ANALYSIS_QUERY_TIMEOUT_MS,
    MAX_PIVOT_ROWS,
    MAX_PIVOT_COLS,
    jsonParse,
    resolveAnalysisUser,
    getDatasetForUser,
    getColumn,
    normalizeAggregation,
    getDatasetPaths,
    sqlIdent,
    sqlLiteral,
    withAnalysisSlot,
    recordArtifact,
    createDuckConnection,
    withDuckTimeout,
    isMetricNumericColumn
} = require('./shared');
const { numericValueSql } = require('./numeric-values');


const DEFAULT_PIVOT_EMPTY_LABEL = '(空值)';

const PIVOT_AGGREGATION_LABELS = { sum: '求和', count: '计数', avg: '平均', min: '最小', max: '最大' };

function clampInteger(value, min, max, fallback) {
    const num = Number.parseInt(value, 10);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(Math.max(num, min), max);
  }

function normalizePivotSort(value) {
    const sort = String(value || '').toLowerCase();
    if (['total_desc', 'total_asc', 'label_asc', 'label_desc'].includes(sort)) return sort;
    return 'total_desc';
  }

function normalizePivotEmptyLabel(value) {
    const label = String(value || '').trim();
    return (label || DEFAULT_PIVOT_EMPTY_LABEL).slice(0, 40);
  }

function buildPivotLabelExpr(column) {
    return `NULLIF(TRIM(CAST(${sqlIdent(column.key)} AS VARCHAR)), '')`;
}

// 排名和中文数字排序在 DuckDB 异步执行。先汇总完整维度，再截取可见范围和前五项。
async function pivotAxis(connection, fromExpr, labelExpr, valueExpr, sortBy, limit, emptyLabel) {
    const order = sortBy.startsWith('total_') ? 'COALESCE(value, 0) ' + (sortBy === 'total_asc' ? 'ASC' : 'DESC') + ', ' : '';
    const direction = sortBy === 'label_desc' ? 'DESC' : 'ASC';
    // 真实标签可能与用户指定的空值名及其后缀重名，候选数量只需覆盖同前缀的分组。
    const sql = `
        WITH totals AS MATERIALIZED (
            SELECT ${labelExpr} AS label, ${valueExpr} AS value ${fromExpr} GROUP BY 1
        ), candidates AS (
            SELECT i, CASE WHEN i = 0 THEN $1 ELSE $1 || '（缺失' ||
                CASE WHEN i = 1 THEN '' ELSE CAST(i AS VARCHAR) END || '）' END AS candidate
            FROM range(0, 1 + (SELECT count(*) FROM totals WHERE starts_with(label, $1))) t(i)
        ), missing AS (
            SELECT candidate FROM candidates ANTI JOIN totals ON label = candidate ORDER BY i LIMIT 1
        )
        SELECT label, value, candidate AS missing_name, count(*) OVER () AS full_count
        FROM totals CROSS JOIN missing
        ORDER BY ${order}icu_sort_key(COALESCE(label, candidate), 'zh_CN@colNumeric=yes;colStrength=primary') ${direction},
                 label ${direction}
        LIMIT ${Math.max(5, limit)}`;
    return readPivotRows(connection, sql, [emptyLabel]);
}

function axisFilter(expr, records, limit, params) {
    const visible = records.slice(0, limit);
    const labels = visible.filter(record => record.label != null).map(record => record.label);
    const clauses = [];
    if (labels.length) {
        params.push(...labels);
        clauses.push(expr + ' IN (' + labels.map(() => '?').join(',') + ')');
    }
    if (visible.length > labels.length) clauses.push(expr + ' IS NULL');
    return clauses.length ? '(' + clauses.join(' OR ') + ')' : 'FALSE';
}

function toPivotNumber(value) {
    const num = Number(value);
    return Number.isFinite(num) ? num : 0;
  }

function pivotTotalsMap(records, missingName) {
    const totals = new Map();
    (records || []).forEach(record => {
        totals.set(String(record.label ?? missingName), toPivotNumber(record.value));
    });
    return totals;
  }

function pivotTopItems(labels, totals, grandTotal, { limit = 5, additive = true } = {}) {
    const denominator = toPivotNumber(grandTotal);
    return labels.slice(0, limit).map((label, index) => {
        const value = toPivotNumber(totals.get(label));
        return {
            label,
            value,
            share: additive && denominator ? value / denominator : null,
            rank: index + 1
        };
    });
}

async function readPivotRows(connection, sql, params = []) {
    const reader = await withDuckTimeout(connection, () => connection.runAndReadAll(sql, params));
    return reader.getRowObjectsJson();
  }

async function preparePivot(userId, datasetId, input = {}) {
    const actor = await resolveAnalysisUser(userId);
    if (!actor) throw Object.assign(new Error('当前账号不可用。'), { status: 401 });
    const row = await getDatasetForUser(actor, datasetId);
    const rowCol = getColumn(row, input.rowField);
    const colField = String(input.colField || '').trim();
    const colCol = colField ? getColumn(row, colField) : null;
    const valueField = String(input.valueField || '').trim();
    const valueCol = valueField ? getColumn(row, valueField) : null;
    await require('./governance').assertDatasetFieldsAccessible(actor, row, [rowCol.key, colCol?.key, valueCol?.key]);
    const aggregation = normalizeAggregation(input.aggregation, Boolean(valueCol));
    if (aggregation !== 'count' && !valueCol) {
        const err = new Error('求和、平均、最小、最大聚合需要选择值字段。');
        err.status = 400;
        throw err;
    }

    const rowLimit = clampInteger(input.rowLimit ?? input.limit, 1, MAX_PIVOT_ROWS, Math.min(50, MAX_PIVOT_ROWS));
    const colLimit = clampInteger(input.colLimit, 1, MAX_PIVOT_COLS, Math.min(20, MAX_PIVOT_COLS));
    const sortBy = normalizePivotSort(input.sortBy || input.sort);
    const emptyLabel = normalizePivotEmptyLabel(input.emptyLabel);
    const config = {
        rowField: rowCol.key, colField: colCol?.key || '', valueField: valueCol?.key || '',
        aggregation, rowLimit, colLimit, sortBy, emptyLabel, percentMode: String(input.percentMode || 'none')
    };
    return { actor, row, rowCol, colCol, valueCol, config };
}

async function readPivotGrid(connection, { parquetPath, rowCol, colCol, valueCol, config }) {
    const { aggregation, rowLimit, colLimit, sortBy, emptyLabel } = config;
    const valueExpr = aggregation === 'count'
        ? 'COUNT(*)'
        : `${aggregation.toUpperCase()}(${numericValueSql(sqlIdent(valueCol.key))})`;
    const fromExpr = `FROM read_parquet(${sqlLiteral(parquetPath)})`;
    const rowLabelExpr = buildPivotLabelExpr(rowCol);
    const colLabelExpr = colCol ? buildPivotLabelExpr(colCol) : sqlLiteral('合计');
    const rowTotals = await pivotAxis(connection, fromExpr, rowLabelExpr, valueExpr, sortBy, rowLimit, emptyLabel);
    const grand = await readPivotRows(connection, `SELECT ${valueExpr} AS value ${fromExpr}`);
    if (!colCol) {
        return {
            cellRecords: rowTotals.slice(0, rowLimit).map(item => ({ row_label: item.label, col_label: '合计', value: item.value })),
            rowTotalRecords: rowTotals, colTotalRecords: [{ label: '合计', value: grand[0]?.value, full_count: 1 }], grandRecords: grand
        };
    }
    const colTotals = await pivotAxis(connection, fromExpr, colLabelExpr, valueExpr, sortBy, colLimit, emptyLabel);
    const params = [];
    const rowFilter = axisFilter(rowLabelExpr, rowTotals, rowLimit, params);
    const colFilter = axisFilter(colLabelExpr, colTotals, colLimit, params);
    const cells = await readPivotRows(connection, `
        SELECT ${rowLabelExpr} AS row_label, ${colLabelExpr} AS col_label, ${valueExpr} AS value
        ${fromExpr} WHERE ${rowFilter} AND ${colFilter} GROUP BY 1, 2`, params);
    return { cellRecords: cells, rowTotalRecords: rowTotals, colTotalRecords: colTotals, grandRecords: grand };
}

async function runPivot(userId, datasetId, input = {}, publishPivot = artifact => recordArtifact(artifact)) {
    const { actor, row, rowCol, colCol, valueCol, config } = await preparePivot(userId, datasetId, input);
    const { aggregation, rowLimit, colLimit, sortBy, emptyLabel, percentMode } = config;
    const { parquetPath } = getDatasetPaths(row);
    const { cellRecords, rowTotalRecords, colTotalRecords, grandRecords } = await withAnalysisSlot(async () => {
        const { instance, connection } = await createDuckConnection();
        try {
            return await readPivotGrid(connection, { parquetPath, rowCol, colCol, valueCol, config });
        } finally {
            connection.closeSync();
            instance.closeSync();
        }
    }, { userId: Number(userId?.id || userId) });

    const missingRow = rowTotalRecords[0]?.missing_name ?? emptyLabel;
    const missingCol = colTotalRecords[0]?.missing_name ?? emptyLabel;
    const totalRowCount = Number(rowTotalRecords[0]?.full_count || 0);
    const totalColumnCount = Number(colTotalRecords[0]?.full_count || 0);
    const rowTotals = pivotTotalsMap(rowTotalRecords, missingRow);
    const colTotals = pivotTotalsMap(colTotalRecords, missingCol);
    const grandTotal = toPivotNumber(grandRecords?.[0]?.value);
    const allRowLabels = [...rowTotals.keys()];
    const allColLabels = [...colTotals.keys()];
    const rowLabels = allRowLabels.slice(0, rowLimit);
    const colLabels = allColLabels.slice(0, colLimit);
    const truncatedRows = totalRowCount > rowLabels.length;
    const truncatedColumns = totalColumnCount > colLabels.length;
    const truncated = truncatedRows || truncatedColumns;

    const aggregationLabel = PIVOT_AGGREGATION_LABELS[aggregation] || aggregation;
    const additiveAggregation = aggregation === 'sum' || aggregation === 'count';
    const totalLabel = additiveAggregation ? '合计' : aggregationLabel;

    const cellMap = new Map();
    cellRecords.forEach(record => {
        cellMap.set(JSON.stringify([record.row_label ?? missingRow, record.col_label ?? missingCol]), toPivotNumber(record.value));
    });
    const rows = rowLabels.map((label, index) => {
        const values = Object.create(null);
        colLabels.forEach(col => {
            values[col] = cellMap.get(JSON.stringify([label, col])) || 0;
        });
        const total = rowTotals.get(label) || 0;
        return {
            label,
            values,
            total,
            share: additiveAggregation && grandTotal ? total / grandTotal : null,
            rank: index + 1
        };
    });
    const colTotalsObj = Object.create(null);
    colLabels.forEach(col => {
        colTotalsObj[col] = colTotals.get(col) || 0;
    });
    const result = {
        rowField: { key: rowCol.key, name: rowCol.name },
        colField: colCol ? { key: colCol.key, name: colCol.name } : null,
        valueField: valueCol ? { key: valueCol.key, name: valueCol.name } : null,
        aggregation,
        aggregationLabel,
        totalLabel,
        columns: colLabels,
        rows,
        colTotals: colTotalsObj,
        grandTotal,
        truncated,
        truncatedRows,
        truncatedColumns,
        totalRowCount,
        totalColumnCount,
        displayedRowCount: rowLabels.length,
        displayedColumnCount: colLabels.length,
        omittedRows: Math.max(0, totalRowCount - rowLabels.length),
        omittedColumns: Math.max(0, totalColumnCount - colLabels.length),
        totalsIncludeHidden: truncated,
        topRows: pivotTopItems(allRowLabels, rowTotals, grandTotal, { additive: additiveAggregation }),
        topColumns: colCol ? pivotTopItems(allColLabels, colTotals, grandTotal, { additive: additiveAggregation }) : [],
        display: {
            rowLimit,
            colLimit,
            sortBy,
            emptyLabel,
            percentMode
        },
        source: {
            rowCount: Number(row.row_count) || 0,
            columnCount: Number(row.column_count) || 0
        }
    };
    await publishPivot({
        userId: actor.id,
        datasetId,
        type: 'pivot',
        title: `${rowCol.name}${colCol ? ` × ${colCol.name}` : ''} ${aggregation === 'count' ? '计数' : valueCol?.name || ''}`.trim(),
        content: JSON.stringify({
            rowField: rowCol.key,
            colField: colCol?.key || '',
            valueField: valueCol?.key || '',
            aggregation,
            rowLimit,
            colLimit,
            sortBy,
            emptyLabel
        }),
        metadata: { aggregation, truncated, truncatedRows, truncatedColumns, rowLimit, colLimit, sortBy }
    }, result);
    return result;
  }

function buildQuerySelectList(row, columns) {
    if (!columns.length) throw Object.assign(new Error('当前共享权限没有可查询字段，请联系数据集所有者。'), { status: 403, code: 'ANALYSIS_FIELD_ACCESS_DENIED' });
    const profile = jsonParse(row.profile_json, []);
    const numericKeys = new Set(
        profile
            .filter(isMetricNumericColumn)
            .map(item => item.key)
    );
    return columns.map(column => {
        const source = sqlIdent(column.key);
        const target = sqlIdent(column.name);
        if (numericKeys.has(column.key)) {
            return `${numericValueSql(source)} AS ${target}`;
        }
        return `${source} AS ${target}`;
    }).join(', ');
}

function formatQueryExecutionError(err) {
    const message = String(err?.message || '语法或字段有误');
    if (/No function matches|Binder Error|VARCHAR|argument types/i.test(message)) {
        return '字段类型或表达式不匹配。请确认用于加减、平均、求和的字段是数值字段，或使用 TRY_CAST("字段名" AS DOUBLE) 转换后再计算。';
    }
    if (/Referenced column|not found|Catalog Error/i.test(message)) {
        return '字段不存在或字段名拼写不一致。请使用当前数据集字段名，并用双引号包裹包含中文或特殊字符的字段名。';
    }
    return message.split('\n')[0].slice(0, 500);
}

async function runUserQuery(userId, datasetId, input = {}) {
    const actor = await resolveAnalysisUser(userId);
    if (!actor) throw Object.assign(new Error('当前账号不可用。'), { status: 401 });
    const row = await getDatasetForUser(actor, datasetId);
    const userSql = validateUserSql(input.sql);
    const limit = Math.min(Math.max(Math.trunc(Number(input.limit) || MAX_PREVIEW_ROWS), 1), MAX_QUERY_LIMIT);
    // 共享数据集上的敏感字段不会被物化到临时 data 表，即使调用者猜中底层 c_N 键也无法绕过字段权限。
    const columns = await require('./governance').getAccessibleDatasetColumns(actor, row);
    const { parquetPath } = getDatasetPaths(row);
    const selectList = buildQuerySelectList(row, columns);
    const result = await withAnalysisSlot(async () => {
        const { instance, connection, spillDirectory, cleanupSpill } = await createDuckConnection({ privateSpill: true });
        let cleanupSandbox;
        try {
            await withDuckTimeout(connection, () => connection.run(`CREATE TABLE data AS SELECT ${selectList} FROM read_parquet(${sqlLiteral(parquetPath)})`), DATA_ANALYSIS_QUERY_TIMEOUT_MS);
            // 物化完成后切断外部文件访问，使用户 SQL 无法读取数据集以外的任何文件。
            cleanupSandbox = await require('./duckdb-sandbox').lockDuckExternalAccess(connection, { spillDirectory });
            // 采用换行隔离包装与流式有界读取，避免行注释吞掉外层 LIMIT 或超大结果集撑爆主进程堆内存。
            const wrappedSql = `SELECT * FROM (\n${userSql}\n) AS _q LIMIT ${limit + 1}`;
            return await withDuckTimeout(connection, async () => {
                const stream = await connection.stream(wrappedSql);
                try {
                    const streamColumns = stream.columnNames();
                    const collected = [];
                    const maxFetch = limit + 1;
                    for await (const batch of stream.yieldRowObjectJson()) {
                        for (const item of batch) {
                            collected.push(item);
                            if (collected.length >= maxFetch) break;
                        }
                        if (collected.length >= maxFetch) break;
                    }
                    return { rows: collected, columns: streamColumns };
                } finally {
                    try { stream.closeSync(); } catch (_) {}
                }
            }, DATA_ANALYSIS_QUERY_TIMEOUT_MS);
        } catch (err) {
            if (err?.code === 'ANALYSIS_QUERY_TIMEOUT') throw err;
            const wrapped = new Error(`查询执行失败：${formatQueryExecutionError(err)}`);
            wrapped.status = 400;
            throw wrapped;
        } finally {
            connection.closeSync();
            instance.closeSync();
            await cleanupSandbox?.();
            await cleanupSpill();
        }
    }, { userId: Number(userId?.id || userId) });
    const truncated = result.rows.length > limit;
    const rows = truncated ? result.rows.slice(0, limit) : result.rows;
    const resultColumns = result.columns;
    await recordArtifact({
        userId: actor.id,
        datasetId,
        type: 'query',
        title: userSql.slice(0, 120),
        content: JSON.stringify({ sql: userSql, rowCount: rows.length, truncated }),
        metadata: { rows: rows.length, truncated }
    });
    return { columns: resultColumns, rows, rowCount: rows.length, truncated };
}

module.exports = {
    readPivotGrid,
    preparePivot,
    runPivot,
    runUserQuery,
    validateUserSql,
    buildQuerySelectList
};
