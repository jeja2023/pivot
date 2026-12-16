'use strict';

const { posix } = require('node:path');
const { parse: parsePageXml, serialize: serializePageXml } = require('../presentation-pptx-xml');
const { compact, containsValue, matchesDisplayedValue } = require('./citation-repair');
const { confirmedWrite } = require('./observations');
const { error } = require('./runtime');
const { matchesPageCheck } = require('./tool-checks');
const { blockedProject } = require('./project-preparation');
const { pageItems } = require('./checklist-limits');
const { exactVisibleText, matchesAllowedClosedText, isStructuralSlideToken } = require('./closed-text-policy');

const SVG = 'http://www.w3.org/2000/svg';
const pageDirectories = new Set(['svg_output', 'authoring-svg-flat', 'authoring-svg-layered']);
const nonRendering = new Set(['defs', 'clipPath', 'mask', 'pattern', 'symbol', 'marker', 'title', 'desc', 'metadata']);
const zeroOpacity = value => value !== null && /^(?:0+(?:\.0+)?|\.0+)%?$/.test(value.trim());
const SOURCE_RETRY_WINDOW = 3;
const SOURCE_RETRY_MAX = 6;

function tableCellText(value) {
    if (typeof value === 'string') return value;
    if (Array.isArray(value?.paragraphs)) return value.paragraphs.map(part =>
        typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text
            : Array.isArray(part?.runs) ? part.runs.map(run => typeof run?.text === 'string' ? run.text : '').join('') : ''
    ).join(' ');
    return typeof value?.text === 'string' ? value.text : '';
}

function tableRows(node) {
    const kind = node.getAttribute('data-pptx-replace-with') || node.getAttribute('data-pptx-native');
    if (node.localName !== 'g' || kind !== 'table') return [];
    const metadata = Array.from(node.childNodes).find(child =>
        child.nodeType === 1 && child.namespaceURI === SVG && child.localName === 'metadata' && child.getAttribute('type') === 'application/json');
    let data;
    try { data = JSON.parse(metadata?.textContent || node.getAttribute('data-pptx-json') || 'null'); }
    catch (_) { return []; }
    if (data?.schema !== 'ppt-master.semantic-table.v2') return [];
    return [data.columns, ...(Array.isArray(data.rows) ? data.rows : [])].flatMap(row => {
        if (!Array.isArray(row)) return [];
        const cells = row.map(tableCellText);
        return [...cells, cells.join(' ')];
    });
}

function authoringGate(state, plan = state.review?.approvals?.design?.plan) {
    const { operation, profile, draftFirst } = state.request;
    if (!draftFirst || operation !== 'generate' || !['default', 'quick'].includes(profile)
        || !state.engine?.tools?.includes('check_svg') || !state.managedProject || state.managedProject !== plan?.project
        || !plan.pages?.length) return null;
    if (!state.authoringPages && (state.milestones?.firstPageWrite || state.lastExport || state.pageRepair)) return null;
    return state.authoringPages ||= { paths: {}, first: 'unwritten' };
}

function sourcePath(action, project) {
    if (!['write', 'copy'].includes(action.action) || !action.path?.startsWith(project + '/')) return '';
    const [dir, file, extra] = action.path.slice(project.length + 1).split('/');
    return pageDirectories.has(dir) && file && /\.svg$/i.test(file) && !extra ? action.path : '';
}

function pageNumber(path) {
    return Number(/^(?:[A-Za-z]+[-_]?)?(\d+)(?:[-_][\p{L}\p{N}._-]+)?\.svg$/iu.exec(posix.basename(path))?.[1]);
}

function comparePageNames(leftPath, rightPath) {
    // 与执行器 slide_roster 对齐，文件名数字分段比较，相等时用原文件名决胜。
    const left = posix.basename(leftPath), right = posix.basename(rightPath);
    const a = left.toLowerCase().split(/(\d+)/u), b = right.toLowerCase().split(/(\d+)/u);
    for (let index = 0; index < Math.min(a.length, b.length); index++) {
        const text = index % 2 === 0;
        const x = text ? a[index] : BigInt(a[index]), y = text ? b[index] : BigInt(b[index]);
        if (x !== y) return x < y ? -1 : 1;
    }
    return a.length - b.length || (left === right ? 0 : left < right ? -1 : 1);
}

function hidden(node) {
    const style = node.getAttribute('style') || '';
    return node.getAttribute('display') === 'none' || ['hidden', 'collapse'].includes(node.getAttribute('visibility'))
        || zeroOpacity(node.getAttribute('opacity'))
        || /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*(?:0+(?:\.0+)?|\.0+)%?)\s*(?:;|$)/i.test(style);
}

function appendGroupTitles(groupTitles, parts, groupRuns = null) {
    let current = [];
    for (const part of [...parts, null]) {
        if (!part?.text || /[\d.,+±−负-]$/u.test(compact(current.at(-1)?.text || '')) && /^[\d.,]/u.test(compact(part.text))) {
            if (current.length > 1) {
                groupTitles.push(current.map(item => item.text).join(' '));
                if (groupRuns) groupRuns.push([...current]);
            }
            current = [];
        }
        if (part) current.push(part);
    }
}

const decorativePrimitives = new Set(['rect', 'line', 'circle', 'ellipse', 'path', 'polyline', 'polygon']);

function visibleText(root, allowGroupTitles) {
    const fragments = [], tables = [], groupTitles = [], groupRuns = [];
    function collectSvgFragments(node, inText = false) {
        if (node.nodeType === 3 || node.nodeType === 4) return inText ? node.nodeValue || '' : '';
        if (node.nodeType !== 1 || node.namespaceURI !== SVG || nonRendering.has(node.localName) || hidden(node)) return '';
        tables.push(...tableRows(node));
        const fromText = inText || node.localName === 'text';
        const children = Array.from(node.childNodes);
        const parts = children.map(child => collectSvgFragments(child, fromText));
        if (fromText) {
            const text = parts.join('');
            if (!inText) fragments.push({ node, text });
            return text;
        }
        if (allowGroupTitles && node.localName === 'g') {
            // 只合并同一显式组中的连续可见文本（跳过卡片内的分隔线/底框等纯几何图元），不把相邻数字拼成新数值。
            appendGroupTitles(groupTitles, parts.flatMap((text, index) => {
                const child = children[index];
                if (child.nodeType !== 1) return [];
                if (!text && decorativePrimitives.has(child.localName)) return [];
                return [{ node: child, text }];
            }), groupRuns);
        }
        return '';
    }
    collectSvgFragments(root);
    return { fragments, tables, groupTitles, groupRuns };
}

function sourceError(message, page, kind) {
    return Object.assign(error(message, 'PPT_MASTER_PAGE_SOURCE_REVIEW_REQUIRED', 422), { pageCheck: { page, kind } });
}

// 旧执行器逐个文本框回读。只把同组、同样式、同起点的连续行写回一个文本框，保留原行距和文字。
// 复用可见性和数字边界检查，不能跨过隐藏对象或把两段数字拼成新数值。
function joinPageTextLines(root, page) {
    const allowed = new Set([page.title, ...pageItems(page).filter(item => !item.chart).map(item => item.text)].map(exactVisibleText));
    const maxLength = Math.max(...Array.from(allowed, value => value.length));
    const { groupRuns } = visibleText(root, true);
    for (const run of groupRuns) {
        for (let start = 0; start < run.length - 1; start++) {
            const first = run[start].node;
            const size = Number(first.getAttribute('font-size'));
            const x = first.getAttribute('x');
            const attributes = Array.from(first.attributes);
            if (!(size > 0) || !/^\d+(?:\.\d+)?$/u.test(x) || attributes.some(attr =>
                !/^(?:x|y|fill|font-family|font-size|font-weight|letter-spacing)$/u.test(attr.name))) continue;
            let text = '', previousY;
            const lines = [];
            for (let end = start; end < run.length && text.length < maxLength; end++) {
                const { node, text: part } = run[end];
                const y = Number(node.getAttribute('y'));
                if (!Number.isFinite(y) || !node.getAttribute('y') || !part.trim() || node.childNodes.length !== 1 || node.firstChild.nodeType !== 3
                    || node.attributes.length !== attributes.length
                    || attributes.some(attr => attr.name !== 'y' && node.getAttribute(attr.name) !== attr.value)) break;
                const dy = end === start ? 0 : y - previousY;
                if (end !== start && (dy < size || dy > 2 * size)) break;
                previousY = y;
                lines.push({ node, dy });
                text += exactVisibleText(part);
                if (!allowed.has(text)) continue;
                if (end === start) break;
                for (const line of lines) {
                    const span = root.ownerDocument.createElementNS(SVG, 'tspan');
                    span.setAttribute('x', x);
                    span.setAttribute('dy', String(line.dy));
                    span.appendChild(line.node.firstChild);
                    first.appendChild(span);
                    if (line.node !== first) line.node.parentNode.removeChild(line.node);
                }
                start = end;
                break;
            }
        }
    }
}

function confirmedGroupNodes(groupRuns, allowed) {
    const accepted = new Set();
    const maxLength = Math.max(0, ...Array.from(allowed, value => value.length));
    for (const run of groupRuns) {
        for (let start = 0; start < run.length - 1; start++) {
            let combined = exactVisibleText(run[start].text);
            for (let end = start + 1; end < run.length && combined.length < maxLength; end++) {
                combined += exactVisibleText(run[end].text);
                if (allowed.has(combined)) {
                    for (const { node } of run.slice(start, end + 1)) accepted.add(node);
                }
            }
        }
    }
    return accepted;
}

function inspectPageSource(text, expected, engine = {}, { verifyClosedText = false, totalPages = 0, pruneExtraText = false } = {}) {
    const equivalent = engine.checklistDisplayEquivalence === 1;
    const groupedAllowed = engine.checklistGroupedValues === 1;
    const document = parsePageXml(text);
    const { documentElement } = document;
    if (documentElement?.localName !== 'svg' || documentElement.namespaceURI !== SVG) throw new Error('缺少有效的 SVG 根节点');
    const { fragments, tables, groupTitles, groupRuns } = visibleText(documentElement, equivalent || groupedAllowed);
    const texts = fragments.map(item => item.text);
    const missingTitle = ![...texts, ...(equivalent ? groupTitles : [])].some(fragment => compact(fragment).includes(compact(expected.title))
        || equivalent && matchesDisplayedValue(fragment, expected.title));
    const contents = [...texts, ...tables, ...(groupedAllowed ? groupTitles : [])];
    const items = pageItems(expected);
    const missingValues = items.flatMap((value, index) =>
        value.chart || contents.some(fragment => (equivalent ? matchesDisplayedValue : containsValue)(fragment, value.text)) ? [] : [index + 1]);
    const visible = [...texts, ...tables];
    let closedCheck = {};
    if (verifyClosedText) {
        const allowed = new Set([expected.title, ...items.map(value => value.text), ...(expected.extraText || [])]
            .map(exactVisibleText).filter(Boolean));
        const confirmedNodes = groupedAllowed ? confirmedGroupNodes(groupRuns, allowed) : new Set();
        const isUnexpected = raw => {
            const value = exactVisibleText(raw);
            return value && !matchesAllowedClosedText(raw, allowed)
                && !isStructuralSlideToken(raw, { page: expected.page, totalPages });
        };
        const unexpectedFragments = fragments.filter(item => !confirmedNodes.has(item.node) && isUnexpected(item.text));
        const unexpectedTables = tables.filter(isUnexpected);
        const unexpectedItems = [...unexpectedFragments.map(item => item.text), ...unexpectedTables];
        if (pruneExtraText && unexpectedFragments.length && !unexpectedTables.length && !missingTitle && !missingValues.length) {
            const affectedParents = new Set();
            for (const { node } of unexpectedFragments) {
                if (node.parentNode) affectedParents.add(node.parentNode);
                node.parentNode.removeChild(node);
            }
            for (const parent of affectedParents) {
                if (parent === documentElement || parent.localName !== 'g' || parent.parentNode !== documentElement) continue;
                const hasNative = Boolean(parent.getAttribute('data-pptx-native') || parent.getAttribute('data-pptx-replace-with'));
                if (hasNative || parent.getElementsByTagName('text').length > 0) continue;
                const elementKids = Array.from(parent.childNodes || []).filter(child => child.nodeType === 1);
                if (!elementKids.length) parent.parentNode.removeChild(parent);
                else if (!parent.getAttribute('data-pptx-role')) parent.setAttribute('data-pptx-role', 'decoration');
            }
            const cleanedSvg = serializePageXml(document);
            const checked = inspectPageSource(cleanedSvg, expected, engine, { verifyClosedText, totalPages });
            // 仅移除可独立删除的文字对象，复核通过后再交给实际渲染和导出检查。
            if (!checked.unexpectedText && !checked.missingTitle && !checked.missingValues.length) return { ...checked, cleanedSvg };
        }
        closedCheck = {
            unexpectedText: unexpectedItems.length > 0,
            ...(unexpectedItems.length ? { unexpectedItems: [...new Set(unexpectedItems)].slice(0, 12).map(item => item.slice(0, 200)) } : {})
        };
    }
    return { missingTitle, missingValues, actual: visible.slice(0, 40).map(value => value.slice(0, 300)), ...closedCheck };
}

function requirePageSource(state, action) {
    const plan = state.review?.approvals?.design?.plan;
    const gate = authoringGate(state, plan);
    if (!gate) return;
    const path = sourcePath(action, plan.project);
    if (!path) return;
    const page = pageNumber(path), expected = plan.pages[page - 1];
    if (action.action !== 'write' || !expected || !path.endsWith('.svg') || posix.dirname(path) !== plan.project + '/svg_output') {
        throw sourceError('请用 write 写入当前项目 svg_output 下带页码的源稿，例如 slide_01.svg。', null, 'source_path');
    }
    if (gate.paths[page] && gate.paths[page] !== path || Object.entries(gate.paths).some(([number, other]) =>
        other !== path && (Number(number) < page) !== (comparePageNames(other, path) < 0))) {
        throw sourceError('请沿用已写入的文件名，确保 SVG 文件名排序与已登记的页序一致。', page, 'source_path');
    }
    if (!state.pageRepair && page !== 1 && gate.first !== 'passed') {
        throw sourceError('请先写入并通过第 1 页检查，再继续制作后续页面。', 1, 'first_page_pending');
    }
    let inspection;
    try {
        inspection = inspectPageSource(action.text, expected, state.engine);
    } catch (_) {
        throw sourceError(`第 ${page} 页 SVG 格式无效，请修正后重新写入。`, page, 'source_xml');
    }
    const { missingTitle, missingValues, actual } = inspection;
    const groupedValues = state.engine?.checklistGroupedValues === 1;
    if (missingTitle || missingValues.length) {
        const detail = [missingTitle ? '完整标题' : '', ...missingValues.map(item => '第 ' + item + ' 项正文')].filter(Boolean);
        const required = {
            ...(missingTitle ? { title: expected.title } : {}),
            ...(missingValues.length ? { values: missingValues.map(item => ({ item, text: pageItems(expected)[item - 1].text })) } : {})
        };
        const failure = sourceError(`第 ${page} 页缺少清单中的${detail.join('、')}。缺失的精确原文：${JSON.stringify(required)}。请将上述文字原样放入可见 <text> 对象${groupedValues ? '，拆排时将连续文字放在同一组' : ''}。`, page, 'source_content');
        failure.publicMessage = `第 ${page} 页缺少清单中的${detail.join('、')}，正在按清单核对修正。`;
        failure.pageDifference = { expected: required, actual };
        throw failure;
    }
}

function firstPageAction(state, path) {
    const { managedProject, request } = state;
    return { action: 'run', tool: 'check_svg', args: [
        managedProject, ...(request.profile === 'quick' ? ['--quick-generate'] : []),
        '--canonical-authoring', '--stage', 'page', '--page', path, '--json'
    ] };
}

function withFirstPageCheck(state, turn) {
    if (!turn.actions || !authoringGate(state) || state.pageRepair) return turn;
    const index = turn.actions.findIndex(action => action.action === 'write' && pageNumber(sourcePath(action, state.managedProject)) === 1);
    if (index < 0) return turn;
    const actions = [...turn.actions];
    const check = firstPageAction(state, actions[index].path);
    if (matchesPageCheck(actions[index + 1], check) && actions[index + 1].args.includes('--json')) return turn;
    actions.splice(index + 1, 0, check);
    return { ...turn, actions };
}

function resumeFirstPageCheck(state) {
    if (!state.pageRepair && authoringGate(state)?.first === 'pending') {
        return { actions: [firstPageAction(state, state.authoringPages.paths[1])] };
    }
    return null;
}

function recordPageProof(state, action, observation) {
    const gate = state.authoringPages;
    if (!gate || state.pageRepair) return;
    const path = sourcePath(action, state.managedProject);
    if (path && confirmedWrite(action, observation)) {
        const page = pageNumber(path);
        gate.paths[page] = path;
        if (state.sourceFailures?.[page]) {
            state.sourceFailures[page].resolved = true;
            state.sourceFailures[page].attempts = 0;
        }
        if (page === 1) gate.first = 'pending';
        return;
    }
    if (gate.paths[1] && matchesPageCheck(action, firstPageAction(state, gate.paths[1]))) {
        gate.first = !observation.error && observation.result?.exitCode === 0 ? 'passed' : 'failed';
        if (gate.first === 'failed') observation.pageCheck = { page: 1, kind: 'first_page_layout' };
    }
}

function authoringPageGuidance(state) {
    const plan = state.review?.approvals?.design?.plan;
    const gate = authoringGate(state, plan);
    if (!gate || state.pageRepair) return '';
    const failed = Object.keys(gate.proofs || {}).find(number => gate.proofs[number].failed);
    const nextPage = gate.first !== 'passed' ? 1 : failed ? Number(failed)
        : (plan?.pages || []).findIndex((_, index) => !gate.paths[index + 1]) + 1;
    const target = nextPage > 0 ? plan?.pages?.[nextPage - 1] : null;
    const targetContent = target ? `当前待写第 ${nextPage} 页已登记清单原文：${JSON.stringify({
        title: target.title,
        ...(target.keyPoints?.length ? { keyPoints: target.keyPoints } : {}),
        values: (target.values || []).filter(value => !value.chart).map(value => value.text)
    })}。该页可见 <text> 须逐字包含上述标题与每项正文（若含待核对占位文字亦须原样保留）。` : '';
    return [
        '按清单页序写入当前项目的 svg_output/slide_01.svg、slide_02.svg 等。标题和正文优先各用一个可见 SVG <text>，保留清单中的指标和文字。原生表格可用对应单元格或同行数据。用同一对象内的 <tspan> 换行时保持共同起点，坐标独立的片段可能被导出为不同文本框。',
        state.engine?.checklistDisplayEquivalence === 1 && '需要分排标题时，可在同一个 SVG <g> 内放置连续的标题 <text>。同指标与口径下，元、千元、万元和亿元可作精确换算，百分比可增减末尾小数零。',
        state.engine?.checklistGroupedValues === 1 && '拆排指标名和数值时，使用同一个 SVG <g> 内连续的可见 <text>。数字及其符号写在同一对象中。',
        gate.first !== 'passed' && (gate.paths[1]
            ? `现有第 1 页可重新检查，使用 ${JSON.stringify(firstPageAction(state, gate.paths[1]))}。内容有误时才改写源稿。`
            : '先写第 1 页，宿主立即执行单页检查。通过后再制作后续页。首张页面的内容分组需声明 data-pptx-bounds，文字需留出边界余量。'),
        gate.proofs && '已逐页核验的稿件和当前设计规范由宿主保留。只写未完成页或复检明确指出的失败页；未写入页面不要调用检查。',
        gate.proofs && '页面状态：' + Object.entries(gate.proofs).map(([index, proof]) =>
            index + (proof.failed ? '需修复' : proof.passed ? '已通过' : '待检查')).join('、') + '。',
        gate.moreWork && '正在等待完成附加工作。完成后请在动作批次顶层提交 continueAuthoring:false 或提供完整导出动作。',
        failed && '请优先修复第 ' + failed + ' 页：' + (gate.proofs[failed].reason || '页面检查未通过') + '。',
        targetContent
    ].filter(Boolean).join(' ');
}

function requireAuthoringPages(state, project) {
    if (state.pageRepair || project !== state.managedProject) return;
    const plan = state.review?.approvals.design?.plan;
    const gate = authoringGate(state, plan);
    if (!gate) return;
    const missing = plan.pages.flatMap((_, index) => gate.paths[index + 1] ? [] : [index + 1]);
    if (gate.first !== 'passed' || missing.length) {
        throw sourceError(gate.first !== 'passed' ? '导出前须通过首张 SVG 检查。'
            : '导出前仍需写入第 ' + missing.join('、') + ' 页。', gate.first !== 'passed' ? 1 : missing[0], 'first_page_pending');
    }
}

function recordSourceFailure(state, failure) {
    const number = failure.pageCheck?.page;
    if (!Number.isInteger(number) || !['source_content', 'source_xml'].includes(failure.pageCheck.kind) || !state.review?.approvals?.design?.plan?.pages?.[number - 1]) return false;
    const records = state.sourceFailures ||= {};
    const page = records[number] ||= { attempts: 0, limit: SOURCE_RETRY_WINDOW, failures: [] };
    if (page.attempts < page.limit) {
        page.attempts++;
        page.resolved = false;
        const { expected = {}, actual = null } = failure.pageDifference || {};
        page.failures.push({ message: failure.publicMessage || '页面 SVG 格式无效。',
            missingTitle: Boolean(expected.title), missingValues: (expected.values || []).map(value => value.item), actual });
    }
    return page.attempts >= page.limit;
}

function legacyPageProgress(state) {
    const plan = state?.review?.approvals?.design?.plan;
    if (!plan?.pages?.length) return undefined;
    const historical = new Map();
    const latest = new Map();
    for (const round of state.usageDiagnostics || []) {
        for (const action of round.turnSummary?.actions || []) {
            const check = action.pageCheck;
            if (action.confirmed && action.action === 'write' && /^svg_output\//u.test(action.path || '')) {
                latest.set(pageNumber(action.path), 'written');
            }
            if (!check?.page || !['source_content', 'source_xml'].includes(check.kind)) continue;
            const failures = historical.get(check.page) || [];
            failures.push({ message: check.kind === 'source_xml' ? '当轮页面 SVG 格式无效。' : '当轮页面源稿的标题或正文与清单不一致。',
                historical: true });
            historical.set(check.page, failures);
            latest.set(check.page, 'needs_attention');
        }
    }
    return plan.pages.map((page, index) => {
        const number = index + 1, detail = state.sourceFailures?.[number];
        const evidenceIssues = (state.draftCitationIssues || []).filter(issue => issue.page === number);
        const blocked = number === 1 && state.authoringPages?.first !== 'passed' && blockedProject(state.projectPreparation);
        const proof = state.authoringPages?.proofs?.[number];
        const status = (blocked || proof?.failed || (detail ? !detail.resolved : latest.get(number) === 'needs_attention')) ? 'needs_attention'
            : proof?.passed ? 'passed'
            : number === 1 && state.authoringPages?.first === 'passed' ? 'passed'
            : state.authoringPages?.paths?.[number] ? 'written' : 'unknown';
        const failures = [...(detail?.failures || historical.get(number) || []), ...(proof?.reason ? [{ message: proof.reason }] : [])];
        return { page: number, title: page.title, points: pageItems(page).map(item => item.text), status,
            ...(blocked ? { projectBlocked: true } : {}),
            attempts: failures.length, failures: blocked ? [{ message: '项目规范校验未通过，尚未检查本页 SVG。' + blocked }, ...failures] : failures,
            canRetry: Boolean(!blocked && detail && !detail.resolved && detail.attempts < SOURCE_RETRY_MAX),
            evidenceIssues };
    });
}

function retryLegacySource(state, number) {
    const page = state.sourceFailures?.[number];
    if (!page || page.resolved || page.attempts >= SOURCE_RETRY_MAX || page.attempts < page.limit) {
        throw error('本页当前无法重试，请核对制作状态。', 'PPT_MASTER_OUTLINE_PAGE_RETRY_UNAVAILABLE', 409);
    }
    page.limit = Math.min(page.attempts + SOURCE_RETRY_WINDOW, SOURCE_RETRY_MAX);
}

module.exports = { inspectPageSource, requirePageSource, withFirstPageCheck, resumeFirstPageCheck, recordPageProof, authoringPageGuidance, requireAuthoringPages,
    authoringGate, sourcePath, pageNumber, firstPageAction, joinPageTextLines,
    recordSourceFailure, legacyPageProgress, retryLegacySource, isStructuralSlideToken };
