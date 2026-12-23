'use strict';

const { sanitizeUserVisibleText } = require('../llm');

const EVENT_TYPES = Object.freeze([
    'run.status_changed', 'run.paused', 'run.resumed', 'run.completed',
    'tool.requested', 'tool.started', 'tool.completed', 'tool.failed', 'tool.denied', 'tool.replayed',
    'sandbox.denied', 'transaction.denied', 'transaction.effect_staged',
    'approval.requested', 'approval.granted', 'approval.rejected', 'approval.auto_reviewed',
    'control.message_sent', 'control.message_acknowledged',
    'workspace.progress', 'workspace.change_summary', 'workspace.next'
]);
const STATUS_LABELS = Object.freeze({
    queued: '等待执行', planning: '正在安排执行步骤', running: '正在处理任务', executing: '正在执行操作',
    observing: '正在检查操作结果', diagnosing: '正在检查异常原因', replanning: '正在调整处理方案',
    resuming: '正在恢复任务', verifying: '正在核验结果', needs_input: '任务有待处理事项',
    approval_required: '等待操作授权', waiting_approval: '等待审批决定', awaiting_approval: '等待审批决定',
    awaiting_commit: '等待确认提交外部操作', completed: '任务已完成', completed_with_errors: '任务完成，部分步骤有异常',
    partial: '任务部分完成', error: '任务执行失败', failed: '任务执行失败', cancelled: '任务已停止', deleted: '任务不可用'
});
const TOOL_LABELS = Object.freeze({
    'terminal.runtime': '执行工作区操作', 'workspace.read': '读取工作区文件', 'workspace.list': '查看工作区文件',
    'workspace.patch': '修改工作区文件', 'workspace.install': '预检离线依赖', 'workspace.test': '运行隔离代码测试',
    'workspace.analyze': '分析工程关联', 'workspace.git_conflicts': '查看 Git 冲突',
    'workspace.git_sync': '同步主工作区提交', 'workspace.git_resolve': '解决工作树文本冲突',
    'agent.code': '执行受控代码', 'agent.python': '运行数据分析', 'agent.llm': '分析资料',
    'agent.delegate': '处理子任务', 'agent.skill_search': '查找可用技能', 'agent.skill_describe': '读取技能说明',
    'system.observe': '检查运行环境', 'tool.search': '查找可用工具', 'tool.describe': '读取工具说明',
    'tools.search': '查找可用工具', 'tools.describe': '读取工具说明', 'tools.execute': '执行已选工具',
    'workflow.approval': '请求操作确认', 'workflow.delay': '等待指定时间', 'workflow.foreach': '处理多项数据',
    'document.render': '生成结果文档', 'artifact.render': '生成结果文件', 'artifact.deliver': '交付结果文件',
    'chat_document.ocr': '提交文字识别', 'chat_document.pdf': '提交 PDF 处理', 'official_writing.create': '保存公文初稿', 'viz.mindmap': '创建思维导图',
    'presentation.design_info': '读取 PPT 模板与布局', 'presentation.create': '制作演示文稿', 'presentation.export': '导出演示文稿'
});

const PHASE_TITLES = Object.freeze({
    queued: '任务排队等待', planning: '安排执行步骤', running: '处理任务', executing: '执行操作',
    observing: '检查操作结果', diagnosing: '排查异常原因', replanning: '调整处理方案',
    resuming: '恢复任务执行', verifying: '核验执行结果', needs_input: '查看待处理事项',
    approval_required: '等待操作授权', waiting_approval: '提交审批决定', awaiting_approval: '提交审批决定',
    awaiting_commit: '等待确认外部操作', completed: '任务已完成', completed_with_errors: '任务完成（部分步骤异常）',
    partial: '任务部分完成', error: '任务执行失败', failed: '任务执行失败', cancelled: '任务已停止', deleted: '任务不可用'
});

function parseObject(value) {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    try { const parsed = JSON.parse(String(value || '{}')); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}; } catch (_) { return {}; }
}

function safeTaskText(value, limit = 320) {
    return sanitizeUserVisibleText(String(value ?? ''))
        .replace(/<think\b[^>]*>[\s\S]*?(?:<\/think>|$)/gi, '')
        .replace(/\b(?:Bearer\s+|sk-)[A-Za-z0-9_.\-/+]{8,}/gi, '[凭据已隐藏]')
        .replace(/((?:password|passwd|secret|token|api[_-]?key|authorization|cookie|credential)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[已隐藏]')
        .replace(/\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s<>]+/gi, '[连接信息已隐藏]')
        .replace(/\bhttps?:\/\/[^\s<>]+/gi, url => url.replace(/\/\/[^/@\s]+:[^/@\s]+@/, '//[凭据已隐藏]@').replace(/[?#].*$/, ''))
        .replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\r\n<>"|]+/g, '[本机路径]')
        .replace(/\/(?:home|root|Users|tmp|var|srv|opt|mnt)\/[^\s<>"']+/g, '[执行环境路径]')
        .trim().slice(0, limit);
}

const localTitles = new Map([
    ...require('./local-browser-connector-tools').localBrowserToolDefinitions({ sessions: true }),
    ...require('./local-blender-tools').blenderDefinitions()
].map(tool => ['mcp.0.' + tool.name, tool.title]));

function toolLabel(tool = '', input = {}) {
    const name = String(tool);
    if (name === 'terminal.runtime') return ({ read: '读取文件', list: '查看文件', write: '写入文件', exec: '运行命令' })[input.action] || TOOL_LABELS[name];
    if (localTitles.has(name)) return localTitles.get(name);
    if (TOOL_LABELS[name]) return TOOL_LABELS[name];
    if (/^(?:local\.|desktop\.|browser\.local)/.test(name)) return '执行本机操作';
    if (/browser/.test(name)) return '操作浏览器';
    if (/^(?:mcp\.\d+\.)?db\./.test(name)) return '查询业务数据';
    if (/search/.test(name)) return '检索相关资料';
    if (/read|fetch|get|list/.test(name)) return '读取所需资料';
    if (/render|export|artifact|document/.test(name)) return '生成结果文件';
    return '执行工具操作';
}

function executionLocation(tool = '', plan = {}) {
    if (/^(?:mcp\.0\.)?workspace\.(?:test|install)$/.test(tool)) return '我的电脑（断网容器）';
    if (/^mcp\.0\.(?:workspace|blender|browser)\./.test(tool)) return '我的电脑';
    if (/^(?:workspace\.|local\.|desktop\.)/.test(tool) || /local.*browser|browser.*local/.test(tool)) return '我的电脑';
    if (tool === 'terminal.runtime' || plan.sandboxRequired === true) return '隔离执行环境';
    if (/^mcp\./.test(tool) || /^api\.operation\./.test(tool)) return '外部服务';
    return '服务器';
}

function approvalSummary(pending) {
    const value = parseObject(pending);
    if (!value.tool) return null;
    const input = parseObject(value.input);
    const fields = [];
    for (const key of ['action', 'command', 'filename', 'fileName', 'format', 'deviceId', 'url']) {
        if (typeof input[key] === 'string') fields.push({ label: ({ action: '操作', command: '命令', filename: '文件', fileName: '文件', format: '格式', deviceId: '设备', url: '目标站点' })[key],
            value: key === 'command' && !/^[\w.-]{1,80}$/.test(input[key]) ? '完整命令请在任务详情中查看' : safeTaskText(input[key], 160) });
    }
    const singleUse = value.singleUse === true || /^mcp\.0\.(?:browser|blender)\./.test(value.tool);
    if (singleUse) {
        if (input.bindingId || input.binding_id) fields.push({ label: '通知渠道', value: safeTaskText(input.bindingId || input.binding_id, 120) });
        if (input.method) fields.push({ label: '请求方法', value: safeTaskText(input.method, 16) });
        if (input.subject) fields.push({ label: '通知主题', value: safeTaskText(input.subject, 120) });
        for (const [name, label] of Object.entries({ browserId: '浏览器', tabId: '标签', key: '按键', state: '目标状态', expectedText: '预期新提示',
            objectName: '网格', view: '视角', lighting: '灯光', metallic: '金属度', roughness: '粗糙度', shape: '形状', dimensions: '尺寸', location: '位置', rotation: '旋转角度', color: '颜色' })) {
            if (input[name] !== undefined) fields.push({ label, value: safeTaskText(String(input[name]), 160) });
        }
        if (Array.isArray(input.parts)) fields.push({ label: '物体数量', value: String(1 + input.parts.length) });
        if (input.still?.camera && /^mcp\.0\.blender\.(create|render)$/.test(value.tool)) {
            const still = input.still;
            fields.unshift({ label: value.tool.endsWith('.create') ? '另存 .blend 工程' : '当前机位静帧',
                value: require('./blender-still').stillLabel(still) });
            fields.push({ label: '相机位置', value: safeTaskText(String(still.camera.position), 100) },
                { label: '目标点', value: safeTaskText(String(still.camera.target), 100) },
                { label: '垂直视场角', value: String(still.camera.fov) + '°' },
                { label: '裁剪范围', value: [still.camera.near, still.camera.far].join(' ～ ') },
                { label: '灯光', value: { studio: '摄影棚', soft: '柔光', contrast: '高对比' }[still.lighting] });
        }
        if (Array.isArray(input.cutters)) fields.push({ label: '圆柱布尔工具', value: safeTaskText(JSON.stringify(input.cutters), 360) });
        if (input.sourceDigest) fields.push({ label: '原场景摘要', value: safeTaskText(input.sourceDigest, 64) });
        if (input.target) fields.push({ label: '目标元素', value: safeTaskText(JSON.stringify(input.target), 240) });
        if (input.value !== undefined) fields.push({ label: '写入内容', value: String(input.value).length + ' 个字符，执行前请在本机核对' });
    }
    if (/^mcp\.0\.workspace\./.test(value.tool)) {
        if (input.worktreeName || input.name) fields.push({ label: '工作树', value: safeTaskText(input.worktreeName || input.name, 64) });
        if (input.branch) fields.push({ label: '分支', value: safeTaskText(input.branch, 120) });
        if (input.path) fields.push({ label: '项目路径', value: safeTaskText(input.path, 240) });
        if (Array.isArray(input.args)) fields.push({ label: '检查参数', value: safeTaskText(JSON.stringify(input.args), 400) });
        for (const change of (Array.isArray(input.changes) ? input.changes : []).slice(0, 32)) {
            fields.push({ label: '拟修改文件', value: safeTaskText([change?.path, change?.to].filter(Boolean).join(' → '), 500) });
        }
    } else if (input.path || input.filePath || input.cwd) fields.push({ label: '文件范围', value: '受控授权目录内，完整范围可在任务详情中查看' });
    if (!/^mcp\.0\.workspace\./.test(value.tool) && Array.isArray(input.args)) fields.push({ label: '命令参数', value: `共 ${input.args.length} 项，完整内容可在任务详情中查看` });
    const stillTitle = input.still && ({ 'mcp.0.blender.render': '渲染本机静帧', 'mcp.0.blender.create': '另存静帧工程' })[value.tool];
    const title = stillTitle || (value.tool !== 'terminal.runtime' && /[\u3400-\u9fff]/.test(String(value.title || '')) ? safeTaskText(value.title, 80) : toolLabel(value.tool, input));
    return { ...(value.projectRead ? { projectRead: true } : {}), ...(singleUse ? { singleUse } : {}), title, location: executionLocation(value.tool), fields,
        requestedAt: value.requestedAt || null, expiresAt: value.expiresAt || null,
        binding: { inputHash: String(value.inputHash || require('./agent-approval-grants').approvalInputHash(input)), key: String(value.key || ''), requestedAt: value.requestedAt || '' } };
}

function presentTaskEvent(row) {
    const payload = parseObject(row.payload);
    const type = String(row.event_type || '');
    if (!EVENT_TYPES.includes(type)) return null;
    const tool = String(payload.tool || '');
    const base = { id: `event:${row.id}`, seq: Number(row.event_seq), type, step: Number(row.step_index || 0),
        at: row.created_at, title: '', status: 'completed' };
    if (type === 'workspace.next') return { ...base, kind: 'workspace_next', title: safeTaskText(payload.plan, 360) };
    if (type === 'workspace.progress') {
        const stage = safeTaskText(payload.stage, 40);
        const title = ({ investigate: '核对项目', modify: '修改文件', test: '运行测试', install: '检查依赖', read: '读取文件',
            search: '搜索代码', tree: '创建工作树', review: '核对差异', material: '读取附件' })[stage];
        if (typeof title !== 'string') return null;
        const exit = Number.isInteger(payload.exit) ? '退出码 ' + payload.exit : '';
        return { ...base, kind: 'workspace_progress', stage, title, tree: safeTaskText(payload.tree, 64), revision: payload.revision,
            ...(Number.isSafeInteger(payload.commandAttempt) && payload.commandAttempt > 0 ? { commandAttempt: payload.commandAttempt } : {}),
            groupId: safeTaskText(payload.groupId, 90), note: safeTaskText(payload.note, 480),
            attempt: Math.max(1, Number(payload.attempt || 1)), operationId: safeTaskText(payload.receiptId || base.id, 96), files: (Array.isArray(payload.files) ? payload.files : []).map(p => safeTaskText(p, 240)),
            operation: safeTaskText(payload.operation, 600), detail: [exit, safeTaskText(payload.hint, 220)].filter(Boolean).join(' · '),
            status: ['failed','uncertain','partial'].includes(payload.status) ? payload.status : 'completed',
            durationMs: Number.isFinite(payload.durationMs) ? Math.max(0, payload.durationMs) : null,
            location: ['test','install'].includes(stage) ? '本机断网容器' : stage === 'material' ? '服务器' : '我的电脑' };
    }
    if (type === 'workspace.change_summary') return { ...base, kind: 'workspace_change_summary',
        title: '本轮已涉及 ' + Number(payload.count) + ' 个文件' + (payload.externalEdits ? '，含外部修改' : '') };
    if (/^(?:tool\.|sandbox\.denied|transaction\.)/.test(type)) {
        const statuses = { 'tool.requested': 'preparing', 'tool.started': 'running', 'tool.completed': 'completed',
            'tool.replayed': 'reused', 'transaction.effect_staged': 'staged', 'tool.denied': 'denied', 'sandbox.denied': 'denied', 'transaction.denied': 'denied' };
        const attempt = Math.max(1, Number(payload.attempt || 1));
        // 旧事件仍保留原错误码。只从受控文案表恢复原因，避免直接展示设备返回的路径或诊断。
        const chain = type === 'tool.failed' && payload.errorCode?.startsWith?.('LOCAL_WORKSPACE_')
            && (!payload.chain || payload.chain.reasonCode === 'TOOL_EXECUTION_FAILED')
            ? require('./tool-chain-status').failureStage({ code: payload.errorCode }) : payload.chain;
        return { ...base, kind: 'tool', operationId: `${String(payload.operationKey || payload.traceOperationId || base.id)}:attempt:${attempt}`, attempt,
            title: tool !== 'terminal.runtime' && /[\u3400-\u9fff]/.test(String(payload.toolTitle || '')) ? safeTaskText(payload.toolTitle, 80) : toolLabel(tool, { action: payload.action }),
            location: executionLocation(tool, parseObject(payload.executionPlan)),
            status: payload.outcomeMayBeUncertain ? 'uncertain' : statuses[type] || 'failed', durationMs: Math.max(0, Number(payload.durationMs || 0)),
            chain: chain ? { stage: safeTaskText(chain.stage, 40), status: safeTaskText(chain.status, 40), reasonCode: safeTaskText(chain.reasonCode, 100) } : undefined,
            detail: payload.outcomeMayBeUncertain ? '操作结果尚未确认，请核实后再决定是否重试。'
                : chain ? safeTaskText(chain.message, 240)
                : safeTaskText(payload.errorMessage || payload.resultSummary || (type === 'tool.replayed' ? '复用已完成结果，未重复执行。' : type === 'transaction.effect_staged' ? '已准备外部操作，尚未提交执行。' : '')) };
    }
    if (type.startsWith('approval.')) return { ...base, kind: 'approval',
        title: ({ 'approval.requested': '已请求操作授权', 'approval.granted': '操作授权已确认', 'approval.rejected': '用户拒绝了操作', 'approval.auto_reviewed': '已通过受控操作检查' })[type],
        status: type === 'approval.requested' ? 'waiting' : type === 'approval.rejected' ? 'rejected' : 'completed' };
    if (type.startsWith('control.')) return { ...base, kind: 'control', detail: safeTaskText(payload.publicInstruction, 500),
        title: type === 'control.message_sent' ? (payload.messageType === 'steer' ? '已收到补充要求，将在下一次规划前处理' : '已收到任务控制指令') : payload.mode === 'applied' ? '已应用补充要求' : '任务补充或控制指令已处理' };
    if (type === 'run.status_changed' && payload.from && payload.to === payload.from) return null;
    const status = String(payload.to || '');
    return { ...base, kind: 'phase', title: PHASE_TITLES[status] || STATUS_LABELS[status] || '任务状态已更新',
        status: ['error', 'failed'].includes(status) ? 'failed' : status === 'cancelled' ? 'cancelled' : 'completed' };
}

function presentLegacyStep(step) {
    const type = String(step.type || '');
    const output = parseObject(step.output);
    const code = String(step.output_code || output.code || '').trim();
    const chain = code ? require('./tool-chain-status').failureStage({ code }) : null;
    return { id: `step:${step.id}`, seq: 0, legacyStepId: Number(step.id), kind: type === 'tool' ? 'tool' : 'phase',
        operationId: `legacy:${step.id}`, title: type === 'tool' ? toolLabel(step.tool_name)
            : type === 'plan' ? '已生成执行安排' : type === 'approval' ? '操作授权记录' : '任务处理记录',
        status: ['error', 'failed'].includes(step.status) ? 'failed' : 'completed',
        durationMs: Math.max(0, Number(step.duration_ms || 0)), at: step.completed_at || step.created_at,
        location: type === 'tool' ? executionLocation(step.tool_name) : '', detail: chain?.message || '', ...(chain ? { chain } : {}) };
}

module.exports = { EVENT_TYPES, STATUS_LABELS, parseObject, safeTaskText, toolLabel, executionLocation, approvalSummary, presentTaskEvent, presentLegacyStep };
