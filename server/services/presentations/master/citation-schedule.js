'use strict';

const { compact } = require('./citation-repair');
const { assertionStatus } = require('./outline-evidence-context');

const week = /^第\s*([1-9]\d{0,2})(?:\s*[-–—至到]\s*([1-9]\d{0,2}))?\s*周(?!年)/u;
const clean = text => text.replace(/\*\*|__/gu, '').trim();
const cells = line => line.text.slice(1, -1).split('|').map(clean);

function weekRange(text) {
    const normalized = text.normalize('NFKC');
    const match = week.exec(normalized);
    if (!match) return null;
    const start = Number(match[1]), end = Number(match[2] || match[1]);
    return end >= start ? { start, end, description: normalized.slice(match[0].length).trim() } : null;
}

// 周次相同不足以证明阶段相同。每行都要能在原说明中找到阶段词或具体任务，输出只采用原表相邻两列。
function matchesPhase(description, row) {
    const text = compact(description);
    const phase = compact(row[0]);
    if (phase.length >= 2 && text.includes(phase)) return true;
    // 不接受仅有“部署”“联调”等通用词的重合，至少核对两个互不重叠的词段。
    const words = new Set();
    let end = 0;
    for (const match of phase.matchAll(/(?=(\p{sc=Han}{2}|[a-zA-Z]{2,}))/gu)) {
        if (match.index < end || !text.includes(match[1])) continue;
        words.add(match[1]);
        end = match.index + match[1].length;
        if (words.size >= 2) return true;
    }
    return row.slice(2).some(cell => [...compact(cell).matchAll(/(?=(\p{sc=Han}{4}))/gu)].some(([, phrase]) => text.includes(phrase)));
}

function matchTable(lines, start, headers, path, claims) {
    const groups = [];
    let cursor = start, lastEnd = 0;
    for (const claim of claims) {
        const values = [];
        const firstLine = lines[cursor]?.line;
        do {
            const line = lines[cursor];
            if (!line || line.line !== lines[cursor - 1].line + 1 || line.text.length > 350 || !/^\|.+\|$/u.test(line.text)
                || line.contextStatus && line.contextStatus !== 'actual' || assertionStatus(line.text) !== 'actual') return null;
            const row = cells(line);
            if (row.length !== headers.length || !row[0] || row.slice(2).some(cell => /^(?:若|如果|除非|仅限|待定|待审批|取决于)/u.test(cell))
                || !matchesPhase(claim.description, row)) return null;
            const range = weekRange(row[1]);
            if (!range || range.description || range.end > claim.end || range.end <= lastEnd
                || (lastEnd && (range.start < lastEnd || range.start > lastEnd + 1))
                || (!values.length && range.start !== claim.start)) return null;
            lastEnd = range.end;
            values.push({ text: row[0] + ' ' + row[1], source: { path, quote: line.text } });
            cursor++;
        } while (lastEnd < claim.end);
        groups.push({ values, line: firstLine });
    }
    if (lines[cursor]?.line === lines[cursor - 1].line + 1 && lines[cursor].text.startsWith('|')) return null;
    return groups;
}

// 只允许一张完整且连续的阶段表，不从多表拼接，不把模型概括的跨行区间当作证据。
function restoreSchedule(materials, issues) {
    const claims = issues.map(issue => weekRange(issue.text));
    if (!claims.length || claims.some(claim => !claim?.description || /\d|已完成|已通过|实际上线|提前|延期/u.test(claim.description)
        || assertionStatus(claim.description.replace(/校准阈值$/u, '')) !== 'actual')) return null;
    let match = null;
    for (const [path, lines] of materials) {
        for (const [index, line] of lines.entries()) {
            if (line.text.length > 350 || !/^\|.+\|$/u.test(line.text)) continue;
            const headers = cells(line);
            if (!/^(?:阶段|工作阶段|实施阶段)$/u.test(headers[0]) || !/^(?:周期|时间|周次|工期)$/u.test(headers[1])
                || headers.slice(2).some(cell => !/^(?:主要)?(?:任务|工作内容|参与角色|负责人|阶段成果|交付物|成果)$/u.test(cell))
                || assertionStatus(line.text) !== 'actual' || /示例|假设|已取消/u.test(line.heading)
                || ['negated', 'pending', 'conditional'].includes(assertionStatus(line.heading))) continue;
            const separator = lines[index + 1];
            if (separator?.line !== line.line + 1 || !/^\|(?:\s*:?-+:?\s*\|)+$/u.test(separator.text)) continue;
            const groups = matchTable(lines, index + 2, headers, path, claims);
            if (!groups) continue;
            if (match) return null;
            match = { path, groups };
        }
    }
    return match;
}

// 仅当原句完整覆盖相邻两项时才合并，给按原表拆开的周次留出容量。
function fitSchedule(values, limit) {
    for (let index = 1; values.length > limit && index < values.length; index++) {
        const first = values[index - 1], second = values[index];
        if (!first.source || first.source.path !== second.source?.path || first.source.quote !== second.source.quote) continue;
        const text = clean(first.source.quote).replace(/[。；]$/u, '');
        if (text.length > 120 || compact(text) !== compact(first.text + '；' + second.text)) continue;
        values.splice(index - 1, 2, { text, source: first.source });
    }
}

module.exports = { weekRange, restoreSchedule, fitSchedule };
