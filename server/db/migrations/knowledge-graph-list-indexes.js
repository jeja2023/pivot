'use strict';

// 系统管理员打开全局知识图谱时，实体候选与关系概览按排序键直接走索引并在
// LIMIT 后停止，避免三十万实体、百万关系全表排序触发 20 秒请求看门狗。
module.exports = [{
    id: '202612150002_knowledge_graph_list_indexes',
    description: '为知识图谱实体候选与关系概览补充排序索引，消除全局图谱列表的全表排序超时。',
    async upPg(client) {
        await client.query(`CREATE INDEX IF NOT EXISTS idx_knowledge_entities_evidence_rank
            ON knowledge_entities(evidence_count DESC, updated_at DESC, id DESC) WHERE deleted_at IS NULL`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_knowledge_entities_user_evidence_rank
            ON knowledge_entities(user_id, evidence_count DESC, updated_at DESC, id DESC) WHERE deleted_at IS NULL`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_kg_relations_status_rank
            ON knowledge_relations(status, confidence DESC, updated_at DESC, id DESC)`);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_kg_relations_user_status_rank
            ON knowledge_relations(user_id, status, confidence DESC, updated_at DESC, id DESC)`);
    }
}];
