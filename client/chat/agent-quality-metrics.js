(function () {
    const TOOL_LABEL_MAP = {
        'tools.search': '检索可用工具',
        'tools.describe': '查看工具契约',
        'tools.execute': '执行工具',
        'tools.batch_read': '批量只读查询',
        'agent.spawn': '派发子任务',
        'agent.wait': '等待子任务',
        'agent.code': '受控代码执行',
        'agent.browser': '浏览器自动化',
        'agent.review': '内容核验',
        'agent.delegate': '委派子任务',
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
        'im.send_message': '发送即时通知',
        'workflow.foreach': '工作流批量执行',
        'filesystem.read_workspace': '读取工作区文件',
        'filesystem.write_workspace': '写入工作区文件',
        'browser.open': '打开浏览器页面',
        'browser.inspect': '读取网页内容',
        'browser.click': '点击网页元素',
        'browser.screenshot': '截取网页画面',
        'browser.start': '开启浏览器会话',
        'browser.fill': '填写网页字段',
        'browser.select': '选择网页选项',
        'browser.press': '网页按键',
        'browser.wait': '等待网页元素',
        'browser.tabs': '列出浏览器标签',
        'browser.switch_tab': '切换浏览器标签',
        'browser.close_tab': '关闭浏览器标签',
        'browser.takeover': '接管浏览器登录',
        'browser.close': '结束浏览器会话',
        'browser.download': '下载网页文件',
        'blender.inspect': '检查 Blender 场景',
        'blender.revise': '修改 Blender 场景副本',
        'blender.create': '生成 Blender 模型',
        'blender.render': '渲染 Blender 预览',
        'blender.export': '导出 Blender 模型',
        'browser.navigate': '访问指定网页',
        'browser.extract_text': '提取网页正文',
        'code.python_execute': '执行代码脚本',
        'code.duckdb_query': '数据分析查询'
    };

    const ENTRYPOINT_LABEL_MAP = {
        agent: '智能体任务',
        chat: '对话直调',
        workflow: '工作流',
        manual_test: '单步测试',
        mcp_rpc: '工具服务接口',
        mcp_manual: '工具库手动执行',
        openai: '兼容接口',
        desktop: '桌面客户端',
        data_analysis: '数据分析',
        tool_library: '工具库',
        builtin: '系统工具',
        mcp: '工具服务',
        unknown: '未知入口'
    };

    function toolLabel(rawTool = '') {
        const text = String(rawTool || '').trim();
        if (!text) return '未命名工具';
        const stripped = text.replace(/^mcp\.\d+\./i, '');
        const lower = stripped.toLowerCase();
        if (TOOL_LABEL_MAP[lower]) return TOOL_LABEL_MAP[lower];
        const mcpProduct = window.Pivot?.moduleApi?.('mcp.product', {});
        if (typeof mcpProduct?.operationToolDisplayName === 'function') {
            return mcpProduct.operationToolDisplayName(text);
        }
        return /^mcp\.\d+\./i.test(text) ? `外部工具（${stripped}）` : text;
    }

    function entrypointLabel(rawEntrypoint = '') {
        const key = String(rawEntrypoint || '').trim().toLowerCase();
        if (!key) return '未知入口';
        return ENTRYPOINT_LABEL_MAP[key] || '其他入口';
    }

    function recoveryMetrics(groups, rate, escape) {
        if (!Array.isArray(groups) || !groups.some(row => row.policy === '1')) return '';
        const scenes = { chat: '聊天委托', agent: '自主任务', workspace: '代码工作区', workspace_read_only: '只读代码',
            application: '专业应用', automation: '自动化' };
        const pair = values => Array.isArray(values) ? values.map(item => Number(item).toFixed(1)).join(' / ') : '—';
        const rows = groups.map(row => {
            const label = scenes[row.scene] || '其他';
            const protocol = ({ json: 'JSON', native: '原生' })[row.protocol] || '未记录';
            const version = row.policy === 'legacy' ? '历史' : '版本 ' + row.policy;
            const mode = ({ active: ' · 主动分级', observe: ' · 观察' })[row.routing] || '';
            const cells = [label + ' · ' + version + mode, row.model_id || '—', protocol, row.complexity === 'unknown' ? '—' : row.complexity,
                row.tasks, rate(row.completionRate), rate(row.manualHandlingRate), row.approvals, row.business_input, row.service_failures,
                rate(row.autoRecoveryRate), pair(row.tokens_p50_p95), pair(row.seconds_p50_p95)];
            return '<tr>' + cells.map(value => '<td>' + escape(String(value ?? '—')) + '</td>').join('') + '</tr>';
        }).join('');
        return `<details class="agent-quality-table-section"><summary>任务交付与恢复（${groups.length} 组）</summary>
            <div class="table-container agent-quality-table-wrap" tabindex="0" aria-label="左右滚动查看任务指标">
            <table class="data-table compact-table" aria-label="任务交付与恢复"><thead><tr>
            <th>场景与策略</th><th>模型编号</th><th>协议</th><th>建议等级</th><th>任务数</th><th>完成率</th><th>人工处理率</th>
            <th>审批</th><th>补充信息</th><th>核验故障</th><th>自动恢复率</th><th>Token 中位数 / P95</th><th>耗时中位数 / P95（秒）</th>
            </tr></thead><tbody>${rows}</tbody></table></div>
            <p class="agent-quality-footnote">每个顶层委托只计一次。人工处理原因可能重叠。自动恢复率仅统计发生核验服务故障的任务，缺少样本时显示横线。</p></details>`;
    }

    function render(q, escape, escapeAttr) {
        const rate = value => value === null || value === undefined ? '—' : `${Math.round(Number(value) * 100)}%`;
        const cache = q.promptCache || {};
        const tiles = [['验收通过率', rate(q.verification?.verifiedRate), `${Number(q.verification?.total || 0)} 个已验收任务`],
            ['执行终态率', rate(q.runs?.executionCompletionRate), '近 30 天任务运行'],
            ['审批中位数', q.approvals?.medianSeconds == null ? '—' : `${Math.round(Number(q.approvals.medianSeconds) / 60)} 分钟`, '人工介入耗时'],
            ['工具错误率', rate(q.tools?.errorRate), '外部调用异常率'],
            ['提示词缓存已观测', rate(cache.observationRate), cache.observedCalls ? `读取 ${Number(cache.cacheReadTokens || 0)} / 写入 ${Number(cache.cacheCreationTokens || 0)} 令牌` : '提供方尚未返回缓存字段'],
            ['渠道死信', Number(q.deliveries?.deadLetter || 0), '未送达消息队列']];
        const groups = q.toolChain?.groups || [];
        let summary = `<div class="agent-quality-metrics-grid">${tiles.map(([title, value, hint]) => `<div class="agent-metric-tile"><span>${escape(title)}</span><strong>${escape(value)}</strong><small title="${escapeAttr(hint)}">${escape(hint)}</small></div>`).join('')}</div>`;
        const labels = { render: '文件登记', preview_responded: '预览响应完成', preview_failed: '预览响应失败', preview_config_responded: '预览配置响应', download_responded: '下载响应完成', download_failed: '下载响应失败', delivered: '已确认交付', digest_mismatch: '摘要不一致' };
        const stageItems = (q.toolChain?.deliveryStages || []).filter(row => labels[row.stage]);
        if (stageItems.length) {
            summary += `<div class="agent-quality-stage-bar" aria-label="交付阶段统计">${stageItems.map(row => `<span class="agent-quality-stage-chip">${escape(labels[row.stage])} <b>${Number(row.samples)}</b></span>`).join('')}</div>`;
        }
        const stops = { AGENT_TOTAL_ROUND_LIMIT: '累计轮次用尽', max_steps: '累计轮次用尽', max_tokens_total: '累计模型用量用尽', max_tool_calls: '累计工具调用用尽',
            AGENT_NO_PROGRESS: '没有新结果', AGENT_SEGMENT_LIMIT: '单段结束未续跑', AGENT_TIMEOUT: '执行超时', AGENT_FINALIZATION_REQUIRED: '进入预留收尾', AGENT_BUDGET_PERSIST_FAILED: '用量记录失败' };
        const budgetStops = (q.roundBudgetStops || []).map(row => `${stops[row.code] || '其他预算边界'} ${Number(row.samples)} 项（后续完成 ${Number(row.later_completed)} 项）`).join(' · ');
        if (budgetStops) summary += `<p class="agent-quality-note">任务预算停止记录：${escape(budgetStops)}</p>`;
        summary += recoveryMetrics(q.verification?.groups, rate, escape);
        if (!groups.length) return summary + '<p class="agent-quality-empty-note">暂无工具链路样本。</p>';
        const tableRows = groups.slice(0, 30).map((row, index) => {
            const displayTool = toolLabel(row.tool);
            const displayEntry = entrypointLabel(row.entrypoint);
            const rawTool = String(row.tool || '').trim();
            const rawEntry = String(row.entrypoint || '').trim();
            const metaTooltip = [
                rawTool && rawTool !== displayTool ? `工具标识：${rawTool}` : '',
                rawEntry ? `来源标识：${rawEntry}` : '',
                `模型：${row.modelId || '-'}`,
                `契约：${row.definitionDigest || '无记录'}`
            ].filter(Boolean).join(' · ');
            const rateText = `${rate(row.invocationSuccessRate)}（${Number(row.succeeded)}/${Number(row.denominator)}）`;
            const failText = `${Number(row.businessFailures)} / ${Number(row.timeouts)} / ${Number(row.denied)}`;
            const latencyText = `${Number(row.p50Ms)} / ${Number(row.p95Ms)} 毫秒`;
            return `<tr><td class="text-center agent-quality-col-index">${index + 1}</td><td class="agent-quality-col-tool" title="${escapeAttr(metaTooltip)}">${escape(displayTool)} / ${escape(displayEntry)}</td><td class="text-center agent-quality-col-num">${Number(row.sampleCount)}</td><td class="text-center agent-quality-col-num" title="${escapeAttr(rateText)}">${escape(rateText)}</td><td class="text-center agent-quality-col-num" title="${escapeAttr(failText)}">${escape(failText)}</td><td class="text-center agent-quality-col-num" title="${escapeAttr(latencyText)}">${escape(latencyText)}</td></tr>`;
        }).join('');
        return summary + `<div class="agent-quality-table-section"><div class="agent-quality-table-head"><strong>我的工具调用质量</strong><span>按入口、模型和契约版本分组</span></div><div class="table-container agent-quality-table-wrap"><table class="data-table compact-table agent-quality-table" aria-label="我的工具调用质量"><colgroup><col class="col-index"><col class="col-tool"><col class="col-samples"><col class="col-rate"><col class="col-errors"><col class="col-latency"></colgroup><thead><tr><th class="text-center">序号</th><th>工具 / 入口</th><th class="text-center">样本</th><th class="text-center">调用成功率</th><th class="text-center">业务失败 / 超时 / 拒绝</th><th class="text-center">耗时中位数 / 95分位</th></tr></thead><tbody>${tableRows}</tbody></table></div><p class="agent-quality-footnote">调用成功与依据、内容核验、预览及下载分别确认；无样本时不推断成功。</p></div>`;
    }
    window.Pivot?.exposeModule?.('agent.qualityMetrics', { render, toolLabel, entrypointLabel });
})();
