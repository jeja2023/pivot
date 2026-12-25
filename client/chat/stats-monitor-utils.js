/* 系统监控与可观测性辅助函数（拆自 stats-monitor.js） */




function renderMonitorEndpointLists(endpoints = {}) {
    const runtimeEndpoints = Array.isArray(endpoints.runtime) ? endpoints.runtime : [];
    const listEls = Array.from(document.querySelectorAll('.js-monitor-endpoint-list'));
    const legacyEl = document.getElementById('monitor-endpoint-list');
    if (legacyEl && !listEls.includes(legacyEl)) listEls.push(legacyEl);
    if (listEls.length === 0) return;

    const isEndpointWarning = item => item.monitor?.status === 'unreachable'
        || Number(item.circuitOpenMs || 0) > 0
        || Number(item.consecutiveFailures || 0) > 0;
    const sortedEndpoints = [...runtimeEndpoints].sort((a, b) => Number(isEndpointWarning(b)) - Number(isEndpointWarning(a)));

    const html = sortedEndpoints.length
        ? sortedEndpoints.map(item => {
            const concurrencyStatus = item.concurrency || {};
            const circuit = Number(item.circuitOpenMs || 0) > 0 ? ` · 熔断 ${formatMsDuration(item.circuitOpenMs)}` : '';
            const failures = Number(item.consecutiveFailures || 0) > 0 ? ` · 失败 ${formatMetricNumber(item.consecutiveFailures)}` : '';
            const modelNames = (item.models || []).map(model => model.name).filter(Boolean).slice(0, 3).join('、') || item.name || item.host;
            const detail = `${describeEndpointMonitor(item.monitor)} · 并发 ${formatMetricNumber(concurrencyStatus.active)}/${formatMetricNumber(concurrencyStatus.max)} · 排队 ${formatMetricNumber(concurrencyStatus.queued)}${failures}${circuit}`;
            const warningClass = item.monitor?.status === 'unreachable' || Number(item.circuitOpenMs || 0) > 0 ? ' is-warning' : '';
            const locBadge = item.isLocal
                ? '<span class="monitor-endpoint-badge is-local">本地</span>'
                : '<span class="monitor-endpoint-badge is-remote">远端</span>';
            return `<div class="monitor-endpoint${warningClass}">
                <div class="monitor-row">
                    <span title="${escapeHtml(item.host || item.key)}">${locBadge}${escapeHtml(modelNames)}</span>
                    <strong>${escapeHtml(item.host || item.key)}</strong>
                </div>
                <div class="monitor-empty">${escapeHtml(detail)}</div>
            </div>`;
        }).join('')
        : '<div class="monitor-empty">暂无模型端点运行数据</div>';

    listEls.forEach(el => { PivotSafeHtml.setHtml(el, html); });
}

const formatMetricNumber = (value, digits = 0) => Number(value || 0).toLocaleString(undefined, {
    maximumFractionDigits: digits,
    minimumFractionDigits: digits
});
const formatBytes = (bytes) => {
    const value = Number(bytes) || 0;
    if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
    if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
    if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${value} B`;
};
const formatDuration = (seconds) => {
    const value = Number(seconds) || 0;
    const days = Math.floor(value / 86400);
    const hours = Math.floor((value % 86400) / 3600);
    const minutes = Math.floor((value % 3600) / 60);
    if (days > 0) return `${days}天 ${hours}小时`;
    if (hours > 0) return `${hours}小时 ${minutes}分钟`;
    return `${minutes}分钟`;
};

const formatMsDuration = (milliseconds) => {
    const value = Math.max(0, Number(milliseconds) || 0);
    if (value >= 60000) return `${Math.ceil(value / 60000)} 分钟`;
    if (value >= 1000) return `${Math.ceil(value / 1000)} 秒`;
    return `${Math.ceil(value)} ms`;
};

const formatObservabilityDuration = (milliseconds) => {
    const value = Math.max(0, Number(milliseconds) || 0);
    if (value >= 60000) return `${(value / 60000).toFixed(1)} min`;
    if (value >= 1000) return `${(value / 1000).toFixed(1)} s`;
    return `${Math.ceil(value)} ms`;
};

const observabilityTypeLabels = {
    model: '模型',
    sql: 'SQL',
    rag: '知识库',
    http: '接口',
    system: '系统'
};

const observabilitySeverityLabels = {
    info: '提示',
    warning: '预警',
    critical: '严重'
};

const formatHealthStatus = (status) => {
    if (status === 'ok') return '正常';
    if (status === 'degraded') return '需关注';
    if (status === 'error') return '异常';
    return '未知';
};

const formatMaintenanceTime = (value) => value ? formatDateToCN(value) : '尚未成功';

const describeEndpointMonitor = (monitor = {}) => {
    if (!monitor.configured) return '未配置健康探针';
    const latency = monitor.latencyMs !== null && monitor.latencyMs !== undefined
        ? ` · ${formatMetricNumber(monitor.latencyMs)} ms`
        : '';
    if (monitor.status === 'unreachable') return `探针不可达${latency}`;
    if (monitor.status === 'degraded') return `探针异常${latency}`;
    return `${monitor.status || 'ok'}${latency}`;
};

const ROUTE_NAME_MAP = {
    // 认证与授权
    '/api/auth/login': '用户登录验证',
    '/api/auth/register': '新用户注册',
    '/api/auth/me': '获取个人账户信息',
    '/api/auth/logout': '安全退出登录',
    '/api/auth/keys': 'API 密钥管理',
    '/api/auth/config': '获取认证配置',
    '/api/auth/refresh': '刷新身份令牌',
    
    // 对话核心
    '/api/chat': 'AI 对话请求',
    '/api/chat/completions': 'AI 对话流式补全',
    '/api/sessions': '会话列表管理',
    '/api/sessions/tags/list': '获取会话标签汇总',
    '/api/sessions/search/content': '全局消息全文搜索',
    '/api/sessions/:id': '获取/更新指定会话',
    '/api/sessions/:id/export': '导出对话记录 CSV',
    '/api/sessions/:id/pin': '置顶/取消置顶会话',
    '/api/sessions/:id/archive': '归档/恢复会话记录',
    '/api/sessions/:id/tags': '批量更新会话标签',
    '/api/sessions/:id/system-prompt': '设置会话系统提示词',
    '/api/messages': '获取历史消息流水',
    '/api/messages/:id': '物理删除单条消息',
    '/api/chat/title': '智能生成会话标题',
    '/api/chat/clear': '清空对话历史',
    
    // 用量与报表
    '/api/stats/usage': '个人用量统计',
    '/api/stats/details': '个人用量明细',
    '/api/stats/trend': '个人用量趋势',
    '/api/stats/report': '报表分析数据',
    '/api/stats/report/export': '导出审计报表 CSV',
    '/api/stats/monitor-summary': '系统实时监控数据',
    '/api/stats/ops-summary': '运营后台汇总数据',
    
    // 管理员专享
    '/api/admin/users': '全站用户账号管理',
    '/api/admin/users/export': '导出全站用户 CSV',
    '/api/admin/users/import': '批量导入用户数据',
    '/api/admin/users/:id': '更新/删除指定用户',
    '/api/admin/users/:id/password': '管理员重置用户密码',
    '/api/admin/users/:id/messages': '查询用户输入输出记录',
    '/api/admin/users/:id/messages/export': '导出用户输入输出记录 CSV',
    '/api/admin/logs': '全量审计日志检索',
    '/api/admin/logs/export': '导出全量审计 CSV',
    '/api/stats/admin/usage': '全局多维度用量汇总',
    '/api/stats/admin/details': '全站消息流监控流水',
    '/api/stats/admin/trend': '全站每日流量趋势',
    
    // 模型管理
    '/api/models': '模型列表获取与增删',
    '/api/models/test': '端点连接稳定性测试',
    '/api/models/fetch-remote': '远程模型列表探测',
    '/api/models/:id': '更新/删除指定模型',
    '/api/models/:id/key': '解密查看模型密钥',
    
    // 附件与文件
    '/api/upload': '附件文件上传',
    '/api/attachments': '获取附件资源列表',
    '/api/attachments/:id': '附件资源读取/下载',
    
    // RAG 知识库
    '/api/rag/knowledge': '知识库文档管理',
    '/api/rag/query': '知识库语义检索测试',
    '/api/rag/status': 'RAG 引擎状态检测',
    
    // OpenAI 兼容网关 (v1)
    '/v1/chat/completions': 'OpenAI 接口兼容补全',
    '/v1/models': 'OpenAI 兼容模型列表',
    
    // 系统配置与健康
    '/api/health': '服务健康状态检测',
    '/api/metrics': '监控指标导出 (Prometheus)',
    '/api/settings': '系统与个人基础设置',
    '/api/admin/settings/visits': '记录系统设置菜单访问',
    '/api/apps/:appid/visits': '记录应用访问',
    '/api/admin/settings/load-failures': '记录设置加载异常',
    '/api/admin/settings': '修改系统全局策略',
    '/api/settings/password': '用户自主修改密码',
    '/api/settings/default-model': '设置个人默认模型',
    '/api/settings/rag': 'RAG 检索增强参数配置',

    // 本机设备、连接器与受控交付
    '/api/events': '实时事件推送流',
    '/api/events/channels': '实时频道消息推送',
    '/api/events/streaming/:runid': '获取任务实时进度',
    '/api/agents/metrics': '获取智能体运行指标',
    '/api/agents/runtime': '获取智能体运行状态',
    '/api/agents/notifications': '刷新智能体通知',
    '/api/apps/catalog': '刷新应用目录',
    '/api/apps/mindmaps/:id/sync': '同步思维导图',
    '/api/apps/presentations/:id/sync-state': '检查演示文稿更新',
    '/api/apps/presentations/:id/presence': '更新演示文稿在线状态',
    '/api/apps/presentations/native/documents/:id/presence': '更新原稿在线状态',
    '/api/mcp/helper/touch': '续期本机助手配对',
    '/api/mcp/helper/challenge': '验证本机助手身份',
    '/api/mcp/helper/channel': '本机助手通信',
    '/api/agents/local-devices': '本机设备管理',
    '/api/agents/local-devices/challenge': '本机设备身份挑战',
    '/api/agents/local-devices/:deviceid/attest': '本机设备身份证明',
    '/api/agents/local-devices/:deviceid/revoke': '撤销本机设备授权',
    '/api/agents/local-devices/:id': '本机设备管理',
    '/api/agents/deliveries': '本机交付意图管理',
    '/api/agents/deliveries/claim': '本机交付任务领取',
    '/api/admin/compliance/jobs': '合规审计包任务管理',
    '/api/admin/compliance/jobs/:id': '删除合规审计包',
    '/api/admin/compliance/jobs/:id/download': '下载合规审计包',
    '/api/agents/runs': '智能体任务管理',
    '/api/agents/runs/:id': '智能体任务详情',
    '/api/workflows': '工作流管理',
    '/api/tools/invoke': '工具库手动执行工具',
    '/api/tools/catalog': '获取可用工具目录',
    '/api/tools/search': '检索可用工具',
    '/api/apps/ocr/jobs': '文字识别任务处理',
    '/api/apps/pdf/jobs': 'PDF 处理任务',
    '/api/apps/transcription/jobs': '音视频转写任务',
    '/api/settings/ppt-master': 'PPT Master 服务配置（已退役）',
    '/api/settings/ocr': 'OCR 服务配置',
    '/api/settings/speech': '语音识别服务配置',
    '/api/mcp': '工具服务配置管理',
    '/api/mcp/local-device/heartbeat': '本机设备心跳',
    '/api/mcp/local-device/tasks/next': '本机设备任务获取',
    '/api/mcp/local-device/connector/heartbeat': '本机连接器心跳',
    '/api/mcp/local-device/connector/status': '本机连接器状态查询',
    '/api/mcp/local-device/connector/tasks/claim': '本机连接器任务领取',

    // 公告、应用与版本信息
    '/api/announcements/active': '获取当前生效公告',
    '/api/announcements/history': '获取历史公告',
    '/api/announcements/public': '获取登录页公告',
    '/api/announcements/:id/read': '标记公告已读',
    '/api/announcements/:id/ack': '确认公告',
    '/api/announcements/:id/dismiss': '关闭公告提醒',
    '/api/apps/presentations/:id': '读取指定演示文稿',
    '/version.json': '获取客户端版本信息',
    'unmatched': '未匹配请求',
    
    // 核心静态资源
    '/': '系统主入口',
    '/chat': '对话主界面',
    '/chat/': '对话主界面',
    '/chat.html': '对话主界面',
    '/chat/chat.html': '对话主界面',
    '/chat/config.js': '前端基础配置脚本',
    '/chat/ui.js': '界面交互逻辑脚本',
    '/chat/auth.js': '前端认证逻辑脚本',
    '/chat/admin.js': '管理后台逻辑脚本',
    '/chat/admin-settings.js': '管理员设置脚本',
    '/chat/admin-stealth.js': '客户端独占隐身模式设置脚本',
    '/chat/admin-skill-signing.js': '组织 Skill 签名密钥设置脚本',
    '/chat/admin-memory-ui.js': '长期记忆界面交互与浮层提示脚本',
    '/stats.js': '统计分析核心脚本',
    '/chat/render.js': '消息渲染逻辑脚本',
    '/chat/render-charts.js': '图表渲染脚本',
    '/chat/render-messages.js': '消息内容渲染脚本',
    '/chat/message-virtualizer.js': '长会话消息虚拟滚动脚本',
    '/chat/engine-local-mcp-bridge.js': '对话桌面连接器脚本',
    '/chat/engine.js': '对话引擎逻辑脚本',
    '/chat/engine-streaming.js': '对话流式处理脚本',
    '/chat/engine-attachments.js': '对话附件处理脚本',
    '/chat/engine-mcp-tools.js': '对话 MCP 工具脚本',
    '/chat/engine-sessions.js': '会话引擎脚本',
    '/chat/engine-default-model.js': '默认模型保存脚本',
    '/chat/sidebar.js': '侧边栏逻辑脚本',
    '/chat/sidebar-search.js': '侧边栏搜索脚本',
    '/chat/workspace-accessibility.js': '工作区可访问性焦点管理脚本',
    '/chat/app.js': '程序主入口脚本',
    '/chat/app-workspaces.js': '工作区切换脚本',
    '/chat/apps-model-selector.js': '应用中心独立模型选择脚本',
    '/chat/apps-workbench-core.js': '应用中心工作区脚本（核心/状态）',
    '/chat/apps-workbench-editor.js': '应用中心工作区脚本（编辑/版式）',
    '/chat/apps-workbench-proofread.js': '应用中心工作区脚本（校对/导出）',
    '/chat/apps-workbench-ai.js': '应用中心工作区脚本（AI 调用）',
    '/chat/apps-workbench-rewrite.js': '应用中心工作区脚本（流式改写）',
    '/chat/apps-workbench-pdf-preview.js': '应用中心工作区脚本（PDF 页面预览）',
    '/chat/apps-workbench-export.js': '应用中心工作区脚本（导出 DOCX/MD/PDF）',
    '/chat/apps-workbench-rag.js': '应用中心工作区脚本（知识库检索/入口）',
    '/chat/apps-workbench-data-analysis.js': '应用中心工作区脚本（数据分析）',
    '/chat/announcements-admin.js': '公告管理脚本',
    '/chat/models-actions.js': '模型管理动作脚本',
    '/chat/dag-core.js': 'DAG 基础脚本',
    '/chat/dag-render.js': 'DAG 渲染脚本',
    '/chat/dag-interaction.js': 'DAG 交互脚本',
    '/chat/dag-toolbar-tools.js': 'DAG 工具元数据脚本',
    '/chat/dag-toolbar-db.js': 'DAG 数据库辅助脚本',
    '/chat/dag-toolbar.js': 'DAG 工具栏脚本',
    '/chat/dag-toolbar-field-overrides.js': 'DAG 字段覆盖脚本',
    '/chat/dag-toolbar-fields.js': 'DAG 字段辅助脚本',
    '/chat/dag-wizard-db.js': 'DAG 向导数据库脚本',
    '/chat/dag-query-builder.js': 'DAG 可视化查询脚本',
    '/chat/dag-wizard-input.js': 'DAG 向导输入脚本',
    '/chat/dag-wizard-fields.js': 'DAG 向导字段脚本',
    '/chat/dag-wizard-special-fields.js': 'DAG 向导专用字段脚本',
    '/chat/dag-wizard-report-assist.js': 'DAG 向导报表辅助脚本',
    '/chat/dag-wizard-stats.js': 'DAG 向导统计脚本',
    '/chat/dag-readiness.js': 'DAG 可运行性检查脚本',
    '/chat/dag-empty-canvas.js': 'DAG 空画布引导脚本',
    '/chat/dag-inspector-special-fields.js': 'DAG 检查器专用字段脚本',
    '/chat/dag-inspector-json-editor.js': 'DAG 检查器高级参数脚本',
    '/chat/dag-inspector-runtime-actions.js': 'DAG 检查器运行动作脚本',
    '/chat/dag-wizard.js': 'DAG 向导主脚本',
    '/chat/dag-variable-picker.js': 'DAG 变量选择器脚本',
    '/chat/dag-timeline-waterfall.js': 'DAG 甘特瀑布图脚本',
    '/chat/dag-governance.js': 'DAG 治理体检脚本',
    '/chat/dag-inspector.js': 'DAG 检查器脚本',
    '/chat/agent-workflow-library.js': '工作流库脚本',
    '/chat/agent-workflow-versions.js': '工作流版本脚本',
    '/chat/agent-workflow-editor.js': '工作流编辑桥接脚本',
    '/chat/agent-workflow-core.js': '工作流状态与抽屉脚本',
    '/chat/agent-workflow-runners.js': '工作流运行与发布脚本',
    '/chat/agent-workflows.js': '工作流工作台入口脚本',
    '/chat/agent-workflow-schedules.js': '工作流计划任务脚本',
    '/chat/agent-run-renderers.js': '智能体运行渲染脚本',
    '/chat/agent-run-utils.js': '智能体运行工具脚本',
    '/chat/agent-run-tool-labels.js': '智能体工具标签脚本',
    '/chat/agent-run-embed-renderers.js': '智能体嵌入结果渲染脚本',
    '/chat/agent-run-step-renderers.js': '智能体步骤渲染脚本',
    '/chat/agent-run-visuals.js': '智能体可视化脚本',
    '/chat/agent-run-loaders.js': '智能体运行加载脚本',
    '/chat/agent-run-trace-view.js': '智能体运行追踪脚本',
    '/chat/agent-run-diagnostics.js': '智能体运行诊断脚本',
    '/chat/agent-delegation-role-policies-ui.js': '智能体协作角色策略脚本',
    '/chat/agent-lifecycle-hook-packages-ui.js': '智能体生命周期 Hook 包脚本',
    '/chat/agent-acceptance-evidence-ui.js': '智能体五分验收证据模板脚本',
    '/chat/agent-run-detail.js': '智能体运行详情脚本',
    '/chat/agent-run-realtime.js': '智能体实时刷新脚本',
    '/chat/agent-run-actions.js': '智能体运行操作脚本',
    '/chat/agent-runs-list.js': '智能体运行列表脚本',
    '/chat/agent-templates.js': '智能体模板脚本',
    '/chat/agent-schedules.js': '智能体计划任务脚本',
    '/chat/agent-artifacts.js': '智能体产物脚本',
    '/chat/mcp-workbench-common.js': 'MCP 工作台通用脚本',
    '/chat/mcp-workbench-local-auth.js': 'MCP 本机授权中心脚本',
    '/chat/mcp-workbench-credentials.js': 'MCP 安全凭据管理脚本',
    '/chat/mcp-workbench-form.js': 'MCP 工作台表单脚本',
    '/chat/mcp-workbench-main.js': 'MCP 工作台主脚本',
    '/chat/rag-format.js': 'RAG 格式脚本',
    '/chat/rag-graph-layout.js': 'RAG 图布局脚本',
    '/chat/rag-graph-render.js': 'RAG 图渲染脚本',
    '/chat/rag-graph-ui.js': 'RAG 图交互脚本',
    '/chat/rag-graph-controller.js': 'RAG 图控制脚本',
    '/chat/rag-documents-panels.js': 'RAG 文档面板脚本',
    '/chat/rag-documents.js': 'RAG 文档脚本',
    '/chat/stats-monitor-utils.js': '监控页辅助脚本',
    '/chat/stats-monitor.js': '监控页主脚本',
    '/chat/styles/core.css': '聊天基础样式入口',
    '/chat/styles/workspaces.css': '工作区样式入口',
    '/chat/styles/workspaces/apps.css': '应用中心工作区样式',
    '/chat/styles/sessions-prompts.css': '会话与工作区样式入口',
    '/chat.css': '界面主样式表',
    '/common/styles/theme.css': '全局主题样式',
    '/common/styles/layout.css': '通用布局样式',
    '/chat/chat.css': '对话模块专属样式'
};

function describeMonitorRoute(routePath) {
    const raw = String(routePath || '').trim();
    if (!raw) return '';
    const key = raw.split('?')[0].trim().toLowerCase();
    const normalizedKey = key.length > 1 ? key.replace(/\/+$/, '') : key;
    const htmlNormalizedKey = normalizedKey.endsWith('.html') ? normalizedKey.replace(/\.html$/, '') : normalizedKey;
    const direct = ROUTE_NAME_MAP[key] || ROUTE_NAME_MAP[normalizedKey] || ROUTE_NAME_MAP[htmlNormalizedKey] || ROUTE_NAME_MAP[raw.toLowerCase()];
    if (direct) return direct;
    if (key.startsWith('/common/vendor/')) return '第三方组件库资源';
    if (key.startsWith('/uploads/')) return '用户上传附件流';
    if (key.startsWith('/chat/styles/') && key.endsWith('.css')) return `聊天样式 · ${raw.replace(/^\/chat\/styles\//i, '')}`;
    if (key.startsWith('/chat/') && key.endsWith('.js')) return `聊天脚本 · ${raw.replace(/^\/chat\//i, '')}`;
    if (key.startsWith('/chat/') && key.endsWith('.css')) return `聊天样式 · ${raw.replace(/^\/chat\//i, '')}`;
    if (key.startsWith('/common/styles/') && key.endsWith('.css')) return `公共样式 · ${raw.replace(/^\/common\/styles\//i, '')}`;
    if (key.startsWith('/api/')) return '未登记的业务接口';
    if (key.startsWith('/')) return '未登记的静态资源';
    return '未匹配请求';
}
