'use strict';

const { parseModelJson } = require('../agent-content-review');
const { clampText } = require('./semantic-batching');

function meaningful(value) {
    if (typeof value === 'string') return value.trim().length > 0;
    if (value && typeof value === 'object') return Object.values(value).some(meaningful);
    return typeof value === 'boolean' || Number.isFinite(value);
}

function matches(item, segment, single) {
    const ids = [item.row_id, item.rowId, item.record_id, item.recordId, item.id].filter(value => value != null);
    const numbers = [item.row_no, item.rowNo, item.index].filter(value => value != null);
    if (!single && !ids.length && !numbers.length) return false;
    const id = String(segment.rowId ?? '').trim();
    const row = String(segment.rowNo ?? '');
    const raw = id.includes('#') ? id.slice(0, id.lastIndexOf('#')).trim() : '';
    if (numbers.some(value => !row || String(value).trim() !== row)) return false;
    if (ids.some(value => !String(value).trim() || ![id, raw, row].includes(String(value).trim()))) return false;
    const index = Number(segment.chunkIndex || 0);
    const explicit = item.chunk_index ?? item.chunkIndex;
    if (explicit != null && (!/^[0-9]+$/.test(String(explicit)) || Number(explicit) !== index)) return false;
    const chunk = item.chunk ?? item.part ?? item.segment;
    if (chunk == null) return explicit != null || single || (index === 0 && !(segment.chunkCount > 1));
    const match = /^([0-9]+)(?:\/([0-9]+))?$/.exec(String(chunk).trim());
    return Boolean(match && Number(match[1]) === index + 1
        && (match[2] == null || (Number(match[2]) > index && (!segment.chunkCount || Number(match[2]) === segment.chunkCount))));
}

function normalizeBatchResult(content, expectedSegments = []) {
    const parsed = parseModelJson(content);
    const summary = parsed?.batch_summary || parsed?.batchSummary || parsed?.summary || parsed?.report || '';
    const single = expectedSegments.length === 1;
    const list = Array.isArray(parsed) ? parsed : [parsed?.items, parsed?.results, parsed?.records, parsed?.data, parsed?.issues].find(Array.isArray);
    const items = list || (single && parsed ? [parsed] : []);
    const aligned = new Map();
    let invalid = false;
    for (const item of items) {
        const result = item?.result ?? item?.analysis ?? item?.detail ?? item?.findings ?? item?.content;
        if (!meaningful(result)) { invalid = true; continue; }
        const candidates = expectedSegments.filter(segment => matches(item, segment, single));
        if (candidates.length !== 1 || aligned.has(candidates[0])) { invalid = true; continue; }
        const [segment] = candidates;
        aligned.set(segment, { ...item, row_id: segment.rowId, row_no: segment.rowNo,
            chunk: segment.chunkCount ? `${Number(segment.chunkIndex || 0) + 1}/${segment.chunkCount}` : item.chunk, result });
    }
    const missing = expectedSegments.filter(segment => !aligned.has(segment));
    if (invalid || !items.length || missing.length || items.length !== expectedSegments.length) {
        const error = new Error(`模型批次结果不完整或标识冲突，缺少 ${missing.length} 个有效记录或分块。`);
        error.code = 'SEMANTIC_BATCH_INCOMPLETE';
        error.status = 502;
        error.missingSegments = missing;
        error.partial = aligned.size ? { items: [...aligned.values()] } : null;
        throw error;
    }
    return {
        parsed: { ...(Array.isArray(parsed) ? {} : parsed), batch_summary: summary, items: expectedSegments.map(segment => aligned.get(segment)) },
        summary: clampText(summary || content, 1800),
        itemCount: items.length
    };
}

module.exports = { normalizeBatchResult };
