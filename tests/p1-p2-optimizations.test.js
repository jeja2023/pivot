'use strict';

require('dotenv').config();
process.env.JWT_SECRET = process.env.JWT_SECRET || 'a-secure-test-jwt-secret-with-at-least-32-chars-long-1234567890';
process.env.DATA_ENCRYPTION_KEY = process.env.DATA_ENCRYPTION_KEY || 'a-secure-test-data-encryption-key-with-at-least-32-chars-0123456789';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

test('P2: app-availability 缓存优先、personal-workbench 主键索引与排除软删成果统计', () => {
    const appAvailabilitySrc = fs.readFileSync(path.resolve(__dirname, '../server/services/app-availability.js'), 'utf8');
    assert.match(appAvailabilitySrc, /getAppSettingValue\(settingKey\(id\)\)/);

    const workbenchSrc = fs.readFileSync(path.resolve(__dirname, '../server/services/personal-workbench.js'), 'utf8');
    assert.doesNotMatch(workbenchSrc, /id::text IN/);
    assert.match(workbenchSrc, /WHERE id = ANY\(\?::bigint\[\]\) AND deleted_at IS NULL/);
    assert.match(workbenchSrc, /COALESCE\(status, 'active'\) <> 'deleted'/);
});

test('P3: dailyJobs 移除启动 immediate 并发风暴，runtime-budget 指数退避', () => {
    const maintenanceSrc = fs.readFileSync(path.resolve(__dirname, '../server/services/maintenance.js'), 'utf8');
    assert.match(maintenanceSrc, /tasks\.every\(DAY_MS,\s*runDaily\);/);
    assert.doesNotMatch(maintenanceSrc, /tasks\.every\(DAY_MS,\s*runDaily,.*immediate:\s*true/);

    const budgetSrc = fs.readFileSync(path.resolve(__dirname, '../server/services/data-analysis/runtime-budget.js'), 'utf8');
    assert.match(budgetSrc, /retryDelayMs = Math\.min\(retryDelayMs \* 2,\s*1000\)/);
});

test('P5: chat 路由在 acquireModelCapacity 前先校验并预留当日额度', () => {
    const chatSrc = fs.readFileSync(path.resolve(__dirname, '../server/routes/chat/index.js'), 'utf8');
    const quotaIdx = chatSrc.indexOf('ensureModelQuota(');
    const capacityIdx = chatSrc.indexOf('acquireModelCapacity(modelCfg');
    assert.ok(quotaIdx > 0 && capacityIdx > 0, '应同时存在 ensureModelQuota 与 acquireModelCapacity');
    assert.ok(quotaIdx < capacityIdx, 'ensureModelQuota 必须位于 acquireModelCapacity 之前');
    assert.match(chatSrc, /releaseQuota\(\);/);
});

test('P7: 带当前版本查询参数的静态资源启用 immutable 强缓存', () => {
    const appSrc = fs.readFileSync(path.resolve(__dirname, '../server/app.js'), 'utf8');
    assert.match(appSrc, /immutableStaticHeaders/);
    assert.match(appSrc, /public, max-age=31536000, immutable/);
    assert.match(appSrc, /queryVersion === String\(appVersion\)/);
});

test('F5: 法规向量恢复具备心跳超时、SKIP LOCKED 认领与超限降级 lexical_ready', () => {
    const mutationsSrc = fs.readFileSync(path.resolve(__dirname, '../server/services/regulations/mutations.js'), 'utf8');
    assert.match(mutationsSrc, /FOR UPDATE OF v SKIP LOCKED/);
    assert.match(mutationsSrc, /staleCutoff/);
    assert.match(mutationsSrc, /index_status = 'lexical_ready'/);
});

test('F6: 并行 DAG 兄弟节点在 batchController 中止时回退为 pending 而非 continued_error', () => {
    const dagSrc = fs.readFileSync(path.resolve(__dirname, '../server/services/agent-dag-runtime.js'), 'utf8');
    assert.match(dagSrc, /batchController\.signal\.aborted \|\| e\.name === 'AbortError' \|\| e\.code === 'ERR_CANCELED'/);
    assert.match(dagSrc, /states\.set\(node\.id,\s*\{\s*status:\s*'pending'/);
});

test('F7: 共享工作流脱敏保留 max_tokens 并使用中文占位符，对话审批消除最后 500ms 竞态', () => {
    const workflowsSrc = fs.readFileSync(path.resolve(__dirname, '../server/services/agent-workflows.js'), 'utf8');
    assert.match(workflowsSrc, /nonSecretTokenKey/);
    assert.match(workflowsSrc, /const placeholder = '\[需要配置受控凭据\]'/);
    assert.doesNotMatch(workflowsSrc, /\[configure controlled credential\]/);

    const approvalSrc = fs.readFileSync(path.resolve(__dirname, '../server/services/chat-tool-approval.js'), 'utf8');
    assert.match(approvalSrc, /const grantExpiresAt = new Date\(Math\.max\(Date\.parse\(expiresAt\) \|\| 0,\s*Date\.now\(\) \+ 30000\)\)\.toISOString\(\)/);
});
