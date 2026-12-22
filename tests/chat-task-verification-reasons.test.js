'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { verifyAutomaticTask } = require('../server/services/chat-task-verification');

test('语义核验区分缺失交付物、无效响应、模型不可用和调用超时', async () => {
    const input = { run: { id: 'run', model_id: 1 }, user: { id: 1 }, contract: { deliverables: ['完整报告'], acceptance: {} }, answer: '部分摘要' };
    const deps = { getModel: async () => ({ id: 1 }), resolveMemoryEvidence: async () => ({ current: true, memories: [] }) };
    const missing = await verifyAutomaticTask(input, { ...deps, callModelJson: async () => ({ passed: true, coveredDeliverables: [], missing: [] }) });
    assert.equal(missing.reason, 'deliverables_missing'); assert.deepEqual(missing.missing, ['完整报告']);
    const invalid = await verifyAutomaticTask(input, { ...deps, callModelJson: async () => ({ passed: true }) });
    assert.equal(invalid.reason, 'verifier_invalid_response');
    const timeout = await verifyAutomaticTask(input, { ...deps, callModelJson: async () => { throw Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }); } });
    assert.equal(timeout.reason, 'verifier_timeout');
    const unavailable = await verifyAutomaticTask(input, { ...deps, getModel: async () => null });
    assert.equal(unavailable.reason, 'verifier_unavailable');
});

test('文档作业按本轮持久回执核对，核验期间缺页或作业替换均不能通过', async t => {
    const run = { id: 'job-run', model_id: 1, metadata: { chatBridge: { application: 'ocr' }, verificationPolicy: { version: 1, routing: 'active' } } };
    const input = { run, user: { id: 1 }, contract: { deliverables: [], acceptance: {} }, answer: '已提交文字识别，等待处理。',
        observations: [{ sourceRunId: run.id, evidenceId: 'checkpoint:record', tool: 'chat_document.ocr', status: 'completed', output: { jobId: '7' } }] };
    const job = { id: '7', application: 'ocr', status: 'queued' };
    let jobs = [job], calls = 0;
    t.mock.method(require('../server/services/chat-document-apps'), 'listChatDocumentJobs', async () => jobs);
    const verify = after => verifyAutomaticTask(input, { getModel: async () => ({ id: 1 }),
        resolveMemoryEvidence: async () => ({ current: true, memories: [] }), callModelJson: async () => {
            calls++;
            jobs = after;
            return { passed: true, coveredDeliverables: [], missing: [] };
        } });
    assert.equal((await verify([job])).passed, true);
    for (const update of [{ failedPages: 1 }, { omittedPages: 1 }, { status: 'cancelled' }, { id: '8' }]) {
        jobs = [job];
        assert.equal((await verify([{ ...job, ...update }])).reason, 'application_job_incomplete');
        assert.equal((await verify([job])).reason, 'application_job_incomplete');
    }
    assert.equal(calls, 5);
});
