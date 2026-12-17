(function () {
    'use strict';

    const app = window.Pivot.legacy.PivotDataAnalysis;
    const { esc } = app;
    const fields = {
        account: '本方账号', time: '交易时间', amount: '交易金额', counterpartyAccount: '对手账号',
        currency: '币种', direction: '收支方向列', counterpartyName: '对手户名', balance: '余额',
        memo: '摘要', transactionId: '交易编号', status: '交易状态'
    };
    const aliases = {
        account: ['account', 'accountnumber', '本方账号', '本方账户', '本方卡号', '交易卡号', '账号', '卡号'],
        time: ['time', 'transactiontime', 'transactiondate', 'datetime', '交易时间', '交易日期时间', '交易日期', '记账时间'],
        amount: ['amount', 'transactionamount', '交易金额', '发生额', '金额'],
        counterpartyAccount: ['peer', 'peeraccount', 'counterpartyaccount', '对手账号', '对手账户', '对手卡号', '对方账号', '对方账户', '对方卡号', '交易对手账号'],
        currency: ['currency', 'currencycode', '币种', '币种代码', '交易币种', '货币代码'],
        direction: ['direction', 'transactiondirection', 'debitcredit', '收支方向', '资金方向', '收支类型', '交易方向', '借贷方向', '借贷标志', '借贷标识', '收付方向', '收付标志'],
        memo: ['memo', '摘要', '交易摘要']
    };
    const required = ['account', 'time', 'amount'];
    const drafts = new WeakMap();
    const memoRule = rule => rule.field === 'memo' && rule.operator === 'contains' && !/[=\r\n]/.test(rule.value) && !/[\r\n]/.test(rule.label);
    const memoText = rules => rules.filter(memoRule).map(rule => `${rule.value}=${rule.label}`).join('\n');
    const defaults = {
        income: ['收入', '入', '贷', '入账', '转入', '贷方'],
        expense: ['支出', '出', '借', '出账', '转出', '借方']
    };

    function suggestions(columns) {
        const normalize = name => name.normalize('NFKC').toLowerCase().replace(/[\s_-]+/g, '');
        const allNames = new Set(columns.map(column => column.name));
        const names = columns.map(column => {
            const base = column.name.replace(/_\d+$/, '');
            return { key: column.key, name: normalize(allNames.has(base) ? base : column.name) };
        });
        const mapping = {};
        for (const [field, labels] of Object.entries(aliases)) {
            const matches = names.filter(column => labels.includes(column.name));
            if (matches.length === 1) mapping[field] = matches[0].key;
        }
        return mapping;
    }

    const select = (id, label, options, selected) => `<div class="finance-form-field"><label for="${id}">${esc(label)}</label>
        <select class="form-input" id="${id}">${options.map(([value, text]) => `<option value="${esc(value)}"${value === selected ? ' selected' : ''}>${esc(text)}</option>`).join('')}</select></div>`;
    const input = (id, label, value, attrs = '') => `<div class="finance-form-field"><label for="${id}">${esc(label)}</label>
        <input class="form-input" id="${id}" value="${esc(value)}" ${attrs}></div>`;
    const textarea = (id, label, value, rows = 2) => `<div class="finance-form-field"><label for="${id}">${esc(label)}</label>
        <textarea class="form-input" id="${id}" rows="${rows}">${esc(value)}</textarea></div>`;
    const pairsText = pairs => Object.entries(pairs).map(([name, value]) => `${name}=${value}`).join('\n');

    function markup(dataset, config = null) {
        const suggested = suggestions(dataset.columns);
        const settings = config || {};
        const mapping = settings.mapping || suggested;
        const options = dataset.columns.map(column => [column.key, column.name]);
        const mapField = (key, empty = '不使用') => select(`finance-field-${key}`, fields[key], [['', empty], ...options], mapping[key] || '');
        const initialMode = settings.amountMode || '';
        return `
            <div class="finance-section-card finance-setup-card">
                <p class="finance-flow-notice" id="finance-duplicate-hint" role="status" hidden>未映射交易编号，按编号去重不会生效。可在更多设置中选择编号列或调整重复交易规则。</p>
                <p class="finance-setup-intro">核对自动匹配的列。选择对手账号后，可以沿账户往来继续追查。</p>
                <div class="finance-grid-2col">
                    ${required.map(field => mapField(field, '请选择')).join('')}
                    ${mapField('counterpartyAccount', '没有这一列')}
                    ${select('finance-mode', '怎样区分收入和支出', [
                        ['', '请选择收支方式'], ['signed', '用金额正负（正数收入，负数支出）'], ['direction', '用流水中的收支方向列']
                    ], initialMode)}
                    ${mapField('currency', `使用默认币种（${settings.defaultCurrency || 'CNY'}）`)}
                </div>
                <div id="finance-direction-settings" class="finance-direction-settings" ${initialMode === 'direction' ? '' : 'hidden'}>
                    ${mapField('direction', '请选择方向列')}
                    <p class="finance-runs-card-hint">按方向列区分收支，负数按冲正处理。方向值不同可在「更多设置」中修改。</p>
                </div>
                <p id="finance-input-samples" class="finance-runs-card-hint" aria-live="polite"></p>
            </div>
            <details id="finance-advanced" class="finance-section-card finance-disclosure">
                <summary>更多设置</summary>
                <div class="finance-disclosure-body">
                    <div class="finance-advanced-group">
                        <h4 class="finance-section-title">补充流水列</h4>
                        <div class="finance-grid-3col">
                            ${['counterpartyName', 'balance', 'memo', 'transactionId', 'status'].map(field => mapField(field)).join('')}
                        </div>
                    </div>
                    <div class="finance-advanced-group">
                        <h4 class="finance-section-title">收支和数据范围</h4>
                        <div class="finance-grid-3col">
                            ${input('finance-income', '收入标识词（逗号分隔）', (settings.incomeValues || defaults.income).join(','))}
                            ${input('finance-expense', '支出标识词（逗号分隔）', (settings.expenseValues || defaults.expense).join(','))}
                            ${input('finance-currency', '默认币种代码', settings.defaultCurrency || 'CNY', 'maxlength="3"')}
                        </div>
                        <div class="finance-grid-2col">
                            ${select('finance-internal', '内部转账', [['include', '保留'], ['exclude-both-in-scope', '排除双方均在所选账户内的转账']], settings.internalTransfer || 'include')}
                            ${select('finance-duplicate', '重复交易', [['exclude-id', '按账户、币种与交易编号去重（无编号时保留）'], ['exclude-exact', '按字段完全相同去重'], ['include', '全部保留']], settings.duplicatePolicy || 'exclude-id')}
                            ${select('finance-account-format', '账号格式', [['original', '按原值匹配'], ['numeric', '统一数字账号的空格、短横线和全角数字']], settings.accountFormat || 'original')}
                            ${select('finance-reversal-mode', '冲正金额', [['as-recorded', '原表已反向，按原收支记账'], ['reverse-status', '原表未反向，按冲正状态反向']], settings.reversalMode || (settings.version && settings.version < 4 ? 'reverse-status' : 'as-recorded'))}
                            ${input('finance-zone', '时区偏移（分钟，中国标准时间填 480）', settings.timezoneOffsetMinutes ?? 480, 'type="number" min="-840" max="840"')}
                            ${input('finance-retention', '结果保留天数', settings.retentionDays || 30, 'type="number" min="1" max="365"')}
                        </div>
                        <div class="finance-grid-1col">
                            ${textarea('finance-accounts', '仅分析这些本方账号（逗号或换行分隔）', (settings.accounts || []).join('\n'), 2)}
                        </div>
                    </div>
                    <div class="finance-advanced-group">
                        <h4 class="finance-section-title">异动线索和分类</h4>
                        <div class="finance-grid-4col">
                            ${input('finance-round', '整数金额基数', settings.rules?.roundAmount || '1000')}
                            ${input('finance-minimum', '短时进出最低金额', settings.rules?.quickMinimum || '1000')}
                            ${input('finance-window', '短时时间范围（分钟）', settings.rules?.windowMinutes || 60, 'type="number" min="1" max="1440"')}
                            ${input('finance-frequency', '短时频次阈值（笔）', settings.rules?.frequency || 20, 'type="number" min="2" max="1000"')}
                        </div>
                        <div class="finance-grid-3col">
                            ${textarea('finance-thresholds', '大额阈值（每行 币种=金额）', pairsText(settings.rules?.thresholds || { CNY: '10000' }), 3)}
                            ${textarea('finance-categories', '摘要分类（每行 关键词=分类名，按顺序匹配）', memoText(settings.categories || []), 3)}
                            ${textarea('finance-corrections', '分类修正（每行 来源行号=分类名）', pairsText(settings.corrections || {}), 3)}
                        </div>
                        ${(settings.categories || []).some(rule => !memoRule(rule)) ? '<p class="finance-runs-card-hint">本任务还有其他字段或匹配方式的分类规则，重算时沿用这些规则。</p>' : ''}
                    </div>
                </div>
            </details>
            <div class="finance-modal-actions">
                <span class="finance-retention-pill" id="finance-retention-hint"></span>
                <div class="finance-modal-actions-right">
                    <button class="btn-secondary" type="button" data-finance="close">取消</button>
                    <button class="btn-primary" type="button" data-finance="create">开始分析</button>
                </div>
            </div>`;
    }

    function bind(root, dataset, config = null) {
        drafts.set(root, { config });
        const mode = root.querySelector('#finance-mode');
        const retention = root.querySelector('#finance-retention');
        const defaultCurrency = root.querySelector('#finance-currency');
        const advanced = root.querySelector('#finance-advanced');
        const setupDialog = root.querySelector('.finance-setup-dialog');
        if (advanced && setupDialog) {
            const syncExpanded = () => { setupDialog.classList.toggle('is-expanded', advanced.open); };
            advanced.addEventListener('toggle', syncExpanded);
            syncExpanded();
        }
        const amount = root.querySelector('#finance-field-amount');
        const direction = root.querySelector('#finance-field-direction');
        const samples = root.querySelector('#finance-input-samples');
        const showSamples = () => {
            if (!amount.value) { samples.textContent = ''; return; }
            const values = (dataset.previewRows || []).filter(row => row[amount.value] !== '' && row[amount.value] != null)
                .slice(0, 3).map(row => {
                    const signedAmount = String(row[amount.value]).slice(0, 48);
                    const rawDirection = direction.value ? String(row[direction.value] ?? '').slice(0, 32) : '';
                    return rawDirection ? `${signedAmount}（${rawDirection}）` : signedAmount;
                });
            samples.textContent = values.length ? `请对照原始流水确认收支方式。金额样例 ${values.join('、')}` : '';
        };
        mode.addEventListener('change', () => {
            root.querySelector('#finance-direction-settings').hidden = mode.value !== 'direction';
            showSamples();
        });
        amount.addEventListener('change', showSamples);
        direction.addEventListener('change', showSamples);
        showSamples();
        defaultCurrency.addEventListener('input', () => {
            root.querySelector('#finance-field-currency').options[0].textContent = `使用默认币种（${defaultCurrency.value.trim().toUpperCase() || 'CNY'}）`;
        });
        const updateDedupHint = () => {
            const missing = !root.querySelector('#finance-field-transactionId')?.value;
            const hint = root.querySelector('#finance-duplicate-hint');
            if (hint) hint.hidden = !(missing && root.querySelector('#finance-duplicate')?.value === 'exclude-id');
        };
        root.querySelector('#finance-duplicate')?.addEventListener('change', updateDedupHint);
        root.querySelector('#finance-field-transactionId')?.addEventListener('change', updateDedupHint);
        updateDedupHint();
        const showRetention = () => { root.querySelector('#finance-retention-hint').textContent = retention.validity.valid && retention.value ? `结果保留 ${retention.value} 天` : ''; };
        retention.addEventListener('input', showRetention);
        showRetention();
    }

    const entries = value => value.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
        const index = line.indexOf('=');
        if (index < 1) throw new Error('配置项每行需要使用“名称=值”的格式。');
        return [line.slice(0, index).trim(), line.slice(index + 1).trim()];
    });
    const pairs = value => Object.fromEntries(entries(value));

    function categoriesFor(text, original) {
        if (text === memoText(original)) return original;
        const updates = entries(text).map(([value, label]) => ({
            id: `category-${newRequestId()}`, field: 'memo', operator: 'contains', value, label
        }));
        const categories = [];
        for (const rule of original) {
            if (!memoRule(rule)) categories.push(rule);
            else if (updates.length) categories.push(updates.shift());
        }
        return categories.concat(updates);
    }

    function newRequestId() {
        const bytes = window.crypto.getRandomValues(new Uint8Array(16));
        return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    }

    function read(root, datasetId) {
        const element = id => root.querySelector(`#finance-${id}`);
        const value = id => element(id).value;
        const values = id => value(id).split(/[,，\r\n]+/).map(text => text.trim()).filter(Boolean);
        const draft = drafts.get(root);
        const original = draft?.config || {};
        const mapping = Object.fromEntries(Object.keys(fields).map(key => [key, value(`field-${key}`)]).filter(([, key]) => key));
        const missing = required.find(field => !mapping[field]);
        const amountMode = value('mode');
        if (missing || !amountMode || (amountMode === 'direction' && !mapping.direction)) {
            const id = missing ? `field-${missing}` : amountMode ? 'field-direction' : 'mode';
            element(id).focus();
            throw new Error(missing ? `请选择${fields[missing]}列。` : amountMode ? '请选择收支方向列。' : '请确认用金额正负还是用收支方向列。');
        }
        const categoryText = value('categories');
        if (draft && draft.categoryText !== categoryText) {
            draft.categories = categoriesFor(categoryText, original.categories || []);
            draft.categoryText = categoryText;
        }
        const payload = {
            datasetId, mapping, amountMode, incomeValues: values('income'), expenseValues: values('expense'), defaultCurrency: value('currency'),
            timezoneOffsetMinutes: Number(value('zone')), accounts: values('accounts'), internalTransfer: value('internal'), duplicatePolicy: value('duplicate'),
            accountFormat: value('account-format'), reversalMode: value('reversal-mode'),
            reversalValues: original.reversalValues, cancelledValues: original.cancelledValues,
            rules: {
                thresholds: pairs(value('thresholds')), roundAmount: value('round'), quickMinimum: value('minimum'),
                windowMinutes: Number(value('window')), frequency: Number(value('frequency'))
            },
            categories: draft?.categories || categoriesFor(categoryText, original.categories || []),
            corrections: pairs(value('corrections')), retentionDays: Number(value('retention'))
        };
        const fingerprint = JSON.stringify(payload);
        if (!draft || draft.fingerprint !== fingerprint) {
            const requestKey = `finance:${newRequestId()}`;
            if (!draft) return { ...payload, requestKey };
            Object.assign(draft, { fingerprint, requestKey });
        }
        return { ...payload, requestKey: draft.requestKey };
    }

    app.transactionSetup = { markup, bind, read };
})();
