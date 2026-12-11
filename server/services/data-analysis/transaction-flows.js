'use strict';

const money = require('./transaction-money');
const { invalid } = require('./transaction-config');
const { mask, normalizeAccount, prepareRecords, timestamp } = require('./transaction-engine');
const pageSize = 20;
const overviewLimit = 100;

function normalizeFlowQuery(input, timezone) {
    const { account = 0, group = 0, page = 1, search = '', currency = '', from = '', to = '', overview = false } = input || {};
    if (!Number.isSafeInteger(account) || account < 0 || !Number.isSafeInteger(group) || group < 0
        || (group && !account) || !Number.isSafeInteger(page) || page < 1 || page > 20000
        || typeof search !== 'string' || search.length > 256 || typeof currency !== 'string'
        || (currency && !/^[A-Z]{3}$/.test(currency)) || typeof overview !== 'boolean'
        || (overview && (account || group || search || page !== 1))) throw invalid('账户往来查询参数无效。');
    const date = value => {
        if (typeof value !== 'string' || (value && !/^\d{4}-\d{2}-\d{2}$/.test(value))) throw invalid('请选择有效的交易日期。');
        return value ? timestamp(value, timezone) : null;
    };
    const start = date(from);
    const last = date(to);
    if (start !== null && last !== null && start > last) throw invalid('起始日期应早于或等于截止日期。');
    return { account, group, page, search: search.trim(), currency, start, end: last === null ? null : last + 86400000, overview };
}

function createExplorer(rows, config) {
    const { records } = prepareRecords(rows, config, { forIndex: true });
    const byNumber = new Map();
    const accounts = [];
    const findOrAddAccount = number => {
        if (!byNumber.has(number)) {
            const entry = { id: accounts.length + 1, number, recorded: false, rows: null, names: null, label: null };
            byNumber.set(number, entry);
            accounts.push(entry);
        }
        return byNumber.get(number);
    };
    const accountCount = entry => Array.isArray(entry.rows) ? entry.rows.length : 1;
    const nameValues = entry => entry.names instanceof Set ? entry.names : entry.names ? [entry.names] : [];
    const includesName = (entry, name) => entry.names instanceof Set ? entry.names.has(name) : entry.names === name;
    function addRow(entry, row) {
        if (!entry.rows) entry.rows = row;
        else if (Array.isArray(entry.rows)) entry.rows.push(row);
        else entry.rows = [entry.rows, row];
    }
    for (const row of records) {
        const own = findOrAddAccount(row.account);
        own.recorded = true;
        addRow(own, row);
        if (row.counterpartyAccount) {
            const peer = findOrAddAccount(row.counterpartyAccount);
            if (peer !== own) addRow(peer, row);
            if (config.mapping.counterpartyName && row.counterpartyName) {
                if (!peer.names) peer.names = row.counterpartyName;
                else if (peer.names instanceof Set) peer.names.add(row.counterpartyName);
                else if (peer.names !== row.counterpartyName) peer.names = new Set([peer.names, row.counterpartyName]);
            }
        }
    }
    function accountLabel(entry) {
        if (!entry) return null;
        if (!entry.label) {
            const masked = new Set();
            let checked = 0;
            for (const name of nameValues(entry)) {
                const first = String.fromCodePoint(name.codePointAt(0));
                masked.add(first === name ? '**' : first + '**');
                if (masked.size === 3 || ++checked === 5) break;
            }
            entry.label = { id: entry.id, label: mask(entry.number), recorded: entry.recorded, count: accountCount(entry), names: [...masked] };
        }
        return entry.label;
    }
    const byActivity = accounts.slice().sort((a, b) => accountCount(b) - accountCount(a) || a.id - b.id);
    const sourceRows = [];
    for (const row of records) sourceRows[row.sourceRow] = row;
    let lastGrouping;
    let lastEvidence;
    let lastOverview;
    const project = ({ rows: _rows, other, ...group }) => ({ ...group, other: accountLabel(other), totalAmount: money.format(group.totalAmount) });

    function overview(query) {
        const filterKey = JSON.stringify([query.currency, query.start, query.end]);
        if (lastOverview?.key === filterKey) return lastOverview.result;
        const currencies = new Set();
        const matchingAccounts = new Set();
        const groups = new Map();
        for (const row of records) {
            currencies.add(row.currency);
            if (!inRange(row, query)) continue;
            // 每行只从实际记账端汇总一次，首条来源行仍可交给原有逐笔查询。
            const account = byNumber.get(row.account);
            const { key, other, direction, own } = classify(account, row);
            matchingAccounts.add(account.id);
            if (other) matchingAccounts.add(other.id);
            const groupKey = `${account.id}:${key}`;
            let group = groups.get(groupKey);
            if (!group) {
                group = { account, id: row.sourceRow, other, direction, own, currency: row.currency, count: 0, totalAmount: 0n };
                groups.set(groupKey, group);
            }
            group.count++;
            group.totalAmount += money.abs(row.amount);
        }
        const rows = [...groups.values()].sort((a, b) => b.count - a.count || a.id - b.id).slice(0, overviewLimit)
            .map(({ account, ...group }) => ({ ...project(group), account: accountLabel(account) }));
        const result = { overview: true, rows, total: groups.size, totalAccounts: matchingAccounts.size, limit: overviewLimit, currencies: [...currencies].sort() };
        lastOverview = { key: filterKey, result };
        return result;
    }

    function select(query) {
        if (query.overview) return overview(query);
        const start = (query.page - 1) * pageSize;
        const paginate = (entries, project) => ({ rows: entries.slice(start, start + pageSize).map(project), total: entries.length, page: query.page, limit: pageSize });
        if (!query.account) {
            const number = normalizeAccount(query.search, config.accountFormat);
            const matches = query.search ? byActivity.filter(entry => entry.number === number
                || (number.length >= 4 && entry.number.endsWith(number)) || includesName(entry, query.search)) : byActivity;
            return paginate(matches, accountLabel);
        }

        const account = accounts[query.account - 1];
        if (!account) throw invalid('所选账户不在本次分析范围内。');
        const filterKey = JSON.stringify([query.account, query.currency, query.start, query.end]);
        if (lastGrouping?.key !== filterKey) {
            lastEvidence = null;
            lastGrouping = { key: filterKey, ...groupAccount(account, query) };
        }
        const { currencies, groups, byKey } = lastGrouping;
        const base = { account: accountLabel(account), currencies };
        if (query.group) {
            const anchor = sourceRows[query.group];
            const related = anchor && (anchor.account === account.number || anchor.counterpartyAccount === account.number);
            const group = related && inRange(anchor, query) && byKey.get(classify(account, anchor).key);
            if (!group) throw invalid('该组流水不在当前筛选范围内。');
            return { ...base, ...paginate(Array.isArray(group.rows) ? group.rows : [group.rows], row => ({
                sourceRow: row.sourceRow, time: row.time, dateOnly: row.dateOnly, amount: money.format(money.abs(row.amount)), currency: row.currency
            })) };
        }
        return { ...base, ...paginate(groups, project) };
    }

    function classify(account, row) {
        const own = row.account === account.number;
        const other = byNumber.get(own ? row.counterpartyAccount : row.account);
        const direction = other === account ? 'self' : row.amount === 0n ? 'zero' : (row.amount > 0n) === own ? 'in' : 'out';
        return { key: `${other?.id || 0}:${row.currency}:${direction}:${own}`, other, direction, own };
    }

    function inRange(row, query) {
        return (!query.currency || row.currency === query.currency) && (query.start === null || row.time >= query.start)
            && (query.end === null || row.time < query.end);
    }

    function groupAccount(account, query) {
        const currencies = new Set();
        const groups = new Map();
        for (const row of Array.isArray(account.rows) ? account.rows : [account.rows]) {
            currencies.add(row.currency);
            if (!inRange(row, query)) continue;
            const { key, other, direction, own } = classify(account, row);
            if (!groups.has(key)) groups.set(key, {
                id: row.sourceRow, other, currency: row.currency, direction, own,
                totalAmount: 0n, count: 0, firstTime: row.time, lastTime: row.time, rows: null
            });
            const group = groups.get(key);
            addRow(group, row);
            group.totalAmount += money.abs(row.amount);
            group.count++;
            group.lastTime = row.time;
        }
        const ordered = [...groups.values()].sort((a, b) => {
            if (a.currency !== b.currency) return a.currency < b.currency ? -1 : 1;
            if (a.totalAmount !== b.totalAmount) return a.totalAmount > b.totalAmount ? -1 : 1;
            return b.count - a.count || a.id - b.id;
        });
        return { currencies: [...currencies].sort(), groups: ordered, byKey: groups };
    }
    function evidence(query) {
        if (lastEvidence?.rule !== query.rule) {
            lastGrouping = null;
            lastEvidence = require('./transaction-rules').indexEvidence(records, config, query.rule);
        }
        return lastEvidence.page(query.page);
    }
    return { select, evidence };
}

function explore(rows, config, query) {
    return createExplorer(rows, config).select(query);
}

module.exports = { createExplorer, explore, normalizeFlowQuery };
