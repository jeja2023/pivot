'use strict';

const { chunkDocument } = require('./rag-chunker');
const { buildRagSearchContent } = require('./rag-tokenizer');
const { query, transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { enqueueKnowledgeSourceLifecycleEvent } = require('./knowledge-source-lifecycle');
const { logger } = require('../logger');

async function insertArticleIndex(trx, { document, version, title, content, timestamp }) {
    const pieces = chunkDocument(content, { docName: title, docType: 'markdown', chunkSize: 800, overlap: 0 });
    const legacy = await trx.queryOne(`INSERT INTO knowledge_docs (
        user_id, collection_id, name, status, is_enabled, chunk_count, indexed_chunks, progress, error_message,
        source_path, source_size, source_hash, product_document_id, lifecycle_status, created_at, updated_at, processed_at
    ) VALUES (?, ?, ?, 'draft', 0, ?, ?, 100, '', '', ?, ?, ?, 'draft', ?, ?, ?) RETURNING id`,
    [document.owner_user_id, document.collection_id, title, pieces.length, pieces.length,
        version.source_size, version.source_hash, document.id, timestamp, timestamp, timestamp]);
    let first;
    for (const [order, piece] of pieces.entries()) {
        const heading = piece.headingPath || title;
        const locator = { headingPath: heading, charStart: piece.charStart, charEnd: piece.charEnd, chunkIndex: order };
        const block = await trx.queryOne(`INSERT INTO knowledge_blocks (version_id, block_type, block_order, heading_path,
            content, char_start, char_end, source_locator_json, created_at, updated_at)
            VALUES (?, 'article', ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        [version.id, order, heading, piece.content, piece.charStart, piece.charEnd, JSON.stringify(locator), timestamp, timestamp]);
        const chunk = await trx.queryOne(`INSERT INTO knowledge_chunks (doc_id, content, search_content, heading_path, chunk_index,
            char_start, char_end, embedding, embedding_profile, embedding_dimensions, block_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, NULL, '', 0, ?) RETURNING *`,
        [legacy.id, piece.content, buildRagSearchContent(`${heading}\n${piece.content}`), heading, order, piece.charStart, piece.charEnd, block.id]);
        const citationKey = `kb:${document.id}:v${version.id}:b${block.id}`;
        await trx.execute(`INSERT INTO knowledge_citations (citation_key, document_id, version_id, block_id, legacy_chunk_id,
            title_snapshot, locator_json, quoted_text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [citationKey, document.id, version.id, block.id, chunk.id, title, JSON.stringify(locator), piece.content.slice(0, 2000), timestamp]);
        first ||= { block, chunk, citationKey };
    }
    await trx.execute('UPDATE knowledge_document_versions SET legacy_doc_id = ? WHERE id = ?', [legacy.id, version.id]);
    return { ...first, legacyId: legacy.id };
}

async function upgradePublishedArticleIndexes(limit = 4) {
    const candidates = await query(`SELECT d.id FROM knowledge_documents d
        JOIN knowledge_document_versions v ON v.id = d.current_version_id
        JOIN knowledge_docs current_doc ON current_doc.id = d.legacy_doc_id
        WHERE d.deleted_at IS NULL AND d.lifecycle_status = 'published' AND d.verified_status <> 'expired'
          AND current_doc.deleted_at IS NULL AND COALESCE(current_doc.is_enabled, 1) = 1
          AND v.status = 'published' AND v.chunker_version = 'manual-block-v1' AND v.source_size > 1200
          AND NOT EXISTS (SELECT 1 FROM knowledge_document_versions newer WHERE newer.document_id = d.id AND newer.version_no > v.version_no)
        ORDER BY d.id LIMIT ?`, [limit]);
    for (const candidate of candidates) {
        try {
            await transaction(async trx => {
                const document = await trx.queryOne('SELECT * FROM knowledge_documents WHERE id = ? AND deleted_at IS NULL AND lifecycle_status = ? FOR UPDATE', [candidate.id, 'published']);
                if (!document) return;
                const previous = await trx.queryOne(`SELECT v.*, current_doc.is_enabled, block.content
                    FROM knowledge_document_versions v JOIN knowledge_docs current_doc ON current_doc.id = v.legacy_doc_id
                    JOIN knowledge_blocks block ON block.version_id = v.id AND block.block_order = 0
                    WHERE v.id = ? AND v.status = 'published' AND v.chunker_version = 'manual-block-v1' AND current_doc.deleted_at IS NULL
                      AND NOT EXISTS (SELECT 1 FROM knowledge_document_versions newer WHERE newer.document_id = v.document_id AND newer.version_no > v.version_no)
                    FOR UPDATE OF v, current_doc`, [document.current_version_id]);
                if (!previous?.content || Number(previous.is_enabled ?? 1) !== 1) return;
                const timestamp = getBeijingTimestamp();
                const version = await trx.queryOne(`INSERT INTO knowledge_document_versions
                    (document_id,version_no,source_hash,source_size,parser_version,chunker_version,status,title_snapshot,article_markdown,
                    change_summary,published_at,published_by,created_at,updated_at)
                    VALUES (?, ?, ?, ?, 'manual-v1', 'manual-block-v2', 'published', ?, ?, '文章分块索引升级', ?, ?, ?, ?) RETURNING id,source_size,source_hash`,
                [document.id, Number(previous.version_no) + 1, previous.source_hash, previous.source_size, document.title,
                    previous.content, timestamp, previous.published_by, timestamp, timestamp]);
                const index = await insertArticleIndex(trx, { document, version, title: document.title, content: previous.content, timestamp });
                await trx.execute("UPDATE knowledge_docs SET status = 'lexical_ready', lifecycle_status = 'published', is_enabled = 1 WHERE id = ?", [index.legacyId]);
                await trx.execute("UPDATE knowledge_docs SET is_enabled = 0, lifecycle_status = 'archived', updated_at = ? WHERE id = ?", [timestamp, previous.legacy_doc_id]);
                await trx.execute(`UPDATE knowledge_documents SET current_version_id = ?, legacy_doc_id = ?, updated_at = ? WHERE id = ?`,
                    [version.id, index.legacyId, timestamp, document.id]);
                await enqueueKnowledgeSourceLifecycleEvent({ userId: document.owner_user_id, documentId: null, legacyDocId: previous.legacy_doc_id,
                    eventType: 'source_archived', payload: { supersededByLegacyDocId: index.legacyId, reason: 'article_index_upgraded' } }, { trx });
                await enqueueKnowledgeSourceLifecycleEvent({ userId: document.owner_user_id, documentId: document.id, legacyDocId: index.legacyId,
                    eventType: 'manual_version_published', payload: { versionId: version.id, sourceHash: previous.source_hash } }, { trx });
            }, { statementTimeoutMs: 120_000 });
        } catch (error) {
            logger.warn({ code: error.code, documentId: candidate.id }, '历史知识文章分块升级失败，等待重试');
        }
    }
}

module.exports = { insertArticleIndex, upgradePublishedArticleIndexes };
