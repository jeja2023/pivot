'use strict';

const { expiredResults } = require('../repositories/agent-goal-dispatch');
const { logger } = require('../logger');

// 轮换起点，防止一整批有未决检查点的旧运行长时间挡住后续记录。
let afterId = '';

// 与用户移除运行记录使用相同的事务和未决操作保护。独立保存的产物和审计沿用各自生命周期。
async function expireGoalResults(softDelete) {
    let removed = 0;
    const batch = await expiredResults(afterId);
    afterId = batch.length === 100 ? batch.at(-1).id : '';
    for (const row of batch) {
        try {
            if (await softDelete(row.id, { id: row.user_id }, '持续目标运行记录已达到保留期', { expiredGoal: true })) removed++;
        } catch (error) {
            if (error.code !== 'AGENT_RUN_UNRESOLVED_EFFECTS') logger.warn({ runId: row.id, code: error.code }, '持续目标结果清理未完成，稍后重试');
        }
    }
    return removed;
}

module.exports = { expireGoalResults };
