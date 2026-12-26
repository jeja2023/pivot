'use strict';

module.exports = [{
    id: '202612260002_knowledge_eval_results_unique',
    description: '为知识库评测结果表的 (run_id, case_id) 清理重复记录并建立唯一索引，确保租约重试幂等去重生效。',
    async upPg(client) {
        await client.query(`
            DELETE FROM knowledge_eval_results duplicate
            USING (
                SELECT id, ROW_NUMBER() OVER (PARTITION BY run_id, case_id ORDER BY id ASC) AS rn
                FROM knowledge_eval_results
            ) ranked
            WHERE duplicate.id = ranked.id AND ranked.rn > 1
        `);
        await client.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_eval_results_run_case_unique
            ON knowledge_eval_results(run_id, case_id)
        `);
    }
}];
