'use strict';

const { randomUUID } = require('node:crypto');
const { getRequestContext } = require('./request-context');
const { logger } = require('../logger');

// 仅保存本进程仍持有的调用。禁止保存请求正文、模型配置、用户对象或连接地址。
const active = new Map();
const bySignal = new WeakMap();
const instance = randomUUID().slice(0, 8);
const WARNING_MS = 10 * 60000;
const CRITICAL_MS = 30 * 60000;
const alertThresholds = [WARNING_MS, CRITICAL_MS];
const sources = new Map(Object.entries({
    chat: '对话', openai: '对外补全', agent: '智能体', agent_planner: '智能体规划',
    agent_planner_streaming: '智能体流式规划', agent_summary: '任务总结', chat_verification: '任务核验',
    chat_intent: '意图判断', chat_title: '生成标题', chat_compaction: '历史压缩', chat_mcp: '工具规划',
    chat_review: '动作审查', memory: '记忆抽取', model_capability_probe: '模型能力验证',
    chat_video_probe: '视频验证', ppt_master_engine: 'PPT 历史制稿（已退役）', ppt_master_preflight: 'PPT 历史预检（已退役）',
    ppt_blueprint: 'PPT 蓝图策划', ppt_page: 'PPT 页面填槽', ppt_plan: 'PPT 视觉规划', ppt_review: 'PPT 视觉检查',
    presentation_outline: 'PPT 大纲', presentation_storyline: 'PPT 故事线',
    official_writing: '公文写作', knowledge_evaluation: '知识库评测', knowledge_wiki_compile: '知识库编译',
    policy_review: '制度审查', workflow: '工作流', application: '应用中心', 'apps.mindmaps': '思维导图',
    agent_llm_node: '工作流模型节点', agent_delegate: '任务委派', agent_review: '内容校对', agent_learning: '经验提取',
    agent_judge: '独立裁判', data_analysis_semantic_batch: '分批语义分析', data_analysis_semantic_summary: '分析报告',
    knowledge_ask: '知识问答', presentation_slides: 'PPT 页面生成', presentation_rewrite: 'PPT 页面改写'
}));
// 来源由服务端业务入口指定，不能从 HTTP 请求体选择排队策略。
const auxiliarySources = new Set(['chat_title', 'chat_intent', 'memory', 'chat_review', 'agent_learning',
    'model_capability_probe', 'chat_video_probe']);
const backgroundSources = new Set(['chat_compaction', 'knowledge_evaluation', 'knowledge_wiki_compile',
    'data_analysis_semantic_batch', 'data_analysis_semantic_summary', 'policy_review', 'chat_verification']);
function modelQueueClass(source, background) {
    if (auxiliarySources.has(source)) return 'auxiliary';
    if (background || backgroundSources.has(source) || /^(ppt_|presentation_)/.test(source)) return 'background';
    return 'interactive';
}

function label(source) {
    if (sources.has(source)) return sources.get(source);
    if (/^agent_llm_/.test(source)) return '工作流模型节点';
    if (/^agent_/.test(source)) return '智能体';
    if (/^presentation_/.test(source)) return 'PPT 制作';
    if (/^knowledge_|^rag_/.test(source)) return '知识问答';
    if (/analysis|financial/.test(source)) return '数据分析';
    if (/regulation/.test(source)) return '法规问答';
    return '模型调用';
}

function view(item, now) {
    const inferenceMs = item.sentAt == null ? 0 : Math.max(0, now - item.sentAt);
    return {
        id: item.id, modelId: item.modelId, modelName: item.modelName, userId: item.userId, username: item.username, displayName: item.displayName,
        taskId: item.taskId, purpose: item.purpose, page: item.page, stage: item.stage, queueClass: item.queueClass, stream: item.stream,
        startedAt: item.start, queueMs: Math.max(0, (item.admittedAt ?? now) - item.start), inferenceMs,
        lastDataMs: item.lastData == null ? null : Math.max(0, now - item.lastData),
        severity: inferenceMs >= CRITICAL_MS ? 'critical' : inferenceMs >= WARNING_MS ? 'warning' : 'normal'
    };
}

async function recordAlert(item, thresholdMs, now) {
    const data = view(item, now);
    const critical = thresholdMs === CRITICAL_MS;
    // 沿用现有观测事件和告警通道，不把用户名、任务内容或地址写入告警。
    await require('./observability').recordObservabilityEvent({
        type: 'model', source: 'model_request_' + item.modelId, severity: critical ? 'critical' : 'warning',
        message: critical ? '模型请求已持续 30 分钟，请检查端点运行状态' : '模型请求已持续 10 分钟，仍在等待完成',
        durationMs: data.inferenceMs, thresholdMs,
        details: { instance, requestId: item.id, modelId: item.modelId, purpose: item.purpose, queueMs: data.queueMs, stage: item.stage }
    });
}

// 同一请求只安排一次唤醒。有效输出只推迟静默截止，不能重置累计推理时长。
function checkDeadlines(item) {
    if (!active.has(item.id)) return;
    const now = Date.now();
    const elapsed = Math.min(now, item.stallAt) - item.sentAt;
    // 回调可能延迟跨过多档。先按顺序提交所有到期事件，不等待数据库或告警通道返回。
    while (item.nextAlert < alertThresholds.length && elapsed >= alertThresholds[item.nextAlert]) {
        const thresholdMs = alertThresholds[item.nextAlert++];
        void recordAlert(item, thresholdMs, now).catch(error => {
            logger.warn({ code: error?.code, requestId: item.id, thresholdMs }, '写入模型等待提示失败');
        });
    }
    if (now >= item.stallAt) {
        item.stall.onStall(item.id);
        return;
    }
    const nextAlertAt = item.sentAt + (alertThresholds[item.nextAlert] ?? Infinity);
    const next = Math.min(nextAlertAt, item.stallAt);
    if (!Number.isFinite(next)) return;
    item.timer = setTimeout(() => checkDeadlines(item), next - now);
    item.timer.unref?.();
}

function trackModelRequest(model, { signal: parent, user, source, taskId, page, background = false, stall = null } = {}) {
    const controller = new AbortController();
    const signal = parent ? AbortSignal.any([controller.signal, parent]) : controller.signal;
    const context = getRequestContext();
    const task = String(taskId || context.runId || '');
    const item = {
        id: randomUUID(), start: Date.now(), queueClass: modelQueueClass(source, background), stage: 'global', stream: null, controller,
        timer: null, nextAlert: 0, stall, stallAt: Infinity,
        userId: Number(user?.id || context.userId) || null, username: String(user?.username || '').slice(0, 80),
        displayName: String(user?.display_name || user?.displayName || user?.nickname || '').slice(0, 80),
        modelId: Number(model?.id) || null, modelName: String(model?.name || model?.model_name || '').slice(0, 96),
        purpose: label(source), taskId: /^[\w.:-]{1,128}$/.test(task) ? task : '',
        page: Number.isSafeInteger(page) && page > 0 ? page : null
    };
    const unregisterModelCall = () => {
        if (!active.delete(item.id)) return;
        bySignal.delete(signal);
        signal.removeEventListener('abort', unregisterModelCall);
        clearTimeout(item.timer);
    };
    item.finish = unregisterModelCall;
    active.set(item.id, item);
    bySignal.set(signal, item);
    signal.addEventListener('abort', unregisterModelCall, { once: true });
    if (signal.aborted) unregisterModelCall();
    return {
        signal, queueClass: item.queueClass, finish: unregisterModelCall,
        progress() {
            if (Number.isFinite(item.stallAt)) item.stallAt = Date.now() + stall.timeoutMs;
        },
        stopWaiting() { item.stallAt = Infinity; }
    };
}

function modelQueueStage(signal, stage) {
    const item = bySignal.get(signal);
    if (!item) return;
    item.stage = stage;
    item.admittedAt = stage === 'preparing' ? Date.now() : null;
}

function modelRequestSent(signal, stream) {
    const item = bySignal.get(signal);
    if (!item) return;
    item.stage = 'waiting';
    item.stream = Boolean(stream);
    if (item.sentAt != null) return;
    item.sentAt = Date.now();
    item.admittedAt ??= item.sentAt;
    if (item.stall) item.stallAt = item.sentAt + item.stall.timeoutMs;
    checkDeadlines(item);
}

function modelRequestFinished(signal) {
    bySignal.get(signal)?.finish();
}

function modelDataReceived(signal) {
    const item = bySignal.get(signal);
    if (!item) return;
    item.stage = 'streaming';
    item.lastData = Date.now();
}

// 任务所有者只能读取自己当前任务的等待提示，不能看到其他请求或管理员操作编号。
function taskQueueMessage(user, taskId) {
    if (!user?.id || !taskId) return '';
    let first, count = 0;
    for (const item of active.values()) {
        if (item.userId !== Number(user.id) || item.taskId !== String(taskId) || item.queueClass !== 'background') continue;
        if (item.stage !== 'global' && item.stage !== 'endpoint') continue;
        first ||= item;
        count++;
    }
    if (!first) return '';
    const seconds = Math.floor(Math.max(0, Date.now() - first.start) / 1000);
    const elapsed = seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒';
    const subject = count > 1 ? count + ' 个模型请求' : first.page ? '第 ' + first.page + ' 页' : '模型请求';
    return subject + '正在排队，' + (count > 1 ? '最长' : '') + '已等待 ' + elapsed + '。有空闲名额后自动继续。';
}

function listModelRequests(requestedPage = 1) {
    const now = Date.now();
    const rows = Array.from(active.values(), item => view(item, now));
    rows.sort((a, b) => b.inferenceMs - a.inferenceMs || b.queueMs - a.queueMs);
    const limit = 10;
    const page = Math.max(1, Math.min(Math.max(1, Math.ceil(rows.length / limit)), Math.floor(Number(requestedPage)) || 1));
    const queued = rows.filter(row => row.stage === 'global' || row.stage === 'endpoint').length;
    const warnings = rows.filter(row => row.severity !== 'normal').length;
    return { instance, total: rows.length, queued, warnings, page, limit, rows: rows.slice((page - 1) * limit, page * limit) };
}

function stopModelRequest(id) {
    const item = active.get(id);
    if (!item) return null;
    const stopped = view(item, Date.now());
    item.controller.abort(Object.assign(new Error('管理员已停止本次模型请求。'), {
        code: 'MODEL_ADMIN_STOPPED', status: 409, statusCode: 409, expose: true
    }));
    return stopped;
}

function adminStop(signal) {
    return signal?.aborted && signal.reason?.code === 'MODEL_ADMIN_STOPPED' ? signal.reason : null;
}

module.exports = { trackModelRequest, modelQueueStage, modelRequestSent, modelDataReceived, modelRequestFinished, taskQueueMessage, listModelRequests, stopModelRequest, adminStop };
