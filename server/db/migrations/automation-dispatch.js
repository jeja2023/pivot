'use strict';

module.exports = [{
    id: '202612120003_automation_dispatch',
    description: '分离目标派发失败计数，记录来源轮询时间和目标结果保留期。',
    async upPg(client) {
        await client.query(`
            ALTER TABLE agent_goals ADD COLUMN IF NOT EXISTS dispatch_failures INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE agent_workflow_triggers ADD COLUMN IF NOT EXISTS last_polled_at TIMESTAMPTZ;
            CREATE INDEX IF NOT EXISTS idx_workflow_trigger_poll_order
                ON agent_workflow_triggers(last_polled_at NULLS FIRST, id)
                WHERE status = 'active' AND deleted_at IS NULL AND trigger_type IN ('file','database');
            ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS goal_retention_days INTEGER;
            CREATE INDEX IF NOT EXISTS idx_agent_goal_retention
                ON agent_runs(id) WHERE goal_retention_days IS NOT NULL AND deleted_at IS NULL;
        `);
        // 仅修复缺失的工作日计划，不追补历史操作，也不改变其它目标状态。
        const { computeNextGoalRun } = require('../../services/agent-goal-time');
        const { rows } = await client.query(`SELECT id, trigger_spec, authorization_spec FROM agent_goals
            WHERE status = 'active' AND next_run_at IS NULL AND trigger_spec->>'type' = 'timer'
              AND trigger_spec->>'frequency' = 'weekdays' FOR UPDATE`);
        for (const row of rows) {
            let next;
            try { next = computeNextGoalRun(row.trigger_spec, new Date(), row.authorization_spec?.timezone); }
            catch (_) {
                await client.query("UPDATE agent_goals SET status='paused',last_error='请重新确认工作日时间和时区。',paused_at=NOW() WHERE id=$1", [row.id]);
                continue;
            }
            await client.query("UPDATE agent_goals SET next_run_at=$1::timestamp AT TIME ZONE 'Asia/Shanghai' WHERE id=$2", [next, row.id]);
        }
    }
}];
