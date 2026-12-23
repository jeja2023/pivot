'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { check: ensureScene } = require('../../client/common/sandbox-model-scene');
const runMediaTool = promisify(execFile);

function firstShot(scene, movie) {
    const { position, target, fov } = scene.tour.points[0];
    const alongZ = position[0] === target[0] && position[1] === target[1];
    return { camera: { position, target, fov, up: alongZ ? [0, 1, 0] : [0, 0, 1], near: 0.01, far: 100000, aspect: 16 / 9 },
        engine: 'cycles', samples: movie.samples, denoiser: 'oidn', lighting: scene.light.preset,
        resolution: movie.resolution, format: 'png' };
}

const options = { windowsHide: true, killSignal: 'SIGKILL', timeout: 15000, maxBuffer: 262144 };
async function available() {
    try {
        for (const program of ['ffmpeg', 'ffprobe']) await runMediaTool(program, ['-version'], options);
        return true;
    } catch { return false; }
}

// 工作进程在写入回执前验证整条视频轨道，包括最后一帧。仅解析当前受信任务自产的单文件。
async function verifyMovie(data, movie, signal) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-film-'));
    try {
        const file = path.join(dir, 'movie.mp4');
        await fs.writeFile(file, data, { flag: 'wx' });
        const input = ['-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov', '-i', file];
        const probe = await runMediaTool('ffprobe', [...input, '-show_entries',
            'stream=codec_type,codec_name,width,height,nb_frames,avg_frame_rate,duration', '-of', 'json'], { ...options, signal });
        const { streams } = JSON.parse(probe.stdout);
        const track = streams[0];
        const total = movie.fps * movie.seconds;
        ensureScene(!probe.stderr && streams.length === 1 && track.codec_type === 'video' && track.codec_name === 'h264'
            && track.width + 'x' + track.height === movie.resolution && track.avg_frame_rate === movie.fps + '/1'
            && Number(track.nb_frames) === total && Math.abs(Number(track.duration) - movie.seconds) < 0.001);
        const result = await runMediaTool('ffmpeg', ['-nostdin', '-xerror', '-threads', '4', ...input,
            '-progress', 'pipe:1', '-nostats', '-fps_mode', 'passthrough', '-f', 'null', '-'],
        { ...options, timeout: 1800000, maxBuffer: 4 * 1048576, signal });
        const frames = Array.from(result.stdout.matchAll(/^frame=(\d+)/gm));
        ensureScene(!result.stderr && Number(frames.at(-1)?.[1]) === total && /progress=end/.test(result.stdout));
    } catch {
        ensureScene(false, '视频未通过解码、帧数、分辨率或时长检查，请重新渲染。');
    } finally { await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
}

module.exports = { firstShot, available, verifyMovie };
