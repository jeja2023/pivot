'use strict';

const { normalizeRisk } = require('./agent-contracts');

const OFFLINE_ENDPOINT = 'http://offline-tools:8501/mcp';
const DIAGRAM_DESCRIPTION = '将 Mermaid、PlantUML 或 Graphviz 文本转换成受控矢量图产物。';

function riskName(level) {
    const value = normalizeRisk(level, 4);
    return value >= 5 ? 'critical' : value >= 4 ? 'high' : value >= 2 ? 'medium' : 'low';
}

// 已发布目录不可改写。只识别随系统交付的全局绘图服务及其原始只读契约。
function isManagedDiagram(row, release, item) {
    if (row.user_id !== null || row.server_base_url !== OFFLINE_ENDPOINT || row.name !== 'render_diagram'
        || release?.status !== 'active' || !item?.definitionDigest || item.description !== DIAGRAM_DESCRIPTION
        || (item.risk_level ?? item.riskLevel) !== 'high' || item.annotations?.explicitRisk
        || item.annotations?.destructiveHint || item.annotations?.openWorldHint || item.annotations?.approvalRequired
        || item.annotations?.network || item.outputSchema?.type !== 'object' || item.outputSchema?.additionalProperties !== true
        || item.outputSchema?.properties || (item.data_classification ?? item.dataClassification) !== 'internal'
        || item.side_effect || item.sideEffect || item.concurrency !== 'read' || item.authScopes?.length) return false;
    const schema = item.inputSchema;
    const props = schema?.properties;
    return schema?.type === 'object' && schema.required?.length === 1 && schema.required[0] === 'source'
        && props?.source?.type === 'string' && props.diagram_type?.type === 'string'
        && props.diagram_type.default === 'mermaid' && Object.keys(props).length === 2
        && !schema.additionalProperties && !schema.patternProperties && !schema.anyOf && !schema.oneOf && !schema.allOf;
}

function mcpExecutionPolicy(tool) {
    const governance = tool.governance || {};
    const local = Number(tool.serverId) === 0;
    const interactive = tool.localWorkspaceConnector || tool.localDesktopControl
        || (tool.localBrowserConnector && !require('./local-interactive-tools').sessionObservation(tool));
    const floor = tool.serverType === 'external' && !tool.risk ? 4 : 1;
    const risk = Math.max(floor, normalizeRisk(tool.risk, 1), normalizeRisk(governance.riskLevel,
        local || ['database', 'reports', 'imported_dataset', 'imported_report'].includes(tool.serverType) ? 3 : 4));
    let approvalReason = '';
    if (interactive) approvalReason = '本机交互操作需要单独授权';
    else if (governance.approvalRequired) approvalReason = '管理员已要求每次调用前审批';
    else if (normalizeRisk(governance.riskLevel, 0) >= 4) approvalReason = '工具治理将此操作列为高风险';
    else if (tool.side_effect && tool.serverType === 'external') approvalReason = '此操作可能修改外部数据或发送信息';
    else if (tool.requiresApproval || tool.approval_required) approvalReason = '工具契约要求人工确认';
    else if (risk >= 4) approvalReason = '工具风险等级达到审批阈值';
    return { risk, approvalRequired: Boolean(approvalReason), approvalReason };
}

function builtinExecutionPolicy(tool, governance = tool.governance || {}) {
    const risk = governance.riskLevel === 'high' ? 'high' : 'low';
    const approvalReason = tool.alwaysRequiresApproval ? '内置工具要求人工确认'
        : governance.approvalRequired ? '管理员已要求每次调用前审批'
            : risk === 'high' ? '工具治理将此操作列为高风险' : '';
    return { risk, requiresApproval: Boolean(approvalReason), approvalReason };
}

module.exports = { OFFLINE_ENDPOINT, isManagedDiagram, mcpExecutionPolicy, builtinExecutionPolicy, riskName };
