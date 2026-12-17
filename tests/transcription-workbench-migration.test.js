'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const { getPgPool } = require('../server/db/pg-connection');
const { runMigrationsPg } = require('../server/db/migrate');
const { ensurePgMigrationTable, recordPgMigration } = require('../server/db/migrations/runner');
const migration = require('../server/db/migrations/transcription-workbench');
const recovery = require('../server/db/migrations/transcription-recovery');

test('升级已运行早期版本的转写库时先补去重字段，旧任务和修订原样保留', async () => {
    const client = await getPgPool().connect();
    const schema = `transcription_upgrade_${process.pid}_${Date.now().toString(36)}`;
    const originalPath = (await client.query('SHOW search_path')).rows[0].search_path;
    const legacyId = '202612090001_transcription_workbench';
    const jobId = randomUUID();
    try {
        await client.query(`CREATE SCHEMA "${schema}"; SET search_path TO "${schema}"`);
        await client.query('CREATE TABLE users (id BIGINT PRIMARY KEY); INSERT INTO users VALUES (1)');
        await migration.upPg(client);
        await client.query('ALTER TABLE transcription_jobs DROP COLUMN request_id, DROP COLUMN source_sha256');
        await client.query(`INSERT INTO transcription_jobs(id,user_id,filename,extension,bytes,language,status)
            VALUES ($1,1,'旧录音.wav','.wav',100,'zh-CN','completed')`, [jobId]);
        await client.query(`INSERT INTO transcription_segments(job_id,ordinal,start_ms,end_ms,state,original_text,text,revision)
            VALUES ($1,1,0,2000,'ready','旧原话','已修订',1)`, [jobId]);
        await client.query(`INSERT INTO transcription_revisions(job_id,ordinal,revision,text) VALUES ($1,1,1,'已修订')`, [jobId]);
        await ensurePgMigrationTable(client);
        await recordPgMigration(client, legacyId);

        const pool = { connect: async () => ({ query: (...args) => client.query(...args), release() {} }) };
        const options = { pool, migrations: [migration] };
        assert.equal(await migration.checkPg(client), false);
        assert.deepEqual(await runMigrationsPg(options), [migration.id]);
        const { rows: [existing] } = await client.query(`SELECT j.filename,j.request_id,j.source_sha256::text AS digest,s.original_text,r.text
            FROM transcription_jobs j JOIN transcription_segments s ON s.job_id=j.id
            JOIN transcription_revisions r ON r.job_id=s.job_id AND r.ordinal=s.ordinal WHERE j.id=$1`, [jobId]);
        assert.deepEqual(existing, { filename: '旧录音.wav', request_id: null, digest: '', original_text: '旧原话', text: '已修订' });
        const requestId = randomUUID();
        await client.query('UPDATE transcription_jobs SET request_id=$1 WHERE id=$2', [requestId, jobId]);
        await assert.rejects(client.query(`INSERT INTO transcription_jobs(id,user_id,filename,extension,bytes,language,request_id)
            VALUES ($1,1,'重复上传.wav','.wav',100,'zh-CN',$2)`, [randomUUID(), requestId]), { code: '23505' });
        assert.deepEqual(await runMigrationsPg(options), []);

        await client.query('DROP INDEX idx_transcription_job_request');
        assert.deepEqual(await runMigrationsPg(options), [migration.id]);
        assert.equal(await migration.checkPg(client), true);
        assert.equal((await client.query('SELECT COUNT(*) AS total FROM transcription_jobs')).rows[0].total, 1);
        const { rows } = await client.query('SELECT id FROM schema_migrations ORDER BY id');
        assert.deepEqual(rows.map(row => row.id), [legacyId, migration.id]);
        await client.query(`INSERT INTO transcription_segments(job_id,ordinal,start_ms,end_ms,state,review_needed)
            VALUES ($1,2,2000,3000,'pending',TRUE)`, [jobId]);
        const upgrade = { pool, migrations: [migration, recovery] };
        assert.deepEqual(await runMigrationsPg(upgrade), [recovery.id]);
        assert.deepEqual(await runMigrationsPg(upgrade), []);
        const check = await client.query(`SELECT j.retry_after,j.defer_count,s.review_needed FROM transcription_jobs j
            JOIN transcription_segments s ON s.job_id=j.id WHERE s.ordinal=2`);
        assert.deepEqual(check.rows, [{ retry_after: null, defer_count: 0, review_needed: false }]);
        await recovery.downPg(client);
        assert.equal((await client.query('SELECT text FROM transcription_revisions')).rows[0].text, '已修订');
    } finally {
        await client.query('ROLLBACK').catch(() => {});
        await client.query(`SET search_path TO ${originalPath}`);
        await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        client.release();
    }
});
