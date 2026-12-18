'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { getPgPool } = require('../server/db/pg-connection');
const { runMigrationsPg } = require('../server/db/migrate');
const history = require('../server/db/migrations/decision-history-retirement');
const [foundations] = require('../server/db/migrations/decision-learning-foundations');
const [governance] = require('../server/db/migrations/decision-evaluation-governance');
const [artifacts] = require('../server/db/migrations/decision-artifact-governance');
const [review] = require('../server/db/migrations/decision-evaluation-dual-human-review');
const retirement = require('../server/db/migrations/decision-learning-retirement');

test('历史学习表按当前 schema 原地归档，保留样本、审核、制品和决策历史，重启与回退可复验', async () => {
    const client = await getPgPool().connect();
    const schema = `pivot_decision_retire_${process.pid}_${Date.now().toString(36)}`;
    const originalSearchPath = (await client.query('SHOW search_path')).rows[0].search_path;
    const pool = { connect: async () => ({ query: (...args) => client.query(...args), release() {} }) };
    try {
        await client.query(`CREATE SCHEMA "${schema}"`);
        await client.query(`SET search_path TO "${schema}", ${originalSearchPath}`);
        await client.query('CREATE TABLE users (id BIGINT PRIMARY KEY)');
        const historical = [foundations, governance, artifacts, review];
        await runMigrationsPg({ pool, migrations: historical });
        await client.query(`
            INSERT INTO users VALUES (1);
            INSERT INTO decision_evaluation_sets (version, source_digest, imported_by, imported_at)
                VALUES ('frozen', 'digest', 1, NOW());
            INSERT INTO decision_evaluation_cases (set_version, case_id, case_digest, scenario, language, updated_at)
                VALUES ('frozen', 'case-1', 'content-digest', 'chat.rag', 'zh', NOW());
            INSERT INTO decision_evaluation_reviews (id, set_version, case_id, expected_action_id, reviewer_id, reviewed_at)
                VALUES ('review-1', 'frozen', 'case-1', 'retrieve', 1, NOW());
            INSERT INTO decision_model_artifacts (id, provider_id, model_version, data_version, weights_hash, created_at)
                VALUES ('policy', 'decision-policy', 'v1', 'frozen', 'retained-hash', NOW());
            INSERT INTO decision_preferences (id, scope, subject_key, user_id, scenario, action_id, created_at, updated_at)
                VALUES ('preference-1', 'user', 'user:1', 1, 'chat.rag', 'retrieve', NOW(), NOW());
            INSERT INTO decision_records (decision_id, scenario, user_id, created_at, updated_at)
                VALUES ('decision-1', 'chat.rag', 1, NOW(), NOW()),
                       ('expired-decision', 'chat.rag', 1, NOW() - INTERVAL '46 days', NOW());
            INSERT INTO decision_outcomes (id, decision_id, event_type, source, status, occurred_at, created_at)
                VALUES ('result-1', 'decision-1', 'feedback', 'user', 'success', NOW(), NOW()),
                       ('expired-result', 'expired-decision', 'feedback', 'user', 'success', NOW(), NOW());
            CREATE TABLE archived_decision_model_artifacts (id TEXT);
        `);
        const options = { pool, migrations: [...historical, retirement] };
        await assert.rejects(runMigrationsPg(options), /原表和归档表同时存在/);
        assert.equal((await client.query('SELECT version FROM decision_evaluation_sets')).rows[0].version, 'frozen');
        await client.query('DROP TABLE archived_decision_model_artifacts');
        assert.deepEqual(await runMigrationsPg(options), [retirement.id]);
        assert.deepEqual(await runMigrationsPg(options), []);
        assert.equal((await client.query('SELECT weights_hash FROM archived_decision_model_artifacts')).rows[0].weights_hash, 'retained-hash');
        assert.equal((await client.query('SELECT r.case_id FROM archived_decision_evaluation_reviews r JOIN archived_decision_evaluation_cases c USING (set_version, case_id)')).rows[0].case_id, 'case-1');
        assert.equal((await client.query('SELECT id FROM decision_preferences')).rows[0].id, 'preference-1');
        const upgrade = { pool, migrations: [...options.migrations, history] };
        await client.query('CREATE TABLE archived_decision_outcomes (id TEXT)');
        await assert.rejects(runMigrationsPg(upgrade), /原表和归档表同时存在/);
        assert.equal((await client.query('SELECT * FROM decision_records')).rowCount, 2);
        await client.query('DROP TABLE archived_decision_outcomes');
        assert.deepEqual(await runMigrationsPg(upgrade), [history.id]);
        assert.deepEqual(await runMigrationsPg(upgrade), []);
        assert.equal((await client.query("SELECT count(*) FROM pg_tables WHERE schemaname=current_schema() AND tablename IN ('decision_records','decision_outcomes')")).rows[0].count, 0);
        assert.equal((await client.query('SELECT * FROM archived_decision_records JOIN archived_decision_outcomes USING (decision_id)')).rowCount, 2);
        assert.equal((await client.query('SELECT id FROM decision_preferences')).rows[0].id, 'preference-1');
        await assert.rejects(client.query("UPDATE archived_decision_outcomes SET decision_id='missing'"), { code: '23503' });
        assert.equal((await client.query('SELECT version FROM archived_decision_evaluation_sets')).rows[0].version, 'frozen');
        await assert.rejects(client.query("UPDATE archived_decision_evaluation_reviews SET case_id = 'missing'"), { code: '23503' });
        await client.query('BEGIN');
        await retirement.upPg(client);
        await history.upPg(client);
        await history.downPg(client);
        assert.equal((await client.query('SELECT * FROM decision_records JOIN decision_outcomes USING (decision_id)')).rowCount, 2);
        await history.upPg(client);
        await retirement.downPg(client);
        assert.equal((await client.query('SELECT version FROM decision_evaluation_sets')).rows[0].version, 'frozen');
        await retirement.upPg(client);
        await client.query('COMMIT');
        const { rows: [{ active }] } = await client.query("SELECT to_regclass(format('%I.decision_evaluation_sets', current_schema())) AS active");
        assert.equal(active, null);
    } finally {
        await client.query('ROLLBACK').catch(() => {});
        await client.query(`SET search_path TO ${originalSearchPath}`);
        await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        client.release();
    }
});
