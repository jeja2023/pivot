'use strict';
/* global window, document, performance, requestAnimationFrame, PointerEvent, WheelEvent, navigator */
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { cpus, totalmem } = require('node:os');
const scenes = require('./modeling-scenes');

function startMeasurement(canvas) {
    const gl = canvas.getContext('webgl2');
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const result = window.measurement = { frames: [], stats: [], samples: [], start: performance.now(), peak: 0,
        browser: navigator.userAgent, gpu: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null };
    const used = () => { result.peak = Math.max(result.peak, performance.memory?.usedJSHeapSize || 0); };
    document.addEventListener('pivot:model-frame', event => {
        used();
        if (event.detail.triangles && !result.first) result.first = performance.now() - result.start;
        result.frames.push({ time: performance.now(), ...event.detail });
    });
    document.addEventListener('pivot:model-metrics', event => { used(); result.stats.push(event.detail); });
    document.addEventListener('pivot:model-quality', event => result.samples.push(event.detail));
    document.querySelector('#file').addEventListener('change', () => { result.start = performance.now(); }, true);
}

async function interact(canvas) {
    const result = window.measurement;
    const next = () => new Promise(resolve => requestAnimationFrame(resolve));
    await next();
    const rect = canvas.getBoundingClientRect();
    const pointer = (type, dx = 0) => canvas.dispatchEvent(new PointerEvent(type, {
        clientX: rect.x + rect.width / 2 + dx, clientY: rect.y + rect.height / 2, pointerId: 1,
        button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerType: 'mouse', bubbles: true
    }));
    const click = () => { pointer('pointerdown'); pointer('pointerup'); };
    const start = performance.now();
    click();
    result.firstPick = performance.now() - start;
    const warm = performance.now();
    click();
    result.pick = performance.now() - warm;
    const begin = result.frames.length;
    const end = performance.now() + 1200;
    let minDpr = Infinity;
    pointer('pointerdown');
    for (let i = 0; i < 90 && (i < 4 || performance.now() < end); i++) {
        pointer('pointermove', i % 26 * 4 + 6);
        minDpr = Math.min(minDpr, canvas.width / rect.width);
        await next();
    }
    pointer('pointerup', 10);
    const frames = result.frames.slice(begin);
    result.dragTriangles = Math.min(...frames.map(frame => frame.triangles));
    const elapsed = frames[frames.length - 1].time - frames[0].time;
    result.fps = elapsed > 0 ? (frames.length - 1) * 1000 / elapsed : 0;
    result.render = frames.reduce((sum, frame) => sum + frame.renderMs, 0) / frames.length;
    result.minDpr = Math.min(minDpr, ...frames.map(frame => frame.dpr));
    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 10, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 360));
    await next();
    await next();
    const { frames: all, ...summary } = result;
    return { ...summary, last: all[all.length - 1] };
}

async function runBenchmark({ page, t, createModelProject }) {
    const errors = [];
    const quality = process.env.PIVOT_TEST_MODEL_QUALITY || 'standard';
    assert.ok(['light', 'standard', 'professional'].includes(quality));
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
        if (message.type() === 'error' && /Content Security Policy|Uncaught|TypeError/.test(message.text())) errors.push(message.text().slice(0, 240));
    });
    await page.getByRole('button', { name: '打开三维建模', exact: true }).click();
    let resume;
    const ready = new Promise(resolve => { resume = resolve; });
    const { parts, ...base } = scenes.building;
    const parameters = require('../../client/common/sandbox-model-scene').create([base, ...parts]);
    await page.route('**/api/apps/modeling-3d/projects/proj-1', async route => {
        await ready;
        await route.fulfill({ json: { id: 'proj-1', name: '基准', revision: 1,
            versions: [{ revision: 1, parameters }] } });
    });
    const frame = await createModelProject(page, '基准', 'empty');
    const canvas = frame.locator('canvas');
    const load = input => frame.locator('#file').setInputFiles([input]);
    const file = (name, buffer) => ({ name: name + '.glb', buffer, mimeType: 'model/gltf-binary' });
    const wait = async text => {
        try { await frame.locator('#status').filter({ hasText: text }).waitFor({ timeout: 18000 }); }
        catch { throw new Error([await frame.locator('#status').textContent(), ...errors].join('，')); }
    };
    await frame.locator('#quality').waitFor({ timeout: 12000 });
    await canvas.evaluate(() => {
        // 在隔离页内模拟缺少新 API 的旧内核，不修改宿主的测试运行环境。
        Object.hasOwn = undefined;
        Array.prototype.at = undefined;
    });
    await canvas.evaluate(startMeasurement);
    const report = (name, buffer, result) => t.diagnostic(JSON.stringify({ name, quality, cpu: cpus()[0].model, ram: totalmem(),
        digest: createHash('sha256').update(buffer).digest('hex'), encoded: buffer.length, ...result }));
    const building = Buffer.from(JSON.stringify(parameters));
    await canvas.evaluate(() => { window.measurement.start = performance.now(); });
    resume();
    await wait('已打开项目');
    await canvas.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    await frame.locator('#quality').selectOption(quality);
    report('建筑', building, await canvas.evaluate(interact));
    const textured = scenes.textured();
    for (let i = 0; i < 3; i++) {
        await load(file('取消', textured));
        await frame.locator('#cancel-import').evaluate(button => button.click());
        await wait('已取消导入');
        assert.equal(await frame.locator('#import-select option').count(), 0);
    }
    t.diagnostic('连续三次取消后，原场景保留，未挂载任何导入文件。');
    assert.match(await frame.locator('#stats').textContent(), /156/);
    await load(file('损坏', Buffer.from('glTF')));
    await frame.locator('#status[data-error]').filter({ hasText: '损坏.glb' }).waitFor();
    assert.match(await frame.locator('#status').textContent(), /预检/);
    const workloads = [['Draco', scenes.draco()], ['园区', scenes.campus()], ['贴图', textured]];
    for (const [name, buffer] of workloads) {
        await canvas.evaluate(() => {
            const result = window.measurement;
            result.first = result.peak = 0;
            result.frames = [];
            result.stats = [];
        });
        await load(file(name, buffer));
        await wait('已导入 1 个');
        assert.doesNotMatch(await frame.locator('#status').textContent(), /工作线程不可用/);
        assert.equal(await frame.locator('#import-select option').count(), 1);
        if (name === 'Draco') {
            await canvas.evaluate((_, bytes) => window.PivotExport.save(new Uint8Array(bytes), '压缩.glb'), [...buffer]);
            await page.locator('#confirm-ok-btn').waitFor({ timeout: 15000 }).catch(async () => {
                throw new Error('压缩下载复核失败，' + await page.locator('#notice').textContent() + errors.join('，'));
            });
            await page.locator('#modal-confirm-cancel').evaluate(button => button.click());
        }
        if (name === '园区') {
            await frame.locator('#proxy').evaluate(button => button.click());
            assert.equal(await frame.locator('#proxy').getAttribute('aria-pressed'), 'true');
            await frame.locator('#proxy').evaluate(button => button.click());
        }
        const result = await canvas.evaluate(interact);
        assert.ok(result.first > 0, name + '未呈现首帧');
        assert.ok(result.last.dpr - result.minDpr > 0.1, name + '未恢复清晰度 ' + [result.minDpr, result.last.dpr]);
        assert.equal(result.stats.find(stat => stat.result === '导入成功').triangles, name === '贴图' ? 1000000 : name === '园区' ? 12300 : 1);
        if (name === '贴图') {
            assert.ok(result.last.textures > 0);
            assert.ok(result.dragTriangles < result.last.triangles, '代理未生效 ' + [result.dragTriangles, result.last.triangles]);
        }
        report(name, buffer, result);
        await frame.locator('#remove-import').evaluate(button => button.click());
        await wait('空白画布');
        await canvas.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const after = await canvas.evaluate(() => window.measurement.frames.slice(-1)[0]);
        assert.equal(after.triangles, 0);
        assert.ok(after.geometries <= 1);
    }
    await frame.locator('#quality').selectOption('professional');
    await frame.locator('#quality').selectOption('light');
    await canvas.evaluate(() => { window.Worker = undefined; });
    await load(file('回退', scenes.draco()));
    await wait('工作线程不可用');
    assert.deepEqual(errors, []);
}
module.exports = { runBenchmark, startMeasurement, interact };
