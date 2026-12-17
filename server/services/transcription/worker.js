'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const jobs = require('../../repositories/transcription-jobs');
const terms = require('../../repositories/transcription-terms');
const { speechService } = require('../speech-recognition');
const { getAppAvailability } = require('../app-availability');
const media = require('./media');
const { logger } = require('../../logger');

function displayError(error) {
    return /^(?:VOICE_|TRANSCRIPTION_)/.test(error?.code || '') ? error.message
        : '转写服务未能完成任务，请稍后重试。';
}

function createTranscriptionWorker({ store = jobs, vocabulary = terms, speech = speechService, files = media,
    available = async () => (await getAppAvailability()).some(app => app.id === 'transcription' && app.enabled) } = {}) {
    let current;
    let active;
    let stopped = false;

    async function recognize(job, handle, segment, hotwords, signal) {
        const wav = await files.readSegment(handle, segment);
        try {
            const input = { language: job.language, audioBase64: wav.toString('base64') };
            const result = await speech.transcribe({ id: job.user_id }, input, { signal, fileHotwords: hotwords });
            if (result.noSpeech) return { state: 'silence', text: '', review: false, error: '' };
            const text = String(result.text || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
            if (!text) return { state: 'failed', text: '', review: true, error: '未取得文字，请回听该片段后重试。' };
            return { state: 'ready', text, review: result.requiresReview || Boolean(result.warnings?.length), error: '' };
        } catch (error) {
            signal.throwIfAborted();
            if (['VOICE_BUSY', 'VOICE_TIMEOUT', 'VOICE_ENGINE_UNAVAILABLE', 'VOICE_PROVIDER_UNAVAILABLE',
                'VOICE_EXTERNAL_DISABLED', 'VOICE_PROVIDER_CONFIG', 'VOICE_LANGUAGE_INVALID', 'VOICE_ABORTED'].includes(error.code)) throw error;
            return { state: 'failed', text: '', review: true, error: displayError(error) };
        } finally {
            wav.fill(0);
        }
    }

    async function runJob(job, lease, controller) {
        const { signal } = controller;
        let heartbeat;
        const timer = setInterval(() => {
            if (heartbeat) return;
            heartbeat = store.heartbeat(job.id, lease).then(renewed => {
                if (!renewed) controller.abort();
            }).catch(() => controller.abort()).finally(() => { heartbeat = null; });
        }, 3000);
        timer.unref();
        try {
            const capabilities = await speech.capabilities({ forFile: true });
            signal.throwIfAborted();
            if (!capabilities.available && (capabilities.readiness === 'starting' || capabilities.retryable)) {
                await store.defer(job.id, lease, '语音服务正在准备，任务将自动继续。');
                return;
            }
            if (!capabilities.available || !capabilities.languages.some(language => language.toLowerCase() === job.language.toLowerCase())) {
                await store.finish(job.id, lease, capabilities.reason || '当前语音引擎无法处理所选语言，请联系管理员。');
                return;
            }
            const entries = capabilities.supportsHotwords === false ? [] : await vocabulary.applicable(job.user_id, job.language, job.project);
            const hotwords = entries.map(term => term.correct);
            await files.prepareMedia(job, signal, async (handle, durationMs, recovered = []) => {
                if (durationMs <= 0) throw Object.assign(new Error('音轨时长不足。'), { code: 'TRANSCRIPTION_MEDIA_INVALID' });
                const plan = job.duration_ms ? [] : await files.planSegments(handle, durationMs, signal);
                if (!await store.setPlan(job.id, lease, durationMs, plan)) {
                    signal.throwIfAborted();
                    throw Object.assign(new Error('原音轨无法与已保存时间轴对齐，请重新上传文件。'), { code: 'TRANSCRIPTION_MEDIA_INVALID' });
                }
                const segments = await store.segments(job.id, { state: 'pending' });
                for (const segment of segments) {
                    signal.throwIfAborted();
                    const result = await recognize(job, handle, segment, hotwords, signal);
                    if (result.state === 'ready' && recovered.some(span => span.start < segment.end_ms && span.end > segment.start_ms)) {
                        result.review = true;
                    }
                    if (!await store.saveResult(job.id, lease, segment.ordinal, result)) {
                        controller.abort();
                        return;
                    }
                }
            });
            if (!signal.aborted) await store.finish(job.id, lease);
        } catch (error) {
            if (!signal.aborted && error.code === 'VOICE_BUSY') {
                await store.defer(job.id, lease, '语音服务繁忙，任务将自动继续。');
            } else if (!signal.aborted) await store.finish(job.id, lease, displayError(error));
        } finally {
            clearInterval(timer);
            await heartbeat;
            if (signal.aborted) await store.release(job.id, lease);
        }
    }

    async function dispatch() {
        if (!await available() || stopped) return;
        const lease = randomUUID();
        const job = await store.claim(lease);
        if (!job) return;
        active = new AbortController();
        if (stopped) active.abort();
        await runJob(job, lease, active);
    }

    function tick() {
        if (stopped) return;
        current ||= dispatch().finally(() => { current = null; active = null; });
        return current;
    }

    async function stop() {
        stopped = true;
        active?.abort();
        await current;
    }

    return { tick, stop };
}

async function cleanupTranscriptions() {
    const deadline = Date.now() + 60000;
    const skipped = [];
    await jobs.markExpired();
    for (let batch = 0; batch < 10 && Date.now() < deadline; batch++) {
        const expired = await jobs.findExpired(skipped);
        for (const job of expired) {
            if (Date.now() >= deadline) break;
            try {
                await media.removeAssets(job.id, job.extension);
                await jobs.purge(job.id);
            } catch (error) {
                skipped.push(job.id);
                logger.warn({ jobId: job.id, code: error.code }, '转写文件回收失败，保留记录供下次重试');
            }
        }
        if (!expired.length) break;
    }
    const backlog = await jobs.cleanupBacklog();
    if (backlog.remaining) logger.warn(backlog, '转写回收仍有积压，将在后续维护时重试');
    // 中断上传和进程崩溃遗留文件均有宽限期，避免与正在入库的任务争抢。
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const directory of [media.incoming, media.assets, media.work]) {
        const items = await fs.readdir(directory, { withFileTypes: true }).catch(error => {
            if (error.code === 'ENOENT') return [];
            throw error;
        });
        for (const item of items) {
            const id = item.name.split('.')[0];
            if (directory === media.assets && (!item.isFile() || !media.UUID.test(id))) continue;
            if (directory === media.work && (!item.isDirectory() || !/^run-[a-z0-9]+$/i.test(item.name))) continue;
            if (directory === media.incoming && !item.isFile()) continue;
            const file = path.join(directory, item.name);
            const info = await fs.lstat(file).catch(() => null);
            if (!info || info.mtimeMs >= cutoff || directory === media.assets && await jobs.fileKnown(id)) continue;
            await fs.rm(file, { recursive: directory === media.work, force: true }).catch(error => {
                logger.warn({ code: error.code }, '转写临时文件回收失败，将在后续维护时重试');
            });
        }
    }
}

module.exports = { createTranscriptionWorker, cleanupTranscriptions };
