'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');

function silence() {
    const b = Buffer.alloc(16044);
    b.write('RIFF', 0);
    b.writeUInt32LE(b.length - 8, 4);
    b.write('WAVEfmt ', 8);
    b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20);
    b.writeUInt16LE(1, 22);
    b.writeUInt32LE(8000, 24);
    b.writeUInt32LE(16000, 28);
    b.writeUInt16LE(2, 32);
    b.writeUInt16LE(16, 34);
    b.write('data', 36);
    b.writeUInt32LE(16000, 40);
    return b;
}

async function setup(page, create, shape) {
    const { readPiece } = require('../../server/services/modeling-3d-film');
    page.setDefaultTimeout(14000);
    const errors = [], writes = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
        if (message.type() === 'error' && /WebGL|THREE/.test(message.text())) errors.push(message.text());
    });
    page.on('request', req => {
        if (req.method() === 'POST' && req.url().endsWith('/projects')) writes.push(req.postDataJSON());
    });
    for (const mode of ['sets', 'lighting']) {
        await page.route('**/api/apps/modeling-3d/' + mode + '/1/*', async route => {
            const data = await readPiece(route.request().url().split('/').pop(), 1, mode === 'lighting');
            return route.fulfill({ body: data, contentType: mode === 'sets' ? 'model/gltf-binary' : 'application/octet-stream',
                headers: { 'X-Content-SHA256': createHash('sha256').update(data).digest('hex') } });
        });
    }
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    const frame = await create(page, '摄影测试', shape);
    const f = id => frame.locator('#' + id);
    const click = id => f(id).click();
    const save = async revision => {
        await click('save-project');
        await f('status').filter({ hasText: '已保存第 ' + revision + ' 版' }).waitFor();
        return writes.at(-1).parameters;
    };
    await f('status').filter({ hasText: '已打开项目' }).waitFor();
    await click('toggle-inspector');
    return { frame, f, click, save, errors };
}

async function surfaces(page, create) {
    const { f, click, save, errors } = await setup(page, create, 'cube');
    await f('surface').selectOption('walnut');
    await click('stage-lighting summary');
    await f('look-environment').selectOption('studio_small_09');
    await f('look-intensity').fill('0.8');
    await f('look-exposure').fill('1.2');
    await f('look-shadows').selectOption('soft');
    const model = await save(2);
    assert.equal(model.nodes[0].surface, 'walnut');
    assert.equal(model.light.intensity, 0.8);
    assert.equal(model.light.exposure, 1.2);
    assert.equal(model.light.shadows, 'soft');
    await click('save');
    await f('export-menu').locator('[data-export-format="glb"]').click();
    await page.locator('#confirm-message').filter({ hasText: '.glb' }).waitFor();
    const [file] = await Promise.all([page.waitForEvent('download'), page.locator('#confirm-ok-btn').click()]);
    const data = await fs.readFile(await file.path());
    const json = JSON.parse(data.toString('utf8', 20, 20 + data.readUInt32LE(12)));
    const mat = json.materials[0];
    assert.ok(mat.normalTexture && mat.pbrMetallicRoughness.baseColorTexture && mat.pbrMetallicRoughness.metallicRoughnessTexture);
    assert.equal(json.images.length, 3);
    await click('tour-panel > summary');
    await click('tour-record');
    await f('viewport canvas').focus();
    await page.keyboard.press('ArrowRight');
    await click('tour-record');
    await click('shot-panel summary');
    await f('shot-index').selectOption('0');
    await f('shot-span').fill('2');
    await f('shot-transition').selectOption('ease');
    await f('shot-focus').fill('90');
    await f('tour-aperture').selectOption('4');
    await f('tour-sky').selectOption('night');
    await click('shot-down');
    await click('shot-up');
    await click('tour-keep');
    const next = await save(3);
    assert.equal(next.tour.points[0].span, 2);
    assert.equal(next.tour.points[0].transition, 'ease');
    assert.equal(next.tour.points[0].focus, 90);
    assert.equal(next.tour.aperture, 4);
    assert.equal(next.tour.sky, 'night');
    assert.equal(next.nodes[0].surface, 'walnut');
    await click('shot-delete');
    assert.equal(await f('shot-index option').count(), 1);
    await click('tour-reset');
    assert.equal(await f('shot-index option').count(), 2);
    assert.deepEqual(errors, []);
}

async function actor(page, create) {
    const { f, click, save, errors } = await setup(page, create, 'empty');
    await click('set-library summary');
    await f('set-model').selectOption('host');
    await click('set-add');
    await f('actor-motion').waitFor();
    await f('actor-motion').selectOption('wave');
    await f('actor-gaze').selectOption('right');
    await f('actor-strength').fill('0.7');
    await f('actor-speaking').check();
    await click('dialogue-panel summary');
    const input = { name: '对白.wav', mimeType: 'audio/wav', buffer: silence() };
    await f('speech-file').setInputFiles(input);
    await click('speech-analyze');
    await f('status').filter({ hasText: '未检测到有效对白' }).waitFor();
    await f('actor-cues').fill('0 0.3 A 0.8\n0.6 0.9 O 0.6');
    const saved = await save(2);
    const role = saved.nodes[0];
    assert.equal(role.model, 'host');
    assert.equal(role.gaze, 'right');
    assert.equal(role.motion, 'wave');
    assert.deepEqual(role.cues[1], [0.6, 0.9, 'O', 0.6]);
    assert.equal(saved.unit, 'm');
    assert.equal(await f('save').isDisabled(), true);
    assert.doesNotMatch(JSON.stringify(saved), /对白.wav/);
    await click('tour-panel > summary');
    await f('tour-height').selectOption('720');
    await f('tour-seconds').fill('1');
    await click('voice-panel summary');
    await f('tour-voice').setInputFiles(input);
    await click('tour-export');
    const timeout = 150000;
    await Promise.race([page.locator('#confirm-message').filter({ hasText: '含所选 WAV' }).waitFor({ timeout }),
        f('status[data-error]').waitFor({ timeout }).then(async () => assert.fail(await f('status').textContent()))]);
    const [file] = await Promise.all([page.waitForEvent('download'), page.locator('#confirm-ok-btn').click()]);
    const data = await fs.readFile(await file.path());
    assert.ok(data.indexOf('sowt') > 0);
    assert.ok(data.indexOf('soun') > 0);
    assert.deepEqual(data.subarray(-16000), input.buffer.subarray(44));
    assert.equal(data.readUInt32BE(data.indexOf('stsz') + 12), 24);
    assert.deepEqual(errors, []);
}

module.exports = { silence, surfaces, actor };
