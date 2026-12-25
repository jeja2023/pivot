'use strict';

const {
    buildProgressivePlannerToolList,
    createToolDiscoveryState,
    plannerToolNames
} = require('../agent-tool-progressive-discovery');

function prepareProgressiveToolDiscovery(toolList = []) {
    if (!toolList.length) throw Object.assign(new Error('没有可用工具符合当前任务配置。'), { code: 'TOOL_NOT_AVAILABLE' });
    const plannerToolList = buildProgressivePlannerToolList(toolList);
    const names = new Set(plannerToolList.map(tool => String(tool.name || '')));
    if (!['tools.search', 'tools.describe', 'tools.execute'].every(name => names.has(name))) {
        throw new Error('工具渐进式发现元工具不可用，无法安全启动 Agent。');
    }
    const toolDiscoveryState = createToolDiscoveryState();
    const resolvedNames = plannerToolNames(plannerToolList);
    return {
        plannerToolList,
        toolDiscoveryState,
        plannerToolNames: resolvedNames
    };
}

module.exports = { prepareProgressiveToolDiscovery };
