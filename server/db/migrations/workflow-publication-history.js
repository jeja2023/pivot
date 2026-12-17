'use strict';

module.exports = [{
    id: '202612160201_workflow_publication_history',
    description: '区分工作流每次发布，保留既有版本与历史引用',
    async upPg(client) {
        // 先建立活动发布唯一约束，再解除同一版本不能再次发布的旧约束。
        await client.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_release_published_version
                ON agent_workflow_releases(workflow_id, workflow_version_id) WHERE status = 'published';
            ALTER TABLE agent_workflow_releases
                DROP CONSTRAINT IF EXISTS agent_workflow_releases_workflow_id_workflow_version_id_key;
        `);
    }
}];
