'use strict';

// 这些工具依赖原始会话，普通流程没有相应的消息、附件或应用委托。
const applications = new Map([
    ['chat_document.ocr', 'ocr'], ['chat_document.pdf', 'pdf-tools'], ['official_writing.create', 'official-writing']
]);
const localContexts = ['chat_session', 'agent', 'workflow'];

function toolExecutionScope(tool, source) {
    const name = String(tool || '').trim();
    const mcp = /^mcp\.(\d+)\.(.+)$/.exec(name);
    if (mcp) {
        const { isLocalDeviceMcpServerId, getLocalDeviceMcpServerTypeForTool } = require('./local-device-mcp');
        if (!isLocalDeviceMcpServerId(mcp[1])) return null;
        const connector = getLocalDeviceMcpServerTypeForTool(mcp[2]);
        if (!connector) return null;
        const interactive = ['browser', 'workspace', 'desktop_control', 'blender'].includes(connector);
        return { version: 1, executionContexts: interactive ? localContexts : [...localContexts, 'single_step_test', 'unattended_schedule'],
            requiredContexts: interactive ? ['online_local_device', 'human_interaction'] : ['online_local_device'] };
    }
    if (source && source !== 'builtin') return null;
    if (name === 'chat.read_source') return { version: 1, executionContexts: ['chat_session'], requiredContexts: ['chat_source'] };
    const application = applications.get(name);
    if (!application) return null;
    return { version: 1, application, executionContexts: ['chat_session'],
        requiredContexts: application === 'official-writing' ? ['chat_source'] : ['chat_source', 'chat_attachment'] };
}

function workflowToolIssue(node, context = 'workflow', bindings = {}) {
    const scope = toolExecutionScope(node.tool);
    if (!scope) return '';
    const title = `「${node.title || node.id || node.tool}」`;
    if (scope.requiredContexts.includes('online_local_device')) {
        if (!scope.executionContexts.includes(context)) return `${title}需要本机用户交互，请手动运行完整工作流或显式任务。`;
        if (bindings.onlineLocalDevice === false) return `${title}需要在线的已授权本机设备，请启动本机助手后重试。`;
        return '';
    }
    const inConversation = scope.executionContexts.includes(context);
    if (scope.application && (!inConversation || (bindings.chatApplication !== undefined && scope.application !== bindings.chatApplication))) {
        return `${title}仅支持原对话中的应用委托，请改用专业应用或替换此节点。`;
    }
    return !inConversation || bindings.chatSource === false
        ? `${title}需要对话任务的原始消息，请使用工作流输入传入已授权资料。` : '';
}

function runToolIssue(tool, run, metadata = {}, entrypoint) {
    const bridge = metadata?.chatBridge;
    let mode = bridge ? 'chat_session' : 'agent';
    if (run?.schedule_id != null || metadata?.source === 'trigger') mode = 'unattended_schedule';
    else if (run?.run_mode === 'dag') mode = 'workflow';
    else if (entrypoint === 'manual_test') mode = 'single_step_test';
    return workflowToolIssue({ tool: tool.name, title: tool.title }, mode, {
        chatApplication: bridge?.application || '', chatSource: Boolean(bridge?.userMessageId), onlineLocalDevice: tool.localDevice?.online
    });
}

function toolScopeError(tool, message) {
    const local = toolExecutionScope(tool)?.requiredContexts.includes('online_local_device');
    return Object.assign(new Error(message), { status: 400, code: local ? 'WORKFLOW_LOCAL_CONTEXT_REQUIRED' : 'WORKFLOW_CHAT_CONTEXT_REQUIRED', expose: true });
}

function assertWorkflowTools(spec, context = 'workflow') {
    for (const node of spec.nodes || []) {
        const issue = workflowToolIssue(node, context);
        if (issue) throw toolScopeError(node.tool, issue);
    }
}

module.exports = { workflowToolIssue, assertWorkflowTools, runToolIssue, toolExecutionScope, toolScopeError };
