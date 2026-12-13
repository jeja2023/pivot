/* 场景模板使用真实节点；展示样例与实际执行入口明确区分。 */
(function () {
    const templates = [
        { id: 'knowledge', name: '资料问答', description: '从自己的材料中查找依据，生成可复核的回答。', needs: '资料内容、已授权文本模型', example: '示例：制度规定了申请条件、办理材料和审批路径。',
            nodes: [
                { id: 'material', title: '准备资料', tool: 'workflow.input', input: { name: 'material', label: '资料内容', type: 'text', required: true, defaultValue: '示例制度：申请人提交申请表，经部门负责人确认后办理。' } },
                { id: 'answer', title: '根据资料回答', tool: 'agent.llm', input: { model: '', prompt: '只依据以下材料说明办理流程，缺少依据时说明。\n{{inputs.material}}' }, dependsOn: ['material'] },
                { id: 'result', title: '交付回答', tool: 'workflow.output', input: { name: 'answer', value: '{{nodes.answer.output.text}}' }, dependsOn: ['answer'] }
            ] },
        { id: 'table', name: '表格分析', description: '用文本模型解读已提供的记录。精确金额统计请用地区月报。', needs: '记录列表、已授权文本模型', example: '示例：华东记录金额高于华南，需结合业务背景核对。',
            nodes: [
                { id: 'rows', title: '准备业务记录', tool: 'workflow.input', input: { name: 'rows', label: '业务记录', type: 'array', required: true, defaultValue: [{ region: '华东', amount: 1280 }, { region: '华南', amount: 650 }] } },
                { id: 'analysis', title: '分析记录', tool: 'agent.llm', input: { model: '', prompt: '根据所给记录说明可观察到的差异与待核对项，标明分析范围，不推算汇总金额。\n{{inputs.rows}}' }, dependsOn: ['rows'] },
                { id: 'report', title: '交付分析报告', tool: 'workflow.output', input: { name: 'report', value: '{{nodes.analysis.output.text}}' }, dependsOn: ['analysis'] }
            ] },
        { id: 'monthly', name: '地区月报', description: '按地区精确汇总金额，生成基础报告与可下载表格。', needs: '记录或表格引用，无需模型', example: '示例：华东 100 和 20，华南 180，合计 300。可选 AI 简评只读取汇总摘要。' },
        { id: 'review', name: '批量内容检查', description: '检查多条内容，保留原文并汇总需要修正的项目。', needs: '记录列表、已授权文本模型', example: '示例：第 2 条缺少日期，请核对后补充。',
            nodes: [
                { id: 'items', title: '准备待检查记录', tool: 'workflow.input', input: { name: 'items', label: '待检查内容', type: 'array', required: true, defaultValue: [{ text: '10月20日提交报告。' }, { text: '请于指定日期办理。' }] } },
                { id: 'check', title: '逐条复核内容', tool: 'agent.content_review', input: { model: '', records: '{{inputs.items}}', contentField: 'text', instructions: '逐条检查内容的完整性与清晰度，保留原文并给出可核对的修正建议。', reportTitle: '批量内容检查报告' }, dependsOn: ['items'] },
                { id: 'output', title: '交付检查清单', tool: 'workflow.output', input: { name: 'review', value: '{{nodes.check.output.text}}' }, dependsOn: ['check'] }
            ] }
    ];
    function monthlyNodes(tool, modelId, reference) {
        const builtin = tool === 'analysis.monthlySummary';
        if (!builtin && !/^mcp\.\d+\.data\.monthly_summary$/.test(tool)) throw new Error('地区月报需要受支持的汇总能力。');
        const sourceInput = builtin && reference
            ? { name: 'source', type: 'object', label: '表格引用（版本及数据集或文件）', defaultValue: { version: 1, datasetRef: { id: '', version: 1, fields: { region: '', amount: '' } } } }
            : { name: 'rows', type: 'array', label: '当月记录（小数请填文本，可附 id、date、currency）', defaultValue: [{ region: '', amount: '' }] };
        const inputs = [
            sourceInput,
            { name: 'month', type: 'text', label: '确认所属月份（YYYY-MM）' },
            { name: 'currency', type: 'text', label: '确认统一币种（如 CNY）' },
            { name: 'firstRows', type: 'number', label: '取前几条（0 为全部）', defaultValue: 0 }
        ];
        const nodes = inputs.map(input => ({ id: input.name, title: input.label, tool: 'workflow.input', input: { ...input, required: true } }));
        nodes.push({ id: 'summary', title: '核对记录并汇总', tool, dependsOn: inputs.map(item => item.name),
            input: Object.fromEntries(inputs.map(item => [item.name, '{{nodes.' + item.name + '.output.value}}'])) });
        const summaryOutput = 'nodes.summary.output' + (builtin ? '' : '.structuredContent');
        const summary = '{{' + summaryOutput + '.summary}}';
        const report = { id: 'report', title: '生成基础报告', tool: 'report.compose', dependsOn: ['summary'],
            input: { title: '地区月报', summary, includeToc: false } };
        if (modelId) {
            nodes.push({ id: 'comment', title: 'AI 简评（可选）', tool: 'agent.llm', dependsOn: ['summary'],
                optionalCommentary: true, onError: 'fallback', fallbackOutput: { text: 'AI 简评未生成，统计结果已保留。', content: 'AI 简评未生成，统计结果已保留。' },
                input: { model: String(modelId), responseFormat: 'text', prompt: '仅依据以下摘要写一句简评，不推测原因或补充数字。\n' + summary } });
            report.dependsOn.push('comment');
            report.input.sections = { '补充简评': '{{nodes.comment.output.text}}' };
        }
        nodes.push(report, { id: 'document', title: '月报正文', tool: 'workflow.output', dependsOn: ['report'],
            input: { name: 'document', value: '{{nodes.report.output.markdown}}', ...(builtin ? { deliveryFormat: 'md' } : {}) } },
        { id: 'table', title: '地区汇总表', tool: 'workflow.output', dependsOn: ['summary'],
            input: { name: 'table', presentation: 'table', value: '{{' + summaryOutput + (builtin ? '' : '.rows') + '}}',
                tableColumns: ['region', 'sum', 'count', 'month', 'currency', 'scope'] } });
        return nodes;
    }
    const instantiate = (id, modelId = '', options = {}) => {
        const template = templates.find(item => item.id === id);
        if (!template) return null;
        if (id === 'monthly') {
            if (options.commentary && !modelId) throw new Error('请先选择文本模型或取消 AI 简评。');
            return { name: template.name, description: template.description,
                spec: { nodes: monthlyNodes(options.tool || 'analysis.monthlySummary', options.commentary ? modelId : '', options.reference === true) } };
        }
        const spec = JSON.parse(JSON.stringify({ nodes: template.nodes }));
        spec.nodes.forEach(node => { if (['agent.llm', 'agent.content_review'].includes(node.tool)) node.input.model = String(modelId); });
        return { name: template.name, description: template.description, spec };
    };
    window.Pivot.registerModule('agent.workflowTemplates', { templates, instantiate });
})();
