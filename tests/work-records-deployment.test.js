'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { queryOne, execute } = require('../server/db/client');
const { searchWorkItems } = require('../server/services/user-work-items');

const runProcess = promisify(execFile);
const root = path.resolve(__dirname, '..');

function account() {
    return queryOne("INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','user','active') RETURNING id,role", [randomUUID()]);
}

async function anotherNode(action, user) {
    const source = `
        const { reconcileWorkItems } = require('./server/repositories/user-work-item-reconciliation');
        const { searchWorkItems } = require('./server/services/user-work-items');
        const { closePgPool } = require('./server/db/pg-connection');
        (async () => {
            const user = JSON.parse(process.argv[2]);
            if (process.argv[1] === 'backfill') {
                let changed = 0, scanned = 0;
                for (let batch = 0; batch < 20; batch++) {
                    const result = await reconcileWorkItems();
                    if (!result) { await new Promise(resolve => setTimeout(resolve, 20)); continue; }
                    changed += result.changes; scanned += result.scanned;
                    if (result.completed) break;
                }
                return { changed, scanned };
            }
            const start = performance.now();
            const page = await searchWorkItems(user, { query: '阶段二', limit: 8 });
            return { durationMs: Math.round(performance.now() - start), firstPage: page.data };
        })().then(data => console.log('PIVOT_PHASE2_RESULT ' + JSON.stringify(data)))
            .catch(err => { console.error(err); process.exitCode = 1; }).finally(async () => {
                if (typeof closePgPool === 'function') await closePgPool();
            });`;
    const { stdout } = await runProcess(process.execPath, ['-e', source, action, JSON.stringify(user)], { cwd: root, timeout: 90000, windowsHide: true });
    const line = stdout.split(/\r?\n/).find(value => value.startsWith('PIVOT_PHASE2_RESULT '));
    assert.ok(line);
    return JSON.parse(line.slice('PIVOT_PHASE2_RESULT '.length));
}

test('两个独立节点共同回填 1200 条历史作业，切换读法后首屏一致', {
    timeout: 180000, skip: process.env.PIVOT_PHASE2_REAL_ENGINES !== 'true'
}, async t => {
    const user = await account();
    t.after(async () => {
        await execute("DELETE FROM app_settings WHERE key='user_work_items.read_mode'");
        await execute('DELETE FROM document_jobs WHERE user_id=?', [user.id]);
        await execute('DELETE FROM document_files WHERE user_id=?', [user.id]);
        await execute('DELETE FROM users WHERE id=?', [user.id]);
    });
    const source = await queryOne("INSERT INTO document_files(user_id,original_name) VALUES (?,'阶段二历史作业.pdf') RETURNING id", [user.id]);
    await execute(`INSERT INTO document_jobs(user_id,file_id,job_type,source_module,status,updated_at)
        SELECT ?,?,'ocr','ocr_app','failed',NOW()-n*interval '1 second' FROM generate_series(1,1200) n`, [user.id, source.id]);
    await execute('DELETE FROM user_work_items WHERE user_id=?', [user.id]);
    await execute("UPDATE user_work_item_reconciliation SET owner_id=0,item_type='',item_id='',last_pass_at=NULL");
    const live = await anotherNode('read', user);
    assert.equal(live.firstPage.length, 8);
    const start = performance.now();
    const batches = await Promise.all([anotherNode('backfill', user), anotherNode('backfill', user)]);
    const elapsed = Math.round(performance.now() - start);
    const row = await queryOne('SELECT count(*)::int AS total FROM user_work_items WHERE user_id=? AND deleted_at IS NULL', [user.id]);
    assert.equal(row.total, 1200);
    assert.equal(batches.reduce((n, item) => n + item.changed, 0), 1200);
    const reads = await Promise.all(Array.from({ length: 4 }, () => anotherNode('read', user)));
    for (const result of reads) assert.deepEqual(result.firstPage, live.firstPage);
    await execute("INSERT INTO app_settings(key,value) VALUES ('user_work_items.read_mode','live')");
    const fallback = await anotherNode('read', user);
    assert.deepEqual(fallback.firstPage, live.firstPage);
    t.diagnostic(`本机双进程回填 1200 项 ${elapsed}ms，投影首屏 ${reads.map(result => result.durationMs).join('/')}ms，业务回退 ${fallback.durationMs}ms`);
});

test('PaddleOCR 和离线 FunASR 处理固定样本后可从另一节点续接', {
    timeout: 300000,
    skip: process.env.PIVOT_PHASE2_REAL_ENGINES !== 'true'
}, async t => {
    const user = await account();
    const document = require('../server/services/document-processing');
    const speech = require('../server/services/transcription/workbench');
    const { embeddedSpeech } = require('../server/services/speech-recognition/embedded');
    const { createTranscriptionWorker } = require('../server/services/transcription/worker');
    const worker = createTranscriptionWorker();
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-work-record-engine-'));
    t.after(async () => {
        await worker.stop();
        await embeddedSpeech.stop();
        await fs.rm(directory, { recursive: true, force: true });
    });
    const image = await require('sharp')(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="320"><rect width="800" height="320" fill="white"/><text x="70" y="160" font-family="Arial" font-size="68" fill="black">PIVOT 2026</text></svg>')).png().toBuffer();
    const imagePath = path.join(directory, 'scan.png');
    await fs.writeFile(imagePath, image);
    const ocr = await document.createJobFromUpload({ user, file: { path: imagePath, originalname: '阶段二扫描.png', mimetype: 'image/png', size: image.length },
        sourceModule: 'ocr_app', jobType: 'ocr', queueOnly: true });
    let detail;
    for (let attempt = 0; attempt < 120; attempt++) {
        detail = await document.getJobDetail({ userId: user.id, jobId: ocr.job.id, sourceModule: 'ocr_app' });
        if (!['queued', 'processing'].includes(detail.job.status)) break;
        await delay(500);
    }
    assert.ok(['succeeded', 'needs_review'].includes(detail.job.status), JSON.stringify([detail.job.status, detail.job.progress, detail.job.errorMessage]));
    assert.match(detail.pages.map(item => item.text).join(' ').replace(/\s/g, ''), /PIVOT2026/i);
    const output = detail.outputs.find(item => item.fileName.endsWith('.txt'));
    const download = await document.getOutputDownload({ userId: user.id, outputId: output.id, sourceModule: 'ocr_app' });
    assert.match((await fs.readFile(download.filePath, 'utf8')).replace(/\s/g, ''), /PIVOT2026/i);

    if (process.env.PIVOT_VOICE_PROVIDER === 'embedded') await embeddedSpeech.ensureReady();
    const voice = await speech.capabilities(user);
    assert.equal(voice.available, true, voice.reason);
    const source = path.resolve(root, 'data/speech-models/paraformer/example/asr_example.wav');
    const recording = path.join(directory, 'recording.wav');
    await fs.copyFile(source, recording);
    const submitted = await speech.submit(user, { language: 'zh-CN' }, { path: recording, originalname: '阶段二语音.wav', size: (await fs.stat(recording)).size }, new AbortController().signal);
    await worker.tick();
    const job = await require('../server/repositories/transcription-jobs').get(user.id, submitted.id);
    assert.equal(job.status, 'completed', job.error_message);
    const parts = await require('../server/repositories/transcription-jobs').segments(job.id);
    const text = parts.map(item => item.text).join('').replace(/\s/g, '');
    assert.match(text, /欢迎大家来到.*进行体验/);
    const result = await anotherNode('read', user);
    assert.deepEqual(new Set(result.firstPage.map(item => item.target.app)), new Set(['ocr', 'transcription']));
    assert.equal((await searchWorkItems({ id: user.id + 999999 }, { query: '阶段二' })).data.length, 0);
    t.diagnostic(`真实 OCR ${detail.job.status}，真实转写 ${job.status}，转写 ${text.length} 字符，另一节点查到 ${result.firstPage.length} 项`);
});
