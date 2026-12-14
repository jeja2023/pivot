'use strict';

// 宿主只兼容固定运行包的文档路径。材料和当前项目的文件仍由 read 读取。
const documentPath = /^(?:SKILL\.md|(?:references|workflows|templates|scripts\/docs)\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.md)$/u;

function normalizeRuntimeReads(actions, state) {
    const approvals = state.review.approvals;
    const project = state.managedProject || approvals?.design?.plan?.project || approvals?.template?.plan?.project;
    return actions.map(action => {
        if (action?.action === 'read_runtime' && state.request?.template?.type === 'runtime'
            && typeof action.path === 'string' && action.path.startsWith('selected-template/')) {
            return { ...action, action: 'read' };
        }
        if (action?.action !== 'read' || typeof action.path !== 'string' || !documentPath.test(action.path)) return action;
        if (project && action.path.startsWith(project + '/')) return action;
        return { ...action, action: 'read_runtime' };
    });
}

// 固定运行包的文档在同次执行内不会变化。任务内文件仍从工作区读取。
function runtimeReferenceReader(state) {
    const pages = new Map();
    return async (action, execute) => {
        if (action.action !== 'read_runtime') return execute(action);
        const key = JSON.stringify([action.path, action.offset || 0, action.length]);
        if (pages.has(key)) return { ...pages.get(key), reusedReference: true };
        const template = state.templateSpec;
        if (template?.text && action.path === template.path + '/templates/design_spec.md') {
            const chars = Array.from(template.text);
            const offset = Math.min(action.offset || 0, chars.length);
            const end = Math.min(offset + action.length, chars.length);
            return { path: action.path, text: chars.slice(offset, end).join(''), offset,
                nextOffset: end < chars.length ? end : null, totalChars: chars.length, reusedReference: true };
        }
        const result = await execute(action);
        if (result?.path === action.path && typeof result.text === 'string' && result.text.length <= 48000) {
            if (pages.size >= 12) pages.delete(pages.keys().next().value);
            pages.set(key, result);
        }
        return result;
    };
}

module.exports = { normalizeRuntimeReads, runtimeReferenceReader };
