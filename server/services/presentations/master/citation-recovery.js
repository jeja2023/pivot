'use strict';

const { sha256 } = require('../presentation-evidence');
const { compact, containsValue, matchesDisplayedValue, canUseCitationDraft } = require('./citation-repair');
const { normalizeStage } = require('./review-plan');
const { componentLayout } = require('./outline-visual-contract');
const { sourceLineContexts, compatibleEvidence, assertionStatus } = require('./outline-evidence-context');
const { quantitativeClauses } = require('./title-evidence');
const { error } = require('./runtime');

function canRecheckDraft(state, draft = state.citationDraft) {
    const request = state.request, pages = draft?.plan?.pages;
    return Boolean(request?.draftFirst && request.requireOutlineContent && request.operation === 'generate'
        && request.profile === 'default' && request.template?.type === 'runtime' && state.managedProject
        && !state.pageRepair && !state.review?.approvals?.design && draft?.plan?.project === state.managedProject
        && !state.lastExport && !state.planBatch && state.engine?.managedProject === 1 && state.engine?.currentExport === 1
        && state.engine?.deliveryChecklist === 1 && ['project', 'check_svg', 'finalize', 'export'].every(tool => state.engine.tools?.includes(tool))
        && !state.savedRecheckFailed && request.materials?.length && request.inputFiles?.length
        && request.inputFiles.every(file => file.kind === 'text')
        && Array.isArray(pages) && pages.length === request.pageCount && pages.every(page => componentLayout(page.layout)
            && page.values?.every(value => !value.chart)));
}

// 只消解同页同一度量的重复改写。保留原句的主语、单位及限定，不把数字相等当成原文证明。
function measure(text) {
    const value = compact(text);
    const tokens = value.match(/[+-]?\d+(?:,\d{3})*(?:\.\d+)?/gu);
    if (tokens?.length !== 1) return '';
    const start = value.indexOf(tokens[0]);
    const unit = /^(?:亿元|万元|千元|元|个百分点|%|天|周|个月|小时|分钟|秒|路|台|套|人|件|次|项|家|个)/u.exec(value.slice(start + tokens[0].length));
    return unit ? tokens[0] + unit[0] : '';
}

function uniqueSourceLine(lines, quote) {
    const key = compact(quote);
    if (!key) return null;
    const found = lines.filter(line => line.key.includes(key));
    return found.length === 1 && found[0].key.indexOf(key) === found[0].key.lastIndexOf(key) ? found[0] : null;
}

const clean = text => text.replace(/\*\*|__/gu, '').replace(/^\s*[-*+]\s+/u, '').trim();
const valid = text => text.length > 0 && text.length <= 120 && !/[\u0000-\u001f\u007f]/u.test(text);
const entry = (text, path, quote) => ({ text, source: { path, quote } });

function restoreSentence(line, value, token) {
    const sentences = line.text.split(/(?<=[。！？；])/u).map(part => part.trim()).filter(part =>
        measure(part) === token && containsValue(part, value.text));
    if (sentences.length !== 1) return null;
    const quote = sentences[0];
    const text = clean(quote).replace(/[。；]$/u, '');
    if (!valid(text) || !compatibleEvidence(text, quote, line.contextStatus)) return null;
    return [entry(text, value.source.path, quote)];
}

function restoreRow(line, value) {
    const { path, quote } = value.source;
    if (line.text !== quote.trim() || !line.heading || line.heading.length > 350 || !/^\|.+\|$/u.test(line.text)) return null;
    const row = clean(line.text).split('|').map(cell => cell.trim()).filter(Boolean);
    const text = row.join(' ');
    const label = clean(line.heading.replace(/^#{1,6}\s+(?:\d+[.、]\s*)?/u, ''));
    if (row.length < 2 || !valid(text) || !valid(label) || measure(text) !== measure(value.text) || !matchesDisplayedValue(text, value.text)
        || !matchesDisplayedValue(text, quote) || quantitativeClauses(label).length
        || !compatibleEvidence(text, quote, line.contextStatus)) return null;
    return [entry(label, path, line.heading), entry(text, path, quote)];
}

function sameSubject(claim, restored, token) {
    const source = compact(restored.at(-1).text), proposed = compact(claim);
    if (!proposed.includes(token) || !source.includes(token)) return false;
    if (/(?:已完成|实际|实测|已实现|已达到|增长|下降|同比|环比|未完成|不超过|不低于|至少|超过|去年|今年|上年|本年)/u.test(proposed)
        && !source.includes(proposed)) return false;
    if (restored.length === 2) {
        const heading = compact(restored[0].text);
        const label = heading.split(/[:：]/u)[0];
        const metric = compact(restored[1].text.split(' ')[0]);
        return label.length >= 2 && metric.length >= 2 && proposed.startsWith(label) && proposed.includes(metric + token);
    }
    const [before, after] = source.split(token);
    const [prefix, suffix] = proposed.split(token);
    const subject = before.replace(/(?:约|为|共|可控制在|控制在|达到|建议预留至)+$/u, '');
    const direct = prefix.replace(/(?:约|为|共|可控制在|控制在|达到|建议预留至)+$/u, '');
    return (after.length >= 3 && suffix.startsWith(after.slice(0, 3))
            && (!direct || /^(?:按|共|合计|预计|预算)$/u.test(direct) || subject.endsWith(direct)))
        || (subject.length >= 4 && direct.endsWith(subject.slice(-4))
            && (subject.endsWith(direct) || direct.endsWith(subject)
                || direct.split(/时?[,，]|且/u).every(part => part.length >= 4 && subject.includes(part))));
}

async function recoverCitations(state, failure, readSource) {
    const { citationDraft, citationIssues } = failure;
    if (!canRecheckDraft(state, citationDraft) || !canUseCitationDraft(citationDraft, citationIssues)
        || citationIssues.some(issue => issue.titleClaim || issue.imagePath || issue.missing)) return null;
    const draft = globalThis.structuredClone(citationDraft);
    const indexed = new Map();
    const materialLines = async path => {
        if (indexed.has(path)) return indexed.get(path);
        const material = state.request.materials.find(item => item.path === path);
        if (!material || !state.request.inputFiles.some(file => file.path === path && file.kind === 'text')
            || !/^inputs\/material-[1-9]\d*\.md$/u.test(path)) return [];
        const raw = await readSource(path);
        if (sha256(raw) !== material.digest) {
            throw error('原材料快照已变化，请核对原文件后重新制作。', 'PPT_MASTER_INPUT_CHANGED', 409);
        }
        let heading = '';
        const lines = sourceLineContexts(raw).map(line => {
            if (/^#{1,6}\s/u.test(line.text)) heading = line.text;
            return { ...line, heading, key: compact(line.text) };
        });
        indexed.set(path, lines);
        return lines;
    };
    const repaired = [];
    for (const number of new Set(citationIssues.map(issue => issue.page))) {
        const page = draft.plan.pages[number - 1];
        const issues = citationIssues.filter(issue => issue.page === number);
        const replacements = new Map();
        for (const issue of issues) {
            const value = page.values[issue.item - 1];
            const token = measure(value.text);
            if (!token || matchesDisplayedValue(page.title, value.text)) return null;
            const candidates = value.source ? [value] : page.values.filter(other =>
                other.source && measure(other.text) === token && !other.chart && !other.source.imageOrigin);
            if (candidates.length !== 1) return null;
            const anchor = candidates[0], { path, quote } = anchor.source;
            const line = uniqueSourceLine(await materialLines(path), quote);
            if (!line || !containsValue(quote, anchor.text)) return null;
            const restored = line.text.startsWith('|') ? restoreRow(line, anchor) : restoreSentence(line, anchor, token);
            if (!restored || !value.source && !sameSubject(value.text, restored, token)) return null;
            if (value.source && (restored.length !== 1 || assertionStatus(restored[0].text) === 'actual')) return null;
            replacements.set(anchor, restored);
            if (value !== anchor) replacements.set(value, []);
            repaired.push({ page: number, item: issue.item, path, line: line.line });
        }
        page.values = page.values.flatMap(value => replacements.get(value) || [value]);
    }
    // 仅替换当前草稿中已逐项找到原文的条目。旧轮次未处理的事实约束继续生效，整稿回到同一份清单校验。
    const citationFacts = state.citationFacts?.filter(fact => !citationIssues.some(issue =>
        fact.page === issue.page && fact.item === issue.item && fact.text === issue.text));
    try {
        const compiled = await normalizeStage(draft, { ...state, citationFacts, citationDraft: undefined }, readSource);
        return { requestInput: { ...draft, ...compiled, context: compiled.plan.summary }, repaired };
    } catch (failure) {
        if (failure.code !== 'PPT_MASTER_ACTION_INVALID') throw failure;
        return null;
    }
}

module.exports = { canRecheckDraft, recoverCitations };
