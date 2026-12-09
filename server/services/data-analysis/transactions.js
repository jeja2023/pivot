'use strict';
const crypto = require('node:crypto');
const repository = require('../../repositories/analysis-transactions');
const shared = require('./shared');
const { normalize, invalid } = require('./transaction-config');
const { createQueueRunner } = require('../queue-runner');
const revision = dataset => crypto.createHash('sha256').update(JSON.stringify([dataset.parquet_path, dataset.row_count, dataset.source_version, dataset.updated_at])).digest('hex');
const configOf = job => typeof job.config === 'string' ? JSON.parse(job.config) : job.config;
function publicJob(row) { return { id: row.id, datasetId: row.dataset_id, sourceRevision: row.source_revision, status: row.status, error: row.error, errorCode: row.error_code, errorStatus: row.error_status, createdAt: row.created_at, expiresAt: row.expires_at, ...(row.result ? { result: typeof row.result === 'string' ? JSON.parse(row.result) : row.result } : {}), config: configOf(row) }; }
async function authorize(user, datasetId, config) { const actor = await shared.resolveAnalysisUser(user?.id); const dataset = await shared.getDatasetForUser(actor, datasetId); await require('./governance').assertDatasetFieldsAccessible(actor, dataset, Object.values(config.mapping)); return dataset; }
async function create(user, datasetId, input = {}) {
    if (!input?.amountMode) throw invalid('请明确选择按金额正负或按流水方向区分收入和支出。');
    const config = normalize({ ...input, version: undefined });
    const dataset = await authorize(user, datasetId, config);
    const requestKey = String(input.requestKey || ''); if (!/^[\w:.-]{8,160}$/.test(requestKey)) throw invalid('创建分析需要有效的请求标识。');
    const sourceRevision = revision(dataset); const inputHash = crypto.createHash('sha256').update(JSON.stringify({ config, datasetId, sourceRevision })).digest('hex');
    const row = await repository.create({ userId: user.id, datasetId, revision: sourceRevision, requestKey, inputHash, config }); schedule(); return publicJob(row);
}
async function get(user, id) { const row = await repository.get(user.id, String(id)); await authorize(user, row.dataset_id, configOf(row)); return publicJob(row); }
async function list(user, datasetId) { await shared.getDatasetForUser(user, datasetId); return repository.list(user.id, datasetId); }
async function remove(user, id) {
    const result = await repository.remove(user.id, String(id));
    await require('./transaction-index').remove(String(id));
    return result;
}
const changedSource = () => invalid('数据源已更新，请重新运行分析。', 409);
async function loadTransactionRows(user, datasetId, config, expectedRevision) {
    return require('./row-source').withDatasetColumns(user, datasetId, Object.values(config.mapping), async ({ dataset, connection }) => {
        if (expectedRevision && revision(dataset) !== expectedRevision) throw changedSource();
        const select = Object.entries(config.mapping).map(([alias, key]) => `CAST(${shared.sqlIdent(key)} AS VARCHAR) AS ${shared.sqlIdent(alias)}`).join(',');
        const rows = (await connection.runAndReadAll(`SELECT ROW_NUMBER() OVER() AS source_row,${select} FROM source LIMIT 200001`)).getRowObjectsJson();
        if (rows.length > 200000) throw invalid('交易分析最多处理 200000 行，请先限定数据范围。');
        return { rows, dataset };
    });
}
async function calculate(user, datasetId, input) {
    const config = normalize(input);
    return require('./transaction-compute').compute(async () => loadTransactionRows(user, datasetId, config), config, async ({ dataset }, result) => {
        const latest = await authorize(user, datasetId, config);
        if (revision(latest) !== revision(dataset)) throw changedSource();
        result.source = { datasetId: dataset.id, revision: revision(dataset), rowCount: Number(dataset.row_count), truncated: Boolean(dataset.truncated), generatedAt: new Date().toISOString() };
        return result;
    });
}
async function readIndex(user, id, kind, normalizeQuery) {
    const indexes = require('./transaction-index');
    async function check() {
        const job = await repository.get(user.id, id, { metadataOnly: true });
        if (job.status !== 'succeeded') throw invalid('请先完成资金分析。');
        const config = normalize(configOf(job));
        const dataset = await authorize(user, job.dataset_id, config);
        if (revision(dataset) !== job.source_revision) throw changedSource();
        return { job, config };
    }
    // 缓存只复用计算，返回结果前重新检查当前权限和分析版本。
    const checked = await check().catch(async error => { await indexes.remove(id, user.id); throw error; });
    const { job, config } = checked;
    const result = await indexes.read(job, async operation => {
        const { rows } = await loadTransactionRows(user, job.dataset_id, config, job.source_revision);
        return operation(rows, config);
    }, kind, normalizeQuery(config));
    await check().catch(async error => { await indexes.remove(id, user.id); throw error; });
    return result;
}
function getFlows(user, id, input) {
    return readIndex(user, id, 'select', config => require('./transaction-flows').normalizeFlowQuery(input, config.timezoneOffsetMinutes));
}
function getEvidence(user, id, input = {}) {
    const { rule, page = 1 } = input || {};
    if (!Object.hasOwn(require('./transaction-rules').labels, rule) || !Number.isInteger(page) || page < 1 || page > 10000) {
        throw invalid('请选择线索规则和有效页码。');
    }
    return readIndex(user, id, 'evidence', () => ({ rule, page }));
}
async function runBatch({ shouldStop }) {
    try {
        await repository.cleanup();
        for (let count = 0; count < 5; count++) {
            if (shouldStop()) break;
            const job = await repository.claim(); if (!job) break;
            try {
                const user = await shared.resolveAnalysisUser(job.user_id); if (!user || user.status !== 'active' || user.deleted_at) throw invalid('分析账号已失效。', 403);
                const dataset = await authorize(user, job.dataset_id, configOf(job));
                if (revision(dataset) !== job.source_revision) throw invalid('排队期间数据源已更新，请确认口径后重新创建分析。', 409);
                const result = await calculate(user, job.dataset_id, configOf(job));
                if (result.source.revision !== job.source_revision) throw invalid('计算期间数据源已更新，请重新分析。', 409);
                await repository.finish(job, result);
            } catch (error) {
                await repository.finish(job, null, {
                    message: error.expose ? error.message : '交易分析失败，请检查映射、源数据及运行环境。',
                    status: error.status || 500,
                    code: error.code || 'TRANSACTION_JOB_FAILED'
                });
            }
        }
        if (!shouldStop()) await require('./transaction-delivery').drain();
    } catch (error) { require('../../logger').logger.error({ code: error.code || 'TRANSACTION_JOB_FAILED' }, '资金交易分析队列处理失败'); }
}
const runner = createQueueRunner(runBatch);
const { schedule, drain } = runner;
function start() {
    runner.start();
    return { stop };
}
async function stop() {
    await Promise.all([require('./transaction-index').clear(), runner.stop()]);
}
module.exports = { create, get, list, remove, calculate, getFlows, getEvidence, drain, start, stop };
