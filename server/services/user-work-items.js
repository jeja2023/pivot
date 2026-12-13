'use strict';

const { createCipheriv, createDecipheriv, createHmac, randomBytes } = require('node:crypto');
const repository = require('../repositories/user-work-items');
const { getAppAvailability } = require('./app-availability');
const { batchInspectRunKnowledgeAccess } = require('./knowledge-run-access');
const { formatAgentStatus } = require('./agent-validators');
const { taskDisplayTitle } = require('./task-display-title');
const { logger } = require('../logger');

const JOB_TYPES = ['ocr', 'pdf-tools', 'transcription'];
const LABELS = Object.freeze({ needs_review: '待复核', partial_success: '部分完成', failed: '处理失败',
    processing: '处理中', queued: '排队中', unavailable: '结果不可用', unconfirmed: '暂无法确认作业状态',
    cancelled: '已取消', completed: '已完成' });
const PRIORITY = ['needs_review', 'failed', 'partial_success', 'processing', 'queued', 'unconfirmed', 'unavailable', 'cancelled', 'completed'];
const BATCH_SIZE = 32;
const SCAN_LIMIT = 192;

function invalidSearch() {
    return Object.assign(new Error('任务搜索条件或分页位置无效，请重新搜索。'), { status: 400, code: 'WORK_ITEM_SEARCH_INVALID' });
}

function cursorKey() {
    return createHmac('sha256', process.env.JWT_SECRET).update('pivot-user-work-item-cursor-v1').digest();
}

function cursorScope(user, search) {
    return Buffer.from(JSON.stringify([String(user.id), search, 'updated_at_desc']));
}

function readCursor(token, scope) {
    if (token === undefined) return null;
    if (typeof token !== 'string' || !/^[a-zA-Z0-9_-]{40,1024}$/.test(token)) throw invalidSearch();
    try {
        const content = Buffer.from(token, 'base64url');
        if (content.toString('base64url') !== token) throw invalidSearch();
        const cipher = createDecipheriv('aes-256-gcm', cursorKey(), content.subarray(0, 12));
        cipher.setAAD(scope);
        cipher.setAuthTag(content.subarray(12, 28));
        return JSON.parse(Buffer.concat([cipher.update(content.subarray(28)), cipher.final()]).toString('utf8'));
    } catch (_) {
        throw invalidSearch();
    }
}

function writeCursor(position, scope) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', cursorKey(), nonce);
    cipher.setAAD(scope);
    const content = Buffer.concat([cipher.update(JSON.stringify(position)), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), content]).toString('base64url');
}

function activeJobApps(apps) {
    return new Map(apps.filter(app => app.enabled && JOB_TYPES.includes(app.id)).map(app => [app.id, app.name]));
}

function fileReferences(row) {
    if (row.source_file_ids === null || row.source_file_ids === undefined) return [];
    try {
        const value = JSON.parse(row.source_file_ids);
        if (!Array.isArray(value) || value.length > 20) return null;
        const ids = value.map(String);
        return ids.every(id => /^\d{1,19}$/.test(id) && BigInt(id) <= 9223372036854775807n) ? ids : null;
    } catch (_) { return null; }
}

async function inspectJobs(user, candidates, runIds, apps) {
    const rows = await repository.getLiveJobs(user.id, candidates, runIds, [...apps.keys()]);
    const refs = rows.map(fileReferences);
    const allIds = [...new Set(refs.flatMap(ids => ids || []))];
    const live = new Set((await repository.getLiveFileIds(user.id, allIds)).map(row => String(row.id)));
    return rows.filter((row, index) => refs[index]?.every(id => live.has(id)));
}

function jobProgress(row) {
    const status = row.effective_status;
    if (row.item_type !== 'transcription' && status === 'completed' && !row.output_ready) return 'unavailable';
    return Object.hasOwn(LABELS, status) ? status : 'unconfirmed';
}

function asJob(row, apps) {
    const app = apps.get(row.item_type);
    const status = jobProgress(row);
    return { kind: 'job', id: row.item_id, title: row.title || '未命名作业',
        meta: `${app} · ${LABELS[status]}`, status, statusText: LABELS[status], domainStatus: row.domain_status,
        updatedAt: row.updated_at, actionable: row.actionable || status === 'needs_review',
        target: { type: 'job', app: row.item_type, id: row.item_id } };
}

function groupJobs(rows) {
    const groups = new Map();
    for (const row of rows) {
        if (!row.parent_id || !row.session_current) continue;
        if (!groups.has(row.parent_id)) groups.set(row.parent_id, []);
        groups.get(row.parent_id).push(row);
    }
    return groups;
}

function getRunWorkProgress(run, jobs, apps, unavailable = false) {
    if (run.knowledgeAccess?.current === false) {
        return { status: 'unavailable', statusText: '资料来源不可用', domainStatus: run.status };
    }
    if (jobs?.length) {
        // 同一状态优先打开最近更新的作业。对外状态只使用已经过复核的子项。
        const selected = PRIORITY.map(status => jobs.find(job => jobProgress(job) === status)).find(Boolean);
        const job = asJob(selected, apps);
        const runTime = run.updated_at || run.created_at;
        const updatedAt = !runTime || Date.parse(jobs[0].updated_at) > Date.parse(runTime) ? jobs[0].updated_at : runTime;
        return { status: job.status, statusText: job.statusText, actionable: job.actionable, updatedAt, domainStatus: run.status, target: job.target };
    }
    const application = run.chat_application || run.metadata?.chatBridge?.application;
    if (run.status === 'completed' && JOB_TYPES.includes(application)) {
        const status = unavailable ? 'unconfirmed' : 'unavailable';
        return { status, statusText: unavailable ? LABELS[status] : '作业不可用', domainStatus: run.status };
    }
    return { status: run.status, statusText: formatAgentStatus(run.status), domainStatus: run.status };
}

function asRun(run, jobs, apps) {
    const progress = getRunWorkProgress(run, jobs, apps);
    const type = run.schedule_id ? '计划任务' : run.run_mode === 'dag' ? '工作流任务' : '自主任务';
    const model = run.model_name || (run.run_mode === 'dag' ? '工作流编排' : '未指定模型');
    const app = apps.get(progress.target?.app);
    return { kind: 'run', id: run.id, title: taskDisplayTitle(run.title || run.goal) || '未命名任务',
        target: { type: 'run', id: run.id }, updatedAt: run.updated_at || run.created_at, ...progress,
        meta: `${app || `${type} · ${model}`} · ${progress.statusText}` };
}

async function listCandidates(user, options) {
    try {
        return await repository.listCandidates(user.id, options);
    } catch (error) {
        logger.warn({ code: error.code }, '工作项投影暂不可读，回退业务记录');
        return repository.listCandidates(user.id, { ...options, liveOnly: true });
    }
}

function matches(title, search) {
    return !search || String(title || '').toLowerCase().includes(search.toLowerCase());
}

function key(item) { return `${item.item_type}:${item.item_id}`; }

function hasRunMatch(run, search) {
    return [run.title, run.goal, run.model_name].some(value => matches(value, search));
}

function searchAnchor(run, matchingJobs, runMatches) {
    const firstJob = matchingJobs[0];
    if (!runMatches) return firstJob ? key(firstJob) : null;
    const runKey = `run:${run.id}`;
    if (!firstJob || firstJob.order_time === null) return runKey;
    if (run.order_time === null || BigInt(firstJob.order_time) > BigInt(run.order_time)) return key(firstJob);
    return runKey;
}

async function authorizedRuns(user, ids) {
    const runs = await repository.getRuns(user.id, ids);
    const access = await batchInspectRunKnowledgeAccess(runs.map(run => run.id), user);
    return new Map(runs.filter(run => access.get(run.id)?.current).map(run => [run.id, run]));
}

async function inspectSearchBatch(user, candidates, search, apps) {
    const runIds = candidates.filter(item => item.item_type === 'run').map(item => item.item_id);
    const jobs = await inspectJobs(user, candidates.filter(item => item.item_type !== 'run'), runIds, apps);
    const ids = [...new Set([...runIds, ...jobs.filter(job => job.session_current).map(job => job.parent_id).filter(Boolean)])];
    const visibleRuns = await authorizedRuns(user, ids);
    const groups = groupJobs(jobs);
    const visibleJobs = new Map(jobs.map(job => [key(job), job]));
    return candidates.map(item => {
        const job = visibleJobs.get(key(item));
        const run = visibleRuns.get(item.item_type === 'run' ? item.item_id : job?.session_current ? job.parent_id : '');
        if (run) {
            const children = groups.get(run.id) || [];
            const matched = children.filter(child => matches(child.title, search));
            const runMatches = hasRunMatch(run, search);
            if (key(item) !== searchAnchor(run, matched, runMatches)) return null;
            return asRun(run, runMatches ? children : matched, apps);
        }
        return job && matches(job.title, search) ? asJob(job, apps) : null;
    });
}

async function searchWorkItems(user, options = {}) {
    const { query = '', limit = '20', cursor } = options;
    if (typeof query !== 'string' || query.length > 160 || query.includes('\0')
        || !['string', 'number'].includes(typeof limit) || !/^(?:[1-9]|[1-4]\d|50)$/.test(String(limit))) throw invalidSearch();
    const search = query.trim();
    const scope = cursorScope(user, search);
    let after = readCursor(cursor, scope);
    const apps = activeJobApps(await getAppAvailability());
    const data = [];
    for (let scanned = 0; scanned < SCAN_LIMIT; scanned += BATCH_SIZE) {
        const candidates = await listCandidates(user, { types: [...apps.keys()], search, after, limit: BATCH_SIZE, includeRuns: true });
        if (!candidates.length) return { data, nextCursor: null };
        const verified = await inspectSearchBatch(user, candidates, search, apps);
        for (const [index, item] of candidates.entries()) {
            if (verified[index] && data.length >= Number(limit)) return { data, nextCursor: writeCursor(after, scope) };
            if (verified[index]) data.push(verified[index]);
            after = { at: item.cursor_at, type: item.item_type, id: item.item_id };
        }
        if (candidates.length < BATCH_SIZE) return { data, nextCursor: null };
    }
    return { data, nextCursor: writeCursor(after, scope) };
}

async function loadRecentJobs(user, runs, catalog, limit) {
    const apps = activeJobApps(catalog || []);
    if (!apps.size) return { jobs: [], runs: new Map(), additionalRuns: [], apps, unavailable: !catalog };
    const runIds = runs.filter(run => run.knowledgeAccess?.current !== false).map(run => run.id);
    const knownRuns = new Set(runs.map(run => run.id));
    const visibleRuns = new Set(runIds);
    const additionalRuns = [];
    const jobs = [];
    const groups = new Map();
    let after;
    try {
        for (let scanned = 0; scanned < SCAN_LIMIT && jobs.length < limit; scanned += BATCH_SIZE) {
            const page = await listCandidates(user, { types: [...apps.keys()], search: '', after, limit: BATCH_SIZE, includeRuns: false });
            const checked = await inspectJobs(user, page, scanned === 0 ? runIds : [], apps);
            const byGroup = groupJobs(checked);
            const missing = [...byGroup.keys()].filter(id => !knownRuns.has(id));
            const verified = await authorizedRuns(user, missing);
            for (const id of missing) knownRuns.add(id);
            for (const [id, run] of verified) { visibleRuns.add(id); additionalRuns.push(run); }
            for (const [id, children] of byGroup) if (visibleRuns.has(id)) groups.set(id, children);
            const byKey = new Map(checked.map(job => [key(job), job]));
            for (const item of page) {
                const job = byKey.get(key(item));
                if (job && !(job.session_current && visibleRuns.has(job.parent_id))) jobs.push(asJob(job, apps));
            }
            if (page.length < BATCH_SIZE) break;
            const last = page.at(-1);
            after = { at: last.cursor_at, type: last.item_type, id: last.item_id };
        }
        return { jobs: jobs.slice(0, limit), runs: groups, additionalRuns, apps, unavailable: false };
    } catch (error) {
        logger.warn({ code: error.code }, '首页作业状态暂不可读');
        return { jobs: [], runs: new Map(), additionalRuns: [], apps, unavailable: true };
    }
}

module.exports = { getRunWorkProgress, loadRecentJobs, searchWorkItems };
