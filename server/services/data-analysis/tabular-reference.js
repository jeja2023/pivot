'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { resolveAnalysisUser, serializeDataset, getColumn, jsonParse } = require('./shared');
const { withDatasetColumns, withParquetColumns } = require('./row-source');

const FILE_BYTES = 32 * 1024 * 1024;
const FIELD_NAMES = ['region', 'amount', 'id', 'date', 'currency'];
const identifier = { type: 'string', minLength: 1, maxLength: 120 };
const fields = { type: 'object', required: ['region', 'amount'], additionalProperties: false,
    properties: Object.fromEntries(FIELD_NAMES.map(name => [name, identifier])) };
const digest = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const shape = (property, definition) => ({ type: 'object', required: ['version', property], additionalProperties: false,
    properties: { version: { const: 1 }, [property]: definition } });
const schema = { oneOf: [
    shape('inlineRows', { type: 'array', minItems: 1, maxItems: 5000, items: { type: 'object' } }),
    shape('datasetRef', { type: 'object', required: ['id', 'version', 'fields'], additionalProperties: false,
        properties: { id: identifier, version: { type: 'integer', minimum: 1 }, fields } }),
    shape('fileRef', { type: 'object', required: ['attachmentId', 'sha256', 'fields'], additionalProperties: false,
        properties: { attachmentId: { type: 'integer', minimum: 1 }, sha256: digest, fields } })
] };

function invalid(message, status = 422) {
    return Object.assign(new Error(message), { status, code: 'WORKFLOW_TABULAR_SOURCE_INVALID', expose: true });
}

function normalizeTabularRef(ref) {
    if (!ref || typeof ref !== 'object' || Array.isArray(ref) || ref.version !== 1 || Object.keys(ref).length !== 2) throw invalid('请选择一种版本为 1 的表格来源。');
    if (Object.hasOwn(ref, 'inlineRows')) {
        if (!Array.isArray(ref.inlineRows) || !ref.inlineRows.length || ref.inlineRows.length > 5000) throw invalid('内联来源应包含 1 至 5000 行。');
        return { kind: 'inline', rows: ref.inlineRows };
    }
    const kind = Object.hasOwn(ref, 'datasetRef') ? 'dataset' : Object.hasOwn(ref, 'fileRef') ? 'workflow_file' : '';
    const source = kind === 'dataset' ? ref.datasetRef : ref.fileRef;
    const mapping = source?.fields;
    if (!kind || !mapping || typeof mapping !== 'object' || Array.isArray(mapping) || Object.keys(source).length !== 3
        || !Object.hasOwn(mapping, 'region') || !Object.hasOwn(mapping, 'amount')
        || Object.entries(mapping).some(([role, key]) => !FIELD_NAMES.includes(role) || typeof key !== 'string' || key.length > 120 || !key.trim())) {
        throw invalid('请指定有效的表格引用和地区、金额列。');
    }
    if (kind === 'dataset' && typeof source.id === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(source.id)
        && Number.isSafeInteger(source.version) && source.version > 0) return { kind, id: source.id, version: source.version, mapping };
    if (kind === 'workflow_file' && Number.isSafeInteger(source.attachmentId) && source.attachmentId > 0
        && typeof source.sha256 === 'string' && /^[a-f0-9]{64}$/.test(source.sha256)) return { kind, id: source.attachmentId, version: source.sha256, mapping };
    throw invalid('表格来源标识或固定版本无效。');
}

async function readTabularAttachment(user, source, { includeBytes = false, signal, issueVersion = false } = {}) {
    const { getActiveAttachmentById, attachmentFileTarget } = require('../../repositories/attachments');
    const { getSessionIdForUser } = require('../../repositories/sessions');
    const actor = await resolveAnalysisUser(Number(user?.id));
    const row = await getActiveAttachmentById(source.id);
    const noFile = () => invalid('原始附件已变化或不可访问，请重新选择 Excel 或 CSV。', 409);
    if (!actor || actor.deleted_at || actor.status !== 'active' || Number(row?.user_id) !== Number(actor.id)
        || (row.expires_at && Date.parse(row.expires_at) <= Date.now()) || !await getSessionIdForUser(row.session_id, actor.id)) throw noFile();
    const target = attachmentFileTarget(row);
    const ext = path.extname(row.file_name).toLowerCase();
    if (!target || !['.csv', '.xls', '.xlsx'].includes(ext)) throw noFile();
    const hash = createHash('sha256'), chunks = [];
    let size = 0;
    try {
        for await (const chunk of fs.createReadStream(target, { signal, end: FILE_BYTES })) {
            size += chunk.length;
            if (size > FILE_BYTES) throw invalid('月报附件超过 32 MiB，请在数据分析中导入后使用数据集引用。');
            hash.update(chunk);
            if (includeBytes) chunks.push(chunk);
        }
    } catch (error) {
        if (error.code === 'WORKFLOW_TABULAR_SOURCE_INVALID' || signal?.aborted) throw error;
        throw noFile();
    }
    const sha256 = hash.digest('hex');
    if (!size || (!issueVersion && sha256 !== source.version)) throw noFile();
    const current = await getActiveAttachmentById(source.id);
    if (current?.user_id !== row.user_id || current.file_path !== row.file_path || current.file_name !== row.file_name
        || (current.expires_at && Date.parse(current.expires_at) <= Date.now()) || !await getSessionIdForUser(current.session_id, actor.id)) throw noFile();
    return { name: row.file_name, sha256, ...(includeBytes ? { bytes: Buffer.concat(chunks, size) } : {}) };
}

async function issueAttachmentVersion(user, attachmentId) {
    if (!Number.isSafeInteger(attachmentId) || attachmentId < 1) throw invalid('附件标识无效。');
    const { name, sha256 } = await readTabularAttachment(user, { id: attachmentId }, { issueVersion: true });
    return { attachmentId, name, sha256 };
}

async function issueAttachmentVersionForUrl(user, value) {
    const invalidFile = () => invalid('找不到当前账号可用的表格附件，请重新选择文件。', 404);
    if (typeof value !== 'string' || value.length > 2048 || !value.startsWith('/uploads/')) throw invalidFile();
    let accessPath;
    try { accessPath = decodeURIComponent(value.split(/[?#]/)[0]).slice(1); }
    catch (_) { throw invalidFile(); }
    const { getActiveAttachmentByFilePath } = require('../../repositories/attachments');
    const attachment = await getActiveAttachmentByFilePath(accessPath);
    if (!attachment || Number(attachment.user_id) !== Number(user.id)) throw invalidFile();
    return issueAttachmentVersion(user, Number(attachment.id));
}

function resolveMapping(mapping, row) {
    const entries = Object.entries(mapping).map(([role, key]) => [role, getColumn(row, key)]);
    if (new Set(entries.map(([, column]) => column.key)).size !== entries.length) throw invalid('月报字段需要对应不同的来源列。');
    return entries;
}

function completeRowCount(table) {
    const rows = Number(table.rowCount);
    if (table.scopeUnknown || table.truncated || !Number.isSafeInteger(rows) || rows < 1 || rows !== Number(table.sourceRowCount)) {
        throw invalid('表格来源为截断、未知或空范围，请完整导入后重新运行。', 409);
    }
    return rows;
}

async function completeDatasetRows(dataset, version) {
    const table = serializeDataset(dataset);
    if (table.sourceVersion !== version) throw invalid('数据集版本已变化，请重新选择。', 409);
    // 旧清洗表的来源行数保留了清洗前的输入数，只有对应记录可核验时才采用产物行数。
    if (table.fileType === 'cleaned' && !table.truncated && !table.scopeUnknown && Number(table.rowCount) !== Number(table.sourceRowCount)) {
        const summary = jsonParse(await require('../../repositories/analysis-assets').cleaningSummaryForOutput(table), null);
        if (summary && Number(summary.inputRows) === Number(table.sourceRowCount) && Number(summary.outputRows) === Number(table.rowCount)
            && Number(summary.inputRows) - Number(summary.removedRows) === Number(summary.outputRows)) {
            table.sourceRowCount = summary.outputRows;
        }
    }
    return completeRowCount(table);
}

async function assertTabularReferenceAccess(user, source) {
    if (source.kind === 'inline') return;
    if (source.kind === 'workflow_file') {
        await readTabularAttachment(user, source);
        return;
    }
    const dataset = await require('./shared').getDatasetForUser(user, source.id);
    await completeDatasetRows(dataset, source.version);
    const keys = resolveMapping(source.mapping, dataset).map(([, column]) => column.key);
    await require('./governance').assertDatasetFieldsAccessible(user, dataset, keys);
}

async function withReferenceColumns(user, source, operation, signal) {
    if (source.kind === 'dataset') {
        return withDatasetColumns(user, source.id, Object.values(source.mapping), async ({ dataset, connection }) => {
            const rows = await completeDatasetRows(dataset, source.version);
            return operation(connection, resolveMapping(source.mapping, dataset), rows);
        }, { rowNumbers: true });
    }
    const attachment = await readTabularAttachment(user, source, { includeBytes: true, signal });
    return require('./workflow-table-snapshots').withWorkflowTableSnapshot(user, attachment, table => {
        const mapping = resolveMapping(source.mapping, { columns_json: table.columns });
        const rows = completeRowCount(table);
        return withParquetColumns(user, table.parquetPath, mapping.map(([, column]) => column),
            connection => operation(connection, mapping, rows), { rowNumbers: true });
    }, signal);
}

async function savePersonalDatasetFromAttachment(user, attachmentId, sha256) {
    const source = { kind: 'workflow_file', id: attachmentId, version: sha256 };
    if (!Number.isSafeInteger(source.id) || source.id < 1 || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
        throw invalid('请提供有效的固定文件版本。');
    }
    const attachment = await readTabularAttachment(user, source, { includeBytes: true });
    const { withStagedWorkflowFile, importDataset } = require('./datasets');
    return withStagedWorkflowFile(attachment, file => importDataset({ user, file, beforeCommit: async table => {
        completeRowCount(table);
        await readTabularAttachment(user, source);
    } }));
}

module.exports = { schema, normalizeTabularRef, readTabularAttachment, withReferenceColumns, assertTabularReferenceAccess, issueAttachmentVersion, issueAttachmentVersionForUrl, savePersonalDatasetFromAttachment };
