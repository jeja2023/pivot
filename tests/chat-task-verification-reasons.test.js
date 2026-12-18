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
