'use strict';

module.exports = [{
    id: '202612150003_knowledge_index_write_paths',
    description: '为暂存文档清理与旧分块替换补齐外键索引，避免逐行检查扫描任务历史、图谱、Wiki 和反馈。',
    async upPg(client) {
        // 活动任务的部分唯一索引不能用于检查所有历史任务的外键。
        await client.query("SET LOCAL lock_timeout = '5s'");
        await client.query('CREATE INDEX IF NOT EXISTS idx_knowledge_ingestion_jobs_doc ON knowledge_ingestion_jobs(doc_id)');
        await client.query('CREATE INDEX IF NOT EXISTS idx_kg_claim_evidence_chunk ON knowledge_graph_claim_evidence(source_chunk_id)');
        await client.query('CREATE INDEX IF NOT EXISTS idx_knowledge_wiki_sources_chunk ON knowledge_wiki_page_sources(legacy_chunk_id)');
        await client.query('CREATE INDEX IF NOT EXISTS idx_knowledge_wiki_inputs_chunk ON knowledge_wiki_compile_inputs(legacy_chunk_id)');
        await client.query('CREATE INDEX IF NOT EXISTS idx_rag_feedback_chunk ON rag_feedback(chunk_id)');
    }
}];
