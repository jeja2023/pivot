'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { setTimeout: pause } = require('node:timers/promises');
const queue = require('../server/services/modeling-3d-renders');
const assets = require('../server/services/modeling-3d-assets');
const repo = require('../server/repositories/modeling-3d-renders');
const scene = require('../client/common/sandbox-model-scene');
const { stillLimits } = require('../server/services/blender-still');
const { checkSpace, checkTemporary } = require('../desktop/blender-still');

function localPosition(camera, spec) {
    const p = camera.map((v, i) => (v - (spec.location?.[i] || 0)) / (spec.scale || 1));
    for (const axis of [2, 1, 0]) {
        const angle = -(spec.rotation?.[axis] || 0) * Math.PI / 180;
        const i = (axis + 1) % 3, j = (axis + 2) % 3;
        [p[i], p[j]] = [p[i] * Math.cos(angle) - p[j] * Math.sin(angle), p[i] * Math.sin(angle) + p[j] * Math.cos(angle)];
    }
    return p;
}

// Blender 导入时可能合并或重排顶点，用绑定姿态坐标重新匹配同一组蒙皮权重。
async function skinWeights(dir, file, data) {
    const { influences } = await import('../client/common/sandbox-model-performance.mjs');
    const end = 20 + data.readUInt32LE(12);
    const json = JSON.parse(data.toString('utf8', 20, end));
    const body = json.nodes.find(node => ['Silk', 'Tailored'].includes(node.name));
    const positions = json.accessors[json.meshes[body.mesh].primitives[0].attributes.POSITION];
    const view = json.bufferViews[positions.bufferView];
    scene.check(positions.type === 'VEC3' && positions.componentType === 5126 && positions.count <= 80000);
    const rows = Buffer.alloc(positions.count * 44);
    for (let i = 0; i < positions.count; i++) {
        const offset = end + 8 + view.byteOffset + (positions.byteOffset || 0) + i * (view.byteStride || 12);
        const x = data.readFloatLE(offset), y = data.readFloatLE(offset + 4), z = data.readFloatLE(offset + 8);
        const weights = influences(x, y, body.name === 'Silk');
        scene.check(weights.length <= 4);
        [x, -z, y, ...weights.flat()].forEach((n, j) => rows.writeFloatLE(n, i * 44 + j * 4));
    }
    await fs.writeFile(path.join(dir, file + '.skin'), rows, { flag: 'wx' });
}

async function prepare(dir, job, resources, signal) {
    const { default: generate } = await import('../client/common/vendor/sandbox/model-codecs/solids.mjs');
    const { selectTiles, terrainMesh } = await import('../client/common/sandbox-model-terrain.mjs');
    const { movie, high, frame: selectedFrame } = job.settings;
    const { shotAt, frameCamera } = await import('../client/common/sandbox-model-camera.mjs');
    const route = job.snapshot.tour;
    const still = movie ? require('../server/services/modeling-3d-movie').firstShot(job.snapshot, movie)
        : selectedFrame === undefined ? job.settings.still : { ...job.settings.still, camera: frameCamera(route, selectedFrame) };
    const items = [];
    const user = { id: job.user_id };
    const visible = scene.visible(job.snapshot);
    const lighting = job.snapshot.light;
    const { finishes, surfacePixels } = await import('../client/common/sandbox-model-surfaces.mjs');
    const prepared = new Set();
    const solids = visible.filter(n => !scene.external(n));
    const generated = new Map(generate(solids, () => signal.throwIfAborted(), true).map(row => [row.id, row]));
    const measured = new Map([...resources].map(([id, asset]) => [id, asset.stats]));
    scene.inspect(job.snapshot, new Map([...measured, ...generated]));
    for (const node of visible) {
        signal.throwIfAborted();
        const locations = [node.location || [0, 0, 0]];
        for (let i = 1; i < scene.count(node); i++) locations.push(scene.offset(node.array, i).map((v, k) => locations[0][k] + v));
        const common = { locations, scale: node.scale || 1, rotation: node.rotation || [0, 0, 0] };
        const asset = resources.get(node.id);
        async function mesh({ position, index, uv }) {
            const indices = index ? Uint32Array.from(index) : Uint32Array.from({ length: position.length / 3 }, (_, k) => k);
            const file = items.length;
            const { surface } = node;
            if (surface && !prepared.has(surface)) {
                for (const [name, pixels] of Object.entries(surfacePixels(surface))) {
                    signal.throwIfAborted();
                    const png = await require('sharp')(pixels, { raw: { width: 256, height: 256, channels: 4 } }).png().toBuffer();
                    await fs.writeFile(path.join(dir, surface + '-' + name + '.png'), png, { flag: 'wx' });
                }
                prepared.add(surface);
            }
            const [, tint, metal, rough] = finishes[surface] || [];
            await fs.writeFile(path.join(dir, file + '.mesh'), Buffer.concat([Buffer.from(position.buffer, position.byteOffset, position.byteLength),
                Buffer.from(indices.buffer), ...(surface ? [Buffer.from(uv.buffer, uv.byteOffset, uv.byteLength)] : [])]), { flag: 'wx' });
            items.push({ ...common, file, proxy: false, positions: position.length, indices: indices.length,
                smooth: node.shape === 'sphere' || !!asset, color: asset ? [0.28, 0.46, 0.25] : node.color ?? tint,
                surface, metallic: node.metallic ?? metal, roughness: asset ? 1 : node.roughness ?? rough });
        }
        if (scene.piece(node)) {
            const data = await require('../server/services/modeling-3d-film').readPiece(node.model, node.edition);
            const file = items.length;
            await fs.writeFile(path.join(dir, file + '.glb'), data, { flag: 'wx' });
            if (node.emotion) await skinWeights(dir, file, data);
            items.push({ ...common, file, proxy: true, high: false, model: node.model, emotion: node.emotion, speaking: node.speaking });
        } else if (asset?.terrain) {
            const tiles = selectTiles(asset.terrain, localPosition(still.camera.position, node));
            const files = await assets.parts(user, asset, tiles);
            for (const tile of tiles) await mesh(terrainMesh(asset.terrain, tile, files.get(tile)));
        } else if (asset) {
            const files = await assets.parts(user, asset, high ? ['proxy', 'high'] : ['proxy']);
            const file = items.length;
            await fs.writeFile(path.join(dir, file + '.glb'), files.get('proxy'), { flag: 'wx' });
            if (high) await fs.writeFile(path.join(dir, file + '.blend'), files.get('high'), { flag: 'wx' });
            items.push({ ...common, file, proxy: true, high });
        } else await mesh(generated.get(node.id));
    }
    let environment;
    if (lighting.environment !== 'none' && (lighting.environment || visible.some(scene.piece))) {
        environment = lighting.environment || scene.environmentMap(visible, job.snapshot.tour?.sky);
        const hdr = await require('../server/services/modeling-3d-film').readPiece(environment, 1, true);
        await fs.writeFile(path.join(dir, 'environment.hdr'), hdr, { flag: 'wx' });
    }
    const actors = items.filter(i => i.emotion);
    let joints, shots;
    const count = movie ? movie.seconds * movie.fps : 1;
    if (actors.length) {
        const performance = await import('../client/common/sandbox-model-performance.mjs');
        joints = performance.joints;
        const cast = visible.filter(n => n.emotion);
        actors.forEach((actor, i) => {
            actor.poses = Array.from({ length: count }, (_, frame) =>
                performance.actingPose(cast[i], i, cast, (selectedFrame ?? frame) / (route?.fps || 24), route?.seconds || 1));
        });
    }
    if (movie) {
        shots = Array.from({ length: count }, (_, frame) => shotAt(job.snapshot.tour.points, frame / (count - 1)));
    }
    return { action: 'queue', still: globalThis.structuredClone(still), items, environment, lighting, joints, shots,
        ...(movie ? { tour: route } : selectedFrame === undefined ? {} : {
            frame: { focus: shotAt(route.points, selectedFrame / (route.seconds * route.fps - 1)).focus,
                sky: route.sky, aperture: route.aperture ?? (actors.length ? 3.2 : 0) }
        }) };
}

async function execute(executable, job, signal) {
    const still = job?.settings.still;
    const movie = job?.settings.movie;
    const limits = movie ? { maxBytes: 128 * 1048576, tempBytes: 2 ** 30, reserveBytes: 536870912, timeoutMs: 24 * 3600000 }
        : still ? stillLimits(still, still.format) : { timeoutMs: 60000, tempBytes: 536870912, reserveBytes: 134217728 };
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-render-'));
    const controller = new AbortController();
    const stop = () => controller.abort();
    signal.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(stop, limits.timeoutMs);
    let monitor, frameTimer;
    try {
        signal.throwIfAborted();
        await checkSpace(dir, limits.tempBytes + limits.reserveBytes);
        const spec = job ? await prepare(dir, job, await queue.checkLease(job), controller.signal) : { action: 'probe' };
        await fs.copyFile(path.join(__dirname, '../desktop/blender-runner.py'), path.join(dir, 'common.py'));
        await fs.copyFile(path.join(__dirname, 'modeling_gpu.py'), path.join(dir, 'runner.py'));
        await fs.writeFile(path.join(dir, 'request.json'), JSON.stringify(spec), { flag: 'wx' });
        await checkTemporary(dir, limits);
        if (job) {
            await queue.checkLease(job);
            if (!await repo.renew(job, 'Blender 出片')) return false;
        }
        controller.signal.throwIfAborted();
        const env = { TEMP: dir, TMP: dir, TMPDIR: dir, HOME: dir, USERPROFILE: dir, BLENDER_USER_CONFIG: dir,
            APPDATA: dir, LOCALAPPDATA: dir, BLENDER_USER_RESOURCES: dir };
        for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'LD_LIBRARY_PATH', 'CUDA_VISIBLE_DEVICES', 'HIP_VISIBLE_DEVICES']) {
            if (process.env[key]) env[key] = process.env[key];
        }
        monitor = setInterval(() => checkTemporary(dir, limits).catch(stop), 5000);
        if (movie) {
            let last = 0;
            const total = movie.seconds * movie.fps;
            frameTimer = setInterval(async () => {
                try {
                    const frame = Number(await fs.readFile(path.join(dir, 'frame.txt'), 'utf8'));
                    if (Number.isInteger(frame) && frame > last && frame <= total) {
                        last = frame;
                        if (!await repo.renew(job, '出片 ' + frame + ' / ' + total + ' 帧')) stop();
                    }
                } catch (error) { if (error.code !== 'ENOENT') stop(); }
            }, 3000);
        }
        await new Promise((resolve, reject) => {
            const child = spawn(executable, ['--background', '--factory-startup', '--disable-autoexec', '--offline-mode',
                '--python-exit-code', '1', '--python', path.join(dir, 'runner.py')], { cwd: dir, env, windowsHide: true, stdio: 'ignore' });
            const kill = () => child.kill('SIGKILL');
            controller.signal.addEventListener('abort', kill, { once: true });
            child.on('error', reject);
            child.once('close', code => {
                controller.signal.removeEventListener('abort', kill);
                if (code !== 0) reject(new Error('渲染进程失败，请核对设备、资产或分辨率。'));
                else resolve();
            });
        });
        controller.signal.throwIfAborted();
        await checkTemporary(dir, limits);
        const reportPath = path.join(dir, 'result.json');
        const reportStat = await fs.lstat(reportPath);
        scene.check(reportStat.isFile() && reportStat.size > 0 && reportStat.size <= 4096, '渲染回执无效，请核对设备。');
        const report = JSON.parse(await fs.readFile(reportPath, 'utf8'));
        if (!job) {
            if (report.gpu === null) throw Object.assign(new Error('未检测到可用的 Cycles GPU，工作进程没有上线。'), { code: 'MODEL_GPU_OFFLINE' });
            scene.check(['OPTIX', 'CUDA', 'HIP', 'ONEAPI', 'METAL'].includes(report.gpu));
            const movieReady = report.movie === true && await require('../server/services/modeling-3d-movie').available();
            return { gpu: report.gpu, exr: report.exr === true, high: report.high === true, movie: movieReady };
        }
        if (!await repo.renew(job, '核对文件')) return false;
        const output = path.join(dir, 'output.' + (movie?.format || still.format));
        const stat = await fs.lstat(output);
        scene.check(stat.isFile() && stat.size <= limits.maxBytes);
        const bytes = await fs.readFile(output);
        controller.signal.throwIfAborted();
        return await queue.complete(job, bytes, report.digest, controller.signal);
    } finally {
        clearInterval(monitor);
        clearInterval(frameTimer);
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
}

async function run(executable) {
    if (!executable || !path.isAbsolute(executable)) throw new Error('请指定受信 Blender 程序的绝对路径。');
    const id = randomUUID(), shutdown = new AbortController();
    for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => shutdown.abort());
    let caps, nextProbe = 0;
    try {
        while (!shutdown.signal.aborted && queue.enabled()) {
            if (Date.now() >= nextProbe) {
                caps = await execute(executable, null, shutdown.signal);
                nextProbe = Date.now() + 300000;
            }
            await repo.heartbeat(id, caps);
            const job = await queue.claim(id);
            if (!job) { await pause(3000); continue; }
            const controller = new AbortController();
            const stop = () => controller.abort();
            shutdown.signal.addEventListener('abort', stop, { once: true });
            let checking;
            async function heartbeat() {
                try {
                    if (!await repo.renew(job)) return stop();
                    await queue.checkLease(job);
                    await repo.heartbeat(id, caps);
                } catch { stop(); }
                finally { checking = null; }
            }
            const timer = setInterval(() => { checking ||= heartbeat(); }, 3000);
            try {
                if (shutdown.signal.aborted) stop();
                await execute(executable, job, controller.signal);
            } catch (error) {
                const reason = error.status === 403 ? '授权或应用状态变化，请检查权限。'
                    : error.code === 'BLENDER_INVALID_OUTPUT' ? '输出校验失败，请检查渲染设备。'
                        : '渲染中断，请核对设备、磁盘、资产与档位后重试。';
                await repo.finish(job, null, reason);
                nextProbe = 0;
            } finally {
                clearInterval(timer);
                await checking;
                shutdown.signal.removeEventListener('abort', stop);
                await repo.releaseStopped(job);
            }
        }
    } finally { await repo.offline(id); }
}

if (require.main === module) run(process.argv[2]).catch(error => {
    console.error(error.code === 'MODEL_GPU_OFFLINE' ? error.message : '渲染进程已停止，请核对数据库、应用开关、Blender 程序和 Cycles GPU。');
    process.exitCode = 1;
}).finally(require('../server/db/pg-connection').closePgPool);

module.exports = { prepare, execute };
