'use strict';

module.exports = [{
    id: '202612100003_knowledge_retrieval_indexes',
    description: '为 Wiki 混合查询与历史向量探测补充索引。',
    async upPg(client) {
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_knowledge_wiki_pages_published_trgm ON knowledge_wiki_pages
                USING GIN ((COALESCE(title, '') || ' ' || COALESCE(summary, '') || ' ' || COALESCE(content_markdown, '')) gin_trgm_ops)
                WHERE status = 'published' AND deleted_at IS NULL;
            CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_legacy_embeddings ON knowledge_chunks (id)
                WHERE COALESCE(embedding_dimensions, 0) = 0 AND embedding IS NOT NULL;
        `);
    }
}];
