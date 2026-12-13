'use strict';

// 这些工具依赖原始会话，普通流程没有相应的消息、附件或应用委托。
const applications = new Map([
    ['chat_document.ocr', 'ocr'], ['chat_document.pdf', 'pdf-tools'], ['official_writing.create', 'official-writing']
]);

function toolExecutionScope(tool) {
    const name = String(tool || '').trim();
    if (name === 'chat.read_source') return { version: 1, executionContexts: ['chat_session'], requiredContexts: ['chat_source'] };
    const application = applications.get(name);
    if (!application) return null;
    return { version: 1, application, executionContexts: ['chat_session'],
        requiredContexts: application === 'official-writing' ? ['chat_source'] : ['chat_source', 'chat_attachment'] };
}

function workflowToolIssue(node, context = 'workflow') {
    const scope = toolExecutionScope(node.tool);
    if (!scope || scope.executionContexts.includes(context)) return '';
    if (!scope.application) return `「${node.title || node.id || node.tool}」需要对话任务的原始消息，请使用工作流输入传入已授权资料。`;
    return `「${node.title || node.id || node.tool}」仅支持原对话中的应用委托，请改用专业应用或替换此节点。`;
}

function assertWorkflowTools(spec, context = 'workflow') {
    for (const node of spec.nodes || []) {
        const issue = workflowToolIssue(node, context);
        if (issue) throw Object.assign(new Error(issue), { status: 400, code: 'WORKFLOW_CHAT_CONTEXT_REQUIRED', expose: true });
    }
}

module.exports = { workflowToolIssue, assertWorkflowTools, toolExecutionScope };
