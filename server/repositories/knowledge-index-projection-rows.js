'use strict';

const { pagesForChunk } = require('../services/knowledge-page-locator');

async function insertProjectionRows(trx, { chunks, versionId, documentId, legacyDocId, title, pageSpans, timestamp }) {
    for (let startIndex = 0; startIndex < chunks.length; startIndex += 200) {
        const batch = chunks.slice(startIndex, startIndex + 200).map((chunk, index) => {
            const charStart = chunk.char_start == null ? null : Number(chunk.char_start);
            const charEnd = chunk.char_end == null ? null : Number(chunk.char_end);
            const pages = pagesForChunk(pageSpans, charStart, charEnd);
            const locator = { headingPath: chunk.heading_path || '', chunkIndex: Number(chunk.chunk_index || 0), charStart, charEnd,
                ...(pages.length ? { page: pages[0], pageEnd: pages.at(-1), pages } : {}) };
            return { chunk_id: chunk.id, ordinal: startIndex + index, heading: locator.headingPath, content: chunk.content,
                page_no: pages.length ? Number(pages[0]) : null,
                char_start: charStart, char_end: charEnd, locator: JSON.stringify(locator) };
        });
        await trx.execute(`WITH projection AS (
                SELECT ?::bigint AS version_id, ?::bigint AS document_id, ?::bigint AS legacy_id, ?::text AS title, ?::timestamptz AS published_at
            ), slices AS (
                SELECT * FROM jsonb_to_recordset(?::jsonb) AS x(chunk_id bigint, ordinal bigint, heading text, content text,
                    page_no bigint, char_start bigint, char_end bigint, locator text)
            ), blocks AS (
                INSERT INTO knowledge_blocks (version_id, block_type, block_order, heading_path, content, page_no, char_start, char_end,
                    source_locator_json, created_at, updated_at)
                SELECT p.version_id, 'chunk', s.ordinal, s.heading, s.content, s.page_no, s.char_start, s.char_end, s.locator, p.published_at, p.published_at
                FROM slices s CROSS JOIN projection p RETURNING id, block_order
            ), linked AS (
                UPDATE knowledge_chunks chunk SET block_id = block.id FROM slices s
                JOIN blocks block ON block.block_order = s.ordinal CROSS JOIN projection p
                WHERE chunk.id = s.chunk_id AND chunk.doc_id = p.legacy_id RETURNING chunk.id, chunk.block_id
            )
            INSERT INTO knowledge_citations (citation_key, document_id, version_id, block_id, legacy_chunk_id,
                title_snapshot, locator_json, quoted_text, created_at)
            SELECT 'kb:' || p.document_id || ':v' || p.version_id || ':c' || s.chunk_id, p.document_id, p.version_id,
                linked.block_id, linked.id, p.title, s.locator, LEFT(s.content, 2000), p.published_at
            FROM slices s JOIN linked ON linked.id = s.chunk_id CROSS JOIN projection p`,
        [versionId, documentId, legacyDocId, title, timestamp, JSON.stringify(batch)]);
    }
}

module.exports = { insertProjectionRows };
