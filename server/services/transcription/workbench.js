'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { stat, rm } = require('node:fs/promises');
const { isSuperAdmin } = require('../../permissions');
const { speechService } = require('../speech-recognition');
const jobs = require('../../repositories/transcription-jobs');
const terms = require('../../repositories/transcription-terms');
const media = require('./media');

const statuses = ['queued', 'processing', 'completed', 'partial', 'failed', 'cancelled'];
const textControls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function problem(message, status = 400, code = 'TRANSCRIPTION_INVALID') {
    return Object.assign(new Error(message), { status, code });
}

function textField(value, label, max, { optional = false, multiline = false } = {}) {
    if (value === undefined && optional) return '';
    const clean = typeof value === 'string' ? value.trim().normalize('NFC') : '';
    if (typeof value !== 'string' || (!optional && !clean) || clean.length > max || textControls.test(clean) ||
        (!multiline && /[\r\n\t]/.test(clean))) throw problem(`${label}内容无效或过长。`);
    return clean;
}

function assertId(id) {
    if (!media.UUID.test(id)) throw problem('任务不存在或无权访问。', 404, 'TRANSCRIPTION_NOT_FOUND');
    return id;
}

function positiveNumber(value, label, maximum = Number.MAX_SAFE_INTEGER) {
    const number = Number(value);
    if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(number) || number < 1 || number > maximum) {
        throw problem(`${label}无效。`);
    }
    return number;
}

function paging(query) {
    const page = positiveNumber(query.page ?? 1, '页码', 10000);
    const limit = positiveNumber(query.limit ?? 20, '每页数量', 50);
    const search = textField(query.search, '搜索词', 120, { optional: true });
    return { page, offset: (page - 1) * limit, limit, search };
}

function publicJob(row, { preview = false } = {}) {
    const total = Number(row.total || 0);
    return { id: row.id, filename: row.filename, durationMs: row.duration_ms, bytes: Number(row.bytes),
        status: row.status, language: row.language, project: row.project, total, processed: Number(row.processed || 0),
        failed: Number(row.failed || 0), ready: Number(row.ready || 0), review: Number(row.review || 0), error: row.error_message,
        createdAt: row.created_at, updatedAt: row.updated_at, preview: preview && row.duration_ms > 0 };
}

function publicSegment(row, words = []) {
    const matching = row.state === 'ready' && row.revision === 0
        ? words.filter(term => row.original_text.includes(term.wrong)) : [];
    return { ordinal: row.ordinal, startMs: row.start_ms, endMs: row.end_ms, state: row.state,
        originalText: row.original_text, text: row.text, reviewNeeded: row.review_needed, error: row.error_message, revision: row.revision,
        suggestions: matching.slice(0, 4).map(term => ({
            wrong: term.wrong, correct: term.correct, project: term.project, shared: term.status === 'shared',
            sourceJobId: term.source_job_id || null, sourceOrdinal: term.source_job_id ? term.source_ordinal : null
        })) };
}

async function getJob(user, id) {
    const row = await jobs.get(user.id, assertId(id));
    if (!row) throw problem('任务不存在或无权访问。', 404, 'TRANSCRIPTION_NOT_FOUND');
    return row;
}

async function capabilities(user) {
    const engine = await speechService.capabilities({ forFile: true });
    const supported = engine.languages.map(language => language.toLowerCase());
    const languages = ['zh-CN', 'yue-HK', 'auto'].filter(language => supported.includes(language.toLowerCase()));
    return { available: engine.available && !engine.thirdPartyForwarding && languages.length > 0,
        reason: engine.reason || (!languages.length ? '当前语音服务未启用中文识别，请联系管理员。' : ''),
        provider: engine.provider, supportsHotwords: engine.supportsHotwords === true, canReview: isSuperAdmin(user), languages,
        starting: engine.readiness === 'starting' || engine.retryable === true,
        limits: { maxBytes: media.MAX_BYTES, maxSeconds: media.MAX_SECONDS } };
}

async function submit(user, body, file, signal) {
    const extension = media.checkUpload(file);
    const language = textField(body.language || 'zh-CN', '识别语言', 12);
    const project = textField(body.project, '项目词表名称', 60, { optional: true });
    const requestId = textField(body.requestId, '上传请求标识', 36, { optional: true });
    if (requestId && !media.UUID.test(requestId)) throw problem('上传请求标识无效。');
    const engine = await capabilities(user);
    if (!engine.available) throw problem(engine.reason || '请联系管理员启用本机或内网语音服务。', 503, 'TRANSCRIPTION_ENGINE_UNAVAILABLE');
    if (!engine.languages.includes(language)) throw problem('当前语音引擎不支持所选语言。');
    await media.inspect(file.path, extension, signal);
    const hash = createHash('sha256');
    if (requestId) for await (const data of createReadStream(file.path, { signal })) hash.update(data);
    const digest = requestId ? hash.digest('hex') : '';
    signal.throwIfAborted();
    const id = randomUUID();
    await media.storeUpload(file, id, extension);
    try {
        signal.throwIfAborted();
        const filename = file.originalname.slice(0, 255);
        const row = await jobs.admit({ id, userId: user.id, filename,
            extension, bytes: file.size, language, project, digest, requestId });
        if (!row) throw problem('转写任务或存储已达上限，请等待任务结束或删除旧记录。', 429, 'TRANSCRIPTION_CAPACITY');
        if (row.id !== id) {
            await media.removeAssets(id, extension).catch(() => {});
            if (row.filename !== filename || row.language !== language || row.project !== project || row.source_sha256.trim() !== digest) {
                throw problem('上传请求标识已用于不同文件或参数，请重新选择文件后提交。', 409, 'TRANSCRIPTION_REQUEST_CONFLICT');
            }
        }
        return publicJob(row);
    } catch (error) {
        // 提交结果不明确时保留文件，待数据库恢复后由清理任务核对。
        if (error.code === 'TRANSCRIPTION_CAPACITY' || signal.aborted && error.name === 'AbortError') {
            await media.removeAssets(id, extension).catch(() => {});
        }
        throw error;
    }
}

async function list(user, query) {
    const page = paging(query);
    const status = textField(query.status, '状态', 16, { optional: true });
    if (status && !statuses.includes(status)) throw problem('任务状态筛选无效。');
    const result = await jobs.list(user.id, { ...page, status });
    return { jobs: result.rows.map(row => publicJob(row)), page: page.page, limit: page.limit, total: result.total };
}

async function detail(user, id) {
    return publicJob(await getJob(user, id), { preview: true });
}

async function segmentPage(user, id, query) {
    const page = paging(query);
    const result = await jobs.segmentPage(user.id, assertId(id), { ...page, review: query.review === 'true' });
    if (!result) throw problem('任务不存在或无权访问。', 404, 'TRANSCRIPTION_NOT_FOUND');
    const { job, rows } = result;
    const vocabulary = await terms.applicable(user.id, job.language, job.project,
        rows.filter(row => row.state === 'ready' && !row.revision).map(row => row.original_text));
    return { job: publicJob(job, { preview: true }), segments: rows.map(row => publicSegment(row, vocabulary)),
        page: page.page, limit: page.limit, total: result.total };
}

function learn(current, nextText, request) {
    if (request == null) return null;
    if (typeof request !== 'object' || !['personal', 'project', 'shared'].includes(request.scope)) {
        throw problem('纠错适用范围无效。');
    }
    const wrong = textField(request.wrong, '原错误词', 40);
    const correct = textField(request.correct, '正确词', 40);
    if (wrong.length < 2 || correct.length < 2 || wrong === correct || !current.original_text.includes(wrong) || !nextText.includes(correct)) {
        throw problem('请填写原识别中确有的错误词，并在修订稿中保留正确词。');
    }
    if (!/^[\p{L}\p{M}· -]+$/u.test(wrong) || !/^[\p{L}\p{M}· -]+$/u.test(correct)) {
        throw problem('词表只记忆词语和专名。数字、符号等更正请保存到本次稿件。');
    }
    const numericWords = /^[零〇一二三四五六七八九十百千万亿两壹贰叁肆伍陆柒捌玖拾佰仟点年月日号时分元角厘百分之 -]+$/;
    if (numericWords.test(wrong) || numericWords.test(correct)) throw problem('数字、日期和金额的更正仅保存到本次稿件。');
    if (request.scope !== 'personal' && !current.project) throw problem('请在带项目词表名称的任务中保存项目词条或申请共享。');
    return { wrong, correct, project: request.scope === 'personal' ? '' : current.project,
        status: request.scope === 'shared' ? 'pending' : 'personal' };
}

async function edit(user, id, ordinal, input) {
    assertId(id);
    ordinal = positiveNumber(ordinal, '片段编号');
    const expected = input?.expectedRevision;
    if (!Number.isSafeInteger(expected) || expected < 0) throw problem('片段修订版本无效，请刷新后重试。');
    const nextText = textField(input?.text, '修订文字', 4000, { optional: true, multiline: true });
    if (typeof input?.text !== 'string') throw problem('请填写修订文字。');
    const result = await terms.edit(user.id, id, ordinal, expected, nextText, row => learn(row, nextText, input.remember));
    if (result.missing) throw problem('该片段不存在、尚未转写或无权编辑。', 404, 'TRANSCRIPTION_SEGMENT_NOT_FOUND');
    if (result.conflict) throw problem('片段已被更新。请先保留本地修改，刷新后再合并。', 409, 'TRANSCRIPTION_REVISION_CONFLICT');
    if (result.full) throw problem('词表已达上限，请停用旧词条后重试。', 409, 'TRANSCRIPTION_TERMS_LIMIT');
    return publicSegment(result.updated);
}

async function history(user, id, ordinal) {
    await getJob(user, id);
    return terms.revisions(user.id, id, positiveNumber(ordinal, '片段编号'));
}

async function action(user, id, name) {
    await getJob(user, id);
    const changed = await jobs[name](user.id, id);
    if (changed?.full) throw problem('已有 5 个活动转写任务，请等待任务结束或取消后重试。', 429, 'TRANSCRIPTION_CAPACITY');
    if (!changed) throw problem('任务状态已变化，请刷新后重试。', 409, 'TRANSCRIPTION_STATUS_CONFLICT');
}

async function preview(user, id) {
    const job = await getJob(user, id);
    const filename = media.assetPath(id, job.extension, 'preview');
    if (!job.duration_ms || !await stat(filename).then(info => info.isFile(), () => false)) {
        throw problem('回听音轨尚未生成或已经清理。', 404, 'TRANSCRIPTION_PREVIEW_UNAVAILABLE');
    }
    return filename;
}

function timecode(ms, comma = false) {
    const clock = [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60];
    return clock.map(value => String(value).padStart(2, '0')).join(':') + (comma ? ',' : '.') + String(ms % 1000).padStart(3, '0');
}

async function exported(user, id, format) {
    if (!['txt', 'srt', 'vtt'].includes(format)) throw problem('请选择 TXT、SRT 或 VTT 导出格式。');
    const job = await getJob(user, id);
    if (!['completed', 'partial', 'cancelled'].includes(job.status)) {
        throw problem('任务尚无可导出的完成结果。', 409, 'TRANSCRIPTION_EXPORT_UNAVAILABLE');
    }
    const rows = (await jobs.segments(id, { state: 'ready' })).filter(row => row.text);
    if (!rows.length) throw problem('当前没有可导出的文字。', 409, 'TRANSCRIPTION_EXPORT_UNAVAILABLE');
    const omitted = job.failed || job.total > job.processed;
    const suffix = omitted ? '-部分结果' : '';
    const body = format === 'txt' ? rows.map(row => row.text).join('\n\n')
        : (format === 'vtt' ? 'WEBVTT\n\n' : '') + rows.map((row, index) => {
            const line = row.text.replace(/[\s\u2028\u2029]+/gu, ' ');
            const content = format === 'vtt'
                ? line.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
                : line.replaceAll('-->', '→');
            const range = `${timecode(row.start_ms, format === 'srt')} --> ${timecode(row.end_ms, format === 'srt')}`;
            return `${index + 1}\n${range}\n${content}`;
        }).join('\n\n') + '\n';
    return { name: `${job.filename.replace(/\.[^.]+$/, '')}${suffix}.${format}`, body };
}

async function dictionary(user, reviewStatus, query = {}) {
    if (reviewStatus && !isSuperAdmin(user)) throw problem('仅系统管理员可以管理共享词条。', 403, 'TRANSCRIPTION_TERM_FORBIDDEN');
    const page = paging(query);
    const language = textField(query.language, '词条语言', 12, { optional: true });
    if (language && !['zh-CN', 'auto', 'yue-HK'].includes(language)) throw problem('词条语言无效。');
    // 兼容旧工作台一次加载全部个人词条的调用。
    if (query.page == null && query.limit == null) page.limit = 250;
    return { ...await terms.list(user.id, reviewStatus, { ...page, language }), page: page.page, limit: page.limit };
}

async function dictionaryAction(user, id, actionName) {
    const key = positiveNumber(id, '词条编号');
    let changed;
    if (actionName === 'disable') changed = await terms.disable(user.id, key);
    else {
        if (!isSuperAdmin(user)) throw problem('仅系统管理员可以审核共享词条。', 403, 'TRANSCRIPTION_TERM_FORBIDDEN');
        if (!['shared', 'rejected', 'disabled'].includes(actionName)) throw problem('共享词条审核结论无效。');
        changed = await terms.decide(user.id, key, actionName);
    }
    if (!changed) throw problem('词条不存在、已处理或无权操作。', 404, 'TRANSCRIPTION_TERM_NOT_FOUND');
}

async function cleanupUpload(file) {
    if (file?.path) await rm(file.path, { force: true }).catch(() => {});
}

module.exports = { capabilities, submit, list, detail, segmentPage, edit, history, action, preview, exported, dictionary,
    dictionaryAction, cleanupUpload };
