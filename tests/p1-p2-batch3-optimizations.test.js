'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { queryOne, execute } = require('../server/db/client');
const { getBeijingTimestamp } = require('../server/time');

const root = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

test('P6: RAG 词法补充检索按 fallbackLimit 收敛而非 candidateLimit 全量回退', () => {
    const source = read('server/services/rag-index/index.js');
    assert.match(source, /const fallbackThreshold = Math\.min\(limit,/);
    assert.match(source, /if \(degraded \|\| !tsQuery \|\| chunks\.length < fallbackThreshold\)/);
    assert.match(source, /fallbackLimit: Math\.max\(\(config\.topK \|\| 8\) \* 4, 20\)/);
    assert.match(source, /fallbackLimit: Math\.max\(\(safeTopK \|\| 8\) \* 4, 20\)/);
});

test('P7 与 P14 前端: 隐藏页签暂停助手轮询、SSE 健康退避 15 秒且封面图覆盖前释放旧 ObjectURL', () => {
    const helper = read('client/chat/local-helper.js');
    assert.match(helper, /if \(!window\.pivotDesktop && !document\.hidden\) void touch\(\);/);

    const realtime = read('client/chat/agent-run-realtime.js');
    assert.match(realtime, /const intervalMs = agentRealtimeConnected \? 15000 : 2500;/);

    const library = read('client/chat/apps-workbench-presentations-library.js');
    assert.match(library, /const prevUrl = state\.coverUrls\.get\(doc\.id\);[\s\S]*if \(prevUrl && prevUrl !== url\) URL\.revokeObjectURL\(prevUrl\);/);
});

test('P9: PG 连接池启用 TCP keepAlive 与事务空闲超时保护', () => {
    const pgSource = read('server/db/pg-connection.js');
    assert.match(pgSource, /keepAlive:\s*true/);
    assert.match(pgSource, /keepAliveInitialDelayMillis:\s*10000/);
    assert.match(pgSource, /idle_in_transaction_session_timeout:/);
});

test('P14: API Key 鉴权对 60 秒内已更新的 last_used_at 执行写节流', async t => {
    const { resolveAuthenticatedUserAsync } = require('../server/auth');
    const { setAppSettingAsync } = require('../server/services/app-settings');
    const prefix = crypto.randomUUID();
    const user = await queryOne(
        "INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','user','active') RETURNING id",
        [prefix]
    );
    const rawKey = `sk-test-${crypto.randomBytes(16).toString('hex')}`;
    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const recentTs = getBeijingTimestamp();
    const keyRow = await queryOne(
        "INSERT INTO api_keys(user_id,name,key_hash,key_preview,key,status,last_used_at,created_at) VALUES (?,'throttle-test',?,?,NULL,'active',?,?) RETURNING id",
        [user.id, keyHash, `${rawKey.slice(0, 3)}...${rawKey.slice(-4)}`, recentTs, recentTs]
    );
    t.after(async () => {
        await execute('DELETE FROM api_keys WHERE id=?', [keyRow.id]);
        await execute('DELETE FROM users WHERE id=?', [user.id]);
    });
    await setAppSettingAsync('api_access_enabled', 'true').catch(() => {});

    const req = { headers: { authorization: `Bearer ${rawKey}` }, method: 'GET', path: '/v1/models', originalUrl: '/v1/models' };
    const authRes = await resolveAuthenticatedUserAsync(req);
    assert.equal(authRes.code, 'AUTH_OK');
    const afterRecent = await queryOne('SELECT last_used_at FROM api_keys WHERE id=?', [keyRow.id]);
    assert.equal(String(afterRecent.last_used_at), String(recentTs));

    const staleTs = getBeijingTimestamp(new Date(Date.now() - 120000));
    await execute('UPDATE api_keys SET last_used_at=? WHERE id=?', [staleTs, keyRow.id]);
    const authRes2 = await resolveAuthenticatedUserAsync(req);
    assert.equal(authRes2.code, 'AUTH_OK');
    const afterStale = await queryOne('SELECT last_used_at FROM api_keys WHERE id=?', [keyRow.id]);
    assert.ok(String(afterStale.last_used_at) > String(staleTs));
});

test('F13: 公文写作 AI 转发错误脱敏且工作流审批错误提示已中文化', () => {
    const officialWriting = read('server/routes/apps/official-writing.js');
    assert.match(officialWriting, /模型服务鉴权失败，请联系管理员检查模型配置/);
    assert.match(officialWriting, /模型服务暂时不可用，请稍后重试或联系管理员/);
    assert.doesNotMatch(officialWriting, /json\(\{\s*error:\s*\{\s*message:\s*errorMsg/);

    const approvals = read('server/services/agent-approval-requests.js');
    assert.match(approvals, /审批回调签名无效。/);
    assert.match(approvals, /审批回调凭据不可用或无法解密。/);
    assert.match(approvals, /当前用户不是本级指定的审批人。/);
    assert.doesNotMatch(approvals, /Approval callback signature is invalid/);
    assert.doesNotMatch(approvals, /Callback credential is unavailable/);
});
