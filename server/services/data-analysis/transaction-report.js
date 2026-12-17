'use strict';
const { labels } = require('./transaction-rules');
const checks = Object.freeze({
    total: '请核对原始交易记录并确认统计范围。',
    largeAmount: '请按来源行核对金额、币种和原始交易凭证。',
    roundAmount: '请核对原始金额、对手方与交易摘要。',
    lateNight: '请核对原始交易时间、时区和记账时间。',
    frequency: '请核对时间窗内逐笔流水，确认是否包含重复记账。',
    quickInOut: '请按来源行核对两侧时间、用途和凭证，确认是否属于同一笔业务。',
    balanceMismatch: '请核对相邻余额、交易顺序和流水是否完整。'
});
function ir(job) {
    const result = job.result;
    const table = (header, rows) => ({ type: 'table', header, rows: rows.map(row => row.map(value => String(value ?? ''))) });
    return { ir_version: '1', doc_type: 'report', meta: { title: '资金交易分析报告', subtitle: `分析编号 ${job.id}` }, blocks: [
        { type: 'heading', level: 1, text: '资金交易分析报告' },
        { type: 'paragraph', text: `数据集：${job.datasetId}；数据版本：${job.sourceRevision}；统计窗口：${result.window.start || '无'} 至 ${result.window.end || '无'}；规则版本：${result.ruleVersion}；时区偏移：${result.window.timezoneOffsetMinutes} 分钟。` },
        { type: 'paragraph', text: `源记录 ${result.counts.source} 行；纳入 ${result.counts.accepted} 行；无效 ${result.counts.invalid} 行；重复排除 ${result.counts.duplicates} 行；取消 ${result.counts.cancelled} 行；范围外 ${result.counts.outsideScope} 行；内部转账排除 ${result.counts.internalTransfers} 行。` },
        ...(result.source?.truncated ? [{ type: 'paragraph', text: '数据集标记为已截断。本报告仅覆盖已导入的流水。' }] : []),
        ...(result.counts.missingTransactionId ? [{ type: 'paragraph', text: `${result.counts.missingTransactionId} 行无交易编号，已保留且未按编号去重。` }] : []),
        ...(result.counts.conflictRows || result.counts.balanceWarnings || result.counts.dateOnly ? [{ type: 'paragraph',
            text: `交易编号冲突待核对 ${result.counts.conflictRows || 0} 行。余额待核对 ${result.counts.balanceWarnings || 0} 行。仅有日期 ${result.counts.dateOnly || 0} 行。` }] : []),
        { type: 'heading', level: 2, text: '币种收支概览' }, table(['币种', '收入', '支出', '净流量', '笔数'], result.currencies.map(row => [row.currency, row.income, row.expense, row.net, row.count])),
        { type: 'heading', level: 2, text: '月度收支' }, table(['币种', '月份', '收入', '支出', '净流量'], result.monthly.slice(0, 500).map(row => [row.currency, row.month, row.income, row.expense, row.net])),
        { type: 'heading', level: 2, text: '对手方汇总（已脱敏）' }, table(['币种', '账户', '收入', '支出', '笔数', '来源行'], result.counterparties.map(row => [row.currency, row.account, row.income, row.expense, row.count, row.evidenceRows.join('、')])),
        { type: 'heading', level: 2, text: '分类汇总' }, table(['币种', '分类', '收入', '支出'], result.categories.map(row => [row.currency, row.category, row.income, row.expense])),
        { type: 'heading', level: 2, text: '待核验线索' }, table(['规则', '命中数'], Object.entries(result.hitCounts).map(([rule, count]) => [labels[rule], count])),
        table(['规则', '币种', '金额', '来源行'], result.evidence.map(row => [labels[row.rule], row.currency, row.amount, row.rows.join('、')])),
        { type: 'heading', level: 2, text: '口径与限制' }, ...result.caveats.map(text => ({ type: 'paragraph', text })),
        { type: 'paragraph', text: '报告中的月份、对手方及证据列表可能因展示上限省略部分行；统计总额覆盖所有纳入记录。原始账户未发送到模型，来源行号可用于回到数据集复核。' }
    ] };
}
function tree(job) {
    const result = job.result; let sequence = 0; const node = (text, children = []) => ({ id: `finance-${++sequence}`, text: text.slice(0, 120), children });
    const root = node('资金交易分析', [node('收支概览', result.currencies.map(row => node(`${row.currency} · 净流量 ${row.net}`, [node(`收入 ${row.income}`), node(`支出 ${row.expense}`), node(`${row.count} 笔交易`)]))), node('对手方汇总', result.counterparties.slice(0, 30).map(row => node(`${row.currency} ${row.account} · ${row.count} 笔`, [node(`收入 ${row.income} / 支出 ${row.expense}`), node(`来源行 ${row.evidenceRows.join('、')}`)]))), node('待核验线索', Object.entries(result.hitCounts).map(([rule, count]) => node(`${labels[rule]} · ${count} 项`))), node('统计口径', result.caveats.map(text => node(text)))]);
    const document = require('../../../client/common/mindmap-document').normalize(root);
    document.presentation.nodes[root.id] = { note: `分析编号 ${job.id}\n数据集 ${job.datasetId}\n规则版本 ${result.ruleVersion}\n统计窗口 ${result.window.start} 至 ${result.window.end}` };
    return document;
}
function facts(job) {
    const byRule = new Map();
    for (const hit of job.result.evidence) {
        if (!byRule.has(hit.rule)) byRule.set(hit.rule, []);
        byRule.get(hit.rule).push(hit);
    }
    const sample = [];
    for (let i = 0; sample.length < 40 && [...byRule.values()].some(rows => rows.length > i); i++) {
        for (const rows of byRule.values()) if (rows[i] && sample.length < 40) sample.push(rows[i]);
    }
    return [
        ...job.result.currencies.map((row, index) => ({ id: `total-${index}`, check: 'total', text: `${row.currency} 收入 ${row.income}、支出 ${row.expense}、净流量 ${row.net}，共 ${row.count} 笔。` })),
        ...sample.map((row, index) => ({ id: `evidence-${index}`, check: row.rule, text: `${labels[row.rule]}：${row.currency} ${row.amount}，来源行 ${row.rows.join('、')}；需要人工核实。` }))
    ];
}
async function prepareAi(user, id) {
    const job = await require('./transactions').get(user, id); if (job.status !== 'succeeded') throw require('./transaction-config').invalid('请先完成交易分析。');
    const evidence = facts(job); const allowed = new Map(evidence.map(fact => [fact.id, fact]));
    return { messages: [{ role: 'system', content: '你只解释已计算的资金交易统计。请按复核优先顺序选择最多八个输入事实。只返回 JSON {"observations":[{"factId":"已存在的编号"}]}，不要返回自由文本。' }, { role: 'user', content: JSON.stringify({ facts: evidence, caveats: job.result.caveats }) }], verifyTransactionExplanation: async content => {
        await require('./transactions').get(user, id);
        let parsed; try { parsed = JSON.parse(content.replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch (_) { throw require('./transaction-config').invalid('模型没有返回可验证的结构化解读，请重试。'); }
        if (!parsed || Object.keys(parsed).length !== 1 || !Array.isArray(parsed.observations) || parsed.observations.length > 8) throw require('./transaction-config').invalid('模型解读格式无效。');
        const selected = new Set();
        const selection = parsed.observations.length ? parsed.observations : evidence.slice(0, 3).map(({ id: factId }) => ({ factId }));
        const observations = selection.map(item => {
            if (!item || Object.keys(item).length !== 1 || !allowed.has(item.factId) || selected.has(item.factId)) {
                throw require('./transaction-config').invalid('模型解读包含无效引用或自定义结论，请重新生成。');
            }
            selected.add(item.factId);
            const fact = allowed.get(item.factId);
            return { fact: { id: fact.id, text: fact.text }, comment: checks[fact.check] };
        });
        return { content: observations.map(item => `${item.fact.text}\n复核建议：${item.comment}`).join('\n\n'), observations, analysisId: id, extraPayload: { observations, analysisId: id } };
    } };
}
module.exports = { ir, tree, facts, prepareAi, labels };
