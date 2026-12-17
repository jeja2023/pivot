'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { analyze } = require('../server/services/data-analysis/transaction-engine');
const { parse, format } = require('../server/services/data-analysis/transaction-money');
const { normalize } = require('../server/services/data-analysis/transaction-config');
const { createExplorer, explore, normalizeFlowQuery } = require('../server/services/data-analysis/transaction-flows');
const mapping = { account: 'c_1', counterpartyAccount: 'c_2', counterpartyName: 'c_3', time: 'c_4', amount: 'c_5', currency: 'c_6', transactionId: 'c_7', memo: 'c_8' };
test('资金关系概览跨账户汇总，显示上限、币种过滤和来源行核对使用同一口径', () => {
    const config = normalize({ mapping });
    const rows = Array.from({ length: 101 }, (_, index) => ({
        source_row: index + 1, account: `1000${index}0123`, counterpartyAccount: `2000${index}0456`,
        time: '2026-10-01', amount: '-0.12345678', currency: 'CNY'
    }));
    const first = rows[0];
    rows.push({ ...first, source_row: 102, time: '2026-10-02' });
    rows.push({ ...first, source_row: 103, account: first.counterpartyAccount, counterpartyAccount: first.account, amount: '0.12345678' });
    rows.push({ ...first, source_row: 104, currency: 'USD', time: '2026-10-03' });
    const index = createExplorer(rows, config);
    const read = query => index.select(normalizeFlowQuery(query, config.timezoneOffsetMinutes));
    const all = read({ overview: true });
    assert.equal(all.total, 103);
    assert.equal(all.totalAccounts, 202);
    assert.equal(all.rows.length, 100);
    assert.deepEqual(all.currencies, ['CNY', 'USD']);
    assert.deepEqual(all.rows[0], { id: 1, account: all.rows[0].account, other: all.rows[0].other, direction: 'out', own: true, currency: 'CNY', totalAmount: '0.24691356', count: 2 });
    assert.notEqual(all.rows[0].account.label, first.account);
    assert.deepEqual(read({ account: all.rows[0].account.id, group: 1 }).rows.map(row => row.sourceRow), [1, 102]);
    const filtered = read({ overview: true, from: '2026-10-03', currency: 'USD' });
    assert.deepEqual(filtered.rows.map(row => row.id), [104]);
    assert.deepEqual(read({ overview: true, from: '2026-10-04' }).rows, []);
    assert.throws(() => read({ overview: true, account: 1 }), /查询参数无效/);
    assert.throws(() => read({ overview: 'true' }), /查询参数无效/);
});
test('交易金额精确到八位，币种和账户不合并，重复、撤销及无效行单独计数', () => {
    assert.equal(format(parse('0.1') + parse('0.2')), '0.30'); assert.equal(format(parse('9007199254740993.12345678')), '9007199254740993.12345678'); assert.throws(() => parse('1e6')); assert.throws(() => parse('1.000000001'));
    const rows = [
        { source_row: 1, account: '001', counterpartyAccount: '002', time: '2026-02-01 01:00:00', amount: '0.1', currency: 'CNY', transactionId: '01' },
        { source_row: 2, account: '001', counterpartyAccount: '002', time: '2026-02-01 02:00:00', amount: '0.2', currency: 'CNY', transactionId: '02' },
        { source_row: 3, account: '001', counterpartyAccount: '002', time: '2026-02-01 02:00:00', amount: '0.2', currency: 'CNY', transactionId: '02' },
        { source_row: 4, account: '001', counterpartyName: '同名', time: '2026-02-02', amount: '10', currency: 'USD' },
        { source_row: 5, account: '001', counterpartyName: '同名', time: '2026-02-03', amount: '20', currency: 'USD' },
        { source_row: 6, account: '001', time: '2026-02-30', amount: '1', currency: 'CNY' }
    ];
    const result = analyze(rows, { mapping });
    assert.equal(result.currencies.find(row => row.currency === 'CNY').income, '0.30'); assert.equal(result.currencies.find(row => row.currency === 'USD').income, '30.00'); assert.equal(result.counterpartyCount, 3); assert.equal(result.counts.duplicates, 1); assert.equal(result.counts.invalid, 1); assert.equal(result.window.timezoneOffsetMinutes, 480);
    assert.equal(result.counterparties.filter(row => !row.identified).length, 2); assert.ok(!JSON.stringify(result.counterparties).includes('同名')); assert.ok(!JSON.stringify(result).includes('"001"'));
});
test('方向、退款冲正、账户范围、分类修正及时间窗规则都有来源行证据', () => {
    const rows = [
        { source_row: 1, account: '001', counterpartyAccount: '003', time: '2026-10-01 01:00:00', amount: '10000', direction: '入', memo: '工资' },
        { source_row: 2, account: '001', counterpartyAccount: '004', time: '2026-10-01 01:10:00', amount: '9500', direction: '出' },
        { source_row: 3, account: '001', counterpartyAccount: '004', time: '2026-10-01 03:00:00', amount: '-100', direction: '出', status: '冲正' },
        { source_row: 4, account: '001', counterpartyAccount: '002', time: '2026-10-01 03:01:00', amount: '10', direction: '出' },
        { source_row: 5, account: '001', counterpartyAccount: '004', time: '2026-10-01 03:01:00', amount: '100', direction: '入', status: '已取消' }
    ];
    const config = { mapping: { ...mapping, direction: 'c_9', status: 'c_10', currency: '' }, amountMode: 'direction', incomeValues: ['入'], expenseValues: ['出'], accounts: ['001', '002'], internalTransfer: 'exclude-both-in-scope', rules: { thresholds: { CNY: '9000' }, frequency: 2, windowMinutes: 60 }, categories: [{ id: 'salary', field: 'memo', operator: 'contains', value: '工资', label: '工资收入' }], corrections: { 2: '人工修正' } };
    const result = analyze(rows, config);
    assert.equal(result.currencies[0].income, '10100.00'); assert.equal(result.currencies[0].expense, '9500.00'); assert.equal(result.counts.reversals, 1); assert.equal(result.counts.internalTransfers, 1); assert.equal(result.counts.cancelled, 1);
    assert.ok(result.categories.some(row => row.category === '人工修正')); const quick = result.evidence.find(row => row.rule === 'quickInOut'); assert.deepEqual(quick.rows, [2, 1]); assert.equal(result.hitCounts.frequency, 1); assert.ok(result.ruleVersion.length === 64);
});
test('新分析识别常见金额和时间格式，保留不同账号并标记无法确认的流水', () => {
    const row = (source_row, account, time, amount, currency = 'CNY') => ({ source_row, account, time, amount, currency });
    const rows = [
        row(1, '000123', '2026/11/1 9:30', '￥００１，２００．５０'),
        row(2, '123', '2026年11月1日 10:20:30', '(人民币 200.50)'),
        row(3, '123', '20261101112030', 'US$+1,000.00000001', 'USD'),
        row(4, '123', '2026-11-01 11:20:30', 'US$500'),
        row(5, '123', '2026-11-01 11:20:30', '1,23'),
        row(6, '1.23E+17', '2026-11-01', '100'),
        row(7, '123', '11/1/2026', '100')
    ];
    const result = analyze(rows, { mapping });
    assert.deepEqual(result.currencies.map(item => [item.currency, item.income, item.expense, item.net]), [
        ['CNY', '1200.50', '200.50', '1000.00'], ['USD', '1000.00000001', '0.00', '1000.00000001']
    ]);
    assert.deepEqual(result.issues.map(issue => issue.row), [4, 5, 6, 7]);
    assert.match(result.issues[0].reason, /币种不一致/);
    const config = normalize({ mapping });
    assert.equal(explore(rows, config, normalizeFlowQuery({ search: '123' }, 480)).total, 1);
    assert.equal(explore(rows, config, normalizeFlowQuery({}, 480)).total, 2);
    assert.equal(analyze(rows.slice(0, 3), { mapping, version: 1 }).counts.accepted, 0);
});
test('Excel 导入保留文本和补零账号并从日期单元格读取完整时间', async t => {
    const XLSX = require('@e965/xlsx');
    const { readSpreadsheet } = require('../server/services/data-analysis/datasets');
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-statement-xlsx-'));
    t.after(() => fs.rm(folder, { recursive: true, force: true }));
    for (const date1904 of [false, true]) {
        const sheet = XLSX.utils.aoa_to_sheet([
            ['账号', '交易时间', '金额', '时长'],
            [123, (date1904 ? 44865 : 46327) + 9.5 / 24, 1200.5, 1.5],
            ['000123456789012345678', '2026年11月1日 10:20:30', '（200.50）', ''],
            ['000124', date1904 ? 44865 : 46327, 0.12345678, ''],
            ['000124', '2026-11-01 13:00', 1200.50123, '']
        ]);
        sheet.A2.z = '000000';
        sheet.B2.z = 'dd/mm/yy';
        sheet.C2.z = '"￥"#,##0.00';
        sheet.D2.z = '[h]:mm';
        sheet.B4.z = 'dd/mm/yy';
        sheet.C4.z = '0.00';
        sheet.C5.z = '#,##0.00';
        const book = XLSX.utils.book_new();
        book.Workbook = { WBProps: { date1904 } };
        XLSX.utils.book_append_sheet(book, sheet, '流水');
        const file = path.join(folder, `流水-${date1904}.xlsx`);
        await fs.writeFile(file, XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }));
        const { rows } = await readSpreadsheet(file, file);
        assert.deepEqual(rows[0], { c_1: '000123', c_2: '2026-11-01 09:30:00.000', c_3: '￥1,200.50', c_4: '36:00' });
        assert.equal(rows[1].c_1, '000123456789012345678');
        assert.equal(rows[2].c_2, '2026-11-01');
        const result = analyze(rows.map((item, index) => ({ source_row: index + 1, account: item.c_1, time: item.c_2, amount: item.c_3 })), {
            mapping: { account: 'c_1', time: 'c_2', amount: 'c_3' }
        });
        assert.equal(result.currencies[0].net, '2200.62468678');
        assert.equal(result.counts.dateOnly, 1);
    }
});
test('账户往来保留两侧记账、方向、来源行和范围，支持按对手账户继续追溯', () => {
    const config = normalize({ mapping });
    const rows = [
        { source_row: 1, account: '00012345', counterpartyAccount: '00023456', time: '2026-10-01 09:00:00', amount: '-100', currency: 'CNY', transactionId: '01' },
        { source_row: 2, account: '00023456', counterpartyAccount: '00012345', time: '2026-10-01 09:00:00', amount: '100', currency: 'CNY', transactionId: '01' },
        { source_row: 3, account: '00023456', counterpartyAccount: '00034567', time: '2026-10-01 09:10:00', amount: '-98', currency: 'CNY', transactionId: '02' },
        { source_row: 4, account: '00023456', counterpartyAccount: '00034567', time: '2026-10-01 09:10:00', amount: '-98', currency: 'CNY', transactionId: '02' },
        { source_row: 5, account: '00023456', counterpartyAccount: '00034567', time: '2026-10-02 09:10:00', amount: '-50', currency: 'USD' },
        { source_row: 6, account: '00023456', counterpartyAccount: '', time: '2026-10-01 10:10:00', amount: '0', currency: 'CNY' },
        { source_row: 7, account: '00023456', counterpartyAccount: '00023456', time: '2026-10-01 10:15:00', amount: '-5', currency: 'CNY' }
    ];
    const read = query => explore(rows, config, normalizeFlowQuery(query, config.timezoneOffsetMinutes));
    const matches = read({ search: '2345' });
    assert.equal(matches.total, 1);
    assert.equal(matches.rows[0].label, '00***2345');
    assert.ok(!JSON.stringify(read({})).includes('00012345'));
    const first = read({ account: matches.rows[0].id });
    assert.deepEqual(first.rows.map(row => [row.id, row.direction, row.own, row.totalAmount]), [[1, 'out', true, '100.00'], [2, 'out', false, '100.00']]);
    const account = first.rows[0].other.id;
    const second = read({ account, currency: 'CNY', to: '2026-10-01' });
    assert.deepEqual(second.rows.map(row => [row.id, row.direction, row.count]), [[1, 'in', 1], [2, 'in', 1], [3, 'out', 1], [7, 'self', 1], [6, 'zero', 1]]);
    assert.equal(second.rows.find(row => row.id === 3).other.recorded, false);
    assert.deepEqual(read({ account, group: 3 }).rows.map(row => row.sourceRow), [3]);
    assert.deepEqual(read({ account, from: '2026-10-02' }).rows.map(row => row.id), [5]);
    assert.throws(() => read({ account, group: 5, currency: 'CNY' }), /不在当前筛选范围/);
    assert.throws(() => read({ from: '2026-10-02', to: '2026-10-01' }), /起始日期/);
});

test('时间精度、余额异常和同号冲突分别处理，汇总与记录顺序无关', () => {
    const row = (source_row, time, amount, extra = {}) => ({ source_row, account: '000123', currency: 'CNY', time, amount, ...extra });
    const rows = [
        row(1, '2026-12-02', '5000', { balance: '—' }),
        row(2, '2026-12-02', '-4900'),
        row(3, '2026-12-03 10:00', '100', { transactionId: '01' }),
        row(4, '2026-12-03 10:00', '200', { transactionId: '01' }),
        row(5, '2026-12-03 10:00', '100', { transactionId: '01' }),
        row(6, '2026-12-04 10:00', '5000'),
        row(7, '2026-12-04 10:00', '-4900')
    ];
    const input = { mapping: { ...mapping, balance: 'c_9' } };
    const result = analyze(rows, input);
    assert.deepEqual(result.currencies, analyze(rows.toReversed(), input).currencies);
    assert.equal(result.currencies[0].net, '200.00');
    assert.equal(result.counts.conflictRows, 3);
    assert.equal(result.counts.dateOnly, 2);
    assert.equal(result.counts.balanceWarnings, 7);
    assert.deepEqual(result.issues[0].relatedRows, [3, 4, 5]);
    assert.equal(result.hitCounts.lateNight, undefined);
    assert.equal(result.hitCounts.quickInOut, undefined);
    assert.equal(analyze(rows.slice(0, 2).map(record => ({ ...record, balance: '' })), { ...input, version: 2 }).hitCounts.lateNight, 2);
});

test('各类线索独立保留样例并可分页，迟到的大额来源行仍能找到', () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({
        source_row: i + 1, account: '000123', time: '2026-12-02 09:00', amount: '1000', currency: 'CNY'
    }));
    rows.push({ ...rows[0], source_row: 201, time: '2026-12-03 10:00', amount: '50000' });
    const config = normalize({ mapping });
    const result = analyze(rows, config);
    assert.equal(result.hitCounts.roundAmount, 201);
    assert.ok(result.evidence.some(hit => hit.rule === 'largeAmount' && hit.rows[0] === 201));
    const { createExplorer } = require('../server/services/data-analysis/transaction-flows');
    const index = createExplorer(rows, config);
    const evidence = index.evidence({ rule: 'roundAmount', page: 11 });
    assert.equal(evidence.total, 201);
    assert.deepEqual(evidence.rows.map(item => item.rows[0]), [201]);
    assert.deepEqual(index.evidence({ rule: 'largeAmount', page: 1 }).rows.map(item => item.rows[0]), [201]);
});

test('候选短时进出仅在命中后占用额度，余额按可核验顺序比较', () => {
    const row = (source_row, minute, amount, balance = '') => ({ source_row, account: '000123', currency: 'CNY', time: '2026-12-02 09:' + minute, amount, balance });
    const input = { mapping: { ...mapping, balance: 'c_9' } };
    const quick = analyze([row(1, '00', '10000'), row(2, '01', '-50000'), row(3, '02', '-200'),
        row(4, '03', '-9800'), row(5, '04', '-1000')], input);
    assert.deepEqual(quick.evidence.filter(hit => hit.rule === 'quickInOut').map(hit => hit.rows), [[4, 1]]);
    const tied = analyze([row(1, '00', '100', '1000'), row(2, '01', '200', '1300'), row(3, '01', '100', '1100'),
        row(4, '02', '10', '1310'), row(5, '03', '50'), row(6, '04', '100', '1460'), row(7, '05', '20', '1500')], input);
    assert.deepEqual(tied.evidence.filter(hit => hit.rule === 'balanceMismatch').map(hit => hit.rows), [[7, 6]]);
    assert.equal(tied.warnings[0].row, 5);
});

test('微秒顺序、中文时间、数字账号选择与冲正口径可核对', () => {
    const rows = [
        { source_row: 1, account: '０００１２３', counterpartyAccount: '000-456', counterpartyName: '样例户名', currency: 'CNY', time: '2026-12-02 10:00:00.123456', amount: '2000' },
        { source_row: 2, account: '000123', currency: 'CNY', time: '2026-12-02 10:00:00.123457', amount: '-1900' },
        { source_row: 3, account: '000 123', currency: 'CNY', time: '2026/12/2 9:5:3', amount: '-100', status: '冲正' },
        { source_row: 4, account: '000123', currency: 'CNY', time: '2026年12月2日11时20分30秒', amount: '50' }
    ];
    const config = normalize({ mapping: { ...mapping, status: 'c_9' }, accountFormat: 'numeric', accounts: ['000-123'] });
    const result = analyze(rows, config);
    assert.equal(result.counts.invalid, 0);
    assert.equal(result.counts.dateOnly, 0);
    assert.equal(result.currencies[0].net, '50.00');
    assert.equal(analyze(rows, { ...config, reversalMode: 'reverse-status' }).currencies[0].net, '250.00');
    assert.deepEqual(result.evidence.find(hit => hit.rule === 'quickInOut').rows, [2, 1]);
    const accounts = explore(rows, config, normalizeFlowQuery({ search: '样例户名' }, 480)).rows;
    assert.equal(accounts.length, 1);
    assert.deepEqual(accounts[0].names, ['样**']);
    assert.ok(!JSON.stringify(accounts).includes('样例户名'));
    const merged = explore(rows, config, normalizeFlowQuery({ search: '０００ １２３' }, 480)).rows[0];
    assert.equal(merged.count, 4);
});

test('内网请求重试沿用标识，重算保留自定义匹配方式和多行账号', async () => {
    const { runInNewContext } = require('node:vm');
    const app = { esc: String };
    const browserCrypto = { getRandomValues: array => crypto.randomFillSync(array) };
    const client = await fs.readFile(path.join(__dirname, '../client/chat/data-analysis/transaction-setup.js'), 'utf8');
    runInNewContext(client, { window: { crypto: browserCrypto, Pivot: { legacy: { PivotDataAnalysis: app } } } });
    const values = {
        'field-account': 'c_1', 'field-time': 'c_2', 'field-amount': 'c_3', mode: 'signed', zone: '480', retention: '30',
        accounts: '000123\r\n000124，000125', 'account-format': 'original', 'reversal-mode': 'as-recorded',
        categories: '付款=样例', frequency: '20', window: '60', round: '1000', minimum: '1000'
    };
    const controls = new Map();
    const root = {
        querySelector(selector) {
            if (selector === '.finance-setup-dialog') return null;
            const key = selector.replace('#finance-', '');
            if (!controls.has(key)) controls.set(key, { value: values[key] || '', validity: { valid: true }, addEventListener() {} });
            return controls.get(key);
        }
    };
    const rules = [
        { id: 'counterparty', field: 'counterpartyName', operator: 'equals', value: '样例户名', label: '对手匹配' },
        { id: 'memo', field: 'memo', operator: 'contains', value: '付款', label: '样例' }
    ];
    app.transactionSetup.bind(root, {}, { categories: rules, reversalValues: ['冲销'], cancelledValues: ['作废'] });
    const first = app.transactionSetup.read(root, 'dataset');
    const second = app.transactionSetup.read(root, 'dataset');
    const plain = value => JSON.parse(JSON.stringify(value));
    assert.deepEqual(plain(first.categories), rules);
    assert.deepEqual(plain(first.accounts), ['000123', '000124', '000125']);
    assert.deepEqual(plain(second), plain(first));
    assert.match(first.requestKey, /^finance:[0-9a-f]{32}$/);
    root.querySelector('#finance-categories').value = '付款=新标签';
    const revised = app.transactionSetup.read(root, 'dataset');
    assert.notEqual(revised.requestKey, first.requestKey);
    assert.deepEqual(plain(revised.categories[0]), rules[0]);
    assert.equal(revised.categories[1].label, '新标签');
    assert.deepEqual(plain(revised.reversalValues), ['冲销']);
});

test('同一分析的并发查询与后续翻页共用索引，释放后重新加载', async () => {
    const indexes = require('../server/services/data-analysis/transaction-index');
    const job = { id: crypto.randomUUID(), user_id: 1, expires_at: new Date(Date.now() + 60000) };
    const config = normalize({ mapping });
    const rows = [{ source_row: 1, account: '000123', counterpartyAccount: '000456', currency: 'CNY', time: '2026-12-02 09:00', amount: '20000' }];
    let loads = 0;
    const load = process => { loads++; return process(rows, config); };
    const accounts = () => indexes.read(job, load, 'select', normalizeFlowQuery({}, 480));
    try {
        const [found, evidence] = await Promise.all([accounts(), indexes.read(job, load, 'evidence', { rule: 'largeAmount', page: 1 })]);
        assert.equal(found.total, 2);
        assert.equal(evidence.rows[0].amount, '20000.00');
        indexes.remove(job.id, 2);
        await accounts();
        assert.equal(loads, 1);
        indexes.remove(job.id, 1);
        await accounts();
        assert.equal(loads, 2);
    } finally {
        indexes.remove(job.id, 1);
    }
});
test('真实数据集交易任务可恢复且幂等，跨账号拒绝、过期及源数据删除清理结果', { timeout: 90000 }, async () => {
    const { queryOne, execute } = require('../server/db/client'); const datasets = require('../server/services/data-analysis/datasets'); const service = require('../server/services/data-analysis/transactions'); const repository = require('../server/repositories/analysis-transactions');
    const user = await queryOne("INSERT INTO users(username,password_hash,role,status,created_at) VALUES(?,?,'user','active',NOW()) RETURNING id", [`finance_${crypto.randomUUID()}`, 'test-hash']); let dataset;
    try {
        dataset = await datasets.createDatasetFromRows({ user, name: '交易流水', rows: [{ account: '000123', peer: '000456', time: '2026/10/1 10:00', amount: '￥000.10' }, { account: '000123', peer: '000456', time: '2026年10月1日 11:00:00', amount: '人民币000.20' }] });
        const key = name => dataset.columns.find(column => column.name === name).key;
        const config = { mapping: { account: key('account'), counterpartyAccount: key('peer'), time: key('time'), amount: key('amount') }, amountMode: 'signed', requestKey: crypto.randomUUID() };
        await assert.rejects(service.create(user, dataset.id, { ...config, amountMode: undefined }), /明确选择/);
        const job = await service.create(user, dataset.id, config); assert.equal(job.status, 'queued'); assert.equal((await service.create(user, dataset.id, config)).id, job.id);
        await service.drain(); let result; for (let i = 0; i < 100; i++) { result = await service.get(user, job.id); if (!['queued','running'].includes(result.status)) break; await new Promise(resolve => setTimeout(resolve, 30)); }
        assert.equal(result.status, 'succeeded', result.error); assert.equal(result.result.currencies[0].income, '0.30'); assert.equal(result.result.counts.accepted, 2);
        await assert.rejects(service.get({ id: Number(user.id) + 10000 }, job.id), error => error.status === 404);
        await assert.rejects(service.getFlows({ id: Number(user.id) + 10000 }, job.id, {}), error => error.status === 404);
        await assert.rejects(service.getFlows({ id: Number(user.id) + 10000 }, job.id, { overview: true }), error => error.status === 404);
        assert.equal((await service.getFlows(user, job.id, { overview: true })).rows[0].totalAmount, '0.30');
        const lookup = await service.getFlows(user, job.id, { search: '000123' });
        assert.equal(lookup.total, 1);
        const flow = await service.getFlows(user, job.id, { account: lookup.rows[0].id });
        assert.deepEqual(flow.rows.map(row => [row.direction, row.totalAmount]), [['in', '0.30']]);
        const source = await service.getFlows(user, job.id, { account: lookup.rows[0].id, group: flow.rows[0].id });
        assert.deepEqual(source.rows.map(row => row.sourceRow), [1, 2]);
        const withoutPeer = await service.create(user, dataset.id, {
            ...config, mapping: { ...config.mapping, counterpartyAccount: '' }, requestKey: crypto.randomUUID()
        });
        await service.drain();
        const accountsWithoutPeer = await service.getFlows(user, withoutPeer.id, {});
        assert.equal(accountsWithoutPeer.total, 1);
        const ownFlow = await service.getFlows(user, withoutPeer.id, { account: accountsWithoutPeer.rows[0].id });
        assert.deepEqual(ownFlow.rows.map(row => [row.other, row.direction, row.totalAmount]), [[null, 'in', '0.30']]);
        const retained = await repository.get(user.id, job.id); assert.equal(retained.lease, null);
        const report = require('../server/services/data-analysis/transaction-report'); assert.equal(require('../server/services/document-ir').validateDocumentIr(report.ir(result)).valid, true);
        const prepared = await report.prepareAi(user, job.id);
        await assert.rejects(prepared.verifyTransactionExplanation('{"observations":[{"factId":"unknown"}]}'), /引用/);
        await assert.rejects(prepared.verifyTransactionExplanation('{"observations":[{"factId":"total-0","comment":"双方属于同一团伙"}]}'), /自定义结论/);
        const explained = await prepared.verifyTransactionExplanation('{"observations":[{"factId":"total-0"}]}');
        assert.match(explained.content, /请核对原始交易记录并确认统计范围/);
        const fallback = await prepared.verifyTransactionExplanation('{"observations":[]}');
        assert.match(fallback.content, /0\.30/);
        const delivery = require('../server/services/data-analysis/transaction-delivery');
        for (const format of ['mindmap','docx','pdf']) await delivery.create(user, job.id, format);
        await service.drain(); let outputs;
        for (let i = 0; i < 150; i++) { outputs = await delivery.list(user, job.id); if (outputs.length === 3 && outputs.every(output => !['queued','running'].includes(output.status))) break; await new Promise(resolve => setTimeout(resolve, 100)); }
        assert.ok(outputs.every(output => output.status === 'succeeded'), JSON.stringify(outputs));
        assert.equal((await require('../server/services/mindmaps/documents').get(user, outputs.find(output => output.format === 'mindmap').artifact_id)).document.tree.text, '资金交易分析');
        const pdf = outputs.find(output => output.format === 'pdf'); assert.ok(await require('../server/services/agent-artifact-renditions').issueDownloadToken(user, pdf.rendition_id));
        const mindmap = outputs.find(output => output.format === 'mindmap');
        const documents = require('../server/services/mindmaps/documents');
        const oldMap = await documents.get(user, mindmap.artifact_id);
        await documents.remove(user, mindmap.artifact_id, oldMap.versionId);
        await delivery.create(user, job.id, 'mindmap');
        await service.drain();
        outputs = await delivery.list(user, job.id);
        const regenerated = outputs.find(output => output.format === 'mindmap');
        assert.equal(regenerated.status, 'succeeded');
        assert.notEqual(regenerated.artifact_id, mindmap.artifact_id);
        assert.equal((await documents.get(user, regenerated.artifact_id)).title, '资金交易分析');
        const tool = require('../server/services/agent-tools-offline-office'); const summary = await tool.executeOfflineOffice('finance.transactionSummary', { analysisId: job.id }, user, {}); assert.equal(summary.result.currencies[0].income, '0.30');
        const cas = require('../server/services/agent-artifact-cas');
        const shared = await queryOne('SELECT storage_ref,tenant_id FROM agent_artifact_renditions WHERE id=?', [pdf.rendition_id]);
        const sharedObject = cas.parseCasRef(shared.storage_ref);
        await cas.incrementRefCount(sharedObject, 1);
        await execute("UPDATE agent_artifact_objects SET expires_at=NOW()+INTERVAL '2 days' WHERE id=?", [sharedObject]);
        const originalExpiry = (await cas.statObject({ ref: shared.storage_ref, tenantId: shared.tenant_id })).expires_at;
        await execute("UPDATE analysis_datasets SET updated_at=NOW()+INTERVAL '1 minute' WHERE id=?", [dataset.id]);
        await assert.rejects(service.getFlows(user, job.id, {}), error => error.status === 409);
        const stale = await repository.create({ userId: user.id, datasetId: dataset.id, revision: job.sourceRevision,
            requestKey: crypto.randomUUID(), inputHash: 'stale-fixture', config: normalize(config) });
        await service.drain();
        const failedJob = await service.get(user, stale.id);
        assert.equal(failedJob.status, 'failed');
        assert.equal(failedJob.errorStatus, 409);
        assert.equal(failedJob.errorCode, 'TRANSACTION_CONFLICT');
        await execute("UPDATE analysis_transaction_runs SET expires_at=NOW()-INTERVAL '1 second' WHERE id=?", [job.id]); await repository.cleanup();
        const surviving = await cas.statObject({ ref: shared.storage_ref, tenantId: shared.tenant_id });
        assert.equal(surviving.ref_count, 1);
        assert.deepEqual(surviving.expires_at, originalExpiry);
        assert.ok((await cas.readBuffer({ ref: shared.storage_ref, tenantId: shared.tenant_id, userId: user.id })).buffer.length > 0);
        await cas.incrementRefCount(sharedObject, -1);
        for (const output of outputs) { const artifact = await queryOne('SELECT status,content FROM agent_artifacts WHERE id=?', [output.artifact_id]); assert.equal(artifact.status, 'deleted'); assert.equal(artifact.content, ''); }
        await assert.rejects(require('../server/services/agent-artifact-renditions').issueDownloadToken(user, pdf.rendition_id), error => [403, 409].includes(error.status));
    } finally {
        if (dataset) await datasets.softDeleteDataset(user.id, dataset.id).catch(() => {});
        await execute('DELETE FROM analysis_transaction_outputs WHERE analysis_id IN (SELECT id FROM analysis_transaction_runs WHERE user_id=?)', [user.id]).catch(() => {});
        await execute('DELETE FROM agent_artifact_renditions WHERE artifact_id IN (SELECT id FROM agent_artifacts WHERE user_id=?)', [user.id]).catch(() => {});
        await execute('DELETE FROM agent_artifact_versions WHERE artifact_id IN (SELECT id FROM agent_artifacts WHERE user_id=?)', [user.id]).catch(() => {});
        await execute('DELETE FROM agent_artifacts WHERE user_id=?', [user.id]).catch(() => {});
        await execute('DELETE FROM analysis_transaction_runs WHERE user_id=?', [user.id]).catch(() => {});
        await execute('DELETE FROM users WHERE id=?', [user.id]).catch(() => {});
    }
});

test('导出渲染失败清理半成品，重试重新登记可下载报告', { timeout: 90000 }, async t => {
    const { queryOne, execute } = require('../server/db/client');
    const datasets = require('../server/services/data-analysis/datasets');
    const service = require('../server/services/data-analysis/transactions');
    const delivery = require('../server/services/data-analysis/transaction-delivery');
    const renditions = require('../server/services/agent-artifact-renditions');
    const user = await queryOne("INSERT INTO users(username,password_hash,role,status) VALUES(?,?,'user','active') RETURNING id",
        [`finance_render_${crypto.randomUUID()}`, 'test-hash']);
    let dataset;
    try {
        dataset = await datasets.createDatasetFromRows({ user, name: '渲染重试', rows: [{ account: '000123', time: '2026-12-02 09:00', amount: '123' }] });
        const mapping = Object.fromEntries(dataset.columns.map(column => [column.name, column.key]));
        const job = await service.create(user, dataset.id, { mapping, amountMode: 'signed', requestKey: crypto.randomUUID() });
        await service.drain();
        const render = renditions.createRendition;
        const fault = t.mock.method(renditions, 'createRendition', async params => {
            await render(params);
            throw Error('渲染产物登记后中断');
        });
        await delivery.create(user, job.id, 'docx');
        await service.drain();
        fault.mock.restore();
        const failed = (await delivery.list(user, job.id))[0];
        assert.equal(failed.status, 'failed');
        assert.equal(failed.artifact_id, null);
        const scrubbed = await queryOne('SELECT id,status,content FROM agent_artifacts WHERE finance_analysis_id=?', [job.id]);
        assert.equal(scrubbed.status, 'deleted');
        assert.equal(scrubbed.content, '');
        await delivery.create(user, job.id, 'docx');
        await service.drain();
        const ready = (await delivery.list(user, job.id))[0];
        assert.equal(ready.status, 'succeeded');
        assert.notEqual(ready.artifact_id, scrubbed.id);
        const token = await renditions.issueDownloadToken(user, ready.rendition_id);
        const fresh = await renditions.consumeDownloadToken(user, token.token);
        const { stream } = await renditions.openRenditionContent(fresh, user);
        let bytes = 0;
        for await (const chunk of stream) bytes += chunk.length;
        assert.ok(bytes > 0);
    } finally {
        t.mock.restoreAll();
        if (dataset) await datasets.softDeleteDataset(user.id, dataset.id).catch(() => {});
        await execute('DELETE FROM users WHERE id=?', [user.id]).catch(() => {});
    }
});

test('共享权限收紧后，已生成报告和导图以及已热缓存的账户追溯同步拒绝读取', { timeout: 90000 }, async () => {
    const { queryOne, execute } = require('../server/db/client');
    const datasets = require('../server/services/data-analysis/datasets');
    const transactions = require('../server/services/data-analysis/transactions');
    const delivery = require('../server/services/data-analysis/transaction-delivery');
    const renditions = require('../server/services/agent-artifact-renditions');
    const documents = require('../server/services/mindmaps/documents');
    const createUser = () => queryOne("INSERT INTO users(username,password_hash,role,status,created_at) VALUES(?,?,'user','active',NOW()) RETURNING id",
        [`finance_share_${crypto.randomUUID()}`, 'test-hash']);
    const owner = await createUser();
    const viewer = await createUser();
    let dataset, reportRun, personal;
    try {
        dataset = await datasets.createDatasetFromRows({ user: owner, name: '共享交易流水', rows: [
            { account: '000123', peer: '000456', time: '2026-10-01 11:00:00', amount: '12300.00' }
        ] });
        await datasets.updateDataset(owner, dataset.id, { scope: 'shared', allowedUserIds: [viewer.id] });
        const key = name => dataset.columns.find(column => column.name === name).key;
        const job = await transactions.create(viewer, dataset.id, { requestKey: crypto.randomUUID(), amountMode: 'signed',
            mapping: { account: key('account'), counterpartyAccount: key('peer'), time: key('time'), amount: key('amount') } });
        await transactions.drain();
        const lookup = await transactions.getFlows(viewer, job.id, {});
        assert.equal(lookup.total, 2);
        assert.equal((await transactions.getEvidence(viewer, job.id, { rule: 'largeAmount' })).rows[0].amount, '12300.00');
        for (const format of ['docx', 'mindmap']) await delivery.create(viewer, job.id, format);
        await transactions.drain();
        const outputs = await delivery.list(viewer, job.id);
        assert.ok(outputs.length === 2 && outputs.every(output => output.status === 'succeeded'), JSON.stringify(outputs));
        const report = outputs.find(output => output.format === 'docx');
        const map = outputs.find(output => output.format === 'mindmap');
        const { createAgentRunFactory } = require('../server/services/agent-runtime/run-creation');
        reportRun = await createAgentRunFactory()({ user: viewer, runMode: 'dag', goal: '从正式资金分析生成来源受控报告',
            dagSpec: { nodes: [{ id: 'report', tool: 'analysis.financeReport', input: { analysisId: job.id, format: 'docx' } }] } });
        const generated = await require('../server/services/agent-tool-runtime').executeToolByName('analysis.financeReport', { analysisId: job.id, format: 'docx' },
            viewer, await require('../server/services/agent-tool-catalog').formatToolList(viewer), { run: reportRun, stepId: 'finance-report' });
        const generatedFile = await renditions.getRenditionForUser(generated.renditionId, viewer);
        const ir = await renditions.readRenditionIr(generatedFile, viewer);
        assert.ok(ir.blocks.some(block => block.type === 'table' && block.rows.some(row => row.includes('12300.00'))));
        const download = await renditions.issueDownloadToken(viewer, report.rendition_id);
        const opened = await documents.get(viewer, map.artifact_id);
        personal = await documents.save(viewer, { tree: { id: 'root', text: '可见导图' }, requestKey: crypto.randomUUID() });
        await execute("UPDATE agent_artifacts SET updated_at=NOW()-INTERVAL '1 day' WHERE id=?", [personal.id]);
        assert.equal(opened.title, '资金交易分析');
        await require('../server/services/data-analysis/governance').updateFieldGovernance({
            user: owner, datasetId: dataset.id, fields: [{ fieldKey: key('amount'), sensitivity: 'restricted' }]
        });
        await assert.rejects(transactions.getFlows(viewer, job.id, {}), error => error.status === 403);
        await assert.rejects(transactions.getEvidence(viewer, job.id, { rule: 'largeAmount' }), error => error.status === 403);
        await assert.rejects(renditions.issueDownloadToken(viewer, report.rendition_id), error => error.status === 403);
        assert.equal(await renditions.issueDownloadToken(viewer, generated.renditionId), null);
        await assert.rejects(renditions.consumeDownloadToken(viewer, download.token), error => error.status === 403);
        await assert.rejects(documents.get(viewer, map.artifact_id), error => error.status === 403);
        await assert.rejects(documents.snapshot(viewer, map.artifact_id, opened.versionId), error => error.status === 403);
        assert.ok(!(await documents.list(viewer)).rows.some(row => row.id === String(map.artifact_id)));
        const visible = await documents.list(viewer, { page: 1, limit: 1 });
        assert.equal(visible.total, 1);
        assert.deepEqual(visible.rows.map(row => row.id), [personal.id]);
        assert.equal((await documents.list(viewer, { page: 2, limit: 1 })).rows.length, 0);
        await datasets.updateDataset(owner, dataset.id, { scope: 'personal' });
        await assert.rejects(renditions.issueDownloadToken(viewer, report.rendition_id), error => error.status === 404);
    } finally {
        if (reportRun) {
            await execute('DELETE FROM agent_artifact_delivery_events WHERE run_id=?', [reportRun.id]);
            await execute('DELETE FROM agent_artifacts WHERE run_id=?', [reportRun.id]);
            await execute('DELETE FROM agent_runs WHERE id=?', [reportRun.id]);
        }
        if (dataset) await datasets.softDeleteDataset(owner.id, dataset.id);
        if (personal) await execute('DELETE FROM agent_artifacts WHERE id=?', [personal.id]);
        await execute('DELETE FROM agent_artifacts WHERE user_id=? AND finance_analysis_id IS NOT NULL', [viewer.id]);
        await execute('DELETE FROM users WHERE id IN (?,?)', [owner.id, viewer.id]);
    }
});
