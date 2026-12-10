'use strict';
/* global FormData, Blob */

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const express = require('express');
const { execute, queryOne } = require('../server/db/client');
const jobs = require('../server/repositories/transcription-jobs');
const media = require('../server/services/transcription/media');
const { speechService, validateAudio } = require('../server/services/speech-recognition');
const { createTranscriptionWorker, cleanupTranscriptions } = require('../server/services/transcription/worker');
const { createTranscriptionRouter } = require('../server/routes/apps/transcription');
const run = promisify(execFile);

test('FFmpeg 视频抽轨，先完成的片段重启后保留，修订及词条仅在授权范围生效', { timeout: 90000 }, async t => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-transcription-test-'));
    const owner = await queryOne('SELECT * FROM users WHERE role=? ORDER BY id LIMIT 1', ['admin']);
    const other = await queryOne(`INSERT INTO users(username,password_hash,role,status) VALUES (?,?,'user','active') RETURNING *`,
        [`transcription_${randomUUID()}`, 'test-password-hash']);
    const mediaIds = [];
    const app = express();
    app.use(express.json());
    app.use('/api/apps/transcription', createTranscriptionRouter({
        authMiddleware: (req, res, next) => {
            req.user = req.headers['x-test-user'] === 'other' ? other : req.headers['x-test-user'] === 'owner' ? owner : null;
            if (!req.user) return res.sendStatus(401);
            next();
        }, logAction: () => {}, uploadLimiter: (_req, _res, next) => next()
    }));
    app.use((error, _req, res, _next) => res.status(error.status || error.statusCode || 500).json({ error: error.message }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(async () => {
        t.mock.restoreAll();
        await new Promise(resolve => server.close(resolve));
        for (const id of mediaIds) {
            await execute('DELETE FROM transcription_terms WHERE source_job_id=?', [id]);
            await execute('DELETE FROM transcription_jobs WHERE id=?', [id]);
            await media.removeAssets(id, '.mp4');
        }
        await execute('DELETE FROM users WHERE id=?', [other.id]);
        await fs.rm(temp, { recursive: true, force: true });
    });
    t.mock.method(speechService, 'capabilities', async () => ({ available: true, languages: ['zh-CN', 'auto', 'yue-HK'], provider: 'gateway' }));
    let calls = 0;
    let failSecond = true;
    const observedHotwords = [];
    t.mock.method(speechService, 'transcribe', async (_user, input, options) => {
        const { audio } = validateAudio(input, { allowAuto: true });
        assert.ok(audio.length <= 640044);
        audio.fill(0);
        calls++;
        observedHotwords.push(options.fileHotwords);
        if (calls === 2 && failSecond) throw Object.assign(new Error('试验语音服务超时。'), { code: 'VOICE_TIMEOUT' });
        return { text: '在龙泉易区开会。', requiresReview: true };
    });
    const worker = createTranscriptionWorker({ available: async () => true });
    t.after(() => worker.stop());
    const principal = `http://127.0.0.1:${server.address().port}/api/apps/transcription`;
    const call = (url, { user = 'owner', body, method = 'GET', headers = {} } = {}) => fetch(principal + url,
        { method, headers: { 'x-test-user': user, ...(body instanceof FormData || !body ? {} : { 'content-type': 'application/json' }), ...headers },
            body: body instanceof FormData || !body ? body : JSON.stringify(body) });
    const source = path.join(temp, 'voice.mp4');
    const noAudio = path.join(temp, 'no-audio.mp4');
    await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=64x64:r=1:d=27',
        '-f', 'lavfi', '-i', 'sine=frequency=660:duration=27', '-c:v', 'libx264', '-c:a', 'aac', source]);
    await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=64x64:r=1:d=1', '-c:v', 'libx264', noAudio]);
    const add = async (file, project = '成都项目', user = 'owner', requestId = '') => {
        const body = new FormData();
        body.append('file', new Blob([await fs.readFile(file)], { type: 'video/mp4' }), '现场记录.mp4');
        body.append('language', 'auto');
        body.append('project', project);
        if (requestId) body.append('requestId', requestId);
        return call('/jobs', { method: 'POST', body, user });
    };
    assert.equal((await call('/jobs', { user: '' })).status, 401);
    assert.equal((await add(noAudio)).status, 422);
    const requestId = randomUUID();
    const accepted = await add(source, '成都项目', 'owner', requestId);
    assert.equal(accepted.status, 202, await accepted.clone().text());
    const { job } = await accepted.json();
    mediaIds.push(job.id);
    const replay = await add(source, '成都项目', 'owner', requestId);
    assert.equal((await replay.json()).job.id, job.id);
    assert.equal((await add(source, '其他项目', 'owner', requestId)).status, 409);
    assert.equal((await call(`/jobs/${job.id}`, { user: 'other' })).status, 404);
    assert.equal((await call(`/jobs/${job.id}/audio`, { user: 'other' })).status, 404);
    await worker.tick();
    const get = async () => (await (await call(`/jobs/${job.id}`)).json()).job;
    const segmentList = async () => (await (await call(`/jobs/${job.id}/segments`)).json()).segments;
    assert.equal((await get()).status, 'partial', JSON.stringify(await get()));
    const before = await segmentList();
    assert.equal(before[0].state, 'ready');
    assert.equal(before[0].startMs, 0);
    assert.equal(before[1].startMs, before[0].endMs);
    const range = await call(`/jobs/${job.id}/audio`, { headers: { range: 'bytes=0-255' } });
    assert.equal(range.status, 206);
    assert.equal((await range.arrayBuffer()).byteLength, 256);

    const segment = `/jobs/${job.id}/segments/1`;
    const edit = { text: '在龙泉驿区开会。', expectedRevision: 0, remember: { scope: 'project', wrong: '龙泉易区', correct: '龙泉驿区' } };
    assert.equal((await call(segment, { method: 'PATCH', body: edit, user: 'other' })).status, 404);
    assert.equal((await call(segment, { method: 'PATCH', body: edit })).status, 200);
    assert.equal((await call(segment, { method: 'PATCH', body: edit })).status, 409);
    assert.equal((await (await call(`${segment}/revisions`)).json()).revisions.length, 1);
    assert.equal((await call('/dictionary?pending=true', { user: 'other' })).status, 403);
    const sharing = { ...edit, expectedRevision: 1, remember: { ...edit.remember, scope: 'shared' } };
    assert.equal((await call(segment, { method: 'PATCH', body: sharing })).status, 200);
    const { terms } = await (await call('/dictionary?pending=true')).json();
    assert.ok(terms[0]?.id);
    const decision = { method: 'PUT', body: { decision: 'shared' } };
    assert.equal((await call('/dictionary/' + terms[0].id + '/review', { ...decision, user: 'other' })).status, 403);
    assert.equal((await call('/dictionary/' + terms[0].id + '/review', decision)).status, 200);

    failSecond = false;
    assert.equal((await call(`/jobs/${job.id}/retry`, { method: 'POST' })).status, 200);
    await worker.tick();
    assert.equal((await get()).status, 'completed', JSON.stringify(await get()));
    assert.equal(observedHotwords.at(-1)[0], '龙泉驿区');
    const after = await segmentList();
    assert.equal(after[0].text, '在龙泉驿区开会。');
    assert.equal(after[0].originalText, '在龙泉易区开会。');
    assert.equal(after[1].suggestions[0].correct, '龙泉驿区');
    const output = await call(`/jobs/${job.id}/export/srt`);
    assert.equal(output.status, 200);
    assert.match(await output.text(), /00:00:00,000 --> 00:00:12,000\n在龙泉驿区开会。/);
    const vtt = await call(`/jobs/${job.id}/export/vtt`);
    assert.match(await vtt.text(), /^WEBVTT\n\n1\n00:00:00\.000/);

    const next = await add(source, '其他项目', 'other');
    assert.equal(next.status, 202);
    const second = (await next.json()).job;
    mediaIds.push(second.id);
    await worker.tick();
    assert.deepEqual(observedHotwords.at(-1), []);
    assert.equal((await call(`/jobs/${second.id}`, { user: 'other' })).status, 200);
    assert.equal((await call(`/jobs/${job.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await call(`/jobs/${job.id}/export/txt`)).status, 404);
    await cleanupTranscriptions();
    assert.equal(await jobs.fileKnown(job.id), null);
});

test('并发领取只产生一个有效租约，过期租约和取消状态不能交付迟到结果', async () => {
    const owner = await queryOne('SELECT * FROM users ORDER BY id LIMIT 1');
    const id = randomUUID();
    try {
        assert.ok(await jobs.admit({ id, userId: owner.id, filename: '租约测试.wav', extension: '.wav', bytes: 100, language: 'zh-CN', project: '' }));
        const leases = [randomUUID(), randomUUID()];
        const claims = await Promise.all(leases.map(lease => jobs.claim(lease)));
        assert.equal(claims.filter(Boolean).length, 1);
        const first = leases[claims.findIndex(Boolean)];
        assert.ok(await jobs.setPlan(id, first, 2000, [{ ordinal: 1, start_ms: 0, end_ms: 2000 }]));
        await execute("UPDATE transcription_jobs SET lease_until=NOW()-interval '1 second' WHERE id=?", [id]);
        const next = randomUUID();
        assert.equal((await jobs.claim(next)).id, id);
        const result = { state: 'ready', text: '文字', review: false, error: '' };
        assert.equal(await jobs.saveResult(id, first, 1, result), false);
        assert.equal(await jobs.cancel(owner.id, id), 1);
        assert.equal(await jobs.saveResult(id, next, 1, result), false);
        assert.equal(await jobs.finish(id, next), 0);
        assert.equal((await jobs.get(owner.id, id)).status, 'cancelled');
    } finally { await execute('DELETE FROM transcription_jobs WHERE id=?', [id]); }
});
