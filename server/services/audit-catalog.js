'use strict';

// 按注册模板选择业务名称，不使用 URL 实参或请求正文生成文案。
const routes = {
    '/api/auth/login': ['用户登录验证', '账号认证'],
    '/api/auth/refresh': ['刷新身份令牌', '账号认证'],
    '/api/mcp/local-device/connector/heartbeat': ['本机连接器心跳', '本机助手连接'],
    '/api/mcp/local-device/connector/tasks/claim': ['领取本机连接器任务', '本机助手连接'],
    '/api/apps/:appId/visits': ['访问应用', '应用中心'],
    '/api/admin/settings/visits': ['记录设置菜单访问', '系统设置'],
    '/api/admin/settings/load-failures': ['记录设置加载异常', '系统设置'],
    '/api/admin/settings': ['修改系统设置', '系统设置'],
    '/api/admin/settings/memory': ['修改长期记忆相似度阈值', '长期记忆'],
    '/api/settings': ['读取设置', '系统设置'],
    '/api/stats/model-requests': ['查阅模型请求', '系统监控'],
    '/api/stats/monitor-summary': ['查阅系统监控', '系统监控'],
    '/api/stats/ops-summary': ['查阅数据概览', '数据概览'],
    '/api/stats/usage': ['查阅用量统计', '用量审计'],
    '/api/stats/details': ['查阅用量明细', '用量审计'],
    '/api/stats/report': ['查阅用量报表', '用量审计'],
    '/api/stats/api-call-logs': ['查阅接口调用日志', 'API 接入'],
    '/api/admin/users/:id/sessions': ['查阅用户会话列表', '用户管理'],
    '/api/admin/users/import': ['导入用户', '用户管理'],
    '/api/admin/users/export': ['导出用户', '用户管理'],
    '/api/admin/settings/runtime': ['修改系统运行配置', '全局参数'],
    '/api/admin/users/registration': ['修改开放注册设置', '用户管理'],
    '/api/admin/users/:id/messages': ['查阅用户会话记录', '用户管理'],
    '/api/admin/users/:id/attachments': ['查阅用户附件', '用户管理'],
    '/api/admin/users/:id/password': ['重置密码', '用户管理'],
    '/api/admin/logs': ['查阅审计日志', '审计日志'],
    '/api/admin/logs/export': ['导出审计日志', '审计日志'],
    '/api/models/:id/status': ['修改模型状态', '模型配置'],
    '/api/models/test': ['测试模型连接', '模型配置'],
    '/api/models/fetch-remote': ['拉取模型列表', '模型配置'],
    '/api/settings/embedding': ['修改个人向量模型配置', '模型配置'],
    '/api/settings/password': ['修改密码', '账号安全'],
    '/api/settings/default-model': ['修改默认模型', '模型配置'],
    '/api/settings/ocr-test': ['测试 OCR 服务', '应用服务'],
    '/api/settings/embedding-models': ['拉取向量模型列表', '模型配置'],
    '/api/memories/jobs/retry': ['重试长期记忆提取任务', '长期记忆'],
    '/api/memories/jobs/cleanup': ['清理长期记忆提取任务', '长期记忆'],
    '/api/memories/evaluations/run': ['运行长期记忆评测', '长期记忆'],
    '/api/memories/:id/status': ['更新长期记忆状态', '长期记忆'],
    '/api/admin/compliance/jobs/:id/download': ['下载合规包', '合规审计包'],
    '/api/capabilities/packages/:key': ['更新工具包状态', '工具策略'],
    '/api/capabilities/packages/:key/tools/:tool': ['更新工具治理', '工具策略'],
    '/api/agents/local-devices/:deviceId/attest': ['验证本机设备身份', '本机设备管理'],
    '/api/agents/deliveries/:id/confirm': ['确认文件交付', '本机文件交付'],
    '/api/agents/deliveries/:id/fail': ['报告交付失败', '本机文件交付'],
    '/api/agents/deliveries/claim': ['领取交付任务', '本机文件交付'],
    '/api/agents/deliveries/reclaim': ['回收交付租约', '本机文件交付']
};
const resources = {
    users: '用户', memories: '长期记忆', models: '模型', sessions: '对话', announcements: '公告',
    attachments: '附件', keys: '接口密钥', workflows: '工作流', schedules: '计划任务', runs: '智能体任务',
    deliveries: '文件交付任务', 'local-devices': '本机设备', prompts: '角色与规范'
};
const verbs = { GET: '查阅', POST: '创建', PUT: '修改', PATCH: '调整', DELETE: '删除' };
const jobNames = { ocr: '文字识别任务', 'pdf-tools': 'PDF 处理任务', transcription: '音视频转写任务', 'document-processing': '文档处理任务' };
const actions = { cancel: '取消', retry: '重试', reprocess: '再次处理', outputs: '导出' };
// 业务读取只登记固定路由，不保存搜索词、文档正文、文件地址或查询参数。
const appReads = {
    'regulations/documents/search': '检索法规条文',
    'regulations/search/hybrid': '混合检索法规条文',
    'regulations/documents/:id': '查看法规文档',
    'regulations/documents/:id/diff': '比对法规版本',
    'regulations/documents/:id/change-impact': '查看法规变更影响',
    'regulations/documents/:id/citation-graph': '查看法规引用图谱',
    'regulations/documents/:id/versions/:versionId/source': '查看法规原件',
    'regulations/documents/:id/versions/:versionId/source-preview': '预览法规原件',
    'regulations/articles/:articleId/similar': '查看相似条文',
    'official-writing/documents/:clientId': '查看公文草稿',
    'mindmaps/:id': '打开思维导图',
    'mindmaps/:id/versions/:versionId': '查看思维导图历史版本',
    'presentations/:id': '打开演示文稿',
    'presentations/:id/versions/:version': '查看演示文稿历史版本',
    'presentations/native/documents/:id': '打开 PPT 原稿',
    'data-analysis/datasets/:id': '查看数据集',
    'data-analysis/views/:viewId': '查看分析视图',
    'data-analysis/dashboards/:dashboardId': '查看仪表盘',
    'data-analysis/models/:modelId': '查看数据模型',
    'data-analysis/transactions/:id': '查看分析事务',
    'data-analysis/async-queries/:jobId/export-content': '导出分析查询结果',
    'ocr/jobs/:id/fields': '提取文字识别字段',
    'pdf-tools/jobs/:id/preflight': '查看 PDF 预检结果',
    'pdf-tools/jobs/:id/sources/:fileId/preview': '预览 PDF 编排原件',
    'transcription/jobs/:id/segments/:ordinal/revisions': '查看转写修订记录'
};

const modelActions = {
    draft: '保存数据模型草稿', publish: '发布数据模型', archive: '归档数据模型', rollback: '回退数据模型版本',
    checks: '校验数据模型', 'node-preview': '预览建模节点', 'node-datasets': '生成建模数据集',
    'data-refresh': '刷新数据模型', 'review-requests': '申请模型审核', sharing: '修改数据模型共享设置'
};

function describeEvent(route, method) {
    const named = routes[route];
    if (named) return { action: named[0], feature: named[1] };
    const appPath = route.startsWith('/api/apps/') ? route.slice('/api/apps/'.length) : '';
    const model = /^data-analysis\/models\/:modelId(?:\/([\w-]+))?$/.exec(appPath);
    const modeling = model ? { feature: '数据建模', objectType: 'analysis_model' } : {};
    if (method === 'GET' && Object.hasOwn(appReads, appPath)) {
        return { ...modeling, action: appReads[appPath], auditRead: true };
    }
    if (model && method !== 'GET') {
        return { ...modeling, action: modelActions[model[1]] || verbs[method] + '数据模型', auditWrite: true };
    }
    const job = /^(ocr|pdf-tools|transcription|document-processing)\/jobs(?:\/:id)?(?:\/(cancel|retry|reprocess|outputs))?$/.exec(appPath);
    if (job) return { action: (actions[job[2]] || verbs[method]) + jobNames[job[1]],
        detailRead: method === 'GET' && appPath.endsWith('/jobs/:id'),
        objectType: job[1] === 'transcription' ? 'transcription_jobs' : 'document_jobs' };
    const resource = /^\/api\/(?:admin\/|auth\/|agents\/)?([\w-]+)(?:\/:id)?$/.exec(route)?.[1];
    if (Object.hasOwn(resources, resource)) return { action: verbs[method] + resources[resource] };
    return {};
}

function deliveryReceipt(intent, reused) {
    const state = intent.state;
    const [action, result] = {
        delivered: ['确认文件交付', 'success'], failed: ['文件交付失败', 'failed'],
        pending: ['文件交付等待重试', 'pending'], cancelled: ['取消文件交付', 'cancelled']
    }[state] || ['记录文件交付回执', 'unknown'];
    return { action, details: '交付编号 ' + intent.id + (reused ? '（复用已有回执）' : ''),
        options: { objectType: 'delivery', objectId: intent.id, runId: intent.run_id, actorType: 'device', result } };
}

module.exports = { describeEvent, deliveryReceipt };
