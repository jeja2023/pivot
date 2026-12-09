'use strict';

const money = require('./transaction-money');
const labels = Object.freeze({
    largeAmount: '大额交易', roundAmount: '整数金额', lateNight: '凌晨交易',
    frequency: '短时高频', quickInOut: '短时进出匹配', balanceMismatch: '余额连续性差异'
});

function publicHit(rule, row, related = []) {
    return { rule, currency: row.currency, amount: money.format(money.abs(row.amount)), rows: [...new Set([row.sourceRow, ...related])].slice(0, 20) };
}

function closeBalanceGroup(ledger, hit) {
    const group = ledger.balanceGroup;
    if (!group) return;
    const { row, count } = group;
    if (count > 1 || row.dateOnly) {
        // 同一时刻的组内顺序无法确认，跳过组的两个边界。
        ledger.balance = null;
        ledger.balanceDelta = 0n;
        return;
    }
    if (row.balance === null) {
        if (ledger.balance !== null) ledger.balanceDelta += row.amount;
        return;
    }
    if (ledger.balance !== null && ledger.balance + ledger.balanceDelta + row.amount !== row.balance) {
        hit('balanceMismatch', row, [ledger.balanceRow]);
    }
    ledger.balance = row.balance;
    ledger.balanceRow = row.sourceRow;
    ledger.balanceDelta = 0n;
}

function visitHits(records, config, hit) {
    const currentRules = config.version >= 3;
    const candidateRules = config.version >= 4;
    const thresholds = new Map(Object.entries(config.rules.thresholds).map(([currency, amount]) => [currency, money.parse(amount)]));
    const roundAmount = money.parse(config.rules.roundAmount);
    const quickMinimum = money.parse(config.rules.quickMinimum);
    const ledgers = new Map();
    for (const row of records) {
        const magnitude = money.abs(row.amount);
        const threshold = thresholds.get(row.currency); if (threshold && magnitude >= threshold) hit('largeAmount', row);
        if (row.amount !== 0n && magnitude % roundAmount === 0n) hit('roundAmount', row);
        const ledgerKey = JSON.stringify([row.account, row.currency]);
        if (!ledgers.has(ledgerKey)) ledgers.set(ledgerKey, {
            frequency: [], frequencyIndex: 0, incoming: [], incomingIndex: 0, balance: null, balanceTime: null, unknownUntil: null,
            available: 0n, timestampIncome: 0n, timestamp: null, balanceGroup: null, balanceDelta: 0n
        });
        const ledger = ledgers.get(ledgerKey);
        if (row.dateOnly) {
            if (candidateRules) {
                closeBalanceGroup(ledger, hit);
                ledger.balanceGroup = null;
            }
            ledger.balance = null;
            ledger.unknownUntil = row.time + 86400000;
            continue;
        }
        if (row.hour < 6) hit('lateNight', row);
        const cutoff = row.time - config.rules.windowMinutes * 60000;
        ledger.frequency.push(row); while (ledger.frequency[ledger.frequencyIndex]?.time < cutoff) ledger.frequencyIndex++;
        if (ledger.frequency.length - ledger.frequencyIndex === config.rules.frequency) hit('frequency', row, ledger.frequency.slice(ledger.frequencyIndex, ledger.frequencyIndex + 19).map(item => item.sourceRow));
        if (candidateRules) {
            if (ledger.balanceGroup?.row.time === row.time) ledger.balanceGroup.count++;
            else {
                closeBalanceGroup(ledger, hit);
                ledger.balanceGroup = { row: row.time < (ledger.unknownUntil ?? -Infinity) ? { ...row, dateOnly: true } : row, count: 1 };
            }
            if (ledger.timestamp !== row.time) {
                ledger.timestamp = row.time;
                ledger.timestampIncome = 0n;
            }
        } else {
            const orderedBalance = !currentRules || (ledger.balanceTime < row.time && (!ledger.unknownUntil || ledger.balanceTime >= ledger.unknownUntil));
            if (row.balance !== null && ledger.balance !== null && orderedBalance && ledger.balance + row.amount !== row.balance) hit('balanceMismatch', row);
            ledger.balance = row.balance;
            ledger.balanceTime = row.time;
        }
        while (ledger.incoming[ledger.incomingIndex]?.time < cutoff) {
            ledger.available -= ledger.incoming[ledger.incomingIndex++].remaining;
        }
        if (row.amount > 0n) {
            ledger.incoming.push({ time: row.time, sourceRow: row.sourceRow, remaining: row.amount });
            ledger.available += row.amount;
            ledger.timestampIncome += row.amount;
        }
        else if (row.amount < 0n) {
            if (candidateRules && (magnitude < quickMinimum || (ledger.available - ledger.timestampIncome) * 100n < magnitude * 90n)) continue;
            let remaining = -row.amount; const related = []; let consumed = 0n;
            while (remaining > 0n && ledger.incomingIndex < ledger.incoming.length) {
                const incoming = ledger.incoming[ledger.incomingIndex];
                if (currentRules && incoming.time >= row.time) break;
                const take = incoming.remaining < remaining ? incoming.remaining : remaining;
                incoming.remaining -= take;
                ledger.available -= take;
                remaining -= take;
                consumed += take;
                if (related.length < 19) related.push(incoming.sourceRow);
                if (!incoming.remaining) ledger.incomingIndex++;
            }
            if (-row.amount >= quickMinimum && consumed * 100n >= -row.amount * 90n) hit('quickInOut', row, related);
        }
    }
    if (candidateRules) for (const ledger of ledgers.values()) closeBalanceGroup(ledger, hit);
}

function indexEvidence(records, config, rule) {
    const limit = 20;
    const matches = [];
    visitHits(records, config, (key, row, related) => {
        if (key === rule) matches.push(related ? [row, related] : [row]);
    });
    return {
        rule,
        page(page) {
            const start = (page - 1) * limit;
            const rows = matches.slice(start, start + limit).map(([row, related]) => publicHit(rule, row, related));
            return { rows, total: matches.length, page, limit };
        }
    };
}

module.exports = { labels, visitHits, publicHit, indexEvidence };
