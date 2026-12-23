'use strict';

const { currentRequestText, currentUserText, isPlanOnlyRequest } = require('./chat-request-constraints');
const { requestedPresentationFormats } = require('./task-display-title');

const APPLICATIONS = Object.freeze({
    mindmaps: { title: '思维导图', tool: 'viz.mindmap', capability: 'viz.render', format: 'svg',
        note: '读取原始材料后，用 viz.mindmap 创建可编辑的节点树并交付 SVG。' },
    'official-writing': { title: '公文写作', tool: 'official_writing.create', capability: 'document.render', format: 'docx',
        note: '读取原始材料后，用 official_writing.create 保存可编辑公文初稿并导出 DOCX。事实、发文字号、日期与单位名称缺失时保留待补充项。' },
    ocr: { title: '文字识别', tool: 'chat_document.ocr', capability: 'document.render', fileJob: true,
        note: '用 chat_document.ocr 将本轮已授权的一份 PDF 或图片提交到文字识别。作业状态和下载由对话持续显示，任务登记只表示已提交。' },
    'pdf-tools': { title: 'PDF 工具', tool: 'chat_document.pdf', capability: 'document.render', fileJob: true,
        note: '根据用户要求，用 chat_document.pdf 处理本轮已授权的附件。合并按上传顺序；缺少页码或旋转角度时询问。作业状态和下载由对话持续显示，任务登记只表示已提交。' }
});

function inferChatApplication(prompt) {
    const text = currentRequestText(prompt);
    if (requestedPresentationFormats(text).length) return '';
    if (isPlanOnlyRequest(prompt) || /怎么|如何|教程|示例|是什么|只.{0,8}(?:方案|步骤|大纲)|(?:不要|不用|无需|别|暂不|不必|不需要)[^，,。！？；;\n]{0,16}(?:导图|脑图|公文|识别|OCR|PDF|起草|合并|拆分|处理|输出)/iu.test(text)) return '';
    if (/(?:制作|生成|创建|整理成|画|做).{0,36}(?:思维导图|脑图|导图)/u.test(text)) return 'mindmaps';
    if (/(?:起草|撰写|写|生成|制作).{0,32}(?:公文|会议通知|发文通知|请示|通报|会议纪要|复函)(?:\s|[，。！!]|$)/u.test(text)) return 'official-writing';
    const attachmentHeader = String(prompt).split(/\n---\s*\n【参考文档/)[0];
    if (!/(?:!\[|\[附件[:：])[^\n]*\]\(\/uploads\//u.test(attachmentHeader)) return '';
    if (/(?:合并|拆分|旋转|提取|可搜索|可检索).{0,32}\bPDF\b|\bPDF\b.{0,18}(?:合并|拆分|旋转|提取)/iu.test(text)
        || (/\/uploads\/[^\s)]+\.pdf(?:[?#)]|$)/iu.test(attachmentHeader) && /(?:合并|拆分|旋转).{0,20}(?:附件|文件)/u.test(text))) return 'pdf-tools';
    if (/(?:识别|提取).{0,30}(?:扫描件|图中|图里|图片|文字)|\bOCR\b/iu.test(text)) return 'ocr';
    return '';
}

function selectedApplicationDecision(application, prompt) {
    if (isPlanOnlyRequest(prompt) || /(?:不要|不用|无需|先别|暂不)(?:实际|直接)?(?:制作|生成|识别|处理|起草|转成|合并|拆分|旋转)/u.test(currentRequestText(prompt))) {
        return { action: 'plan_only', reasonCode: 'explicit_plan_only' };
    }
    if (application === 'ocr' && /可(?:搜索|检索)\s*PDF/iu.test(currentRequestText(prompt))) application = 'pdf-tools';
    const app = APPLICATIONS[application];
    const objective = currentUserText(prompt);
    if (!objective) return { action: 'clarify', question: `请说明${app.title}的处理要求，或上传所需附件。`, reasonCode: 'application_input_missing' };
    const deliverable = app.fileJob ? `可在对话查看进度和结果的${app.title}作业` : `可编辑的${app.title}及可下载文件`;
    return { action: 'agent_run', intent: 'delegate', nextAction: 'create_agent_run', reasonCode: 'selected_chat_application', application,
        objective: `${app.title}：${objective}`, delegated: true, confidence: 1, deliverables: [deliverable],
        requiredCapabilities: ['agent.execute', 'conversation.read_source', app.capability], acceptance: { artifactRequired: Boolean(app.format) } };
}

async function assertChatApplicationEnabled(application, db) {
    const apps = await require('./app-availability').getAppAvailability(db);
    if (!apps.some(app => app.id === application && app.enabled)) throw Object.assign(new Error('该应用已关闭，请联系系统管理员。'),
        { status: 403, code: 'APP_DISABLED', expose: true });
}

module.exports = { APPLICATIONS, inferChatApplication, selectedApplicationDecision, assertChatApplicationEnabled };
