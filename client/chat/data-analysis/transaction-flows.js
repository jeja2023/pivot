(function () {
    'use strict';

    const app = window.Pivot.legacy.PivotDataAnalysis;
    const { esc } = app;
    const safeHtml = (element, markup) => PivotSafeHtml.setHtml(element, markup);
    const directions = { in: '流入', out: '流出', self: '同账户', zero: '零金额' };
    const name = account => account ? `${account.label}（账户 ${account.id}）${account.names?.length ? ' ' + account.names.join('、') : ''}` : '未提供对手账户';
    const side = own => own ? '当前账户记账' : '对手账户记账';
    const button = (label, action, id = '') => `<button type="button" class="btn-secondary" data-flow-action="${action}" data-flow-id="${esc(id)}">${esc(label)}</button>`;

    function table(headers, rows, empty, { startIndex = 0 } = {}) {
        if (!rows.length) return `<p class="finance-flow-empty">${esc(empty)}</p>`;
        const numbered = Number.isInteger(startIndex) && startIndex > 0;
        const cols = numbered ? ['序号', ...headers] : headers;
        return `<div class="table-container"><table class="data-table compact-table finance-flow-table"><thead><tr>${cols.map((header, idx) => `<th scope="col"${numbered && idx === 0 ? ' class="finance-col-index"' : ''}>${esc(header)}</th>`).join('')}</tr></thead>
            <tbody>${rows.map((cells, rowIdx) => `<tr>${(numbered ? [esc(startIndex + rowIdx), ...cells] : cells).map((cell, idx) => `<td${numbered && idx === 0 ? ' class="finance-col-index"' : ''}>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
    }

    function mount(root, job, request) {
        const toggle = root.querySelector('#finance-flows-toggle');
        const panel = root.querySelector('#finance-flows-panel');
        if (!toggle || !panel) return;
        const status = panel.querySelector('[role="status"]');
        const content = panel.querySelector('.finance-flows-content');
        let current = { query: { page: 1 }, previous: [] };
        let response;
        let version = 0;
        const captured = app.captureRequest('finance-flows', () => job.id);
        const localTime = time => {
            const whole = Math.floor(time);
            const clock = new Date(whole + job.config.timezoneOffsetMinutes * 60000).toISOString().slice(0, 23).replace('T', ' ');
            const micros = Math.round((time - whole) * 1000);
            return micros ? clock + String(micros).padStart(3, '0') : clock;
        };

        function renderAccounts({ rows, page = 1, limit = 20 }, query) {
            const startIndex = (Math.max(1, Number(page) || 1) - 1) * Math.max(1, Number(limit) || 20) + 1;
            const searchHint = job.config.mapping.counterpartyName ? '完整账号、至少 4 位尾号或完整户名' : '完整账号或至少 4 位尾号';
            return `<div class="finance-flow-head">
                    <h4 class="finance-result-section-title" tabindex="-1">选择查看账户</h4>
                    <form class="finance-toolbar-row finance-flow-search-form" data-flow-form="search">
                        <label class="finance-flow-field-label" for="finance-flow-search">${job.config.mapping.counterpartyName ? '账号、尾号或户名' : '账号或尾号'}</label>
                        <input id="finance-flow-search" class="form-input finance-flow-search-input" name="search" maxlength="256" autocomplete="off" spellcheck="false" value="${esc(query.search || '')}" placeholder="${esc(searchHint)}">
                        <button type="submit" class="btn-secondary">查找账户</button>
                    </form>
                </div>
                ${table(['脱敏账户', '关联流水行数', '流水覆盖', '操作'], rows.map(row => [esc(name(row)), esc(row.count), `<span class="finance-flow-coverage ${row.recorded ? 'is-recorded' : 'is-counterparty'}">${row.recorded ? '有本账户记账记录' : '仅见于对手方'}</span>`, `<div class="finance-toolbar-row finance-flow-row-actions">${button('查看往来', 'open', row.id)}</div>`]), '当前范围内没有匹配的账户。', { startIndex })}`;
        }

        function renderGroups({ account, currencies, rows, page = 1, limit = 20 }, query, previous) {
            const startIndex = (Math.max(1, Number(page) || 1) - 1) * Math.max(1, Number(limit) || 20) + 1;
            const currencyOptions = [...new Set([...currencies, ...(query.currency ? [query.currency] : [])])].sort();
            return `<div class="finance-flow-head">
                    <h4 class="finance-result-section-title" tabindex="-1">当前账户 ${esc(name(account))}</h4>
                    <div class="finance-toolbar-row finance-flow-nav-actions">
                        ${previous.length ? button('返回上一账户', 'back') : ''}
                        ${button('更换账户', 'accounts')}
                    </div>
                </div>
                ${previous.length ? `<p class="finance-flow-trail">查看顺序：${[...previous.map(item => item.account), account].map(item => esc(name(item))).join(' → ')}</p>` : ''}
                ${!account.recorded ? '<p class="finance-flow-notice">该账户只出现在其他账户的流水中，当前范围没有它自身的记账记录。</p>' : ''}
                <form class="finance-toolbar-row finance-flow-filter-form" data-flow-form="filters">
                    <label class="finance-flow-field-label" for="finance-flow-currency">币种</label>
                    <select id="finance-flow-currency" name="currency" class="form-input"><option value="">全部</option>${currencyOptions.map(currency => `<option value="${esc(currency)}"${query.currency === currency ? ' selected' : ''}>${esc(currency)}</option>`).join('')}</select>
                    <label class="finance-flow-field-label" for="finance-flow-from">起始日期</label>
                    <input id="finance-flow-from" type="date" class="form-input" name="from" value="${esc(query.from || '')}">
                    <label class="finance-flow-field-label" for="finance-flow-to">截止日期</label>
                    <input id="finance-flow-to" type="date" class="form-input" name="to" value="${esc(query.to || '')}">
                    <button type="submit" class="btn-secondary">筛选</button>
                </form>
                <p class="finance-flow-note">同一转账可能同时出现在两侧流水中。按记账侧分别汇总，请结合逐笔记录核对。连续往来可用于追溯线索，资金承接关系需结合交易依据确认。</p>
                ${table(['对手账户', '相对当前账户', '记账侧', '币种', '金额', '笔数', '操作'], rows.map(row => [
                    esc(name(row.other)), esc(directions[row.direction]), side(row.own), esc(row.currency), esc(row.totalAmount), esc(row.count),
                    `<div class="finance-toolbar-row finance-flow-row-actions">${button('查看流水', 'group', row.id)}${row.other && row.other.id !== account.id ? button('展开对手账户', 'follow', row.id) : ''}</div>`
                ]), '当前日期和币种范围没有往来记录。', { startIndex })}`;
        }

        function renderEvidence({ account, rows }, group) {
            const currentName = name(account);
            const otherName = name(group.other);
            const route = group.direction === 'in' ? `${otherName} → ${currentName}` : group.direction === 'out'
                ? `${currentName} → ${otherName}` : `${currentName} · ${otherName}（${directions[group.direction]}）`;
            return `<div class="finance-flow-head">
                    <h4 class="finance-result-section-title" tabindex="-1">往来流水</h4>
                    <div class="finance-toolbar-row finance-flow-nav-actions">${button('返回账户往来', 'return')}${group.other && group.other.id !== account.id ? button('展开对手账户', 'follow', group.id) : ''}</div>
                </div>
                <p class="finance-flow-trail">${esc(route)} · ${side(group.own)}</p>
                <p class="finance-flow-note">来源行是本次分析数据集中的记录序号，从 1 开始。交易时间按本次分析的时区显示。</p>
                ${table(['来源行', '交易时间', '币种', '金额'], rows.map(row => [
                    esc(row.sourceRow), esc(row.dateOnly ? `${localTime(row.time).slice(0, 10)}（仅日期）` : localTime(row.time)), esc(row.currency), esc(row.amount)
                ]), '本组流水为空。')}`;
        }

        async function load(next, focus = true) {
            const sequence = ++version;
            status.textContent = '正在读取账户往来…';
            try {
                const data = await request(`/${job.id}/flows`, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(next.query)
                });
                if (!root.isConnected || !captured() || sequence !== version) return;
                current = next;
                response = data;
                const body = next.group ? renderEvidence(data, next.group) : data.account
                    ? renderGroups(data, next.query, next.previous) : renderAccounts(data, next.query);
                safeHtml(content, `${body}<div class="workspace-pagination"></div>`);
                if (data.total > data.limit) window.Pivot.legacy.renderWorkspacePagination(content.querySelector('.workspace-pagination'), {
                    total: data.total, page: data.page, limit: data.limit,
                    onPageChange: page => { void load({ ...current, query: { ...current.query, page } }); }
                });
                status.textContent = `共 ${data.total} ${next.group ? '条流水' : data.account ? '组往来' : '个账户'}。`;
                if (focus) content.querySelector('h4')?.focus();
            } catch (error) {
                if (!root.isConnected || !captured() || sequence !== version) return;
                status.textContent = error.message;
                if (!response) safeHtml(content, button('重试', 'retry'));
            }
        }

        toggle.addEventListener('click', () => {
            panel.hidden = !panel.hidden;
            toggle.setAttribute('aria-expanded', String(!panel.hidden));
            if (!panel.hidden && !response) void load(current, false);
        });
        content.addEventListener('submit', event => {
            const form = event.target.closest('form[data-flow-form]');
            if (!form) return;
            event.preventDefault();
            const values = Object.fromEntries(new FormData(form));
            void load({ ...current, query: { ...current.query, ...values, page: 1 } });
        });
        content.addEventListener('click', event => {
            const target = event.target.closest('[data-flow-action]');
            if (!target) return;
            const { flowAction: action, flowId } = target.dataset;
            const id = Number(flowId);
            const { query, previous } = current;
            if (action === 'retry') return void load(current);
            if (action === 'accounts') return void load({ query: { page: 1 }, previous: [] });
            if (action === 'open') return void load({ query: { account: id, page: 1 }, previous: [] });
            if (action === 'back') return void load({ query: previous.at(-1).query, previous: previous.slice(0, -1) });
            if (action === 'return') return void load({ query: current.parent, previous });
            const group = current.group || response.rows.find(row => row.id === id);
            if (!group) return;
            if (action === 'group') return void load({ query: { ...query, group: id, page: 1 }, previous, group, parent: query });
            if (action === 'follow' && group.other) {
                const parent = current.parent || query;
                void load({ query: { ...parent, account: group.other.id, page: 1 }, previous: [...previous, { query: parent, account: response.account }] });
            }
        });
    }

    app.mountTransactionFlows = mount;
})();
