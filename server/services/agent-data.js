const { transaction } = require('../db/client');
const { exportMemories, setLongTermMemoryEnabled } = require('./long-term-memory');
const { getAgentProfile } = require('./agent-profile');
const { listAgentFeedback } = require('./agent-feedback');
const { listEvolutionProposals } = require('./agent-evolution');
const { listAgentGoals } = require('./agent-goals');
const { listAgentChannels } = require('./agent-channels');
const { getBeijingTimestamp } = require('../time');
const { getPrimaryTenantId } = require('./enterprise-access');

async function exportAgentPersonalData(user) {
    const tenantId = user.tenant_id || await getPrimaryTenantId(user.id);
    const [profile, memories, feedback, proposals, goals, channels] = await Promise.all([
        getAgentProfile(user.id),
        exportMemories(user.id, { status: 'all', type: '', search: '' }),
        listAgentFeedback(user, { limit: 200 }),
        listEvolutionProposals(user, { limit: 200 }),
        listAgentGoals(user, { limit: 200 }),
        listAgentChannels(user)
    ]);
    return { exportedAt: getBeijingTimestamp(), userId: Number(user.id), tenantId, profile, memories, feedback, proposals, goals, channels };
}

async function deleteAgentPersonalData(user, _options = {}) {
    const now = getBeijingTimestamp();
    const result = {};
    await transaction(async trx => {
        // 修订号与停用标记必须保留，旧任务即使在重新开启后也不能写回。
        const pending = await trx.queryOne("SELECT COUNT(*) AS n FROM memory_extraction_jobs WHERE user_id = ? AND status IN ('queued','running')", [user.id]);
        await setLongTermMemoryEnabled(user.id, false, trx);
        result.memoryJobsCancelled = Number(pending.n);
        result.memorySnapshots = await trx.execute(`
            UPDATE agent_runs SET metadata = (metadata #- '{chatBridge,memoryContext}'
                #- '{chatBridge,memoryUsageReasons}') - 'memoryUsage' - 'agentProfileContext'
            WHERE user_id = ? AND (metadata->'chatBridge'->'memoryContext' IS NOT NULL
                OR metadata->'chatBridge'->'memoryUsageReasons' IS NOT NULL
                OR metadata->'memoryUsage' IS NOT NULL OR metadata->'agentProfileContext' IS NOT NULL)
        `, [user.id]);
        result.memoryPolicies = await trx.execute('DELETE FROM agent_memory_policy_versions WHERE user_id = ?', [user.id]);
        result.memoryPeriods = await trx.execute('DELETE FROM memory_quality_periods WHERE user_id = ?', [user.id]);
        // 此接口是明确的个人数据擦除请求。它不同于普通“忘记”操作，会移除
        // 私有正文、来源、抑制项、使用事件和评测数据，而不是仅保留软删除标记。
        result.memoryUsageEvents = await trx.execute('DELETE FROM memory_usage_events WHERE user_id = ?', [user.id]);
        result.memoryEvidence = await trx.execute('DELETE FROM memory_source_evidence WHERE user_id = ?', [user.id]);
        result.memorySuppressions = await trx.execute('DELETE FROM memory_suppressions WHERE user_id = ?', [user.id]);
        result.memoryEvaluationRuns = await trx.execute('DELETE FROM memory_evaluation_runs WHERE user_id = ?', [user.id]);
        result.memoryEvaluationCases = await trx.execute('DELETE FROM memory_evaluation_cases WHERE user_id = ?', [user.id]);
        result.memories = await trx.execute('DELETE FROM memories WHERE user_id = ?', [user.id]);
        result.memoryJobsDeleted = await trx.execute('DELETE FROM memory_extraction_jobs WHERE user_id = ?', [user.id]);
        for (const [name, sql] of Object.entries({
            feedback: 'DELETE FROM agent_feedback WHERE user_id = ?',
            learningJobs: 'DELETE FROM agent_learning_jobs WHERE user_id = ?',
            proposals: 'DELETE FROM agent_evolution_proposals WHERE user_id = ?',
            goals: "UPDATE agent_goals SET status = 'deleted', ended_at = ?, updated_at = ? WHERE user_id = ? AND status != 'deleted'",
            channels: "UPDATE agent_channel_bindings SET status = 'deleted', credential_ref = '', config = '{}'::jsonb, updated_at = ? WHERE user_id = ? AND status != 'deleted'",
            profileVersions: 'DELETE FROM agent_profile_versions WHERE user_id = ?',
            profile: 'DELETE FROM agent_profiles WHERE user_id = ?'
        })) {
            if (name === 'goals') result[name] = await trx.execute(sql, [now, now, user.id]);
            else if (name === 'channels') result[name] = await trx.execute(sql, [now, user.id]);
            else result[name] = await trx.execute(sql, [user.id]);
        }
        result.memorySettings = await trx.execute(`
            DELETE FROM user_settings
            WHERE user_id = ? AND key = 'agent_memory_policy'
        `, [user.id]);
    });
    require('./long-term-memory/memory-quality').invalidateMemoryQualityCache(user.id);
    return { deletedAt: now, ...result };
}

module.exports = { deleteAgentPersonalData, exportAgentPersonalData };
