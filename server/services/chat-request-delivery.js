'use strict';

const { currentRequestText, currentUserText, isPlanOnlyRequest } = require('./chat-request-constraints');
const { requestedPresentationFormats } = require('./task-display-title');

function requiresNonTextProcessing(prompt = '') {
    const text = currentRequestText(prompt);
    if (requestedPresentationFormats(text).length) return true;
    if (require('./chat-application-intent').inferChatApplication(prompt)) return true;
    // 快速路径只承载纯文本分析；无法确定操作是否被否定时仍交给语义层消歧。
    return /导出|下载|保存|发送|制作|删除|移动|重命名|更新|导入|写入|执行|运行|安装|上传到|合并|拆分|转换|生成.{0,24}(?:文件|Word|PDF|Excel|PPT|docx|xlsx)|修改.{0,12}文件/iu.test(text)
        || /(?:做成|转成|输出|交付|给我|整理成).{0,24}(?:文件|文档|演示文稿|幻灯片|\b(?:word|pdf|excel|pptx?|docx|xlsx|csv|png|svg)\b)/iu.test(text)
        || /\b(?:export|download|save|send|create|generate|make|convert|delete|remove|move|rename|update|import|write|execute|run|install|upload|merge|split)\b/iu.test(text);
}

function selectedPresentationDecision(prompt) {
    const text = currentRequestText(prompt);
    const excludesPresentation = /(?:不要|不用|无需|不必|先别|暂不)(?:实际|直接|再)?\s*(?:制作|生成|导出|创建)?\s*(?:(?:整份|完整的?)\s*)?(?:\bpptx?\b|\bpowerpoint\b|幻灯片|演示文稿)/iu.test(text);
    const outlineOnly = /(?:只|仅)(?:需|要|给出|提供|输出|生成|给|写)*\s*(?:我\s*)?(?:一[个份]\s*)?(?:(?:\bpptx?\b|幻灯片|演示文稿)\s*(?:的\s*)?)?(?:大纲|提纲)/iu.test(text);
    if (isPlanOnlyRequest(prompt) || excludesPresentation || outlineOnly) {
        return { action: 'plan_only', reasonCode: 'explicit_plan_only' };
    }
    const objective = currentUserText(prompt);
    if (!objective) return { action: 'clarify', question: '请告诉我 PPT 的主题，或说明要使用哪份资料。', reasonCode: 'presentation_topic_missing' };
    return {
        action: 'agent_run', intent: 'delegate', nextAction: 'create_agent_run', reasonCode: 'selected_presentation_app',
        application: 'presentations', objective: `制作可编辑的 PPTX 演示文稿。\n${objective}`, delegated: true, confidence: 1,
        requiredCapabilities: ['agent.execute', 'document.render', 'conversation.read_source', 'model.invoke'],
        deliverables: ['可下载、可编辑的 PPTX 演示文稿'], acceptance: { artifactRequired: true }
    };
}

module.exports = { requiresNonTextProcessing, selectedPresentationDecision };
