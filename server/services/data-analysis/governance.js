'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { query, queryOne, execute, transaction } = require('../../db/client');
const { getBeijingTimestamp } = require('../../time');
const { computeNextCronDate } = require('../cron-expression');
const { readTypedEnv } = require('../../config/env-registry');
const { canAccessSharedResource, normalizeShareScope, normalizeShareSettings } = require('../unit-visibility');
const { filterExistingShareUserIds } = require('../share-targets');
const { numericValueSql } = require('./numeric-values');
const { listVisible } = require('../../repositories/analysis-assets');
const {
    analysisId, datasetRoot, ensureAnalysisDirs, resolveInside, toProjectRelative,
    jsonParse, sqlIdent, sqlLiteral, getDatasetForUser, getDatasetPaths,
    serializeDataset, resolveAnalysisUser, createDuckConnection, withDuckTimeout,
    withAnalysisSlot, bestEffortRemove, normalizeDatasetName,
    getBeijingTimestamp: sharedTimestamp
} = require('./shared');
const { profileViaSql } = require('./profile');

const FIELD_TYPES = new Set(['auto', 'text', 'number', 'date', 'boolean']);
const SENSITIVITIES = new Set(['public', 'internal', 'confidential', 'restricted']);
const VIEW_TYPES = new Set(['query', 'pivot', 'chart']);
const DASHBOARD_ITEM_TYPES = new Set(['query', 'pivot', 'chart', 'metric']);
const ALERT_OPERATORS = new Set(['gt', 'gte', 'lt', 'lte', 'eq', 'neq']);
const MAX_VIEW_CONFIG_BYTES = 64 * 1024;
const MAX_DASHBOARD_ITEMS = 60;
const MAX_ALERTS_PER_USER = 100;
const MIN_SCHEDULE_INTERVAL_MINUTES = 5;
const MAX_SCHEDULE_INTERVAL_MINUTES = 24 * 60;

function invalid(message, status = 400, code = 'ANALYSIS_GOVERNANCE_INVALID') {
    const error = new Error(message);
    error.status = status;
    error.code = code;
    return error;
}

function parseExpectedVersion(body = {}) {
    const raw = body.expectedVersion ?? body.expected_version ?? body.baseVersion;
    if (raw === undefined || raw === null || raw === '') return null;
    const version = Number(raw);
    if (!Number.isSafeInteger(version) || version < 1) throw invalid('版本号参数无效。');
    return version;
}

function boundedText(value, max = 500) {
    return String(value ?? '').replace(/[\u0000\r\n\t]/g, ' ').trim().replace(/\s+/g, ' ').slice(0, max);
}

function parseJson(value, fallback = {}) {
    if (value && typeof value === 'object') return value;
    return jsonParse(value, fallback);
}

function serializePosition(value = {}) {
    const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const integer = (field, fallback, min, max) => {
        const current = Number.parseInt(source[field], 10);
        return Number.isFinite(current) ? Math.max(min, Math.min(max, current)) : fallback;
    };
    return {
        x: integer('x', 0, 0, 100),
        y: integer('y', 0, 0, 10000),
        width: integer('width', 6, 2, 12),
        height: integer('height', 4, 2, 12)
    };
}

function normalizeConfig(value, maxBytes = MAX_VIEW_CONFIG_BYTES) {
    const source = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    if (!source) throw invalid('配置必须是对象。');
    const json = JSON.stringify(source);
    if (Buffer.byteLength(json, 'utf8') > maxBytes) throw invalid(`配置过大，最多允许 ${Math.floor(maxBytes / 1024)} KB。`);
    return source;
}

function normalizeFieldGovernance(input = {}) {
    const logicalType = FIELD_TYPES.has(String(input.logicalType ?? input.logical_type ?? 'auto').toLowerCase())
        ? String(input.logicalType ?? input.logical_type ?? 'auto').toLowerCase()
        : 'auto';
    const sensitivity = SENSITIVITIES.has(String(input.sensitivity || 'internal').toLowerCase())
        ? String(input.sensitivity || 'internal').toLowerCase()
        : 'internal';
    return {
        displayName: boundedText(input.displayName ?? input.display_name, 80),
        logicalType,
        unit: boundedText(input.unit, 40),
        dateFormat: boundedText(input.dateFormat ?? input.date_format, 60),
        sensitivity,
        businessDefinition: boundedText(input.businessDefinition ?? input.business_definition, 1000),
        isDimension: input.isDimension === true || input.is_dimension === true,
        isMetric: input.isMetric === true || input.is_metric === true,
        status: input.status === 'archived' ? 'archived' : 'active',
        metadata: input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata) ? input.metadata : {}
    };
}

function fieldRecord(row = {}) {
    return {
        datasetId: row.dataset_id,
        fieldKey: row.field_key,
        displayName: row.display_name || '',
        logicalType: row.logical_type || 'auto',
        unit: row.unit || '',
        dateFormat: row.date_format || '',
        sensitivity: row.sensitivity || 'internal',
        businessDefinition: row.business_definition || '',
        isDimension: row.is_dimension === true,
        isMetric: row.is_metric === true,
        status: row.status || 'active',
        revision: Number(row.revision || 1),
        metadata: parseJson(row.metadata_json, {}),
        updatedAt: row.updated_at || null
    };
}

async function listFieldGovernance(user, datasetId) {
    const dataset = await getDatasetForUser(user, datasetId);
    const rows = await query(`
        SELECT * FROM analysis_field_governance
        WHERE dataset_id = ? AND user_id = ?
        ORDER BY field_key ASC
    `, [dataset.id, dataset.user_id]);
    const byKey = new Map(rows.map(row => [row.field_key, fieldRecord(row)]));
    const columns = parseJson(dataset.columns_json, []);
    return columns.map(column => ({
        fieldKey: column.key,
        sourceName: column.name,
        ...(byKey.get(column.key) || {
            datasetId: dataset.id,
            fieldKey: column.key,
            displayName: column.name,
            logicalType: 'auto',
            unit: '',
            dateFormat: '',
            sensitivity: 'internal',
            businessDefinition: '',
            isDimension: false,
            isMetric: false,
            status: 'active',
            revision: 0,
            metadata: {},
            updatedAt: null
        })
    }));
}

async function fieldGovernanceMap(datasetId, executor = { query }) {
    const rows = await executor.query(`
        SELECT field_key, display_name, sensitivity, logical_type, unit, date_format,
               business_definition, is_dimension, is_metric, status, revision
        FROM analysis_field_governance
        WHERE dataset_id = ? AND status = 'active'
    `, [datasetId]);
    return new Map(rows.map(row => [row.field_key, fieldRecord(row)]));
}

async function getFieldGovernanceForDatasets(datasetIds) {
    const ids = [...new Set(datasetIds.map(String))];
    const result = new Map();
    // 限制单次绑定数量，避免共享数据集较多时触及数据库参数上限。
    for (let offset = 0; offset < ids.length; offset += 500) {
        const batch = ids.slice(offset, offset + 500);
        const placeholders = batch.map(() => '?').join(', ');
        const rows = await query(`SELECT dataset_id, field_key, sensitivity FROM analysis_field_governance
            WHERE status = 'active' AND dataset_id IN (${placeholders})`, batch);
        for (const row of rows) {
            const key = String(row.dataset_id);
            if (!result.has(key)) result.set(key, new Map());
            result.get(key).set(row.field_key, row.sensitivity);
        }
    }
    return result;
}

async function getAccessibleDatasetColumns(user, dataset, executor) {
    const actor = executor ? user : await resolveAnalysisUser(user);
    const columns = parseJson(dataset?.columns_json, []);
    if (!actor || Number(actor.id) === Number(dataset?.user_id)) return columns;
    const governance = await fieldGovernanceMap(dataset.id, executor);
    return columns.filter(column => {
        const sensitivity = governance.get(column.key)?.sensitivity || 'internal';
        return !['confidential', 'restricted'].includes(sensitivity);
    });
}

async function assertDatasetFieldsAccessible(user, dataset, fieldKeys = [], executor) {
    const requested = [...new Set((Array.isArray(fieldKeys) ? fieldKeys : [fieldKeys]).map(value => String(value || '').trim()).filter(Boolean))];
    if (!requested.length) return;
    const allowed = new Set((await getAccessibleDatasetColumns(user, dataset, executor)).map(column => column.key));
    const blocked = requested.find(key => !allowed.has(key));
    if (blocked) throw invalid(`字段“${blocked}”包含受限数据，当前共享权限不能访问或导出。`, 403, 'ANALYSIS_FIELD_ACCESS_DENIED');
}

async function updateFieldGovernance({ user, datasetId, fields = [] }) {
    const dataset = await getDatasetForUser(user, datasetId, { write: true });
    const columns = parseJson(dataset.columns_json, []);
    const profile = parseJson(dataset.profile_json, []);
    const byKey = new Map(columns.map(column => [column.key, column]));
    const requested = Array.isArray(fields) ? fields.slice(0, columns.length) : [];
    if (!requested.length) throw invalid('请至少提交一个字段治理配置。');
    const seen = new Set();
    const now = sharedTimestamp();
    const nextColumns = columns.map(column => ({ ...column }));
    const nextProfile = profile.map(column => ({ ...column }));
    await transaction(async trx => {
        for (const raw of requested) {
            const fieldKey = boundedText(raw?.fieldKey ?? raw?.field_key, 80);
            if (!fieldKey || !byKey.has(fieldKey) || seen.has(fieldKey)) throw invalid(`字段不存在或重复：${fieldKey || '未填写'}`);
            seen.add(fieldKey);
            const normalized = normalizeFieldGovernance(raw);
            const column = nextColumns.find(item => item.key === fieldKey);
            const profileColumn = nextProfile.find(item => item.key === fieldKey);
            const displayName = normalized.displayName || column.name;
            column.name = displayName;
            if (profileColumn) profileColumn.name = displayName;
            await trx.execute(`
                INSERT INTO analysis_field_governance (
                    dataset_id, user_id, field_key, display_name, logical_type, unit, date_format,
                    sensitivity, business_definition, is_dimension, is_metric, status, revision,
                    metadata_json, updated_by, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?::jsonb, ?, ?, ?)
                ON CONFLICT (dataset_id, field_key) DO UPDATE SET
                    display_name = EXCLUDED.display_name, logical_type = EXCLUDED.logical_type,
                    unit = EXCLUDED.unit, date_format = EXCLUDED.date_format,
                    sensitivity = EXCLUDED.sensitivity, business_definition = EXCLUDED.business_definition,
                    is_dimension = EXCLUDED.is_dimension, is_metric = EXCLUDED.is_metric,
                    status = EXCLUDED.status, metadata_json = EXCLUDED.metadata_json,
                    updated_by = EXCLUDED.updated_by, revision = analysis_field_governance.revision + 1,
                    updated_at = EXCLUDED.updated_at
            `, [
                dataset.id, dataset.user_id, fieldKey, displayName, normalized.logicalType,
                normalized.unit, normalized.dateFormat, normalized.sensitivity, normalized.businessDefinition,
                normalized.isDimension, normalized.isMetric, normalized.status, JSON.stringify(normalized.metadata),
                user.id, now, now
            ]);
        }
        await trx.execute(`
            UPDATE analysis_datasets
            SET columns_json = ?, profile_json = ?, source_version = source_version + 1, updated_at = ?
            WHERE id = ? AND user_id = ?
        `, [JSON.stringify(nextColumns), JSON.stringify(nextProfile), now, dataset.id, dataset.user_id]);
    });
    return { dataset: serializeDataset(await getDatasetForUser(user, datasetId)), fields: await listFieldGovernance(user, datasetId) };
}

function normalizeFormula(input = {}, columns = []) {
    const name = boundedText(input.name ?? input.displayName ?? input.display_name, 80);
    const expression = String(input.expression || '').trim().slice(0, 1000);
    if (!name || !expression) throw invalid('请填写计算字段名称和表达式。');
    if (/[;"'`\\]|--|\/\*/.test(expression)) throw invalid('计算表达式只能使用字段占位符、数字、括号、四则运算和允许的函数。');
    const allowedKeys = new Set(columns.map(column => String(column.key)));
    const dependencies = [];
    const checkedExpression = expression.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_match, fieldKey) => {
        if (!allowedKeys.has(fieldKey)) throw invalid(`计算表达式引用了不存在的字段：${fieldKey}`);
        if (!dependencies.includes(fieldKey)) dependencies.push(fieldKey);
        return '0';
    });
    if (!dependencies.length) throw invalid('计算表达式至少需要引用一个字段，占位符格式为 {{c_1}}。');
    if (/\{\{|\}\}/.test(checkedExpression)) throw invalid('计算字段占位符格式无效。');
    if (!/^[\s0-9A-Za-z_+\-*/().,]+$/.test(checkedExpression)) throw invalid('计算表达式包含不允许的字符。');
    const words = checkedExpression.match(/[A-Za-z_][A-Za-z0-9_]*/g) || [];
    const allowedWords = new Set(['TRY_CAST', 'AS', 'DOUBLE', 'ABS', 'ROUND', 'COALESCE', 'NULLIF']);
    const unknown = words.find(word => !allowedWords.has(word.toUpperCase()));
    if (unknown) throw invalid(`计算表达式包含不允许的标识符：${unknown}`);
    // 用户表达式完成白名单校验后，才展开由服务端生成的数值解析片段。
    const sqlExpression = expression.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_match, fieldKey) => numericValueSql(sqlIdent(fieldKey)));
    return {
        name,
        expression,
        sqlExpression,
        dependencies,
        unit: boundedText(input.unit, 40),
        sensitivity: SENSITIVITIES.has(String(input.sensitivity || 'internal').toLowerCase()) ? String(input.sensitivity).toLowerCase() : 'internal'
    };
}

async function previewCalculatedField({ user, datasetId, input = {} }) {
    const dataset = await getDatasetForUser(user, datasetId, { write: true });
    const columns = parseJson(dataset.columns_json, []);
    const formula = normalizeFormula(input, columns);
    const { parquetPath } = getDatasetPaths(dataset);
    const rows = await withAnalysisSlot(async () => {
        const { instance, connection } = await createDuckConnection();
        try {
            const reader = await withDuckTimeout(connection, () => connection.runAndReadAll(`
                SELECT ${columns.slice(0, 8).map(column => sqlIdent(column.key)).join(', ')},
                       (${formula.sqlExpression}) AS calculated_value
                FROM read_parquet(${sqlLiteral(parquetPath)})
                LIMIT 20
            `));
            return reader.getRowObjectsJson();
        } finally {
            connection.closeSync();
            instance.closeSync();
        }
    }, { userId: user.id });
    return { formula: { name: formula.name, expression: formula.expression, dependencies: formula.dependencies }, rows };
}

function calculatedFieldKey() {
    return `calc_${crypto.randomBytes(6).toString('hex')}`;
}

async function materializeCalculatedField(options) {
    return withAnalysisSlot(() => materializeCalculatedFieldInSlot(options), { userId: options.user.id });
}

async function materializeCalculatedFieldInSlot({ user, datasetId, input = {} }) {
    const source = await getDatasetForUser(user, datasetId, { write: true });
    const columns = parseJson(source.columns_json, []);
    const formula = normalizeFormula(input, columns);
    await ensureAnalysisDirs();
    const outputDatasetId = analysisId('ds');
    const calculationId = analysisId('calc');
    const fieldKey = calculatedFieldKey();
    const outputDir = resolveInside(datasetRoot, String(user.id), outputDatasetId);
    const outputPath = resolveInside(outputDir, 'data.parquet');
    const outputName = normalizeDatasetName('', input.datasetName || input.dataset_name || `${source.name}（${formula.name}）`);
    const outputColumns = [...columns.map(column => ({ ...column })), { key: fieldKey, name: formula.name, index: columns.length }];
    let committed = false;
    await fs.promises.mkdir(outputDir, { recursive: true });
    try {
        await withAnalysisSlot(async () => {
            const { instance, connection } = await createDuckConnection();
            try {
                await withDuckTimeout(connection, () => connection.run(`
                    COPY (
                        SELECT *, CAST((${formula.sqlExpression}) AS VARCHAR) AS ${sqlIdent(fieldKey)}
                        FROM read_parquet(${sqlLiteral(getDatasetPaths(source).parquetPath)})
                    ) TO ${sqlLiteral(outputPath)} (FORMAT PARQUET, COMPRESSION ZSTD)
                `));
            } finally {
                connection.closeSync();
                instance.closeSync();
            }
        }, { userId: user.id });
        const profile = await profileViaSql(outputPath, outputColumns, Number(source.row_count) || 0);
        const now = sharedTimestamp();
        await transaction(async trx => {
            await trx.execute(`
                INSERT INTO analysis_datasets (
                    id, user_id, name, original_name, file_type, file_size, source_path, parquet_path,
                    row_count, column_count, source_row_count, source_column_count, truncated, truncation_reason,
                    columns_json, profile_json, preview_json, sheet_name, status, scope, allowed_units,
                    allowed_user_ids, parent_dataset_id, source_version, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 'calculated', ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '', 'ready', ?, ?, ?, ?, 1, ?, ?)
            `, [
                outputDatasetId, user.id, outputName, `${source.name}-${formula.name}.parquet`,
                (await fs.promises.stat(outputPath)).size, toProjectRelative(outputPath), Number(source.row_count) || 0,
                outputColumns.length, Number(source.source_row_count || source.row_count) || 0, outputColumns.length,
                source.truncated ? 1 : 0, source.truncation_reason || '', JSON.stringify(outputColumns), JSON.stringify(profile),
                'personal', '', '', source.id, now, now
            ]);
            await trx.execute(`
                INSERT INTO analysis_calculated_fields (
                    id, dataset_id, output_dataset_id, user_id, field_key, name, expression,
                    dependencies_json, logical_type, unit, sensitivity, status, version, preview_json, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?::jsonb, 'number', ?, ?, 'active', 1, '[]'::jsonb, ?, ?)
            `, [calculationId, source.id, outputDatasetId, user.id, fieldKey, formula.name, formula.expression,
                JSON.stringify(formula.dependencies), formula.unit, formula.sensitivity, now, now]);
        });
        committed = true;
        return {
            calculation: {
                id: calculationId, datasetId: source.id, outputDatasetId, fieldKey, name: formula.name,
                expression: formula.expression, dependencies: formula.dependencies, version: 1
            },
            dataset: serializeDataset(await getDatasetForUser(user, outputDatasetId))
        };
    } finally {
        if (!committed) bestEffortRemove(outputDir, { recursive: true });
    }
}

async function listCalculatedFields(user, datasetId) {
    const dataset = await getDatasetForUser(user, datasetId);
    const rows = await query(`
        SELECT * FROM analysis_calculated_fields
        WHERE dataset_id = ? AND user_id = ? AND deleted_at IS NULL
        ORDER BY updated_at DESC
    `, [dataset.id, dataset.user_id]);
    return rows.map(row => ({
        id: row.id, datasetId: row.dataset_id, outputDatasetId: row.output_dataset_id || '', fieldKey: row.field_key,
        name: row.name, expression: row.expression, dependencies: parseJson(row.dependencies_json, []),
        logicalType: row.logical_type, unit: row.unit || '', sensitivity: row.sensitivity || 'internal',
        status: row.status, version: Number(row.version || 1), createdAt: row.created_at, updatedAt: row.updated_at
    }));
}

function savedViewRecord(row) {
    return {
        id: row.id, datasetId: row.dataset_id, userId: Number(row.user_id), name: row.name,
        description: row.description || '', viewType: row.view_type, config: parseJson(row.config_json, {}),
        sourceVersion: Number(row.source_version || 1), scope: normalizeShareScope(row.scope),
        allowedUnits: row.allowed_units || '', allowedUserIds: row.allowed_user_ids || '', version: Number(row.version || 1),
        createdAt: row.created_at, updatedAt: row.updated_at, isOwner: false
    };
}

async function listSavedViews(user, { datasetId = '', limit = 100 } = {}) {
    const userRecord = await resolveAnalysisUser(user);
    if (!userRecord) return [];
    if (datasetId) await getDatasetForUser(userRecord, datasetId);
    const rows = await listVisible('analysis_saved_views', userRecord, { datasetId, limit });
    const visible = [];
    for (const row of rows.filter(row => canAccessSharedResource(row, userRecord, false))) {
        if (row.source_type === 'model') {
            try { visible.push((await require('./bi/consumers').resolveView(userRecord, row)).view); }
            catch (error) { if (!error.code?.startsWith('ANALYSIS_')) throw error; }
        } else visible.push({ ...savedViewRecord(row), isOwner: Number(row.user_id) === Number(userRecord.id) });
    }
    return visible;
}

async function saveAnalysisView({ user, datasetId, body = {}, viewId = '' }) {
    const dataset = await getDatasetForUser(user, datasetId, { write: true });
    const name = boundedText(body.name, 120);
    const viewType = String((body.viewType ?? body.view_type) || '').toLowerCase();
    if (!name || !VIEW_TYPES.has(viewType)) throw invalid('请填写视图名称，并选择查询、透视或图表类型。');
    const config = normalizeConfig(body.config);
    const share = normalizeShareSettings(body, user, viewId ? (await queryOne('SELECT * FROM analysis_saved_views WHERE id = ?', [viewId])) || {} : {});
    const allowedUserIds = await filterExistingShareUserIds(share.allowedUserIds, { excludeUserId: user.id });
    const now = sharedTimestamp();
    if (viewId) {
        const expectedVersion = parseExpectedVersion(body);
        const existing = await queryOne('SELECT * FROM analysis_saved_views WHERE id = ? AND deleted_at IS NULL', [viewId]);
        if (!existing || Number(existing.user_id) !== Number(user.id) || existing.dataset_id !== dataset.id) throw invalid('分析视图不存在或无权编辑。', 404);
        const changed = await execute(`UPDATE analysis_saved_views
            SET name = ?, description = ?, view_type = ?, config_json = ?::jsonb, source_version = ?,
                scope = ?, allowed_units = ?, allowed_user_ids = ?, version = version + 1, updated_at = ?
            WHERE id = ? AND user_id = ? AND deleted_at IS NULL ${expectedVersion !== null ? 'AND version = ?' : ''}`,
        [name, boundedText(body.description, 500), viewType, JSON.stringify(config), Number(dataset.source_version || 1),
            share.scope, share.allowedUnits, allowedUserIds, now, viewId, user.id, ...(expectedVersion !== null ? [expectedVersion] : [])]);
        if (expectedVersion !== null && !changed) throw invalid('分析视图已被其他操作更新，请刷新后重试。', 409, 'ANALYSIS_GOVERNANCE_CONFLICT');
        return savedViewRecord(await queryOne('SELECT * FROM analysis_saved_views WHERE id = ?', [viewId]));
    }
    const id = analysisId('view');
    await execute(`
        INSERT INTO analysis_saved_views (
            id, dataset_id, user_id, name, description, view_type, config_json, source_version,
            scope, allowed_units, allowed_user_ids, version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, 1, ?, ?)
    `, [id, dataset.id, user.id, name, boundedText(body.description, 500), viewType, JSON.stringify(config),
        Number(dataset.source_version || 1), share.scope, share.allowedUnits, allowedUserIds, now, now]);
    return savedViewRecord(await queryOne('SELECT * FROM analysis_saved_views WHERE id = ?', [id]));
}

async function getSavedView(user, viewId, { write = false } = {}) {
    const row = await queryOne('SELECT * FROM analysis_saved_views WHERE id = ? AND deleted_at IS NULL', [viewId]);
    if (row?.source_type === 'model') return require('./bi/consumers').resolveView(user, row, { write });
    if (!row || !canAccessSharedResource(row, user, write)) throw invalid('分析视图不存在或无权访问。', 404);
    return { row, view: { ...savedViewRecord(row), isOwner: Number(row.user_id) === Number(user.id) } };
}

async function runSavedView(user, viewId) {
    const { row, view } = await getSavedView(user, viewId);
    if (row.source_type === 'model') return require('./bi/consumers').runModelView(user, viewId);
    // 视图自身可共享不代表数据自动可共享；运行前再次验证调用者对源数据集的读取权。
    await getDatasetForUser(user, row.dataset_id);
    const owner = await resolveAnalysisUser(row.user_id);
    if (!owner) throw invalid('分析视图所属账号已失效。', 409);
    const config = view.config || {};
    if (view.viewType === 'query') return { view, result: await require('./query-pivot').runUserQuery(user.id, row.dataset_id, config) };
    if (view.viewType === 'pivot') return { view, result: await require('./query-pivot').runPivot(user.id, row.dataset_id, config) };
    return { view, result: await require('./chart-summary').buildChart(user.id, row.dataset_id, config) };
}

async function deleteSavedView(user, viewId) {
    const { row } = await getSavedView(user, viewId, { write: true });
    if (row.source_type === 'model') return require('./bi/consumers').deleteModelView(user, viewId);
    await execute('UPDATE analysis_saved_views SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?', [sharedTimestamp(), sharedTimestamp(), row.id, user.id]);
    return { id: row.id };
}

function dashboardRecord(row) {
    return {
        id: row.id, userId: Number(row.user_id), name: row.name, description: row.description || '',
        scope: normalizeShareScope(row.scope), allowedUnits: row.allowed_units || '', allowedUserIds: row.allowed_user_ids || '',
        version: Number(row.version || 1), lastSnapshot: parseJson(row.last_snapshot_json, {}),
        lastRefreshedAt: row.last_refreshed_at || null, createdAt: row.created_at, updatedAt: row.updated_at
    };
}

function dashboardItemRecord(row) {
    return {
        id: row.id, dashboardId: row.dashboard_id, datasetId: row.dataset_id, savedViewId: row.saved_view_id || '',
        title: row.title || '', itemType: row.item_type, position: parseJson(row.position_json, {}),
        config: parseJson(row.config_json, {}), version: Number(row.version || 1), createdAt: row.created_at, updatedAt: row.updated_at
    };
}

async function listDashboards(user, { limit = 100 } = {}) {
    const rows = await listVisible('analysis_dashboards', user, { limit });
    return rows.filter(row => canAccessSharedResource(row, user, false)).map(row => ({ ...dashboardRecord(row), lastSnapshot: {}, isOwner: Number(row.user_id) === Number(user.id) }));
}

async function getDashboard(user, dashboardId, { write = false, includeItems = true } = {}) {
    const row = await queryOne('SELECT * FROM analysis_dashboards WHERE id = ? AND deleted_at IS NULL', [dashboardId]);
    if (!row || !canAccessSharedResource(row, user, write)) throw invalid('仪表盘不存在或无权访问。', 404);
    const dashboard = { ...dashboardRecord(row), isOwner: Number(row.user_id) === Number(user.id) };
    if (includeItems) {
        const items = await query('SELECT * FROM analysis_dashboard_items WHERE dashboard_id = ? ORDER BY (position_json->>\'y\')::int ASC, created_at ASC', [row.id]);
        const visibleItems = [];
        const versions = new Map();
        const modelSnapshots = new Map();
        for (const item of items) {
            try {
                if (item.source_type === 'model') {
                    const resolved = await require('./bi/consumers').resolveModelItem(user, item);
                    visibleItems.push(resolved.item);
                    modelSnapshots.set(item.id, await require('./bi/consumers').modelItemSnapshot(user, item));
                    continue;
                }
                const dataset = await getDatasetForUser(user, item.dataset_id);
                const allowed = await getAccessibleDatasetColumns(user, dataset);
                // 快照可能来自任意查询或派生表达式，字段收紧后无法可靠地在旧结果上删列。
                if (allowed.length !== parseJson(dataset.columns_json, []).length) throw invalid('快照来源字段受限。', 403);
                versions.set(item.id, Number(dataset.source_version || 1));
                visibleItems.push(dashboardItemRecord(item));
            } catch (_error) {
                if (item.source_type === 'model') { visibleItems.push({ id: item.id, dashboardId: row.id, title: '来源不可用', itemType: 'restricted', config: {}, accessDenied: true }); continue; }
                // 旧数据中的仪表盘若尚未同步共享数据集，不能通过快照绕过数据集权限。
                visibleItems.push({ ...dashboardItemRecord(item), itemType: 'restricted', config: {}, accessDenied: true });
            }
        }
        dashboard.items = visibleItems;
        if (Array.isArray(dashboard.lastSnapshot?.items)) {
            const hidden = new Set(visibleItems.filter(item => item.accessDenied).map(item => item.id));
            dashboard.lastSnapshot = { ...dashboard.lastSnapshot, items: dashboard.lastSnapshot.items.map(item => {
                if (modelSnapshots.has(item.itemId)) return modelSnapshots.get(item.itemId);
                if (hidden.has(item.itemId) || !versions.has(item.itemId)) return { itemId: item.itemId, status: 'access_denied', error: '当前共享权限不允许查看该项目数据。' };
                if (!item.sourceVersion || Number(item.sourceVersion) !== versions.get(item.itemId)) return { itemId: item.itemId, status: 'stale', error: '来源数据或字段规则已变化，请由仪表盘所有者刷新后查看。' };
                return item;
            }) };
        }
        const existingIds = new Set((dashboard.lastSnapshot.items || []).map(item => item.itemId));
        for (const [id, snapshot] of modelSnapshots) if (!existingIds.has(id)) { if (!Array.isArray(dashboard.lastSnapshot.items)) dashboard.lastSnapshot.items = []; dashboard.lastSnapshot.items.push(snapshot); }
    }
    return { row, dashboard };
}

async function saveDashboard({ user, body = {}, dashboardId = '' }) {
    const name = boundedText(body.name, 120);
    if (!name) throw invalid('仪表盘名称不能为空。');
    const fallback = dashboardId ? (await queryOne('SELECT * FROM analysis_dashboards WHERE id = ?', [dashboardId])) || {} : {};
    if (dashboardId && (fallback.deleted_at || Number(fallback.user_id) !== Number(user.id))) throw invalid('仪表盘不存在或无权编辑。', 404);
    const share = normalizeShareSettings(body, user, fallback);
    const allowedUserIds = await filterExistingShareUserIds(share.allowedUserIds, { excludeUserId: user.id });
    const now = sharedTimestamp();
    if (dashboardId) {
        const expectedVersion = parseExpectedVersion(body);
        const changed = await execute(`UPDATE analysis_dashboards
            SET name = ?, description = ?, scope = ?, allowed_units = ?, allowed_user_ids = ?, version = version + 1, updated_at = ?
            WHERE id = ? AND user_id = ? AND deleted_at IS NULL ${expectedVersion !== null ? 'AND version = ?' : ''}`,
        [name, boundedText(body.description, 1000), share.scope, share.allowedUnits, allowedUserIds, now, dashboardId, user.id, ...(expectedVersion !== null ? [expectedVersion] : [])]);
        if (expectedVersion !== null && !changed) throw invalid('仪表盘已被其他操作更新，请刷新后重试。', 409, 'ANALYSIS_GOVERNANCE_CONFLICT');
        return (await getDashboard(user, dashboardId)).dashboard;
    }
    const id = analysisId('dash');
    await execute(`
        INSERT INTO analysis_dashboards (id, user_id, name, description, scope, allowed_units, allowed_user_ids, version, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `, [id, user.id, name, boundedText(body.description, 1000), share.scope, share.allowedUnits, allowedUserIds, now, now]);
    return (await getDashboard(user, id)).dashboard;
}

async function saveDashboardItem({ user, dashboardId, body = {}, itemId = '' }) {
    if (body.sourceType === 'model') return require('./bi/consumers').saveModelDashboardItem({ user, dashboardId, itemId: itemId || null, body });
    const { row: dashboard } = await getDashboard(user, dashboardId, { write: true, includeItems: false });
    const itemType = String((body.itemType ?? body.item_type) || 'chart').toLowerCase();
    if (!DASHBOARD_ITEM_TYPES.has(itemType)) throw invalid('仪表盘项目类型无效。');
    const datasetId = String((body.datasetId ?? body.dataset_id) || '').trim();
    if (!datasetId) throw invalid('请选择仪表盘项目的数据集。');
    const dataset = await getDatasetForUser(user, datasetId);
    if (normalizeShareScope(dashboard.scope) === 'shared'
        && (Number(dataset.user_id) !== Number(user.id) || normalizeShareScope(dataset.scope) !== 'shared')) {
        throw invalid('共享仪表盘只能引用当前所有者已共享的数据集；请先在数据集治理中配置共享范围。', 409, 'ANALYSIS_DASHBOARD_SOURCE_NOT_SHARED');
    }
    const config = normalizeConfig(body.config);
    const savedViewId = String((body.savedViewId ?? body.saved_view_id) || '').trim();
    if (savedViewId) await getSavedView(user, savedViewId);
    const count = await queryOne('SELECT COUNT(*) AS count FROM analysis_dashboard_items WHERE dashboard_id = ?', [dashboard.id]);
    if (!itemId && Number(count?.count || 0) >= MAX_DASHBOARD_ITEMS) throw invalid(`单个仪表盘最多包含 ${MAX_DASHBOARD_ITEMS} 个项目。`, 409);
    const now = sharedTimestamp();
    const position = serializePosition(body.position);
    if (itemId) {
        const expectedVersion = parseExpectedVersion(body);
        const existing = await queryOne('SELECT * FROM analysis_dashboard_items WHERE id = ? AND dashboard_id = ?', [itemId, dashboard.id]);
        if (!existing || Number(existing.user_id) !== Number(user.id)) throw invalid('仪表盘项目不存在或无权编辑。', 404);
        const changed = await execute(`UPDATE analysis_dashboard_items
            SET dataset_id = ?, saved_view_id = ?, title = ?, item_type = ?, position_json = ?::jsonb,
                config_json = ?::jsonb, version = version + 1, updated_at = ?
            WHERE id = ? AND dashboard_id = ? AND user_id = ? ${expectedVersion !== null ? 'AND version = ?' : ''}`,
        [datasetId, savedViewId || null, boundedText(body.title, 120), itemType, JSON.stringify(position), JSON.stringify(config), now, itemId, dashboard.id, user.id, ...(expectedVersion !== null ? [expectedVersion] : [])]);
        if (expectedVersion !== null && !changed) throw invalid('仪表盘项目已被其他操作更新，请刷新后重试。', 409, 'ANALYSIS_GOVERNANCE_CONFLICT');
        await execute('UPDATE analysis_dashboards SET version = version + 1, updated_at = ? WHERE id = ?', [now, dashboard.id]);
        return dashboardItemRecord(await queryOne('SELECT * FROM analysis_dashboard_items WHERE id = ?', [itemId]));
    }
    const id = analysisId('widget');
    await transaction(async trx => {
        await trx.execute(`
            INSERT INTO analysis_dashboard_items (id, dashboard_id, dataset_id, saved_view_id, user_id, title, item_type, position_json, config_json, version, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, 1, ?, ?)
        `, [id, dashboard.id, datasetId, savedViewId || null, user.id, boundedText(body.title, 120), itemType, JSON.stringify(position), JSON.stringify(config), now, now]);
        await trx.execute('UPDATE analysis_dashboards SET version = version + 1, updated_at = ? WHERE id = ?', [now, dashboard.id]);
    });
    return dashboardItemRecord(await queryOne('SELECT * FROM analysis_dashboard_items WHERE id = ?', [id]));
}

async function deleteDashboardItem({ user, dashboardId, itemId }) {
    const { row: dashboard } = await getDashboard(user, dashboardId, { write: true, includeItems: false });
    const changed = await execute('DELETE FROM analysis_dashboard_items WHERE id = ? AND dashboard_id = ? AND user_id = ?', [itemId, dashboard.id, user.id]);
    if (!changed) throw invalid('仪表盘项目不存在或无权删除。', 404);
    await execute('UPDATE analysis_dashboards SET version = version + 1, updated_at = ? WHERE id = ?', [sharedTimestamp(), dashboard.id]);
    return { id: itemId };
}

async function executeDashboardItem(owner, item) {
    const config = item.config || {};
    if (item.savedViewId) return (await runSavedView(owner, item.savedViewId)).result;
    if (item.itemType === 'query') return await require('./query-pivot').runUserQuery(owner.id, item.datasetId, config);
    if (item.itemType === 'pivot') return await require('./query-pivot').runPivot(owner.id, item.datasetId, config);
    if (item.itemType === 'metric') return await evaluateMetric(owner, item.datasetId, config);
    return await require('./chart-summary').buildChart(owner.id, item.datasetId, config);
}

async function refreshDashboard({ user, dashboardId, scheduleId = null, nextRunAt = null }) {
    const { row, dashboard } = await getDashboard(user, dashboardId, { write: true });
    const owner = await resolveAnalysisUser(row.user_id);
    if (!owner || owner.status !== 'active' || owner.deleted_at) throw invalid('仪表盘所属账号已失效，刷新与计划运行已停止。', 409);
    const runId = analysisId('refresh');
    const now = sharedTimestamp();
    const consumers = require('../../repositories/analysis-model-consumers');
    await consumers.beginRefresh({ runId, scheduleId, dashboardId: row.id, userId: owner.id, nextRunAt });
    try {
        const results = [];
        for (const item of dashboard.items || []) {
            try {
                if (item.sourceType === 'model') {
                    const run = await require('./bi/consumers').runModelDashboardItem({ user: owner, dashboardId: row.id, itemId: item.id });
                    results.push({ itemId: item.id, title: item.title, sourceType: 'model', status: run.job.status, runId: run.job.id });
                    continue;
                }
                const source = await getDatasetForUser(owner, item.datasetId);
                const result = await executeDashboardItem(owner, item);
                const latest = await getDatasetForUser(owner, item.datasetId);
                if (Number(source.source_version || 1) !== Number(latest.source_version || 1)) throw invalid('刷新期间来源数据发生变化，请再次刷新。', 409);
                results.push({ itemId: item.id, title: item.title, status: 'succeeded', sourceVersion: Number(source.source_version || 1), result });
            } catch (error) {
                results.push({ itemId: item.id, title: item.title, status: 'failed', error: String(error?.message || '项目刷新失败').slice(0, 500) });
            }
        }
        // 告警关联的是数据集，独立于模型组件的异步结算。仅执行当前看板自己的规则。
        const rules = await query("SELECT * FROM analysis_alert_rules WHERE user_id=? AND dashboard_id=? AND status='active' ORDER BY id", [owner.id, row.id]);
        const alerts = await evaluateRules(owner, rules);
        const pending = results.some(item => ['queued', 'running', 'retry_wait', 'cancelling'].includes(item.status));
        const failed = results.filter(item => ['failed', 'cancelled'].includes(item.status)).length;
        const status = pending ? 'running' : failed ? (failed === results.length ? 'failed' : 'partial_success') : 'succeeded';
        const snapshot = { runId, refreshedAt: now, version: dashboard.version, status, items: results };
        await transaction(async trx => {
            await trx.execute('UPDATE analysis_dashboards SET last_snapshot_json = ?::jsonb, last_refreshed_at = ?, updated_at = ? WHERE id = ?', [JSON.stringify(snapshot), now, now, row.id]);
            await trx.execute(`UPDATE analysis_refresh_runs SET status = ?, result_json = ?::jsonb, completed_at = ?, updated_at = ? WHERE id = ?`, [status, JSON.stringify(snapshot), pending ? null : now, now, runId]);
            if (scheduleId) await consumers.finishSchedule(trx, runId, status);
        });
        // 快速任务可能在组件关联写入前就完成，提交后再核对一次，和工作进程共用行锁。
        if (pending) {
            const item = results.find(entry => entry.sourceType === 'model');
            await transaction(trx => consumers.settleRefreshRuns(trx, { id: item.runId, user_id: owner.id, model_id: dashboard.items.find(entry => entry.id === item.itemId)?.modelId }));
            const latest = await queryOne('SELECT status,result_json FROM analysis_refresh_runs WHERE id=?', [runId]);
            if (latest) return { runId, dashboardId: row.id, status: latest.status, snapshot: latest.result_json, alerts };
        }
        return { runId, dashboardId: row.id, status, snapshot, alerts };
    } catch (error) {
        await transaction(async trx => {
            await trx.execute(`UPDATE analysis_refresh_runs SET status='failed',error_message=?,completed_at=NOW(),updated_at=NOW() WHERE id=? AND status='running'`, [String(error?.message || '仪表盘刷新失败').slice(0, 1000), runId]);
            if (scheduleId) await consumers.finishSchedule(trx, runId, 'failed');
        });
        if (scheduleId) error.refreshRunId = runId;
        throw error;
    }
}

function nextScheduleTime(frequency, cronExpression, intervalMinutes, from = new Date()) {
    if (frequency === 'manual') return null;
    if (frequency === 'cron') {
        const next = computeNextCronDate(cronExpression, from);
        return next ? getBeijingTimestamp(next) : null;
    }
    const minutes = Math.min(Math.max(Number(intervalMinutes) || 60, MIN_SCHEDULE_INTERVAL_MINUTES), MAX_SCHEDULE_INTERVAL_MINUTES);
    return getBeijingTimestamp(new Date(from.getTime() + minutes * 60 * 1000));
}

function normalizeSchedule(input = {}) {
    const frequency = ['manual', 'interval', 'cron'].includes(String(input.frequency || 'manual')) ? String(input.frequency || 'manual') : 'manual';
    const intervalMinutes = Math.min(Math.max(Number.parseInt(input.intervalMinutes ?? input.interval_minutes, 10) || 60, MIN_SCHEDULE_INTERVAL_MINUTES), MAX_SCHEDULE_INTERVAL_MINUTES);
    const cronExpression = boundedText(input.cronExpression ?? input.cron_expression, 100);
    if (frequency === 'cron' && !computeNextCronDate(cronExpression, new Date())) throw invalid('刷新 Cron 表达式无效。');
    return { frequency, intervalMinutes, cronExpression, status: input.status === 'paused' ? 'paused' : 'active' };
}

async function listRefreshSchedules(user, { dashboardId = '' } = {}) {
    const rows = await query(`
        SELECT * FROM analysis_refresh_schedules
        WHERE user_id = ? ${dashboardId ? 'AND dashboard_id = ?' : ''}
        ORDER BY status ASC, next_run_at ASC NULLS LAST, updated_at DESC
    `, dashboardId ? [user.id, dashboardId] : [user.id]);
    return rows.map(row => ({
        id: row.id, dashboardId: row.dashboard_id || '', datasetId: row.dataset_id || '', name: row.name,
        frequency: row.frequency, cronExpression: row.cron_expression || '', intervalMinutes: Number(row.interval_minutes || 0),
        status: row.status, nextRunAt: row.next_run_at || null, lastRunAt: row.last_run_at || null,
        lastStatus: row.last_status, lastError: row.last_error || '', failureCount: Number(row.failure_count || 0)
    }));
}

async function saveRefreshSchedule({ user, body = {}, scheduleId = '' }) {
    const dashboardId = String((body.dashboardId ?? body.dashboard_id) || '').trim();
    const datasetId = String((body.datasetId ?? body.dataset_id) || '').trim();
    if (!dashboardId && !datasetId) throw invalid('请关联仪表盘或数据集。');
    if (dashboardId) await getDashboard(user, dashboardId, { write: true, includeItems: false });
    if (datasetId) await getDatasetForUser(user, datasetId, { write: true });
    const name = boundedText(body.name, 120);
    if (!name) throw invalid('刷新计划名称不能为空。');
    const config = normalizeSchedule(body);
    const now = new Date();
    const nextRunAt = config.status === 'active' ? nextScheduleTime(config.frequency, config.cronExpression, config.intervalMinutes, now) : null;
    const timestamp = sharedTimestamp();
    if (scheduleId) {
        const existing = await queryOne('SELECT * FROM analysis_refresh_schedules WHERE id = ? AND user_id = ?', [scheduleId, user.id]);
        if (!existing) throw invalid('刷新计划不存在或无权编辑。', 404);
        await execute(`
            UPDATE analysis_refresh_schedules
            SET dashboard_id = ?, dataset_id = ?, name = ?, frequency = ?, cron_expression = ?, interval_minutes = ?,
                status = ?, next_run_at = ?, updated_at = ? WHERE id = ? AND user_id = ?
        `, [dashboardId || null, datasetId || null, name, config.frequency, config.cronExpression, config.intervalMinutes, config.status, nextRunAt, timestamp, scheduleId, user.id]);
        return (await listRefreshSchedules(user)).find(item => item.id === scheduleId);
    }
    const id = analysisId('refresh_schedule');
    await execute(`
        INSERT INTO analysis_refresh_schedules (id, user_id, dashboard_id, dataset_id, name, frequency, cron_expression, interval_minutes, status, next_run_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [id, user.id, dashboardId || null, datasetId || null, name, config.frequency, config.cronExpression, config.intervalMinutes, config.status, nextRunAt, timestamp, timestamp]);
    return (await listRefreshSchedules(user)).find(item => item.id === id);
}

async function evaluateMetric(user, datasetId, config = {}) {
    const dataset = await getDatasetForUser(user, datasetId);
    const columns = parseJson(dataset.columns_json, []);
    const fieldKey = boundedText(config.fieldKey ?? config.field_key, 80);
    const aggregation = ['count', 'sum', 'avg', 'min', 'max'].includes(String(config.aggregation || '').toLowerCase())
        ? String(config.aggregation).toLowerCase()
        : 'count';
    if (aggregation !== 'count' && !columns.some(column => column.key === fieldKey)) throw invalid('指标字段不存在。');
    const expression = aggregation === 'count' ? 'COUNT(*)' : `${aggregation.toUpperCase()}(${numericValueSql(sqlIdent(fieldKey))})`;
    if (fieldKey) await assertDatasetFieldsAccessible(user, dataset, [fieldKey]);
    const { parquetPath } = getDatasetPaths(dataset);
    const rows = await withAnalysisSlot(async () => {
        const { instance, connection } = await createDuckConnection();
        try {
            const reader = await withDuckTimeout(connection, () => connection.runAndReadAll(`SELECT ${expression} AS value FROM read_parquet(${sqlLiteral(parquetPath)})`));
            return reader.getRowObjectsJson();
        } finally {
            connection.closeSync();
            instance.closeSync();
        }
    }, { userId: user.id });
    return { datasetId: dataset.id, fieldKey: aggregation === 'count' ? '' : fieldKey, aggregation, value: Number(rows[0]?.value || 0), sourceVersion: Number(dataset.source_version || 1) };
}

async function saveAlertRule({ user, body = {}, alertId = '' }) {
    const datasetId = String((body.datasetId ?? body.dataset_id) || '').trim();
    if (!datasetId) throw invalid('请选择告警数据集。');
    const dataset = await getDatasetForUser(user, datasetId, { write: true });
    const name = boundedText(body.name, 120);
    if (!name) throw invalid('告警名称不能为空。');
    const operator = ALERT_OPERATORS.has(String(body.operator || 'gt')) ? String(body.operator || 'gt') : 'gt';
    const threshold = Number(body.threshold);
    if (!Number.isFinite(threshold) || !String(body.threshold ?? '').trim()) throw invalid('告警阈值必须是数值。');
    const metricConfig = normalizeConfig(body.metricConfig ?? body.metric_config ?? {});
    const aggregation = String(metricConfig.aggregation || 'count').toLowerCase();
    if (!['sum', 'avg', 'min', 'max', 'count'].includes(aggregation)) throw invalid('请选择有效的告警聚合方式。');
    const key = metricConfig.fieldKey ?? metricConfig.field_key;
    if (aggregation !== 'count' && !parseJson(dataset.columns_json, []).some(column => column.key === key)) throw invalid('请为该告警选择有效的监控字段。');
    const cooldownMinutes = Math.min(Math.max(Number.parseInt(body.cooldownMinutes ?? body.cooldown_minutes, 10) || 60, 1), 7 * 24 * 60);
    const dashboardId = String((body.dashboardId ?? body.dashboard_id) || '').trim();
    if (dashboardId) await getDashboard(user, dashboardId, { write: true, includeItems: false });
    const now = sharedTimestamp();
    const count = await queryOne('SELECT COUNT(*) AS count FROM analysis_alert_rules WHERE user_id = ?', [user.id]);
    if (!alertId && Number(count?.count || 0) >= MAX_ALERTS_PER_USER) throw invalid(`每个账号最多创建 ${MAX_ALERTS_PER_USER} 条数据告警。`, 409);
    if (alertId) {
        const rawUpdatedAt = body.expectedUpdatedAt ?? body.expected_updated_at;
        const expectedUpdatedAt = rawUpdatedAt instanceof Date ? rawUpdatedAt.toISOString() : boundedText(rawUpdatedAt, 64);
        if (expectedUpdatedAt && !Number.isFinite(Date.parse(expectedUpdatedAt))) throw invalid('更新时间参数无效。');
        const existing = await queryOne('SELECT * FROM analysis_alert_rules WHERE id = ? AND user_id = ?', [alertId, user.id]);
        if (!existing) throw invalid('数据告警不存在或无权编辑。', 404);
        const changed = await execute(`UPDATE analysis_alert_rules SET dashboard_id = ?, dataset_id = ?, name = ?, metric_config_json = ?::jsonb,
            operator = ?, threshold = ?, status = ?, cooldown_minutes = ?, updated_at = ? WHERE id = ? AND user_id = ? ${expectedUpdatedAt ? 'AND updated_at = ?' : ''}`,
        [dashboardId || null, datasetId, name, JSON.stringify(metricConfig), operator, threshold, body.status === 'paused' ? 'paused' : 'active', cooldownMinutes, now, alertId, user.id, ...(expectedUpdatedAt ? [expectedUpdatedAt] : [])]);
        if (expectedUpdatedAt && !changed) throw invalid('数据告警已被其他操作更新，请刷新后重试。', 409, 'ANALYSIS_GOVERNANCE_CONFLICT');
        return await getAlertRule(user, alertId);
    }
    const id = analysisId('alert');
    await execute(`INSERT INTO analysis_alert_rules (id, user_id, dashboard_id, dataset_id, name, metric_config_json, operator, threshold, status, cooldown_minutes, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?, ?)`,
    [id, user.id, dashboardId || null, datasetId, name, JSON.stringify(metricConfig), operator, threshold, body.status === 'paused' ? 'paused' : 'active', cooldownMinutes, now, now]);
    return await getAlertRule(user, id);
}

function alertRecord(row) {
    return {
        id: row.id, dashboardId: row.dashboard_id || '', datasetId: row.dataset_id, name: row.name,
        metricConfig: parseJson(row.metric_config_json, {}), operator: row.operator, threshold: Number(row.threshold),
        status: row.status, cooldownMinutes: Number(row.cooldown_minutes || 60), lastTriggeredAt: row.last_triggered_at || null,
        lastValue: row.last_value === null || row.last_value === undefined ? null : Number(row.last_value),
        updatedAt: row.updated_at || null
    };
}

async function getAlertRule(user, alertId) {
    const row = await queryOne('SELECT * FROM analysis_alert_rules WHERE id = ? AND user_id = ?', [alertId, user.id]);
    if (!row) throw invalid('数据告警不存在或无权访问。', 404);
    return alertRecord(row);
}

async function listAlertRules(user, { datasetId = '' } = {}) {
    const rows = await query(`SELECT * FROM analysis_alert_rules WHERE user_id = ? ${datasetId ? 'AND dataset_id = ?' : ''} ORDER BY updated_at DESC`, datasetId ? [user.id, datasetId] : [user.id]);
    return rows.map(alertRecord);
}

function compareAlert(value, operator, threshold) {
    if (operator === 'gte') return value >= threshold;
    if (operator === 'lt') return value < threshold;
    if (operator === 'lte') return value <= threshold;
    if (operator === 'eq') return value === threshold;
    if (operator === 'neq') return value !== threshold;
    return value > threshold;
}

async function evaluateAlertRulesForDataset(user, datasetId) {
    const rows = await query('SELECT * FROM analysis_alert_rules WHERE user_id = ? AND dataset_id = ? AND status = \'active\' ORDER BY updated_at ASC', [user.id, datasetId]);
    return evaluateRules(user, rows);
}

async function evaluateRules(user, rows) {
    const now = Date.now();
    const triggered = [];
    for (const row of rows) {
        const alert = alertRecord(row);
        const value = Number((await evaluateMetric(user, alert.datasetId, alert.metricConfig)).value);
        const lastTime = row.last_triggered_at ? Date.parse(row.last_triggered_at) : 0;
        const eligible = !lastTime || now - lastTime >= alert.cooldownMinutes * 60 * 1000;
        const fired = Number.isFinite(value) && compareAlert(value, alert.operator, alert.threshold) && eligible;
        const timestamp = sharedTimestamp();
        const saved = await execute(`UPDATE analysis_alert_rules SET last_value = ?, last_triggered_at = CASE WHEN ? THEN ? ELSE last_triggered_at END,
            updated_at = ? WHERE id = ? AND user_id = ? AND status = 'active' AND last_triggered_at IS NOT DISTINCT FROM ?`,
        [value, fired, timestamp, timestamp, alert.id, user.id, row.last_triggered_at ?? null]);
        if (saved && fired) triggered.push({ ...alert, value, triggeredAt: timestamp });
    }
    return triggered;
}

async function refreshSchedule(schedule) {
    const owner = await resolveAnalysisUser(schedule.user_id);
    if (!owner || owner.status !== 'active' || owner.deleted_at) {
        await require('../../repositories/analysis-model-plans').pauseUnavailableRefresh(schedule.id);
        return { id: schedule.id, status: 'paused', error: '执行主体已停用或删除。' };
    }
    const now = new Date();
    const next = nextScheduleTime(schedule.frequency, schedule.cron_expression, schedule.interval_minutes, now);
    try {
        if (schedule.dashboard_id) {
            const result = await refreshDashboard({ user: owner, dashboardId: schedule.dashboard_id, scheduleId: schedule.id, nextRunAt: next });
            return { id: schedule.id, status: result.status, result };
        }
        const result = { datasetId: schedule.dataset_id, alerts: await evaluateAlertRulesForDataset(owner, schedule.dataset_id) };
        const status = result.status || 'succeeded';
        const incomplete = status !== 'succeeded';
        await execute(`
            UPDATE analysis_refresh_schedules
            SET next_run_at = ?, last_run_at = ?, last_status = ?, last_error = ?, failure_count = CASE WHEN ? THEN failure_count + 1 ELSE 0 END, updated_at = ?
            WHERE id = ?
        `, [next, sharedTimestamp(), status, incomplete ? '部分或全部项目刷新失败，请查看仪表盘结果。' : '', incomplete, sharedTimestamp(), schedule.id]);
        return { id: schedule.id, status, result };
    } catch (error) {
        if (error.refreshRunId || error.code === 'ANALYSIS_MODEL_SCHEDULE_CHANGED') return { id: schedule.id, status: 'failed', error: String(error?.message || '刷新失败') };
        await execute(`
            UPDATE analysis_refresh_schedules
            SET next_run_at = ?, last_run_at = ?, last_status = 'failed', last_error = ?, failure_count = failure_count + 1, updated_at = ?
            WHERE id = ?
        `, [next, sharedTimestamp(), String(error?.message || '刷新失败').slice(0, 1000), sharedTimestamp(), schedule.id]);
        return { id: schedule.id, status: 'failed', error: String(error?.message || '刷新失败') };
    }
}

let refreshRunner = null;
let refreshRunning = false;

async function runDueAnalysisRefreshSchedules({ limit = 10 } = {}) {
    if (refreshRunning) return { skipped: true, schedules: [] };
    refreshRunning = true;
    try {
        const schedules = await query(`
            SELECT * FROM analysis_refresh_schedules
            WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ?
            ORDER BY next_run_at ASC LIMIT ?
        `, [sharedTimestamp(), Math.min(Math.max(Number(limit) || 10, 1), 50)]);
        const results = [];
        for (const schedule of schedules) results.push(await refreshSchedule(schedule));
        return { skipped: false, schedules: results };
    } finally {
        refreshRunning = false;
    }
}

function startAnalysisRefreshRunner({ intervalMs = readTypedEnv('DATA_ANALYSIS_REFRESH_INTERVAL_MS'), setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout, processJobs = runDueAnalysisRefreshSchedules } = {}) {
    if (refreshRunner) return refreshRunner;
    const safeInterval = Math.max(10_000, Math.min(Number(intervalMs) || 60_000, 15 * 60_000));
    let stopped = false;
    let timer = null;
    let inFlight = null;
    const tick = () => {
        if (stopped || inFlight) return inFlight;
        inFlight = Promise.resolve().then(processJobs).catch(() => {}).finally(() => {
            inFlight = null;
            if (!stopped) {
                timer = setTimeoutFn(tick, safeInterval);
                timer?.unref?.();
            }
        });
        return inFlight;
    };
    timer = setTimeoutFn(tick, Math.min(safeInterval, 5_000));
    timer?.unref?.();
    const runner = {
        async stop() {
            stopped = true;
            if (timer) clearTimeoutFn(timer);
            if (inFlight) await inFlight;
            if (refreshRunner === runner) refreshRunner = null;
        }
    };
    refreshRunner = runner;
    return refreshRunner;
}

async function getDatasetSourceState(user, datasetId) {
    const dataset = await getDatasetForUser(user, datasetId);
    const { sourcePath } = getDatasetPaths(dataset);
    if (!sourcePath) return { datasetId: dataset.id, refreshable: false, state: 'managed', message: '当前数据集由清洗、计算字段或数据库结果生成，不直接监控源文件。' };
    try {
        const stat = await fs.promises.stat(sourcePath);
        return {
            datasetId: dataset.id, refreshable: true, state: 'available',
            sourcePath: path.basename(sourcePath), sourceModifiedAt: new Date(stat.mtimeMs).toISOString(), sourceBytes: stat.size,
            datasetVersion: Number(dataset.source_version || 1)
        };
    } catch (_error) {
        return { datasetId: dataset.id, refreshable: false, state: 'missing', message: '原始文件已不存在，无法执行源变更检测或刷新。' };
    }
}

module.exports = {
    listFieldGovernance, getAccessibleDatasetColumns, getFieldGovernanceForDatasets,
    assertDatasetFieldsAccessible, updateFieldGovernance,
    previewCalculatedField, materializeCalculatedField, listCalculatedFields,
    listSavedViews, saveAnalysisView, getSavedView, runSavedView, deleteSavedView,
    listDashboards, getDashboard, saveDashboard, saveDashboardItem, deleteDashboardItem, refreshDashboard,
    listRefreshSchedules, saveRefreshSchedule, startAnalysisRefreshRunner,
    saveAlertRule, getAlertRule, listAlertRules, evaluateAlertRulesForDataset,
    getDatasetSourceState, evaluateMetric
};
