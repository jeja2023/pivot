'use strict';

// 证据沿原始行保留范围。逗号后的限定语和引号外的状态属于同一句。
const sentenceBoundary = /[。！？!?；;\n]/u;
const pending = /(?:没有|尚未|并未|未经|未能|未曾|还没|未予)\s*(?:得到|进行|获得)?(?:确认|核实|核证|统计|测定|验收|通过|完成|上线|验证|达到|提供|证明|开展|实施)|(?:待|有待)(?:确认|核实|核对|验证|统计|审批|验收)|未(?:确认|核实|核证|统计|验证|验收)|(?:并非|不是|不代表).{0,20}(?:实测|事实|结果)|(?:尚|暂)?无(?:依据|材料|资料|数据|证据).{0,10}(?:支持|证明|确认)|(?:暂)?不确定|是否属实/u;
const negated = /(?:否认|不属实|未发生|并无|没有实现|未达到|未实现|不具备|尚无).{0,24}|(?:并非|不是|不代表)(?!因为)/u;
const forecast = /(?:预计|预测|预估|估算|假设|假定|拟定|计划|目标|上限|预算|阈值|基准|参考值|示例值|样例|模拟值|情景测算|意向|拟于|拟达|力争|预期|应达到|可达到|有望)/u;
const conditional = /^(?:若|如(?:果)?|当|假如|如果)|在[^。！？；;\n]{1,60}(?:情况|条件|前提)下|(?:通过|完成|达标|验收)后/u;
const qualitativeFact = /已获(?:得)?|获得了|显著(?:改善|提升|降低|减少|缩短|提高)|(?:高度|一致|普遍)认可|(?:可(?:以)?|能够|足以|完全)(?:彻底|完全|显著|有效)?(?:消除|杜绝|避免|替代|解决)|(?:已|完全|有效|能够)(?:彻底)?(?:消除|杜绝|替代)|优于|领先于|实现了|证实了|证明了|(?:不存在|已无).{1,12}(?:风险|问题|隐患)/u;
const instruction = /^(?:请|需(?:要)?|须|应(?:当)?|先|将|拟|待|若|如(?:果)?|计划|建议|必须|下一步|(?:确认|核验|核对|检查|验证|测试|安排|评估|记录|查看|复查)(?!通过|达标|完成))/u;
const plain = value => String(value || '').normalize('NFKC').trim();

function evidenceSentences(value) {
    return plain(value).split(sentenceBoundary).map(part => part.trim()).filter(Boolean);
}

function assertionStatus(value) {
    const text = plain(value).replace(/^(?:[-*+]\s+)?(?:\*\*|__)?/u, '');
    if (pending.test(text)) return 'pending';
    if (negated.test(text)) return 'negated';
    // 周计划任务列中的校准动作不代表周期列是指标阈值。保留实际阈值、条件和待确认限定。
    const context = /^\|[^|]+\|\s*第\s*\d+[^|]*周\s*\|/u.test(text)
        ? text.replace(/(?:阈值校准|校准阈值)(?=\s*\|)/gu, '') : text;
    if (forecast.test(context)) return 'planned';
    if (conditional.test(text)) return 'conditional';
    return 'actual';
}

function needsQualitativeEvidence(value) {
    const text = plain(value);
    return qualitativeFact.test(text) && !instruction.test(text) && assertionStatus(text) === 'actual';
}

function compatibleEvidence(claim, sentence, inheritedStatus) {
    const explicit = assertionStatus(sentence);
    return assertionStatus(claim) === (explicit === 'actual' && inheritedStatus ? inheritedStatus : explicit);
}

function evidenceScopes(text) {
    return evidenceSentences(text).flatMap(sentence => [sentence, ...sentence.split(/[，,]/u)
        .map(part => part.trim()).filter(part => /^(?:实测|实际|经核实|经确认|经统计|统计结果|记录显示)/u.test(part))]);
}

function sourceLineContexts(source) {
    let contextStatus;
    return source.split(/\r?\n/u).flatMap((line, index) => {
        const text = line.trim();
        if (!text) { contextStatus = undefined; return []; }
        const heading = plain(text).replace(/^#{1,6}\s*/u, '');
        if (/^(?:(?:以下(?:是|为)?)?(?:计划|目标|预测|预估|预算|假设|待核对|待确认|实际|实测|已核实)(?:阶段|业务)?(?:数据|数值|值|结果|记录|指标|统计|明细|表)?)[：:]?$/u.test(heading)) {
            contextStatus = assertionStatus(heading);
        } else if (/^#{1,6}\s/u.test(text)) contextStatus = undefined;
        return [{ text, line: index + 1, contextStatus }];
    });
}

module.exports = { evidenceSentences, evidenceScopes, assertionStatus, needsQualitativeEvidence, compatibleEvidence, sourceLineContexts };
