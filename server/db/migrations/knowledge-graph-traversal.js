'use strict';

module.exports = [{
    id: '202612160001_knowledge_graph_traversal',
    description: '为知识图谱按事实两端和排名选择来源提供有序索引。',
    async upPg(client) {
        await client.query("SET LOCAL lock_timeout = '5s'");
        for (const endpoint of ['source', 'target']) {
            await client.query(`CREATE INDEX IF NOT EXISTS idx_kg_claims_${endpoint}_rank
                ON knowledge_graph_claims(${endpoint}_entity_id, confidence DESC, evidence_count DESC, last_evidence_at DESC NULLS LAST, id DESC)
                WHERE status = 'active'`);
        }
    }
}];
