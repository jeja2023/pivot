'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture, checked } = require('../scripts/test_support/bi_modeling');
const { getPgPool } = require('../server/db/pg-connection');
const { execute } = require('../server/db/client');
const readiness = require('../server/services/data-analysis/bi/readiness');
const runtime = require('../server/services/data-analysis/bi/runtime');

test('模型草稿可在执行关闭时保存，检查区分停用与缺少执行器镜像', async () => fixture(async ({ user, model }) => {
    const keys = ['DATA_ANALYSIS_MODEL_ENABLED', 'DATA_ANALYSIS_MODEL_RUNTIME', 'DATA_ANALYSIS_MODEL_WORKER_IMAGE'];
    const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    const { createModelCheck } = require('../server/services/data-analysis/bi/jobs');
    const { saveProductionDraft } = require('../server/services/data-analysis/bi/models');
    try {
        Object.assign(process.env, { DATA_ANALYSIS_MODEL_ENABLED: 'false', DATA_ANALYSIS_MODEL_RUNTIME: 'docker', DATA_ANALYSIS_MODEL_WORKER_IMAGE: '' });
        const saved = await saveProductionDraft({ user, modelId: model.id, body: { expectedVersion: model.version, definition: model.definition } });
        const input = { user, modelId: model.id, body: { expectedVersion: saved.version, requestKey: 'readiness-disabled-before-check' } };
        await assert.rejects(createModelCheck(input), error => error.status === 503 && /尚未启用/.test(error.message));
        process.env.DATA_ANALYSIS_MODEL_ENABLED = 'true';
        await assert.rejects(createModelCheck(input), error => error.status === 503 && /带摘要的离线分析执行器镜像/.test(error.message));
    } finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}));

test('固定 Docker 镜像通过就绪检查后可完成正式草稿检查', {
    skip: !process.env.PIVOT_TEST_ANALYSIS_DOCKER_IMAGE, timeout: 120000
}, () => fixture(async ({ user, model }) => {
    const mode = process.env.DATA_ANALYSIS_MODEL_RUNTIME, image = process.env.DATA_ANALYSIS_MODEL_WORKER_IMAGE;
    try {
        process.env.DATA_ANALYSIS_MODEL_RUNTIME = 'docker';
        process.env.DATA_ANALYSIS_MODEL_WORKER_IMAGE = process.env.PIVOT_TEST_ANALYSIS_DOCKER_IMAGE;
        const current = await readiness.ensureReady({ force: true });
        assert.equal(current.ready, true);
        assert.equal(current.productionIsolation, true);
        assert.equal(current.cancellation.cancelled, true);
        assert.equal((await checked(user, model)).status, 'passed');
    } finally {
        process.env.DATA_ANALYSIS_MODEL_RUNTIME = mode;
        if (image === undefined) delete process.env.DATA_ANALYSIS_MODEL_WORKER_IMAGE;
        else process.env.DATA_ANALYSIS_MODEL_WORKER_IMAGE = image;
    }
}));

test('周期准入复核持续检查数据库保护，固定执行器免于重复主动取消试验，保护丢失后拒绝准入', async () => fixture(async () => {
    const original = await readiness.ensureReady({ force: true });
    assert.equal(original.ready, true); assert.ok(original.isolationCheckedAt);
    const now = Date.now, run = runtime.runIsolated; let probes = 0;
    Date.now = () => now() + 61000;
    runtime.runIsolated = async input => { probes++; return run(input); };
    try {
        const current = await readiness.ensureReady(); assert.equal(current.ready, true); assert.equal(probes, 0); assert.equal(current.isolationCheckedAt, original.isolationCheckedAt);
        await execute('DROP TRIGGER analysis_query_claim_contract ON analysis_query_jobs');
        await assert.rejects(readiness.ensureReady(), error => error.code === 'ANALYSIS_MODEL_SCHEMA_INCOMPATIBLE');
        assert.equal(probes, 0);
    } finally {
        Date.now = now; runtime.runIsolated = run;
        const client = await getPgPool().connect();
        try { await require('../server/db/migrations/analysis-authorization-fences')[0].upPg(client); }
        finally { client.release(); }
    }
    const repaired = await readiness.ensureReady(); assert.equal(repaired.ready, true); assert.ok(repaired.isolationCheckedAt);
}));
