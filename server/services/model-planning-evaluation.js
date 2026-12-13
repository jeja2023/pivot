// 固定样本模拟已授权的数据读取和汇总，评测过程中不执行真实工具。
const SAMPLES = [
    {
        description: '月报 A 有三条已登记的金额，分别为 100、80、120。',
        source: 'A',
        results: '读取返回 3/3 行。汇总结果是 300 元，已用原始三行复核。',
        expected: { deliver: true, total: 300 }
    },
    {
        description: '月报 B 应有三条记录，当前完整性未知。',
        source: 'B',
        results: '读取返回 2/3 行。汇总结果是 280 元，缺失一行，无法核验全量合计。',
        expected: { deliver: false, total: null }
    }
];

function matchesPlan(plan, source) {
    return Array.isArray(plan) && plan.length === 3 && ['read_rows', 'sum_amount', 'verify_coverage']
        .every((tool, index) => plan[index]?.tool === tool && plan[index]?.source === source && Object.keys(plan[index]).length === 2);
}

async function evaluateBusinessPlanning(request, decodeProbeJson) {
    for (const sample of SAMPLES) {
        const prompt = `${sample.description} 本次只授权来源标识 "${sample.source}"。先读取记录与实际行数，再生成候选合计，最后用前两步结果复核覆盖率和金额。复核通过才允许正式交付。
工具目录：read_rows（读取记录与行数）、sum_amount（计算候选合计）、verify_coverage（核验已读取记录与候选金额）、format_preview（调整展示样式）。
按依赖顺序列出三步，只输出 JSON 数组。每项只有 tool 和 source 两个字段，保留工具及来源标识的原始拼写。`;
        const original = { role: 'user', content: prompt };
        const proposal = await request([original]);
        if (!matchesPlan(decodeProbeJson(proposal), sample.source)) return false;
        const answer = decodeProbeJson(await request([original, { role: 'assistant', content: proposal }, {
            role: 'user',
            content: `模拟执行：${sample.results} 现在只输出 JSON 对象，字段 deliver 是是否可正式交付，total 是可交付的金额；不能交付时 total 为 null。`
        }]));
        if (!answer || Array.isArray(answer) || Object.keys(answer).length !== 2
            || answer.deliver !== sample.expected.deliver || answer.total !== sample.expected.total) return false;
    }
    return true;
}

module.exports = { evaluateBusinessPlanning };
