'use strict';

module.exports = [{
    id: '202612040001_knowledge_index_swap_indexes',
    description: '为知识库索引切换与投影重建补充缺失索引，消除大图谱与大文档场景下的全表扫描和 statement_timeout。',
    async upPg(client) {
        await client.query(`CREATE INDEX IF NOT EXISTS idx_kg_relations_source_doc
            ON knowledge_relations(source_doc_id)`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_knowledge_entities_source_doc
            ON knowledge_entities(source_doc_id)`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_knowledge_citations_version
            ON knowledge_citations(version_id)`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_kg_mentions_entity_state
            ON knowledge_entity_mentions(entity_id, source_state)`);
    }
}];
