'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const run = promisify(require('node:child_process').execFile);
const fs = require('node:fs/promises');
const { queryOne, execute } = require('../server/db/client');
const jobs = require('../server/repositories/transcription-jobs');
const terms = require('../server/repositories/transcription-terms');
const service = require('../server/services/transcription/workbench');
const media = require('../server/services/transcription/media');
const { audioQuality } = require('../server/services/speech-recognition/audio');
const { createTranscriptionWorker, cleanupTranscriptions } = require('../server/services/transcription/worker');

async function account(t) {
    const owner = await queryOne(`INSERT INTO users(username,password_hash,role,status)
        VALUES (?,?,'user','active') RETURNING *`, ['transcription_' + randomUUID(), 'test-password-hash']);
    t.after(() => execute('DELETE FROM users WHERE id=?', [owner.id]));
    return owner;
}

function recording(user) {
    return { id: randomUUID(), userId: user.id, filename: '录音.wav', extension: '.wav', bytes: 48000, language: 'zh-CN', project: '成都' };
}

async function add(user) {
    const job = recording(user);
    assert.ok(await jobs.admit(job));
    return job.id;
}

const plan = [1, 2].map(ordinal => ({ ordinal, start_ms: (ordinal - 1) * 1000, end_ms: ordinal * 1000 }));
const ready = { state: 'ready', text: '龙泉易区', review: true, error: '' };

test('预热和语音忙碌时释放租约，服务恢复后只识别剩余片段，等待中仍可取消', async t => {
    const user = await account(t);
    const id = await add(user);
    let starting = true;
    let busy = true;
    const seen = [];
    const worker = createTranscriptionWorker({
        available: async () => true,
        files: {
            prepareMedia: (_job, _signal, processAudio) => processAudio(null, 2000),
            planSegments: () => plan,
            readSegment: (_handle, segment) => Buffer.from([segment.ordinal])
        },
        speech: {
            capabilities: async () => starting ? { available: false, readiness: 'starting' } : { available: true, languages: ['zh-CN'] },
            transcribe: async (_user, input) => {
                const ordinal = Buffer.from(input.audioBase64, 'base64')[0];
                seen.push(ordinal);
                if (busy && ordinal === 2) throw Object.assign(new Error('服务忙碌'), { code: 'VOICE_BUSY' });
                return { text: '第' + ordinal + '段' };
            }
        }
    });
    t.after(() => worker.stop());
    const wake = () => execute("UPDATE transcription_jobs SET retry_after=NOW()-interval '1 second' WHERE id=?", [id]);
    await worker.tick();
    const waiting = await jobs.get(user.id, id);
    assert.equal(waiting.status, 'queued');
    assert.equal(waiting.lease, null);
    assert.ok(waiting.retry_after);
    assert.equal(await jobs.claim(randomUUID()), null);
    const other = await add(user);
    await worker.tick();
    assert.equal((await jobs.get(user.id, other)).defer_count, 1);
    await service.action(user, other, 'cancel');
    assert.equal((await jobs.get(user.id, other)).retry_after, null);
    starting = false;
    await wake();
    await worker.tick();
    const snapshot = await service.segmentPage(user, id, {});
    assert.equal(snapshot.job.status, 'queued');
    assert.equal(snapshot.job.ready, 1);
    assert.equal(snapshot.segments[1].state, 'pending');
    await service.edit(user, id, 1, { text: '第一段修订', expectedRevision: 0 });
    busy = false;
    await wake();
    await worker.tick();
    assert.deepEqual(seen, [1, 2, 2]);
    assert.equal((await jobs.get(user.id, id)).status, 'completed');
    assert.equal((await service.exported(user, id, 'txt')).body, '第一段修订\n\n第2段');
    assert.equal((await jobs.get(user.id, other)).status, 'cancelled');
    const exhausted = await add(user);
    await execute('UPDATE transcription_jobs SET defer_count=16 WHERE id=?', [exhausted]);
    starting = true;
    await worker.tick();
    assert.equal((await jobs.get(user.id, exhausted)).status, 'failed');
});

test('并发上传与重试只接纳最后一个名额，退回待处理的失败片段不再显示为待复核', async t => {
    const user = await account(t);
    const id = await add(user);
    const lease = randomUUID();
    await jobs.claim(lease);
    await jobs.setPlan(id, lease, 2000, plan);
    await jobs.saveResult(id, lease, 1, ready);
    await jobs.saveResult(id, lease, 2, { state: 'failed', text: '', review: true, error: '识别失败' });
    await jobs.finish(id, lease);
    assert.equal((await service.segmentPage(user, id, { review: 'true' })).total, 2);
    const old = await add(user);
    await jobs.cancel(user.id, old);
    const active = [];
    for (let i = 0; i < 4; i++) active.push(await add(user));
    const results = await Promise.all([jobs.retry(user.id, id), jobs.retry(user.id, old), jobs.admit(recording(user))]);
    assert.equal(results.filter(result => result && !result.full).length, 1);
    const blocked = results[0]?.full ? id : old;
    await assert.rejects(service.action(user, blocked, 'retry'), { status: 429, code: 'TRANSCRIPTION_CAPACITY' });
    await jobs.cancel(user.id, active[0]);
    if (results[0] !== true) await service.action(user, id, 'retry');
    const page = await service.segmentPage(user, id, { review: 'true' });
    assert.equal(page.job.review, 1);
    assert.deepEqual(page.segments.map(row => row.ordinal), [1]);
    const retried = (await jobs.segments(id))[1];
    assert.equal(retried.state, 'pending');
    assert.equal(retried.review_needed, false);
});

test('词条全量消歧与原话匹配独立于百词上限，满额可更新，管理员可查询第 251 条', async t => {
    const user = await account(t);
    const other = await account(t);
    const admin = await queryOne("SELECT * FROM users WHERE username='admin'");
    const id = await add(user);
    const lease = randomUUID();
    await jobs.claim(lease);
    await jobs.setPlan(id, lease, 2000, plan);
    for (const row of plan) await jobs.saveResult(id, lease, row.ordinal, ready);
    await jobs.finish(id, lease);
    const remember = { scope: 'project', wrong: '龙泉易区', correct: '龙泉驿区' };
    await service.edit(user, id, 1, { text: '龙泉驿区', expectedRevision: 0, remember });
    await execute(`INSERT INTO transcription_terms(user_id,project,language,wrong,correct,status,source_ordinal)
        SELECT ?,'成都','zh-CN','原词'||chr(30000+n),'新词'||chr(30000+n),'personal',1 FROM generate_series(1,249) n`, [user.id]);
    assert.equal((await terms.applicable(user.id, 'zh-CN', '成都')).length, 100);
    const suggestions = async () => (await service.segmentPage(user, id, {})).segments[1].suggestions;
    assert.equal((await suggestions())[0].correct, remember.correct);
    await execute(`INSERT INTO transcription_terms(user_id,project,language,wrong,correct,status,source_ordinal)
        VALUES (?,'成都','zh-CN','龙泉易区','另一写法','shared',1)`, [other.id]);
    assert.deepEqual(await suggestions(), []);
    assert.equal((await terms.applicable(user.id, 'zh-CN', '成都')).some(row => row.wrong === remember.wrong), false);
    await assert.rejects(service.edit(user, id, 1, { text: '全新写法', expectedRevision: 1,
        remember: { ...remember, correct: '全新写法' } }), { code: 'TRANSCRIPTION_TERMS_LIMIT' });
    await service.edit(user, id, 1, { text: '龙泉驿区', expectedRevision: 1, remember: { ...remember, scope: 'shared' } });
    assert.equal((await service.dictionary(user, '', { search: '龙泉' })).terms[0].status, 'pending');
    await execute("UPDATE transcription_terms SET status='shared' WHERE user_id=?", [user.id]);
    const last = await service.dictionary(admin, 'shared', { page: 6, limit: 50, search: '成都', language: 'zh-CN' });
    assert.equal(last.total, 251);
    assert.equal(last.terms.length, 1);
    await service.dictionaryAction(admin, last.terms[0].id, 'disabled');
    assert.equal((await service.dictionary(admin, 'shared', { page: 6, limit: 50, search: '成都' })).total, 250);
    await assert.rejects(service.dictionary(other, 'shared', { page: 6 }), { status: 403 });
    await assert.rejects(service.dictionary(user, '', { language: 'bad' }), { status: 400 });
    const text = '开始 <示例> A &amp; B --> 结束';
    await service.edit(user, id, 2, { text, expectedRevision: 0 });
    assert.ok((await service.exported(user, id, 'vtt')).body.includes('开始 &lt;示例&gt; A &amp;amp; B --&gt; 结束'));
    assert.ok((await service.exported(user, id, 'txt')).body.includes(text));
    assert.ok((await service.exported(user, id, 'srt')).body.includes('开始 <示例> A &amp; B → 结束'));
});

test('同相、反相、单侧、局部抵消及静音按时间窗混音，识别与回听都有有效信号', async t => {
    const user = await account(t);
    const id = await add(user);
    await fs.mkdir(media.assets, { recursive: true });
    t.after(() => media.removeAssets(id, '.wav'));
    const source = media.assetPath(id, '.wav', 'source');
    const left = '0.2*sin(2*PI*440*t)';
    const right = 'if(lt(t,1),1,if(lt(t,2),-1,0))';
    await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
        `aevalsrc='${left}*lt(t,3)|${left}*${right}':s=16000:d=4`, source], { windowsHide: true });
    const worker = createTranscriptionWorker({ available: async () => true, speech: {
        capabilities: async () => ({ available: true, languages: ['zh-CN'], supportsHotwords: false }),
        transcribe: async (_user, input) => {
            const wav = Buffer.from(input.audioBase64, 'base64');
            for (let i = 0; i < 4; i++) {
                const sample = wav.subarray(i * 32000, (i + 1) * 32000 + 44);
                assert.equal(audioQuality(sample).silent, i === 3);
            }
            return { text: '转写成功' };
        }
    } });
    t.after(() => worker.stop());
    await worker.tick();
    const page = await service.segmentPage(user, id, {});
    assert.equal(page.job.status, 'completed', JSON.stringify(page.segments));
    assert.equal(page.job.durationMs, 4000);
    assert.equal(page.job.review, 1);
    const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', await service.preview(user, id), '-ss', '1.2', '-t', '0.5',
        '-f', 's16le', 'pipe:1'], { encoding: 'buffer', windowsHide: true });
    assert.ok(audioQuality(Buffer.concat([Buffer.alloc(44), stdout])).rms > 0.05);
});

test('回收遍历多批任务，单个占用不阻塞，重跑收尾且有效租约不受影响', async t => {
    const user = await account(t);
    const id = await add(user);
    await jobs.claim(randomUUID());
    await execute("UPDATE transcription_jobs SET updated_at=NOW()-interval '31 days' WHERE id=?", [id]);
    await execute(`INSERT INTO transcription_jobs(id,user_id,filename,extension,bytes,language,status,updated_at)
        SELECT gen_random_uuid(),?,'过期.wav','.wav',1,'zh-CN','completed',NOW()-interval '31 days'
        FROM generate_series(1,105)`, [user.id]);
    const remove = media.removeAssets;
    let blocked;
    const mock = t.mock.method(media, 'removeAssets', async (jobId, ext) => {
        blocked ||= jobId;
        if (jobId === blocked) throw Object.assign(new Error('文件占用'), { code: 'EBUSY' });
        await remove(jobId, ext);
    });
    await cleanupTranscriptions();
    assert.equal(mock.mock.callCount(), 105);
    assert.ok(await jobs.fileKnown(blocked));
    assert.equal(await jobs.get(user.id, blocked), null);
    mock.mock.restore();
    await cleanupTranscriptions();
    assert.equal(await jobs.fileKnown(blocked), null);
    assert.equal((await jobs.get(user.id, id)).status, 'processing');
});
