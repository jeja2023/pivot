'use strict';

module.exports = {
    id: '202612070003_agent_project_space_retirement',
    description: '删除已停用的独立项目空间表及专用运行索引。',
    async upPg(client) {
        // 兼容不同版本写入的字段名与存量库 TEXT/JSONB 列类型；发现绑定时保持原资料范围和数据库结构。
        const { rows } = await client.query(`
            SELECT CASE
                WHEN EXISTS (
                    SELECT 1 FROM agent_runs
                    WHERE deleted_at IS NULL AND (
                        LEFT(LTRIM(COALESCE(
                            pivot_json_extract(context_config::text, '{projectId}'),
                            pivot_json_extract(context_config::text, '{project_id}')
                        )), 8) = 'project_'
                        OR LEFT(LTRIM(COALESCE(
                            pivot_json_extract(metadata::text, '{projectId}'),
                            pivot_json_extract(metadata::text, '{project_id}')
                        )), 8) = 'project_'
                        OR LEFT(LTRIM(COALESCE(
                            pivot_json_extract(metadata::text, '{projectContextPack,project}'),
                            ''
                        )), 1) = '{'
                    )
                ) THEN '任务'
                WHEN EXISTS (
                    SELECT 1 FROM agent_goals
                    WHERE status <> 'deleted'
                      AND COALESCE(
                          pivot_json_extract(authorization_spec::text, '{projectId}'),
                          pivot_json_extract(authorization_spec::text, '{project_id}'),
                          ''
                      ) <> ''
                ) THEN '持续目标'
                WHEN EXISTS (
                    SELECT 1 FROM agent_schedules
                    WHERE deleted_at IS NULL AND LEFT(LTRIM(COALESCE(
                        pivot_json_extract(run_config::text, '{contextConfig,projectId}'),
                        pivot_json_extract(run_config::text, '{contextConfig,project_id}'),
                        pivot_json_extract(run_config::text, '{context_config,projectId}'),
                        pivot_json_extract(run_config::text, '{context_config,project_id}')
                    )), 8) = 'project_'
                ) THEN '计划任务'
                WHEN EXISTS (
                    SELECT 1 FROM agent_templates
                    WHERE deleted_at IS NULL AND LEFT(LTRIM(COALESCE(
                        pivot_json_extract(context_config::text, '{projectId}'),
                        pivot_json_extract(context_config::text, '{project_id}')
                    )), 8) = 'project_'
                ) THEN '任务模板'
            END AS binding
        `);
        if (rows[0]?.binding) {
            throw new Error(`仍有${rows[0].binding}绑定独立项目空间，请先确认并处理绑定，再执行迁移。`);
        }
        // 只删除当前 schema 的对象，避免迁移复跑时命中搜索路径中的同名对象。
        await client.query(`
            DO $$
            BEGIN
                EXECUTE format('DROP INDEX IF EXISTS %I.idx_agent_runs_project', current_schema());
                EXECUTE format('DROP TABLE IF EXISTS %I.agent_projects', current_schema());
            END
            $$;
        `);
    }
};
