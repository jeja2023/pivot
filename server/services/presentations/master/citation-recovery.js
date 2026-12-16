'use strict';

const { sha256 } = require('../presentation-evidence');
const { compact, containsValue, matchesDisplayedValue, canUseCitationDraft, uniqueSentence, supportsClaimContext } = require('./citation-repair');
const { normalizeStage } = require('./review-plan');
const { componentLayout } = require('./outline-visual-contract');
const { sourceLineContexts, compatibleEvidence, assertionStatus } = require('./outline-evidence-context');
const { quantitativeClauses } = require('./title-evidence');
const { weekRange, restoreSchedule, fitSchedule } = require('./citation-schedule');
const { checklistLimits } = require('./checklist-limits');
const { error } = require('./runtime');

const RECHECK_VERSION = 3;
const descriptive = text => /(?:\.NET\s*(?:Core\s*)?\d|^两项均不(?:含|包括))/iu.test(text) && !quantitativeClauses(text).length;

// 有原稿即可在登记清单前查证。仅用检查点完成排版和导出还需要额外的模板、版式和执行器能力。
function canReviewMaterials(state, draft) {
    const { request } = state;
    return Boolean(request?.draftFirst && request.requireOutlineContent && request.operation === 'generate'
        && ['default', 'quick'].includes(request.profile) && !request.outlinePlan && state.managedProject
        && !state.pageRepair && !state.review?.approvals?.design && draft?.plan?.project === state.managedProject
        && !state.lastExport && !state.planBatch && request.materials?.length && request.inputFiles?.length
        && request.inputFiles.every(file => file.kind === 'text')
        && Array.isArray(draft.plan.pages) && draft.plan.pages.length === request.pageCount);
}

function canRecheckDraft(state, draft = state.citationDraft) {
    const request = state.request, pages = draft?.plan?.pages;
    // 旧检查点只为新增可复核的类型再开放一次，避免同一份材料反复空跑。
    const retry = !state.savedRecheckFailed || (state.savedRecheckVersion || 1) < RECHECK_VERSION
        && state.citationRepair?.some(issue => !issue.titleClaim && !issue.missing && !issue.imagePath && typeof issue.text === 'string'
            && (measure(issue.text) || !issue.path && (weekRange(issue.text) || descriptive(issue.text))));
    return Boolean(canReviewMaterials(state, draft) && request.profile === 'default' && request.template?.type === 'runtime'
        && state.engine?.managedProject === 1 && state.engine?.currentExport === 1
        && state.engine?.deliveryChecklist === 1 && ['project', 'check_svg', 'finalize', 'export'].every(tool => state.engine.tools?.includes(tool))
        && retry && pages.every(page => componentLayout(page.layout)
            && page.values?.every(value => !value.chart)));
}

// 只消解同页同一度量的重复改写。保留原句的主语、单位及限定，不把数字相等当成原文证明。
function measure(text) {
    const value = compact(text);
    const tokens = value.match(/[+-]?\d+(?:,\d{3})*(?:\.\d+)?(?:[-–—~至到]\d+(?:\.\d+)?)?/gu);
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

// 未指定出处时只能认领完整原句。其他材料即便只是引用了同一句的片段，也不据此选择来源。
function uniqueMaterialSentence(indexed, sources, text) {
    const key = compact(text).replace(/[。！？；]$/u, '');
    if (!/\d/u.test(key) || !/\p{L}{2}/u.test(key) || /^[+−-]?\d/u.test(key)) return null;
    let match;
    for (const [path, lines] of indexed) {
        const source = sources.get(path);
        if (!source.normalized.includes(key)) continue;
        const line = uniqueSourceLine(lines, key);
        const quote = uniqueSentence(source, text);
        if (match || !line || !quote || !supportsClaimContext(source, quote, text)) return null;
        match = { source: { path, quote }, line: line.line };
    }
    return match;
}

function restoreSentence(line, value, token) {
    const claim = compact(value.text).replace(/[。；]$/u, '');
    // 锚点只定位原句。计量前的“按”允许与数量之间带有范围说明，原稿中的限定必须完整展示。
    const [prefix, suffix] = claim.split(token);
    const byScope = prefix.match(/^(.*按)(约)?$/u);
    const matchesScope = part => {
        if (!byScope || !suffix || !/\p{L}{2}/u.test(suffix)) return false;
        const [before, after] = compact(part).split(token);
        const start = before.lastIndexOf(byScope[1]);
        const scope = before.slice(start + byScope[1].length);
        return start >= 0 && after?.startsWith(suffix) && /^(?:(?:单个|单一|每个|每)[\p{L}]{1,8})?约?$/u.test(scope)
            && (!byScope[2] || before.endsWith('约'));
    };
    const sentences = line.text.split(/(?<=[。！？；])/u).map(part => part.trim()).filter(part =>
        measure(part) === token && (containsValue(part, claim) || matchesScope(part))
        && (containsValue(part, value.source.quote) || containsValue(value.source.quote, part)));
    if (sentences.length !== 1) return null;
    const quote = sentences[0];
    const text = clean(quote).replace(/[。；]$/u, '');
    if (!valid(text) || !compatibleEvidence(text, quote, line.contextStatus)) return null;
    return [entry(text, value.source.path, quote)];
}

// 重复改写可能还带有报价口径等独立说明。只从同一原行恢复唯一命中的完整句子。
function additionalScope(line, text, anchor) {
    const tail = text.split(/[，,]/u).at(-1).trim();
    if (tail === text || tail.length < 5 || compact(anchor.text).includes(compact(tail))) return [];
    const sentences = line.text.split(/(?<=[。！？；])/u).map(part => part.trim()).filter(part => containsValue(part, tail));
    if (sentences.length !== 1) return [];
    const quote = sentences[0], scope = clean(quote).replace(/[。；]$/u, '');
    return valid(scope) && !quantitativeClauses(scope).length && compatibleEvidence(scope, quote, line.contextStatus)
        ? [entry(scope, anchor.source.path, quote)] : [];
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

async function restoreMeasure(page, value, materialLines, replacements) {
    const token = measure(value.text);
    if (!token || matchesDisplayedValue(page.title, value.text)) return null;
    const candidates = value.source ? [value] : page.values.filter(other =>
        other.source && measure(other.text) === token && !other.chart && !other.source.imageOrigin);
    if (candidates.length !== 1) return null;
    const anchor = candidates[0], { path, quote } = anchor.source;
    const line = uniqueSourceLine(await materialLines(path), quote);
    if (!line || !containsValue(quote, token)) return null;
    const restored = line.text.startsWith('|') ? restoreRow(line, anchor) : restoreSentence(line, anchor, token);
    if (!restored || !value.source && !sameSubject(value.text, restored, token)) return null;
    if (value.source && (restored.length !== 1 || assertionStatus(restored[0].text) === 'actual'
        && containsValue(quote, value.text))) return null;
    replacements.set(anchor, restored);
    if (value !== anchor) replacements.set(value, restored.length === 1 ? additionalScope(line, value.text, restored[0]) : []);
    return { path, line: line.line };
}

async function recoverCitations(state, failure, readSource) {
    const { citationDraft, citationIssues } = failure;
    if (!(state.savedSourcesOnly ? canRecheckDraft(state, citationDraft) : canReviewMaterials(state, citationDraft))
        || !canUseCitationDraft(citationDraft, citationIssues)
        || state.request.materials.some(material => !/^[a-f0-9]{64}$/u.test(material.digest || '')
            || !/^inputs\/material-[1-9]\d*\.md$/u.test(material.path)
            || !state.request.inputFiles.some(file => file.path === material.path && file.kind === 'text'))
        || citationIssues.some(issue => issue.imagePath || issue.missing)) return null;
    const draft = globalThis.structuredClone(citationDraft);
    const indexed = new Map();
    const sources = new Map();
    const materialLines = async path => {
        if (indexed.has(path)) return indexed.get(path);
        const material = state.request.materials.find(item => item.path === path);
        if (!material) return [];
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
        sources.set(path, { raw, normalized: lines.map(line => line.key).join('\n') });
        return lines;
    };
    // 无来源的条目须查遍本次材料。复用同一索引，不为每个数据项重复读取所有文件。
    if (citationIssues.some(issue => !issue.path)) {
        for (const { path } of state.request.materials) await materialLines(path);
    }
    const repaired = [];
    const unresolved = [];
    for (const number of new Set(citationIssues.map(issue => issue.page))) {
        const page = draft.plan.pages[number - 1];
        const issues = citationIssues.filter(issue => issue.page === number);
        const replacements = new Map();
        const weekly = issues.filter(issue => !issue.titleClaim && !issue.path && !page.values[issue.item - 1].source
            && !page.values[issue.item - 1].chart && weekRange(issue.text));
        let schedule;
        if (weekly.length && weekly.every(issue => !matchesDisplayedValue(page.title, issue.text))) {
            schedule = restoreSchedule(indexed, weekly);
        }
        for (const issue of issues) {
            const value = page.values[issue.item - 1];
            const position = { page: number, item: issue.item };
            if (value?.chart || value?.source?.imageOrigin) {
                unresolved.push(issue);
                continue;
            }
            const weekIndex = weekly.indexOf(issue);
            if (!issue.path && !value?.source && weekIndex < 0) {
                const found = uniqueMaterialSentence(indexed, sources, issue.text);
                if (found && (!issue.titleClaim || !page.titleSource)) {
                    if (issue.titleClaim) page.titleSource = found.source;
                    else value.source = found.source;
                    repaired.push({ ...position, path: found.source.path, line: found.line });
                    continue;
                }
            }
            if (issue.titleClaim) {
                unresolved.push(issue);
                continue;
            }
            if (!value.source && !issue.path && descriptive(value.text)) {
                repaired.push({ ...position, descriptive: true });
                continue;
            }
            if (weekIndex >= 0) {
                const group = schedule?.groups[weekIndex];
                if (group) {
                    replacements.set(value, group.values);
                    repaired.push({ ...position, path: schedule.path, line: group.line, rows: group.values.length });
                } else unresolved.push(issue);
            } else {
                const source = await restoreMeasure(page, value, materialLines, replacements);
                if (source) repaired.push({ ...position, ...source });
                else unresolved.push(issue);
            }
        }
        page.values = page.values.flatMap(value => replacements.get(value) || [value]);
        if (schedule) fitSchedule(page.values, checklistLimits(state).perPage - (page.keyPoints?.length || 0));
    }
    if (!repaired.length) return null;
    // 仅替换当前草稿中已逐项找到原文的条目。旧轮次未处理的事实约束继续生效，整稿回到同一份清单校验。
    const resolved = citationIssues.filter(issue => !unresolved.includes(issue));
    const citationFacts = state.citationFacts?.filter(fact => !resolved.some(issue =>
        fact.page === issue.page && fact.item === issue.item && fact.text === issue.text));
    try {
        const compiled = await normalizeStage(draft, { ...state, citationFacts, citationDraft: undefined }, readSource);
        return { requestInput: { ...draft, ...compiled, context: compiled.plan.summary }, repaired };
    } catch (failure) {
        if (failure.code !== 'PPT_MASTER_ACTION_INVALID') throw failure;
        // 其余条目仍须逐项查证。只保留重新校验后确实缩小且未引入新问题的清单，沿用重排后的项号。
        if (failure.citationIssues?.length && failure.citationIssues.length === unresolved.length
            && failure.citationIssues.every(issue => !issue.missing && unresolved.some(before =>
                before.page === issue.page && before.text === issue.text && before.path === issue.path && before.titleClaim === issue.titleClaim))) {
            return { pending: failure, repaired };
        }
        return null;
    }
}

module.exports = { canRecheckDraft, recoverCitations, RECHECK_VERSION };
