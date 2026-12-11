(function () {
    'use strict';

    const app = window.Pivot.legacy.PivotDataAnalysis;
    const graphLimit = 100;
    const accountKey = account => `account:${account.id}`;
    const edgeKey = group => `edge:${group.id}`;

    function mount(host, { data, query, read, isCurrent, invalidSource, invalidate, accountName, groupRoute, bookingName, evidenceTable, paginate, focusAccount }) {
        PivotSafeHtml.setHtml(host, `
            <div class="finance-graph-layout">
                <div class="finance-graph-stage">
                    <div class="finance-graph-canvas" role="img" aria-label="资金关系图，可用选择框查看账户及往来流水"></div>
                    <div class="finance-graph-stage-footer">
                        <p class="finance-flow-note" data-finance-graph-count></p>
                        <div class="finance-graph-zoom" aria-label="关系图缩放" role="group">
                            <button type="button" class="btn-secondary" data-finance-graph-view="out" aria-label="缩小关系图">−</button>
                            <button type="button" class="btn-secondary" data-finance-graph-view="fit">适应画布</button>
                            <button type="button" class="btn-secondary" data-finance-graph-view="in" aria-label="放大关系图">+</button>
                        </div>
                    </div>
                </div>
                <aside class="finance-graph-sidebar" aria-label="关系图明细">
                    <p class="finance-flow-note" data-finance-graph-chart-error role="alert" hidden></p>
                    <div class="finance-graph-controls">
                        <label class="finance-flow-field-label" for="finance-graph-selection">查看账户或连线</label>
                        <select class="form-input" id="finance-graph-selection"></select>
                        <div class="finance-toolbar-row finance-graph-actions">
                            <button type="button" class="btn-secondary" data-finance-graph-expand hidden>展开账户</button>
                            <button type="button" class="btn-secondary" data-finance-graph-retry hidden>重试</button>
                        </div>
                    </div>
                    <p class="finance-flow-status" role="status"></p>
                    <div class="finance-graph-evidence" hidden></div>
                    <details class="finance-graph-legend-panel" open>
                        <summary>图例与口径</summary>
                        <ul class="finance-graph-legend" aria-label="关系图图例">
                            <li${data.overview ? ' hidden' : ''}><span class="finance-graph-root" aria-hidden="true">◉</span>重点账户</li>
                            <li><span class="finance-graph-own" aria-hidden="true">●</span>有本方流水</li>
                            <li><span class="finance-graph-peer" aria-hidden="true">•</span>仅见于对手方</li>
                            <li${data.overview ? ' hidden' : ''}><span class="finance-graph-in" aria-hidden="true">→</span>转入重点账户</li>
                            <li><span class="finance-graph-out" aria-hidden="true">→</span>${data.overview ? '转账方向' : '转出重点账户'}</li>
                            <li><span class="finance-graph-neutral" aria-hidden="true">╌</span>${data.overview ? '同账户或零金额记录' : '其他往来'}</li>
                        </ul>
                        <p class="finance-flow-note">同一笔转账的两侧记账分别展示。连续往来需结合原始凭证核实。</p>
                    </details>
                </aside>
            </div>`);
        const rootKey = data.account ? accountKey(data.account) : '';
        const picker = host.querySelector('select');
        const changeBranch = host.querySelector('[data-finance-graph-expand]');
        const retry = host.querySelector('[data-finance-graph-retry]');
        const status = host.querySelector('[role="status"]');
        const chartError = host.querySelector('[data-finance-graph-chart-error]');
        const evidence = host.querySelector('.finance-graph-evidence');
        const count = host.querySelector('[data-finance-graph-count]');
        const nodes = new Map();
        const edges = new Map();
        const pages = new Map();
        const graphQuery = { currency: query.currency, from: query.from, to: query.to };
        let selected = rootKey;
        let pending;
        let disposed = false;
        const active = () => !disposed && host.isConnected && isCurrent();
        const chart = app.mountTransactionGraphChart(host.querySelector('.finance-graph-canvas'), host.querySelector('.finance-graph-legend'), select, active, () => {
            chartError.textContent = '关系图加载失败。仍可通过下拉框查看账户和往来。';
            chartError.hidden = false;
            host.querySelector('.finance-graph-zoom').hidden = true;
        });

        function addPage(result) {
            if (result.account) {
                const key = accountKey(result.account);
                pages.set(key, { page: result.page, total: result.total, limit: result.limit });
                addAccount(result.account);
            }
            for (const row of result.rows) {
                if (edges.size >= graphLimit) break;
                addEdge(result.account || row.account, row);
            }
        }

        function addAccount(account) {
            const key = accountKey(account);
            nodes.set(key, { id: key, account, kind: key === rootKey ? 'root' : account.recorded ? 'own' : 'peer' });
            return key;
        }

        function addEdge(account, group) {
            const id = edgeKey(group);
            // 同一组流水从两个端点查看时，仍以该组首条来源行标识。不同记账侧保留各自的连线。
            if (edges.has(id)) return;
            const key = addAccount(account);
            const peer = group.other;
            const same = group.direction === 'self';
            const peerKey = peer && !same ? addAccount(peer) : `${key}:${same ? 'self' : 'unknown'}`;
            if (!nodes.has(peerKey)) {
                nodes.set(peerKey, { id: peerKey, label: same ? '同账户流水' : '未提供对手账户', kind: 'neutral' });
            }
            const source = group.direction === 'in' ? peerKey : key;
            const target = group.direction === 'in' ? key : peerKey;
            const directed = ['in', 'out'].includes(group.direction);
            let kind = 'neutral';
            if (directed && target === rootKey) kind = 'in';
            if (directed && (source === rootKey || data.overview)) kind = 'out';
            const text = `${groupRoute(account, group)} · ${group.currency} ${group.totalAmount} · ${group.count} 笔 · ${bookingName(account, group)}`;
            edges.set(id, { id, source, target, kind, directed, text, account, group });
        }

        function redraw() {
            const realAccounts = [...nodes.values()].filter(node => node.account);
            const labels = new Map();
            for (const { account } of realAccounts) labels.set(account.label, (labels.get(account.label) || 0) + 1);
            chart.update({
                nodes: [...nodes.values()].map(node => {
                    if (!node.account) return { ...node, text: node.label };
                    const label = labels.get(node.account.label) > 1 ? `${node.account.label} · ${node.account.id}` : node.account.label;
                    return { ...node, label, text: accountName(node.account) };
                }),
                edges: [...edges.values()]
            });
            const options = document.createElement('optgroup');
            options.label = '账户';
            for (const node of realAccounts) options.append(new Option(accountName(node.account), node.id));
            const relations = document.createElement('optgroup');
            relations.label = '往来连线';
            for (const edge of edges.values()) relations.append(new Option(edge.text, edge.id));
            picker.replaceChildren(new Option('请选择账户或连线', ''), options, relations);
            picker.value = selected;
            picker.disabled = !realAccounts.length;
            if (data.overview && data.total > edges.size) {
                count.textContent = `已显示 ${realAccounts.length}/${data.totalAccounts} 个账户、${edges.size}/${data.total} 组往来，优先展示笔数较多的往来。可按日期或币种缩小范围。`;
                return;
            }
            count.textContent = `已显示 ${realAccounts.length} 个账户、${edges.size} 组往来。${edges.size >= graphLimit ? `关系图最多显示 ${graphLimit} 组往来，可切换往来表继续查看。` : ''}`;
        }

        function updateBranchButton() {
            const page = pages.get(selected);
            changeBranch.hidden = !nodes.get(selected)?.account || (!data.overview && (Boolean(page && page.page * page.limit >= page.total) || edges.size >= graphLimit));
            changeBranch.disabled = Boolean(pending);
            changeBranch.textContent = data.overview ? '聚焦账户' : page ? '加载更多往来' : '展开账户';
        }

        function describeAccount() {
            const node = nodes.get(selected);
            const page = pages.get(selected);
            const coverage = node.account.recorded ? '有本账户记账记录' : '仅见于对手方';
            status.textContent = `${accountName(node.account)} · ${coverage}${page ? ` · 当前筛选下共 ${page.total} 组往来` : ''}。`;
        }

        async function run(message, params, apply) {
            pending?.abort();
            const controller = new AbortController();
            pending = controller;
            status.textContent = message;
            retry.hidden = true;
            retry.onclick = null;
            updateBranchButton();
            try {
                const result = await read({ ...graphQuery, ...params }, controller.signal);
                if (active() && pending === controller) apply(result);
            } catch (error) {
                if (!active() || pending !== controller) return;
                if (invalidSource(error)) return invalidate(error);
                status.textContent = error.message;
                retry.hidden = false;
                retry.onclick = () => void run(message, params, apply);
            } finally {
                if (pending === controller) {
                    pending = null;
                    updateBranchButton();
                }
            }
        }

        function showEvidence(edge, page = 1) {
            evidence.hidden = true;
            void run('正在读取往来流水…', { account: edge.account.id, group: edge.group.id, page }, result => {
                PivotSafeHtml.setHtml(evidence, `<p class="finance-flow-trail">${app.esc(edge.text)}</p>${evidenceTable(result.rows)}<div class="workspace-pagination"></div>`);
                evidence.hidden = false;
                paginate(evidence.querySelector('.workspace-pagination'), result, nextPage => showEvidence(edge, nextPage));
                status.textContent = `共 ${result.total} 条流水。`;
            });
        }

        function select(key) {
            if (key && !nodes.get(key)?.account && !edges.has(key)) return;
            pending?.abort();
            pending = null;
            selected = key;
            picker.value = key;
            chart.select(key);
            evidence.hidden = true;
            retry.hidden = true;
            retry.onclick = null;
            updateBranchButton();
            const edge = edges.get(key);
            if (edge) showEvidence(edge);
            else if (key) describeAccount();
            else status.textContent = edges.size ? '点击节点查看账户，点击连线核对流水。' : '当前筛选范围内没有往来记录。';
        }

        picker.addEventListener('change', () => select(picker.value));
        changeBranch.addEventListener('click', () => {
            const account = nodes.get(selected).account;
            if (data.overview) return focusAccount(account.id);
            const page = (pages.get(selected)?.page || 0) + 1;
            void run('正在读取账户往来…', { account: account.id, page }, result => {
                addPage(result);
                redraw();
                describeAccount();
            });
        });
        host.querySelector('.finance-graph-zoom').addEventListener('click', event => {
            const action = event.target.closest('[data-finance-graph-view]')?.dataset.financeGraphView;
            if (action === 'fit') chart.fit();
            else if (action) chart.zoom(action === 'in' ? 1.2 : 1 / 1.2);
        });
        addPage(data);
        redraw();
        select(selected);

        return () => {
            disposed = true;
            pending?.abort();
            pending = null;
            chart.dispose();
        };
    }

    app.mountTransactionGraph = mount;
})();
