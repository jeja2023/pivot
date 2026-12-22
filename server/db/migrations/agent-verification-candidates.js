'use strict';

module.exports = {
    id: '202612210001_agent_verification_candidates',
    description: '隔离保存尚未完成核验的候选答复，不进入运行列表、事件和导出。',
    async upPg(client) {
        await client.query(`CREATE TABLE IF NOT EXISTS agent_verification_candidates (
            run_id VARCHAR(128) PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE,
            user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            candidate_id UUID NOT NULL,
            revision INTEGER NOT NULL,
            payload TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
        await client.query(`DROP TRIGGER IF EXISTS pivot_common_recovery_write ON agent_verification_candidates;
            CREATE TRIGGER pivot_common_recovery_write BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON agent_verification_candidates
            FOR EACH STATEMENT EXECUTE FUNCTION pivot_common_recovery_write_barrier()`);
    },
    async downPg(client) {
        const { rows } = await client.query("SELECT 1 FROM agent_runs WHERE metadata->'verificationPolicy' IS NOT NULL AND deleted_at IS NULL AND status NOT IN ('completed','cancelled','error','failed','partial','completed_with_errors','deleted') LIMIT 1");
        if (rows.length) throw new Error('仍有采用新版核验策略的活动任务，请先使用兼容工作线程完成处理。');
        await client.query('DROP TABLE IF EXISTS agent_verification_candidates');
    }
};
