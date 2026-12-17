'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { queryOne, execute } = require('../server/db/client');

test('逐行任务缺项失败后只重跑未完成批次，按当前执行代次提交一次报告', { timeout: 90000 }, async t => {
    assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
    const calls = [];
    let incomplete = true;
    t.mock.method(require('../server/services/models'), 'getAccessibleModelAsync', async () => ({
        id: null, name: '本地测试模型', max_context_tokens: 65536, max_concurrent: 1
    }));
    t.mock.method(require('../server/services/model-text-call'), 'callModelTextWithBudget', async ({ messages, source }) => {
        if (source === 'data_analysis_semantic_summary') return { content: '两行全部完成' };
        const text = messages[1].content;
        const entries = JSON.parse(text.slice(text.indexOf('[')));
        calls.push(entries[0].row_no);
        return { content: JSON.stringify({ items: entries.map(item => ({
            row_id: item.row_id, row_no: item.row_no, chunk: item.chunk, result: incomplete && item.row_no === 2 ? '' : '完成'
        })) }) };
    });
    const semantic = require('../server/services/data-analysis/semantic-analysis');
    const user = await queryOne("INSERT INTO users(username,password_hash,role,status,unit) VALUES (?,'hash','user','active','QA') RETURNING id,username,status,role,unit", ['sem_' + randomUUID()]);
    try {
        const dataset = await require('../server/services/data-analysis/datasets').createDatasetFromRows({
            user, name: '语义闭环', rows: [{ 文本: '甲' }, { 文本: '乙' }]
        });
        const job = await semantic.createSemanticAnalysisJob({ user, datasetId: dataset.id, textField: 'c_1', instruction: '逐行分类', maxOutputTokens: 256 });
        const read = () => semantic.getSemanticJobDetail(user.id, job.id, { includeBatches: true });
        async function waitFor(statuses) {
            for (let i = 0; i < 200; i++) {
                const current = await read();
                if (statuses.includes(current.status) && current.attempts > 0) return current;
                await delay(50);
            }
            const current = await read();
            assert.fail(`任务未到达期望状态，当前为${current.status}，${current.lastError}`);
        }
        await semantic.processSemanticAnalysisJobs();
        let first = await waitFor(['queued', 'failed']);
        for (let i = 0; i < 3 && first.status === 'queued'; i++) {
            await execute('UPDATE analysis_semantic_jobs SET next_run_at=NOW() WHERE id=?', [job.id]);
            await semantic.processSemanticAnalysisJobs();
            first = await read();
        }
        assert.equal(first.status, 'failed');
        assert.equal(first.analyzedRows, 1);
        assert.equal(first.batches[0].status, 'succeeded');
        incomplete = false;
        await semantic.retrySemanticAnalysisJob(user.id, job.id);
        await semantic.processSemanticAnalysisJobs();
        const done = await waitFor(['succeeded', 'failed']);
        assert.equal(done.status, 'succeeded', done.lastError);
        assert.equal(done.result.coverage.analyzedRows, 2);
        assert.deepEqual(done.batches[0].completedAt, first.batches[0].completedAt);
        assert.equal(calls.filter(row => row === 1).length, 1);
        const count = await queryOne("SELECT COUNT(*) AS n FROM analysis_artifacts WHERE user_id=? AND dataset_id=? AND type='ai_full_text_analysis'", [user.id, dataset.id]);
        assert.equal(Number(count.n), 1);
    } finally { await execute('DELETE FROM users WHERE id=?', [user.id]); }
});
