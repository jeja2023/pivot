'use strict';

module.exports = {
    id: '202612090003_presentation_task_boundaries',
    description: '隔离大纲生成任务和已确认制作稿，保护任务引用的确认稿。',
    async upPg(client) {
        await client.query(`
            UPDATE tool_tasks
            SET tool_name = CASE WHEN jsonb_typeof(result_json->'pages')='array'
                AND result_json ? 'approvedAt' THEN 'presentation.outline_plan'
                ELSE 'presentation.outline_job' END
            WHERE tool_name='presentation.outline'
              AND (jsonb_exists(input_request,'request') OR (jsonb_typeof(result_json->'pages')='array' AND jsonb_exists(result_json,'approvedAt')))
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS idx_presentation_outline_jobs_expiry
            ON tool_tasks(expires_at) WHERE tool_name='presentation.outline_job'`);
        await client.query(`
            WITH ownership AS (
                SELECT t.id,p.tenant_id FROM tool_tasks t JOIN tool_tasks p
                  ON p.id=t.input_request->'outlinePlan'->>'id' AND p.user_id=t.user_id AND p.tool_name='presentation.outline_plan'
                WHERE t.tool_name='presentation.master' AND t.tenant_id IS NULL AND p.tenant_id IS NOT NULL
                UNION ALL
                SELECT t.id,r.tenant_id FROM tool_tasks t JOIN agent_artifact_renditions r
                  ON r.tool_call_id='ppt-master:'||t.id AND r.created_by=t.user_id
                WHERE t.tool_name='presentation.master' AND t.tenant_id IS NULL
            ), verified AS (
                SELECT id,min(tenant_id) AS tenant_id FROM ownership GROUP BY id HAVING count(DISTINCT tenant_id)=1
            )
            UPDATE tool_tasks t SET tenant_id=verified.tenant_id FROM verified WHERE t.id=verified.id AND t.tenant_id IS NULL
        `);
    },
    async downPg(client) {
        await client.query('DROP INDEX IF EXISTS idx_presentation_outline_jobs_expiry');
        // 确认稿身份保留，避免回退时被旧清理程序当作临时任务删除。
    }
};
