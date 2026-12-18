const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { transaction } = require('../server/db/client');
const { overviewPeriod, loadOverview } = require('../server/services/usage-overview');

test('概览按北京时间跨年，限制自定义日期并拒绝非法输入', () => {
    const now = new Date('2025-12-31T16:01:00Z');
    assert.deepEqual(overviewPeriod({ days: '1' }, now), {
        start: '2026-01-01', end: '2026-01-01', previous: '2025-12-31', length: 1
    });
    assert.deepEqual(overviewPeriod({ days: '7' }, now), {
        start: '2025-12-26', end: '2026-01-01', previous: '2025-12-19', length: 7
    });
    assert.equal(overviewPeriod({ start: '2025-01-01', end: '2025-03-31' }, now).length, 90);
    for (const params of [
        { days: ['7'] }, { days: '8' }, { days: '7', start: '' },
        { start: '2025-01-01', end: '2025-04-01' },
        { start: '2025-02-29', end: '2025-03-01' },
        { start: '2026-01-01', end: '2026-01-02' },
        { start: '2025-12-31', end: '2025-12-30' }
    ]) assert.equal(overviewPeriod(params, now), null);
});

test('数据概览隔离个人数据，活跃用户跨日去重，空日期补零，用量不重复计入', async () => {
    assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
    const rollback = new Error('回滚概览测试数据');
    await assert.rejects(transaction(async trx => {
        const period = overviewPeriod({ start: '2004-02-28', end: '2004-03-01' });
        const users = [];
        for (let i = 0; i < 2; i++) {
            const session = randomUUID();
            const user = await trx.queryOne("INSERT INTO users(username,password_hash,role) VALUES (?,'fixture','user') RETURNING id", [session]);
            users.push(user.id);
            const model = await trx.queryOne("INSERT INTO models(user_id,name,model_name,url) VALUES (?,?,'fixture','http://localhost') RETURNING id", [user.id, '模型' + i]);
            await trx.execute("INSERT INTO sessions(id,user_id,created_at) VALUES (?,?,'2004-02-28 00:00:00+08')", [session, user.id]);
            await trx.execute(`INSERT INTO messages(session_id,user_id,model_id,role,content,token_count,created_at,usage_recorded_separately)
                VALUES (?,?,?,'user','提问',10,'2004-02-27 16:00:00+00',false),
                       (?,?,?,'user','提问',30,'2004-02-29 23:00:00+08',true)`,
            [session, user.id, model.id, session, user.id, model.id]);
            await trx.execute(`INSERT INTO model_usage_events(user_id,model_id,token_count,created_at)
                VALUES (?,?,30,'2004-02-29 23:00:00+08'),(?,?,5,'2004-02-27 15:59:59+00')`,
            [user.id, model.id, user.id, model.id]);
        }
        const mine = await loadOverview(period, users[0], trx);
        assert.deepEqual(mine.current, { sessions: 1, messages: 2, active: 2, tokens: 40 });
        assert.equal(mine.prior.tokens, 5);
        assert.deepEqual(mine.models, [{ name: '模型0', tokens: 40 }]);
        assert.deepEqual(mine.daily.map(item => item.tokens), [10, 30, 0]);
        const all = await loadOverview(period, null, trx);
        assert.deepEqual(all.current, { sessions: 2, messages: 4, active: 2, tokens: 80 });
        assert.equal(all.models.length, 2);
        throw rollback;
    }), error => error === rollback);
});
