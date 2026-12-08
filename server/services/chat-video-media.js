'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { ConcurrencySemaphore } = require('./concurrency');

const executeFile = promisify(execFile);
const MAX_CHAT_VIDEO_SECONDS = 60;
const MAX_CHAT_VIDEO_BYTES = 20 * 1024 * 1024;
const MAX_MODEL_VIDEO_BYTES = 8 * 1024 * 1024;
const mediaSlots = new ConcurrencySemaphore({ maxConcurrent: 2, maxQueueSize: 8, queueTimeoutMs: 15000 });
const mp4Input = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2', '-enable_drefs', '0'];

function videoError(message, code = 'CHAT_VIDEO_INVALID', statusCode = 422) {
    return Object.assign(new Error(message), { code, statusCode });
}

async function runMediaCommand(command, args, { signal, timeout, maxBuffer, encoding }) {
    await mediaSlots.acquire({ signal });
    try {
        const { stdout } = await executeFile(command, args, {
            signal, timeout, maxBuffer, encoding, windowsHide: true, killSignal: 'SIGKILL'
        });
        return stdout;
    } catch (error) {
        signal?.throwIfAborted?.();
        if (error.code === 'ENOENT') {
            throw videoError('服务端缺少视频处理组件，请联系管理员。', 'CHAT_VIDEO_PROCESSOR_UNAVAILABLE', 503);
        }
        throw videoError('无法处理此 MP4，请检查文件是否损坏，或重新导出后上传。');
    } finally {
        mediaSlots.release();
    }
}

async function inspectChatVideo(file, { signal } = {}) {
    const output = await runMediaCommand('ffprobe', [
        '-v', 'error', ...mp4Input,
        '-select_streams', 'V:0',
        '-show_entries', 'format=duration:stream=width,height,duration,avg_frame_rate',
        '-of', 'json', file
    ], { signal, timeout: 6000, maxBuffer: 64 * 1024, encoding: 'utf8' });
    const info = JSON.parse(output);
    const stream = info.streams?.[0];
    const duration = Number(info.format?.duration);
    if (!stream || !Number.isFinite(duration) || duration <= 0) {
        throw videoError('MP4 中没有可读取的视频画面。');
    }
    if (Math.max(duration, Number(stream.duration) || 0) > MAX_CHAT_VIDEO_SECONDS) {
        throw videoError(`每个视频最长 ${MAX_CHAT_VIDEO_SECONDS} 秒，请裁剪后上传。`, 'CHAT_VIDEO_TOO_LONG');
    }
    const { width, height } = stream;
    const [fpsNumerator, fpsDenominator] = String(stream.avg_frame_rate || '').split('/').map(Number);
    if (!(width >= 2 && height >= 2 && Math.max(width, height) <= 4096 && width * height <= 3840 * 2160)
        || !(fpsNumerator / fpsDenominator > 0 && fpsNumerator / fpsDenominator <= 120)) {
        throw videoError('视频分辨率或帧率超出限制，请导出为 4K 以内、最高 120 帧/秒的 MP4。');
    }
    return { duration, width, height };
}

async function encodeModelVideo(input, signal) {
    const buffer = await runMediaCommand('ffmpeg', [
        '-v', 'error', '-nostdin', '-filter_threads', '1', ...input,
        '-map', '0:V:0', '-map_metadata', '-1', '-map_chapters', '-1', '-an', '-sn', '-dn',
        '-t', String(MAX_CHAT_VIDEO_SECONDS),
        '-vf', "fps=2,scale=w='min(800,iw)':h='min(800,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1",
        '-c:v', 'libx264', '-threads', '1', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
        '-crf', '23', '-maxrate', '850k', '-bufsize', '1700k',
        '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1'
    ], { signal, timeout: 30000, maxBuffer: MAX_MODEL_VIDEO_BYTES, encoding: 'buffer' });
    return { type: 'video_url', video_url: { url: `data:video/mp4;base64,${buffer.toString('base64')}` } };
}

function prepareModelVideo(file, signal) {
    return encodeModelVideo([...mp4Input, '-threads', '1', '-i', file], signal);
}

function buildVideoProbePart(signal) {
    return encodeModelVideo([
        '-f', 'lavfi', '-i', 'color=blue:s=192x128:r=4:d=2[blue];color=red:s=192x128:r=4:d=2[red];[blue][red]concat=n=2:v=1:a=0'
    ], signal);
}

module.exports = {
    MAX_CHAT_VIDEO_BYTES, inspectChatVideo, prepareModelVideo, buildVideoProbePart, videoError
};
