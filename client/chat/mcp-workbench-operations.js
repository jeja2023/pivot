/* global escapeHtml, formatDateToCN */
(function () {
    'use strict';

    const escape = value => (typeof escapeHtml === 'function' ? escapeHtml(value) : String(value ?? ''));
    const productApi = () => window.Pivot?.moduleApi?.('mcp.product') || {};

    const OPERATION_SOURCE_LABEL_MAP = {
        agent: '智能体任务',
        chat: '对话直调',
        chat_fallback: '对话辅助调用',
        chat_auto_chart: '对话生成图表',
        workflow: '工作流',
        manual_test: '单步测试',
        mcp_rpc: '工具服务接口',
        mcp_manual: '工具库手动执行',
        openai: '兼容接口',
        desktop: '桌面客户端',
        data_analysis: '数据分析',
        builtin: '系统工具',
        mcp: '工具服务',
        api_operation: '接口操作',
        database: '数据库连接',
        unknown: '未知来源'
    };

    const OPERATION_POLICY_LABEL_MAP = {
        allow: '允许执行',
        allowed: '允许执行',
        deny: '策略拒绝',
        denied: '策略拒绝',
        require_approval: '需人工审批',
        approval_required: '需人工审批',
        pending_approval: '需人工审批',
        confirm: '需人工确认',
        unknown: '默认放行'
    };

    const OPERATION_STATUS_LABEL_MAP = {
        success: '执行成功',
        succeeded: '执行成功',
        completed: '执行成功',
        error: '执行出错',
        failed: '执行失败',
        denied: '已被拒绝',
        blocked: '已被拦截',
        pending_approval: '等待审批',
        approval_approved: '已允许本次调用',
        approval_rejected: '已拒绝本次调用',
        approval_cancelled: '审批已取消',
        approval_expired: '审批已过期',
        approval_stale: '审批已失效',
        waiting_approval: '等待审批',
        waiting_user: '等待确认',
        running: '执行中',
        in_progress: '执行中',
        queued: '排队中',
        pending: '排队中',
        cancelled: '已取消',
        canceled: '已取消',
        timeout: '执行超时',
        timed_out: '执行超时',
        unknown: '状态未知'
    };

    const OPERATION_ERROR_CLASS_MAP = {
        approval: '需要人工审批',
        authorization: '权限校验未通过',
        rate_limit: '触发频率限制',
        timeout: '执行超时',
        validation: '参数校验失败',
        network: '网络连接异常',
        execution: '工具执行异常'
    };

    const OPERATION_ERROR_CODE_MAP = {
        KNOWLEDGE_SCOPE_DENIED: '所选资料不在授权范围内',
        KNOWLEDGE_RETRIEVAL_UNAVAILABLE: '资料检索服务暂不可用',
        KNOWLEDGE_SOURCE_UNAVAILABLE: '资料来源不可访问',
        AGENT_NO_PROGRESS: '任务连续多轮无有效进展',
        AGENT_BUDGET_PERSIST_FAILED: '累计用量保存失败',
        TOOL_DISCOVERY_NO_PROGRESS: '未找到匹配的可用工具',
        TOOL_NOT_AVAILABLE: '所选工具当前不可用',
        TOOL_INPUT_INVALID: '工具入参不符合契约要求',
        AGENT_POLICY_DENIED: '超出任务授权策略范围',
        TOOL_POLICY_DENIED: '超出工具策略授权范围',
        AGENT_APPROVAL_REQUIRED: '需经人工审批后方可执行',
        AGENT_APPROVAL_EXPIRED: '操作审批授权已过期',
        AGENT_APPROVAL_STALE: '工具版本或授权条件已变化',
        AGENT_DISCOVERY_SCOPE_REVOKED: '任务授权来源已撤回',
        MCP_NETWORK_POLICY_DENIED: '连接目标被网络策略拦截',
        MCP_TOOL_EXECUTION_ERROR: '工具服务返回执行错误',
        TOOL_OUTPUT_INVALID: '工具返回结果不符合契约',
        TOOL_ARTIFACT_MATERIALIZATION_FAILED: '产物文件登记或渲染失败',
        TOOL_EXECUTION_FAILED: '工具执行未完成',
        TOOL_BULKHEAD_FULL: '该工具并发已满，请稍后重试',
        RATE_LIMITED: '请求过于频繁，触发限流',
        REQUEST_ABORTED: '请求已中止'
    };

    const OPERATION_TOOL_NAME_MAP = {
        'db.query': '数据库查询',
        'db.list_tables': '查看数据表列表',
        'db.describe_table': '查看数据表结构',
        'knowledge.search': '知识库检索',
        'knowledge.read': '知识库读取',
        'knowledge.graph_query': '知识图谱查询',
        'reports.list_files': '查看报表文件列表',
        'reports.query_table': '查询报表数据',
        'viz.render': '生成统计图表',
        'visualization.render': '生成统计图表',
        'report.compose': '编排业务报告',
        'documents.parse': '解析文档内容',
        'data.query': '数据查询',
        'data.duckdb.query': '数据分析查询',
        'format.convert': '文件格式转换',
        'im.send_message': '发送即时消息',
        'tools.batch_read': '批量只读查询',
        'workflow.foreach': '工作流批量执行',
        'agent.code': '受控代码执行',
        'agent.browser': '浏览器自动化操作'
    };

    function formatOperationDuration(ms = 0) {
        const value = Math.max(0, Number(ms) || 0);
        if (value < 1000) return `${Math.round(value)} 毫秒`;
        if (value < 60000) return `${(value / 1000).toFixed(2).replace(/\.?0+$/, '')} 秒`;
        const minutes = Math.floor(value / 60000);
        const seconds = Math.round((value % 60000) / 1000);
        return seconds ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
    }

    function operationSourceLabel(value = '') {
        const key = String(value || '').trim().toLowerCase();
        if (!key) return '未知来源';
        if (OPERATION_SOURCE_LABEL_MAP[key]) return OPERATION_SOURCE_LABEL_MAP[key];
        return productApi().sourceBadgeLabel ? productApi().sourceBadgeLabel(key) : key;
    }

    function operationPolicyDecisionLabel(value = '') {
        const key = String(value || '').trim().toLowerCase();
        if (!key) return '默认放行';
        return OPERATION_POLICY_LABEL_MAP[key] || '策略控制';
    }

    function operationPolicyClass(value = '') {
        const key = String(value || '').trim().toLowerCase();
        if (key === 'deny' || key === 'denied') return 'policy-denied';
        if (key === 'require_approval' || key === 'approval_required' || key === 'pending_approval' || key === 'confirm') return 'policy-approval';
        return 'policy-allow';
    }

    function operationStatusLabel(value = '') {
        const key = String(value || '').trim().toLowerCase();
        if (!key) return '状态未知';
        return OPERATION_STATUS_LABEL_MAP[key] || '状态未知';
    }

    function operationStatusClass(value = '') {
        const key = String(value || '').trim().toLowerCase();
        if (key === 'approval_approved') return 'status-success';
        if (['approval_rejected', 'approval_cancelled', 'approval_expired', 'approval_stale'].includes(key)) return 'status-error';
        if (key === 'success' || key === 'succeeded' || key === 'completed') return 'status-success';
        if (key === 'error' || key === 'failed' || key === 'denied' || key === 'blocked' || key === 'timeout' || key === 'timed_out') return 'status-error';
        if (key === 'pending_approval' || key === 'waiting_approval' || key === 'waiting_user' || key === 'queued' || key === 'pending') return 'status-pending_approval';
        if (key === 'running' || key === 'in_progress') return 'status-running';
        return 'status-unknown';
    }

    function operationToolDisplayName(rawName = '') {
        const text = String(rawName || '').trim();
        if (!text) return '未命名工具';
        const stripped = text.replace(/^mcp\.\d+\./i, '');
        const lower = stripped.toLowerCase();
        if (OPERATION_TOOL_NAME_MAP[lower]) return OPERATION_TOOL_NAME_MAP[lower];
        const formatted = productApi().toolDisplayName ? productApi().toolDisplayName('', stripped) : stripped;
        if (formatted !== stripped) return formatted;
        if (/^mcp\.\d+\./i.test(text)) return `外部服务工具（${stripped}）`;
        return formatted;
    }

    function operationErrorLabel(item = {}) {
        const statusKey = String(item.status || '').trim().toLowerCase();
        const code = String(item.error_code || '').trim();
        const errClass = String(item.error_class || '').trim().toLowerCase();
        const isSuccess = statusKey === 'success' || statusKey === 'succeeded' || statusKey === 'completed';
        if (isSuccess && !code && !errClass) return '-';
        if (code && OPERATION_ERROR_CODE_MAP[code]) return OPERATION_ERROR_CODE_MAP[code];
        const chainMsg = typeof item.chain?.message === 'string' ? item.chain.message.trim() : '';
        if (!isSuccess && chainMsg) return chainMsg;
        if (errClass && OPERATION_ERROR_CLASS_MAP[errClass]) return OPERATION_ERROR_CLASS_MAP[errClass];
        if (!code && !errClass) return '-';
        return '工具执行异常';
    }

    function formatOperationTime(value) {
        if (!value) return '-';
        if (typeof formatDateToCN === 'function') {
            const formatted = formatDateToCN(value);
            if (formatted) return formatted;
        }
        return String(value).replace('T', ' ').slice(0, 19);
    }

    function renderOperationSummary(summary = {}) {
        const total = Number(summary.total || 0);
        const rate = Number(summary.successRate || 0) * 100;
        const p50 = formatOperationDuration(summary.p50_ms || 0);
        const p95 = formatOperationDuration(summary.p95_ms || 0);
        const approvals = Number(summary.approval_count || 0);
        return [
            `<span>总调用 <b>${escape(total)}</b> 次</span>`,
            `<span>成功率 <b>${escape(rate.toFixed(1))}%</b></span>`,
            `<span title="50% 的调用耗时不超过该数值">中位耗时 <b>${escape(p50)}</b></span>`,
            `<span title="95% 的调用耗时不超过该数值">95%分位耗时 <b>${escape(p95)}</b></span>`,
            `<span>等待审批 <b>${escape(approvals)}</b> 次</span>`
        ].join('');
    }

    function renderOperations(items = [], offset = 0) {
        const startIndex = Math.max(Number(offset) || 0, 0);
        const rows = Array.isArray(items) && items.length
            ? items.map((item, index) => {
                const rawToolName = String(item.tool_name || '').trim();
                const toolTitle = operationToolDisplayName(rawToolName);
                const toolTooltip = rawToolName && rawToolName !== toolTitle ? `${toolTitle}（${rawToolName}）` : toolTitle;
                const sourceText = operationSourceLabel(item.source);
                const policyText = operationPolicyDecisionLabel(item.policy_decision);
                const policyClass = operationPolicyClass(item.policy_decision);
                const statusText = operationStatusLabel(item.status);
                const statusClass = operationStatusClass(item.status);
                const durationText = formatOperationDuration(item.total_ms || 0);
                const errorText = operationErrorLabel(item);
                const rawErrorDetail = [errorText !== '-' ? errorText : '', item.error_code, item.error_class].filter(Boolean).join(' · ');
                const errorTooltip = rawErrorDetail || '无异常';
                const timeText = formatOperationTime(item.created_at);
                return `
                    <tr class="mcp-operation-table-row">
                        <td class="text-center mcp-op-col-index">${startIndex + index + 1}</td>
                        <td class="mcp-op-col-tool" title="${escape(toolTooltip)}"><strong>${escape(toolTitle)}</strong></td>
                        <td class="text-center mcp-op-col-source" title="${escape(sourceText)}">${escape(sourceText)}</td>
                        <td class="text-center mcp-op-col-policy" title="${escape(policyText)}"><span class="mcp-op-badge ${escape(policyClass)}">${escape(policyText)}</span></td>
                        <td class="text-center mcp-op-col-status" title="${escape(statusText)}"><span class="mcp-op-badge ${escape(statusClass)}">${escape(statusText)}</span></td>
                        <td class="text-center mcp-op-col-duration" title="${escape(durationText)}">${escape(durationText)}</td>
                        <td class="mcp-op-col-error${errorText !== '-' ? ' is-error' : ''}" title="${escape(errorTooltip)}">${escape(errorText)}</td>
                        <td class="text-center mcp-op-col-time" title="${escape(timeText)}">${escape(timeText)}</td>
                    </tr>
                `;
            }).join('')
            : '<tr class="mcp-operations-empty-row"><td colspan="8" class="mcp-operations-empty-cell">暂无工具运行记录</td></tr>';

        return `
            <div class="table-container mcp-operations-table-wrap">
                <table class="data-table mcp-operations-table" aria-label="工具运行记录数据表">
                    <colgroup>
                        <col class="col-index">
                        <col class="col-tool">
                        <col class="col-source">
                        <col class="col-policy">
                        <col class="col-status">
                        <col class="col-duration">
                        <col class="col-error">
                        <col class="col-time">
                    </colgroup>
                    <thead>
                        <tr>
                            <th class="text-center">序号</th>
                            <th>工具名称</th>
                            <th class="text-center">调用来源</th>
                            <th class="text-center">策略决定</th>
                            <th class="text-center">执行状态</th>
                            <th class="text-center">耗时</th>
                            <th>异常说明</th>
                            <th class="text-center">调用时间</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${rows}
                    </tbody>
                </table>
            </div>
        `;
    }

    window.Pivot?.exposeModule?.('mcp.operations', {
        formatOperationDuration,
        formatOperationTime,
        operationErrorLabel,
        operationPolicyClass,
        operationPolicyDecisionLabel,
        operationSourceLabel,
        operationStatusClass,
        operationStatusLabel,
        operationToolDisplayName,
        renderOperationSummary,
        renderOperations
    });
}());
