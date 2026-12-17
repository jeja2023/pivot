'use strict';

const XLSX = require('@e965/xlsx');
const { getDatasetForUser, resolveAnalysisUser, getColumn, getDatasetPaths, jsonParse,
    sqlIdent, sqlLiteral, withAnalysisSlot, duckReadAll, recordArtifact } = require('./shared');
const { assertDatasetFieldsAccessible } = require('./governance');
const PAGE_SIZE = 100;
const EXCEL_ROWS = 200000;
const sections = { matchedKeys: '相同项', onlyLeft: '仅在A表', onlyRight: '仅在B表', changed: '差异项', duplicateLeft: '左表重复键', duplicateRight: '右表重复键' };
const invalid = (message, status = 400) => Object.assign(new Error(message), { status });

async function prepare(userId, input, pinned) {
    const actor = await resolveAnalysisUser(userId);
    if (!actor) throw invalid('当前账号不可用。', 401);
    const left = await getDatasetForUser(actor, input.leftDatasetId);
    const right = await getDatasetForUser(actor, input.rightDatasetId);
    const leftKey = getColumn(left, input.leftKey);
    const rightKey = getColumn(right, input.rightKey);
    const leftCompare = input.compareField ? getColumn(left, input.compareField) : null;
    let rightCompare = input.rightCompareField ? getColumn(right, input.rightCompareField) : null;
    if (!leftCompare && rightCompare) throw invalid('请同时选择左右两个对比字段。');
    if (leftCompare && !rightCompare) {
        const matches = jsonParse(right.columns_json, []).filter(column => column.name === leftCompare.name);
        if (matches.length !== 1 || jsonParse(left.columns_json, []).filter(column => column.name === leftCompare.name).length !== 1) throw invalid('两表没有唯一同名列，请手动选择右侧对比字段。');
        rightCompare = matches[0];
    }
    const config = {
        leftDatasetId: left.id, rightDatasetId: right.id, leftKey: leftKey.key, rightKey: rightKey.key,
        compareField: leftCompare?.key || '', rightCompareField: rightCompare?.key || '',
        leftVersion: Number(left.source_version || 1), rightVersion: Number(right.source_version || 1)
    };
    if ((pinned || input.leftVersion != null || input.rightVersion != null)
        && (input.leftVersion !== config.leftVersion || input.rightVersion !== config.rightVersion)) {
        throw invalid('比对来源已变化，请重新比对后查看或导出。', 409);
    }
    const verify = async (dataset, key, field) => {
        const current = await getDatasetForUser(actor, dataset.id);
        if (Number(current.source_version || 1) !== Number(dataset.source_version || 1) || current.parquet_path !== dataset.parquet_path) {
            throw invalid('比对期间来源已变化，请重新比对。', 409);
        }
        await assertDatasetFieldsAccessible(actor, current, [key.key, field?.key]);
    };
    const recheck = () => Promise.all([verify(left, leftKey, leftCompare), verify(right, rightKey, rightCompare)]);
    await recheck();
    const side = (dataset, key, field) => {
        const value = field ? `COALESCE(CAST(${sqlIdent(field.key)} AS VARCHAR), '')` : '';
        return `SELECT COALESCE(CAST(${sqlIdent(key.key)} AS VARCHAR), '') AS join_key, COUNT(*) AS n,
            ${field ? `LIST(DISTINCT ${value} ORDER BY ${value})` : 'NULL::VARCHAR[]'} AS vals
            FROM read_parquet(${sqlLiteral(getDatasetPaths(dataset).parquetPath)}) GROUP BY join_key`;
    };
    // 按值集合比较，展示用的分隔符不参与相等判断。重复键另列，保留原始出现次数。
    const sql = `WITH a AS (${side(left, leftKey, leftCompare)}), b AS (${side(right, rightKey, rightCompare)}),
        records AS (
            SELECT CASE WHEN b.n IS NULL THEN 'onlyLeft' WHEN a.n IS NULL THEN 'onlyRight'
                WHEN a.vals IS DISTINCT FROM b.vals THEN 'changed' ELSE 'matchedKeys' END AS section,
                join_key AS key, array_to_string(a.vals, ' | ') AS left_value, array_to_string(b.vals, ' | ') AS right_value, 0 AS repeats
            FROM a FULL OUTER JOIN b USING (join_key)
            UNION ALL SELECT 'duplicateLeft', join_key, NULL, NULL, n FROM a WHERE n > 1
            UNION ALL SELECT 'duplicateRight', join_key, NULL, NULL, n FROM b WHERE n > 1
        )`;
    const info = { config, left: { id: left.id, name: left.name, key: leftKey.name }, right: { id: right.id, name: right.name, key: rightKey.name },
        compareField: leftCompare?.name || '', rightCompareField: rightCompare?.name || '' };
    return { sql, actor, info, recheck };
}

async function compareDatasets(userId, input = {}) {
    const page = Number(input.page ?? 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 1000000) throw invalid('比对页码无效。');
    const { sql, info, actor, recheck } = await prepare(userId, input, page > 1);
    const offset = (page - 1) * PAGE_SIZE;
    const rows = await withAnalysisSlot(() => duckReadAll(`${sql}, numbered AS (
        SELECT *, COUNT(*) OVER (PARTITION BY section) AS total,
        ROW_NUMBER() OVER (PARTITION BY section ORDER BY repeats DESC, key) AS seq FROM records
    ) SELECT * FROM numbered WHERE seq=1 OR seq BETWEEN ${offset + 1} AND ${offset + PAGE_SIZE} ORDER BY section, seq`), { userId: actor.id });
    await recheck();
    const result = { ...info, counts: {}, page, pageSize: PAGE_SIZE, truncated: false };
    for (const section of Object.keys(sections)) {
        const entries = rows.filter(item => item.section === section);
        const total = Number(entries[0]?.total || 0);
        result.counts[section] = total;
        result.truncated ||= total > PAGE_SIZE;
        result[section] = entries.filter(item => Number(item.seq) > offset).map(item => ({
            key: item.key, ...(section === 'changed' ? { leftValue: item.left_value, rightValue: item.right_value } : {}),
            ...(Number(item.repeats) ? { count: Number(item.repeats) } : {})
        }));
    }
    result.matched = result.counts.matchedKeys + result.counts.changed;
    result.excelAvailable = Object.values(result.counts).reduce((sum, count) => sum + count, 0) <= EXCEL_ROWS;
    if (input.page == null) await recordArtifact({ userId: actor.id, datasetId: info.left.id, type: 'comparison',
        title: `${info.left.name} vs ${info.right.name}`, content: JSON.stringify(result), metadata: { ...info.config, counts: result.counts } });
    return result;
}

async function exportComparison(user, input, deliver) {
    const { sql, actor, info, recheck } = await prepare(user, input.config || input, true);
    if (input.format === 'csv') {
        const cases = Object.entries(sections).map(([key, name]) => `WHEN '${key}' THEN '${name}'`).join(' ');
        const select = `${sql} SELECT CASE section ${cases} END AS "类型", key AS "主键",
            left_value AS ${sqlIdent('左侧值 ' + info.compareField)}, right_value AS ${sqlIdent('右侧值 ' + info.rightCompareField)},
            NULLIF(repeats,0) AS "重复次数" FROM records ORDER BY section, repeats DESC, key`;
        return require('./export').withSelectCsv(actor.id, select, async file => { await recheck(); return deliver(file); });
    }
    const buffer = await withAnalysisSlot(async () => {
        const rows = await duckReadAll(`${sql} SELECT * FROM records ORDER BY section, repeats DESC, key LIMIT ${EXCEL_ROWS + 1}`);
        if (rows.length > EXCEL_ROWS) throw invalid('Excel 比对导出超过二十万行，请使用完整 CSV。', 413);
        const workbook = XLSX.utils.book_new();
        for (const [section, title] of Object.entries(sections)) {
            const values = rows.filter(row => row.section === section);
            if (!values.length) continue;
            const header = [section === 'onlyRight' || section === 'duplicateRight' ? info.right.key : info.left.key];
            if (section === 'changed') header.push(`左侧值 (${info.compareField})`, `右侧值 (${info.rightCompareField})`);
            if (section.startsWith('duplicate')) header.push('出现次数');
            const data = values.map(row => section === 'changed' ? [row.key, row.left_value, row.right_value]
                : Number(row.repeats) ? [row.key, Number(row.repeats)] : [row.key]);
            if (data.some(row => row.some(cell => String(cell).length > 32767))) throw invalid('字段值超出 Excel 单元格容量，请使用完整 CSV。', 413);
            XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([header, ...data]), title);
        }
        if (!workbook.SheetNames.length) XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['无数据']]), '无数据');
        return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx', compression: true });
    }, { userId: actor.id });
    await recheck();
    return buffer;
}

module.exports = { compareDatasets, exportComparison };
