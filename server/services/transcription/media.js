'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { documentRoot } = require('../document-processing/paths');
const { downmix } = require('./downmix');

const run = promisify(execFile);
const MAX_BYTES = 256 * 1024 ** 2;
const MAX_SECONDS = 2 * 60 * 60;
const SAMPLE_RATE = 16000;
const BYTE_RATE = SAMPLE_RATE * 2;
const WINDOW_MS = 16000;
const root = path.join(documentRoot, 'transcriptions');
const incoming = path.join(root, 'incoming');
const assets = path.join(root, 'assets');
const work = path.join(root, 'work');
const FORMATS = {
    '.wav': ['audio/wav', 'audio/x-wav', 'audio/wave'], '.mp3': ['audio/mpeg', 'audio/mp3'],
    '.m4a': ['audio/mp4', 'audio/x-m4a', 'video/mp4'], '.aac': ['audio/aac', 'audio/aacp'],
    '.ogg': ['audio/ogg', 'application/ogg'], '.flac': ['audio/flac', 'audio/x-flac'],
    '.mp4': ['video/mp4', 'audio/mp4'], '.mov': ['video/quicktime'], '.m4v': ['video/x-m4v', 'video/mp4'],
    '.webm': ['video/webm', 'audio/webm'], '.mkv': ['video/x-matroska', 'video/matroska'],
    '.avi': ['video/x-msvideo', 'video/avi', 'video/msvideo']
};
const EXTENSIONS = new Set(Object.keys(FORMATS));
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function failure(message, status = 422, code = 'TRANSCRIPTION_MEDIA_INVALID') {
    return Object.assign(new Error(message), { status, code });
}

function assetPath(jobId, extension, kind) {
    if (!UUID.test(jobId) || !EXTENSIONS.has(extension)) throw failure('音视频任务文件标识无效。');
    return path.join(assets, kind === 'preview' ? `${jobId}.mp3` : `${jobId}.source${extension}`);
}

function checkUpload(file) {
    const extension = path.extname(file?.originalname || '').toLowerCase();
    if (!file?.size || file.size > MAX_BYTES || !EXTENSIONS.has(extension)) {
        throw failure('请选择受支持且大小在 256 MB 以内的音视频文件。', 400);
    }
    const mime = String(file.mimetype || '').toLowerCase();
    if (mime && mime !== 'application/octet-stream' && !FORMATS[extension].includes(mime)) {
        throw failure('音视频类型与文件扩展名不一致，请转换格式后上传。', 400);
    }
    return extension;
}

function inputArgs(extension) {
    const args = ['-protocol_whitelist', 'file', '-format_whitelist', 'wav,mp3,aac,ogg,flac,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi',
        '-probesize', '5000000', '-analyzeduration', '5000000'];
    if (['.mov', '.m4v', '.mp4', '.m4a'].includes(extension)) args.push('-enable_drefs', '0', '-use_absolute_path', '0');
    return args;
}

async function command(executable, args, { signal, timeout = 15000 } = {}) {
    try {
        const { stdout } = await run(executable, args, { signal, timeout, maxBuffer: 65536, windowsHide: true, killSignal: 'SIGKILL' });
        return stdout;
    } catch (error) {
        signal?.throwIfAborted();
        if (error.code === 'ENOENT') throw failure('服务器缺少 FFmpeg 组件，请联系管理员安装。', 503, 'TRANSCRIPTION_MEDIA_UNAVAILABLE');
        throw failure('音轨解码失败。请检查文件或将其转换为常用音视频格式后重试。');
    }
}

async function inspect(file, extension, signal) {
    const raw = await command('ffprobe', ['-v', 'error', '-max_alloc', '67108864', ...inputArgs(extension),
        '-select_streams', 'a:0', '-show_entries', 'format=duration:stream=index,duration,channels', '-of', 'json', file], { signal });
    const info = JSON.parse(raw);
    if (!info.streams?.length) throw failure('文件没有可读取的音轨。');
    const duration = Math.max(Number(info.format?.duration) || 0, Number(info.streams[0].duration) || 0);
    if (duration > MAX_SECONDS) throw failure('单个文件最长支持 2 小时，请拆分后转写。');
    const channels = info.streams[0].channels;
    return Number.isInteger(channels) && channels > 0 ? Math.min(channels, 8) : 1;
}

async function storeUpload(file, id, extension) {
    await fs.mkdir(assets, { recursive: true, mode: 0o700 });
    await fs.rename(file.path, assetPath(id, extension, 'source'));
}

async function removeAssets(id, extension) {
    await Promise.all(['source', 'preview'].map(kind => fs.rm(assetPath(id, extension, kind), { force: true })));
}

async function prepareMedia(job, signal, runPrepared) {
    await fs.mkdir(work, { recursive: true, mode: 0o700 });
    const dir = await fs.mkdtemp(path.join(work, 'run-'));
    const raw = path.join(dir, 'audio.pcm');
    const playback = path.join(dir, 'play.mp3');
    const source = assetPath(job.id, job.extension, 'source');
    try {
        const channels = await inspect(source, job.extension, signal);
        await command('ffmpeg', ['-v', 'error', '-nostdin', '-xerror', '-max_alloc', '67108864', '-filter_threads', '1',
            ...inputArgs(job.extension), '-threads', '1', '-i', source, '-map', '0:a:0', '-map_metadata', '-1', '-map_chapters', '-1',
            '-vn', '-sn', '-dn', '-af', 'aresample=async=1:first_pts=0', '-ac', String(channels), '-ar', String(SAMPLE_RATE),
            '-t', String(MAX_SECONDS + 1), '-c:a', 'pcm_s16le', '-f', 's16le', raw], { signal, timeout: 180000 });
        const stat = await fs.stat(raw);
        if (!stat.size || stat.size % (channels * 2) || stat.size > MAX_SECONDS * BYTE_RATE * channels) {
            throw failure('音轨为空或超过 2 小时，请检查文件后重新上传。');
        }
        const recovered = channels > 1 ? await downmix(raw, stat.size, channels, BYTE_RATE, signal) : [];
        const preview = assetPath(job.id, job.extension, 'preview');
        if (recovered.length || !await fs.stat(preview).then(info => info.isFile(), () => false)) {
            await command('ffmpeg', ['-v', 'error', '-nostdin', '-f', 's16le',
                '-ar', String(SAMPLE_RATE), '-ac', '1', '-i', raw, '-map_metadata', '-1', '-c:a', 'libmp3lame',
                '-q:a', '5', playback], { signal, timeout: 180000 });
            signal.throwIfAborted();
            await fs.rename(playback, preview);
        }
        const handle = await fs.open(raw, 'r');
        try { return await runPrepared(handle, Math.floor(stat.size / (32 * channels)), recovered); }
        finally { await handle.close(); }
    } finally {
        // 路径由当前任务在受控目录下创建，清理时不会使用上传文件名。
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
}

async function readPcm(handle, startMs, lengthMs) {
    const pcm = Buffer.alloc(lengthMs * 32);
    let filled = 0;
    while (filled < pcm.length) {
        const { bytesRead } = await handle.read(pcm, filled, pcm.length - filled, startMs * 32 + filled);
        if (!bytesRead) throw failure('音轨长度发生变化，请重新上传文件。');
        filled += bytesRead;
    }
    return pcm;
}

function chooseCut(pcm) {
    const frameMs = 40;
    const frameBytes = 32 * frameMs;
    const energy = [];
    for (let offset = 0; offset + frameBytes <= pcm.length; offset += frameBytes) {
        let power = 0;
        for (let i = offset; i < offset + frameBytes; i += 8) power += pcm.readInt16LE(i) ** 2;
        energy.push(power / (frameBytes / 8));
    }
    // 在 4–14 秒之间找较长的低能量停顿，连续发声时保留有界长度。
    const sorted = [...energy].sort((a, b) => a - b);
    const threshold = Math.max(30 ** 2, Math.min(600 ** 2, sorted[Math.floor(sorted.length * 0.20)] * 2));
    let best = 12000;
    let score = 0;
    let quiet = 0;
    for (let i = 100; i <= 350; i++) {
        if (energy[i] <= threshold) { quiet++; continue; }
        if (quiet >= 4) {
            const center = (i - Math.floor(quiet / 2)) * frameMs;
            const strength = Math.min(quiet, 12) - Math.abs(10000 - center) / 1000;
            if (strength > score) { score = strength; best = center; }
        }
        quiet = 0;
    }
    return best;
}

async function planSegments(handle, durationMs, signal) {
    const plan = [];
    for (let start = 0; start < durationMs;) {
        signal.throwIfAborted();
        const remaining = durationMs - start;
        const end = remaining <= WINDOW_MS ? durationMs : start + chooseCut(await readPcm(handle, start, WINDOW_MS));
        plan.push({ ordinal: plan.length + 1, start_ms: start, end_ms: end });
        start = end;
    }
    return plan;
}

async function readSegment(handle, segment) {
    const pcm = await readPcm(handle, segment.start_ms, segment.end_ms - segment.start_ms);
    const size = Math.max(pcm.length, 3200);
    const wav = Buffer.alloc(size + 44);
    wav.write('RIFF', 0); wav.writeUInt32LE(size + 36, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(SAMPLE_RATE, 24); wav.writeUInt32LE(BYTE_RATE, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(size, 40);
    pcm.copy(wav, 44);
    pcm.fill(0);
    return wav;
}

module.exports = { MAX_BYTES, MAX_SECONDS, EXTENSIONS, UUID, incoming, assets, work, assetPath, checkUpload,
    inspect, storeUpload, removeAssets, prepareMedia, planSegments, readSegment };
