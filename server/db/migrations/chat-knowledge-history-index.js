'use strict';

module.exports = {
    id: '202612080005_chat_knowledge_history_index',
    description: 'Index live chat messages whose persisted lineage or legacy grounding needs revalidation.',
    async upPg(client) {
        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_messages_live_knowledge_history
            ON messages (session_id, user_id, id)
            WHERE deleted_at IS NULL AND (
                agent_run_id IS NOT NULL OR route_metadata LIKE '%"knowledgeEvidence"%'
                OR (route_metadata LIKE '%"grounding"%' AND route_metadata LIKE '%"accepted"%')
            )
        `);
    },
    async downPg(client) {
        await client.query('DROP INDEX IF EXISTS idx_messages_live_knowledge_history');
    }
};
