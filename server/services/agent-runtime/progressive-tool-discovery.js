'use strict';

const {
    buildProgressivePlannerToolList,
    createToolDiscoveryState,
    plannerToolNames,
    rememberDescription,
    rememberSearch
} = require('../agent-tool-progressive-discovery');
const { catalogVersion, toolRef } = require('../tool-discovery');

// 仅在显式绑定本机代码项目（workspaceTarget）时，将已授权的核心工作区工具直接暴露给规划器，
// 避免模型在 search -> describe -> batch_read 之间反复空转；所有执行仍完整经过审批、授权与沙箱检查。
const DIRECT_WORKSPACE_TOOL_NAMES = Object.freeze(new Set([
    'workspace.inspect',
    'workspace.read',
    'workspace.search',
    'workspace.symbols',
    'workspace.definition',
    'workspace.references',
    'workspace.git_status',
    'workspace.git_diff',
    'workspace.analyze',
    'workspace.git_conflicts',
    'workspace.patch',
    'workspace.test',
    'workspace.git_worktree'
]));

function isDirectWorkspaceTool(tool = {}) {
    if (!tool?.localWorkspaceConnector) return false;
    const shortName = String(tool.name || '').trim().replace(/^mcp\.\d+\./, '');
    return DIRECT_WORKSPACE_TOOL_NAMES.has(shortName);
}

function prepareProgressiveToolDiscovery(toolList = [], options = {}) {
    if (!toolList.length) throw Object.assign(new Error('没有可用工具符合当前任务配置。'), { code: 'TOOL_NOT_AVAILABLE' });
    const plannerToolList = buildProgressivePlannerToolList(toolList);
    const names = new Set(plannerToolList.map(tool => String(tool.name || '')));
    if (!['tools.search', 'tools.describe', 'tools.execute'].every(name => names.has(name))) {
        throw new Error('工具渐进式发现元工具不可用，无法安全启动 Agent。');
    }
    const toolDiscoveryState = createToolDiscoveryState();
    const resolvedNames = plannerToolNames(plannerToolList);
    if (options.directWorkspaceTools === true) {
        const directTools = toolList.filter(isDirectWorkspaceTool);
        if (directTools.length) {
            // 核心工作区工具均需单独确认授权，不支持 tools.batch_read；移除元工具避免模型误调浪费轮次。
            for (let i = plannerToolList.length - 1; i >= 0; i -= 1) {
                if (String(plannerToolList[i]?.name || '') === 'tools.batch_read') {
                    plannerToolList.splice(i, 1);
                    resolvedNames.delete('tools.batch_read');
                }
            }
            const seen = new Set(plannerToolList.map(tool => String(tool.name || '')));
            const nonMetaTools = toolList.filter(tool => !String(tool.name || '').startsWith('tools.'));
            const version = options.user
                ? catalogVersion(options.user, nonMetaTools, {}, {
                    toolPolicy: options.toolPolicy || 'all',
                    toolAllowlist: options.toolAllowlist || null
                })
                : '';
            const candidates = [];
            for (const tool of directTools) {
                const name = String(tool.name || '');
                if (!name || seen.has(name)) continue;
                seen.add(name);
                plannerToolList.push(tool);
                resolvedNames.add(name);
                if (version) candidates.push({ toolRef: toolRef(tool) });
            }
            if (version && candidates.length) {
                rememberSearch(toolDiscoveryState, { catalogVersion: version, candidates });
                for (const tool of directTools) {
                    const ref = toolRef(tool);
                    if (ref.toolName) rememberDescription(toolDiscoveryState, ref, { toolRef: ref, name: tool.name, inputSchema: tool.input_schema });
                }
            }
        }
    }
    return {
        plannerToolList,
        toolDiscoveryState,
        plannerToolNames: resolvedNames
    };
}

module.exports = { prepareProgressiveToolDiscovery };
