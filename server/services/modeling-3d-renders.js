'use strict';

const { readTypedEnv } = require('../config/env-registry');
const policy = require('../../client/common/sandbox-model-policy');
const scene = require('../../client/common/sandbox-model-scene');
const assets = require('./modeling-3d-assets');
const { canonicalJson } = require('./canonical-json');
const { stillLimits, validateOutput } = require('./blender-still');
const repo = require('../repositories/modeling-3d-renders');
const { check: ensureScene, keys, identifier } = scene;
const enabled = () => readTypedEnv('PIVOT_MODEL_RENDER_QUEUE');
const queueCaps = { version: 1, cycles: true, maxSamples: 512, maxResolution: '3840x2160', exr: true };

function unavailable(message = '渲染任务或项目已变化，请刷新列表再试。', status = 409) {
    throw Object.assign(new Error(message), { expose: true, status, code: 'MODEL_RENDER_UNAVAILABLE' });
}

async function guard(db) {
    if (!enabled()) unavailable('服务器渲染队列已关闭，请联系管理员。', 403);
    await require('./chat-application-intent').assertChatApplicationEnabled('modeling-3d', db);
}

function renderSettings(input) {
    if (input?.movie) {
        keys(input, ['movie', 'high'], ['movie', 'high']);
        const movie = input.movie;
        keys(movie, ['resolution', 'fps', 'seconds', 'samples', 'format']);
        ensureScene(movie.format === 'mp4' && [16, 32, 64, 128].includes(movie.samples) && typeof input.high === 'boolean'
            && ['1280x720', '1920x1080', '3840x2160', '7680x4320'].includes(movie.resolution)
            && [24, 30].includes(movie.fps) && Number.isInteger(movie.seconds) && movie.seconds > 0 && movie.seconds <= 60,
        '请检查影片分辨率、时长、帧率和采样数。');
        return input;
    }
    keys(input, ['still', 'high', 'frame'], ['still', 'high']);
    if (input.frame !== undefined) ensureScene(Number.isInteger(input.frame) && input.frame >= 0 && input.frame < 1800,
        '请检查静帧的时间轴位置。');
    ensureScene(typeof input.high === 'boolean');
    try { policy.validateStill(input.still, queueCaps); }
    catch { ensureScene(false, '请重新取景并选择服务器支持的 Cycles 静帧参数。'); }
    return input;
}

function summary(row) {
    if (!row) unavailable();
    const { id, revision, status, attempts, reason, digest, expires_at, settings: { still, high, movie } } = row;
    if (movie) return { id, revision, status, stage: row.stage, attempts, reason, digest, expiresAt: expires_at, ...movie, high };
    return { id, revision, status, stage: row.stage, attempts, reason, digest, expiresAt: expires_at, frame: row.settings.frame, format: still.format, resolution: still.resolution,
        samples: still.samples, high };
}

async function authorize(user, snapshot, config, db) {
    await guard(db);
    if (config.movie) {
        const tour = snapshot.tour;
        ensureScene(tour?.points.length >= 2 && tour.fps === config.movie.fps && tour.seconds === config.movie.seconds
            && config.movie.resolution === tour.height * 16 / 9 + 'x' + tour.height,
        '请将至少两个机位的路线和出片参数应用到项目，保存后再提交。');
    } else ensureScene(config.still.lighting === snapshot.light.preset, '项目灯光已变化，请重新打开项目后提交。');
    if (config.frame !== undefined) {
        const { frameCamera } = await import('../../client/common/sandbox-model-camera.mjs');
        try {
            const expected = frameCamera(snapshot.tour, config.frame);
            const given = config.still.camera;
            ensureScene(Object.keys(expected).every(key => [expected[key]].flat().every((v, i) =>
                Math.abs(v - [given[key]].flat()[i]) <= 1e-8)));
        } catch { ensureScene(false, '所选静帧与已保存路线不符，请刷新项目后重新选帧。'); }
    }
    const found = await assets.resolve(user, snapshot.nodes, db);
    const visible = scene.visible(snapshot);
    ensureScene(!visible.some(scene.piece) || !config.high, '内置影视模型使用固定精度，请取消使用高模。');
    ensureScene(visible.length, '请先保存含可见对象的项目。');
    let highBytes = 0;
    for (const item of visible) if (item.type === 'AssetRef' && config.high) {
        const layer = found.get(item.id).layers.high;
        ensureScene(layer, '有可见资产缺少高模，请改用代理渲染。');
        highBytes += layer.size;
    }
    ensureScene(!config.high || highBytes > 0 && highBytes <= 128 * 1048576, '高模总量须大于零且不超过 128 MiB，请改用代理。');
    return found;
}

function admission(user, input) {
    return async (db, project, old) => {
        if (old && input) {
            if (old.project_id !== input.projectId || old.revision !== input.revision
                || canonicalJson(old.settings) !== canonicalJson(input.settings)) {
                throw Object.assign(new Error('该渲染请求标识已用于其他参数，请重新提交。'),
                    { status: 409, expose: true, code: 'MODEL_RENDER_REQUEST_REUSED' });
            }
            await guard(db);
            await assets.resolve(user, old.snapshot.nodes, db);
            return old.snapshot;
        }
        const snapshot = scene.validate(old ? old.snapshot : project.latest.parameters);
        const config = old ? renderSettings(old.settings) : input.settings;
        await authorize(user, snapshot, config, db);
        const ready = (await repo.online(db)).some(caps => (!config.high || caps.high)
            && (config.movie ? caps.movie === true : config.still.format !== 'exr' || caps.exr));
        if (!ready) unavailable('没有支持所选档位的在线 GPU，请刷新设备或调整输出。', 503);
        return snapshot;
    };
}

async function submit(user, input) {
    await guard();
    keys(input, ['id', 'projectId', 'revision', 'settings']);
    const { id, projectId, revision } = input;
    ensureScene(identifier(id) && id.length >= 16 && identifier(projectId) && Number.isSafeInteger(revision) && revision > 0);
    renderSettings(input.settings);
    return summary(await repo.enqueue(user.id, id, input, admission(user, input)));
}

async function control(user, id, action) {
    ensureScene(identifier(id));
    if (action === 'cancel') return summary(await repo.cancel(user.id, id));
    await guard();
    ensureScene(action === 'retry');
    return summary(await repo.enqueue(user.id, id, null, admission(user)));
}

async function list(user, projectId, page = '1') {
    await guard();
    ensureScene(identifier(projectId) && typeof page === 'string' && /^[1-9]\d{0,4}$/.test(page));
    const rows = await repo.list(user.id, projectId, (Number(page) - 1) * 10);
    const workers = await repo.online();
    const permitted = await assets.filterAuthorized(user, rows.slice(0, 10), row => row.snapshot);
    return { workers: workers.length, exr: workers.some(w => w.exr), high: workers.some(w => w.high),
        highExr: workers.some(w => w.exr && w.high), movie: workers.some(w => w.movie), highMovie: workers.some(w => w.movie && w.high),
        rows: permitted.map(summary), more: rows.length > 10 };
}

async function result(user, id) {
    await guard();
    ensureScene(identifier(id));
    const row = await repo.download(user.id, id, async (db, saved) => {
        await assets.resolve(user, saved.snapshot.nodes, db);
        await guard(db);
        if (!saved.result || assets.sha(saved.result) !== saved.digest) unavailable('结果校验未通过，请重新提交。', 404);
    });
    if (!row) unavailable('结果不可用或已过期，请重新提交。', 404);
    return { format: row.settings.movie?.format || row.settings.still.format, digest: row.digest, data: row.result };
}

async function claim(worker) {
    await guard();
    return repo.claim(worker, readTypedEnv('PIVOT_MODEL_RENDER_SLOTS'), checkLease);
}

async function checkLease(job, db) {
    const user = { id: job.user_id };
    const active = await repo.activeOwner(job, db);
    if (!active) unavailable('账号或任务租约已失效，请重新核对。', 403);
    return authorize(user, scene.validate(job.snapshot), renderSettings(job.settings), db);
}

async function complete(job, data, digest, signal) {
    if (job.settings.movie) {
        ensureScene(Buffer.isBuffer(data) && data.length > 32 && data.length <= 128 * 1048576 && data.toString('ascii', 4, 8) === 'ftyp'
            && assets.sha(data) === digest, '影片格式、大小或摘要异常。');
        await require('./modeling-3d-movie').verifyMovie(data, job.settings.movie, signal);
        signal?.throwIfAborted();
        return repo.finish(job, { data, digest }, null, db => checkLease(job, db));
    }
    const { still } = job.settings;
    ensureScene(Buffer.isBuffer(data) && data.length <= stillLimits(still, still.format).maxBytes);
    validateOutput(data, still.format, still, digest);
    if (still.format === 'png') {
        // 文件头尾和摘要都可能对应同一份未完整编码的输出，提交前完整解码一次。
        try {
            await require('sharp')(data, { failOn: 'warning', limitInputPixels: 3840 * 2160 }).raw().toBuffer();
        } catch { throw require('./blender-still').stillError('BLENDER_INVALID_OUTPUT'); }
    }
    return repo.finish(job, { data, digest }, null, db => checkLease(job, db));
}

module.exports = { enabled, submit, list, control, result, claim, checkLease, complete };
