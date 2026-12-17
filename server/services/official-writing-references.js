const { getOfficialWritingDocument } = require('./official-writing-documents');
const { readSourceChunks } = require('../repositories/knowledge');

const { pagesForChunk } = require('./knowledge-page-locator');

async function readOfficialWritingReference(user, input, read = readSourceChunks) {
    const id = Number(input?.chunkId);
    const collectionId = Number(input?.collectionId || 0);
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(collectionId) || collectionId < 0) {
        throw Object.assign(new Error('知识库片段或专题库无效，请重新检索'), { status: 400 });
    }
    const [row] = await read([id], user, collectionId ? { collectionId } : {});
    if (!row || Number(row.chunk_id) !== id || (collectionId && Number(row.collection_id) !== collectionId)) {
        throw Object.assign(new Error('来源不可用，请重新检索'), { status: 404 });
    }
    if (input.citationKey && input.citationKey !== row.citation_key) {
        throw Object.assign(new Error('来源版本已变化，请重新检索'), { status: 409 });
    }
    let coverage = row.extraction_coverage_json;
    try { if (typeof coverage === 'string') coverage = JSON.parse(coverage); } catch (_) { coverage = null; }
    const pages = pagesForChunk(coverage?.pageSpans, row.char_start == null ? null : Number(row.char_start), Number(row.char_end));
    return { chunkId: id, documentId: String(row.document_id || row.doc_id || ''), version: String(row.version_id || ''),
        citationKey: row.citation_key || '', page: pages.join('、'), source: row.name, text: row.content };
}

async function checkOfficialWritingReferences(user, clientId, deps = {}) {
    const document = await (deps.getDocument || getOfficialWritingDocument)(user, clientId);
    const refs = (document.state.references || []).slice(0, 100);
    const knowledge = refs.filter(ref => ref.citationKey || /^rag-/.test(ref.id));
    const rows = await (deps.readChunks || readSourceChunks)(knowledge.map(ref => Number(ref.chunkId)), user);
    return refs.map(ref => {
        if (!knowledge.includes(ref)) return { id: ref.id, status: 'snapshot', message: '本篇导入材料快照，请按来源文件核对' };
        const row = rows.find(row => Number(row.chunk_id) === Number(ref.chunkId));
        if (!row) return { id: ref.id, status: 'unavailable', message: '来源已删除、停用或当前账号无法访问；本篇保留当时的引用快照' };
        const current = (!ref.citationKey || ref.citationKey === String(row.citation_key || ''))
            && (!ref.version || String(ref.version) === String(row.version_id)) && String(row.content || '').includes(ref.content);
        return { id: ref.id, status: current ? 'current' : 'changed', message: current ? '来源仍可访问，引用文字未变化' : '来源版本或内容已变化，请重新选择依据',
            currentContent: String(row.content || '').slice(0, 10000), citationKey: String(row.citation_key || '') };
    });
}

module.exports = { checkOfficialWritingReferences, readOfficialWritingReference };
