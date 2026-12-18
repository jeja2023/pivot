(function () {
    'use strict';
    const app = window.Pivot.legacy.PivotDataAnalysis;
    const { esc } = app;
    const $ = id => document.getElementById(id);
    const ruleLabels = {
        largeAmount: '大额交易',
        roundAmount: '整数金额',
        lateNight: '凌晨交易',
        frequency: '短时高频',
        quickInOut: '短时进出匹配',
        balanceMismatch: '余额连续性差异'
    };
    let listTimer;
    let dialogTimer, explanation;
    let listSequence = 0;
    let outputSequence = 0;
    let viewSequence = 0;
    let sequence = 0;
    let datasetId;
    let datasetOwner;
    let job;
    let dialog;
    let disposeFlows;
    const api = '/api/apps/data-analysis/transactions';
    const request = (path, options) => app.fetchJson(api + path, options);
    const json = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const html = (node, value) => PivotSafeHtml.setHtml(node, value);
    const messageFor = error => error?.message || '操作失败，请重试。';
    const showError = error => app.toast(messageFor(error), 'error');

    const formatLocalTime = (value, offsetMinutes = 480) => {
        const ms = Date.parse(value);
        if (!Number.isFinite(ms)) return String(value ?? '-');
        const offset = Number.isFinite(Number(offsetMinutes)) ? Number(offsetMinutes) : 480;
        return new Date(ms + offset * 60000).toISOString().slice(0, 19).replace('T', ' ');
    };

    const summarizeIssues = (issues = []) => {
        const grouped = new Map();
        for (const item of issues) {
            const reason = String(item?.reason || '未知原因').trim();
            if (!grouped.has(reason)) grouped.set(reason, []);
            grouped.get(reason).push(item.row);
        }
        return [...grouped.entries()].map(([reason, rows]) => [reason, `${rows.length} 行`, rows.join('、')]);
    };

    const table = (header, rows, options = {}) => {
        const { className = '', numbered = false } = typeof options === 'string' ? { className: options } : options;
        const headers = numbered ? ['序号', ...header] : header;
        const head = headers.map((text, idx) => `<th${numbered && idx === 0 ? ' class="finance-col-index"' : ''}>${esc(text)}</th>`).join('');
        const body = rows.map((row, rowIdx) => {
            const cells = (numbered ? [rowIdx + 1, ...row] : row)
                .map((text, idx) => `<td${numbered && idx === 0 ? ' class="finance-col-index"' : ''}>${esc(text ?? '')}</td>`)
                .join('');
            return `<tr>${cells}</tr>`;
        }).join('');
        const empty = `<tr><td colspan="${headers.length}">暂无数据</td></tr>`;
        return `<div class="table-container"><table class="data-table compact-table${className ? ` ${className}` : ''}"><thead><tr>${head}</tr></thead><tbody>${body || empty}</tbody></table></div>`;
    };

    function close() {
        explanation?.abort();
        explanation = null;
        clearTimeout(dialogTimer);
        sequence++;
        disposeFlows?.();
        disposeFlows = null;
        dialog?.remove();
        dialog = null;
        job = null;
    }

    function modal(title, body, options = {}) {
        close();
        dialog = document.createElement('div');
        dialog.id = 'finance-dialog';
        dialog.className = 'modal-overlay';
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.setAttribute('aria-label', title);
        const closeBtn = options.setup ? '' : '<button class="btn-secondary workspace-modal-close" type="button" data-finance="close">关闭</button>';
        html(dialog, `<div class="workspace-modal finance-modal-dialog${options.setup ? ' finance-setup-dialog' : ''}"><div class="workspace-modal-header"><h3>${esc(title)}</h3>${closeBtn}</div><div class="workspace-modal-body workspace-scroll-content">${body}<p id="finance-dialog-status" role="status"></p></div></div>`);
        $('data-analysis-view').appendChild(dialog);
        dialog.querySelector('input,select,button')?.focus();
        dialog.addEventListener('keydown', event => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            dialog.querySelector('[data-finance="close"]')?.click();
        });
    }

    function configForm(config = null) {
        const dataset = app.state.datasets.find(row => row.id === datasetId);
        if (!dataset) throw new Error('请先选择数据集。');
        modal('开始资金分析', app.transactionSetup.markup(dataset, config), { setup: true });
        app.transactionSetup.bind(dialog, dataset, config);
    }

    async function refresh() {
        const version = ++listSequence;
        clearTimeout(listTimer);
        datasetId = $('finance-dataset')?.value;
        if (!datasetId) {
            html($('finance-runs'), `
                <tr>
                    <td colspan="6">
                        <div class="finance-empty-card">
                            <div class="finance-empty-icon">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><circle cx="11.5" cy="14.5" r="2.5"/><path d="M13.25 16.25L16 19"/></svg>
                            </div>
                            <strong>请选择分析数据集</strong>
                            <p>从上方下拉框选择需要进行资金借贷核算与对手方穿透分析的数据集。</p>
                        </div>
                    </td>
                </tr>
            `);
            if ($('finance-runs-count')) $('finance-runs-count').textContent = '0 项记录';
            return;
        }
        const result = await request(`?datasetId=${encodeURIComponent(datasetId)}`);
        if (version !== listSequence) return;

        if ($('finance-runs-count')) {
            $('finance-runs-count').textContent = `${result.rows.length} 项记录`;
        }

        const statusMap = {
            queued: '<span class="finance-status-pill is-queued"><span class="finance-status-dot"></span>排队中</span>',
            running: '<span class="finance-status-pill is-running"><span class="finance-status-dot"></span>计算中</span>',
            succeeded: '<span class="finance-status-pill is-succeeded"><span class="finance-status-dot"></span>已完成</span>',
            failed: '<span class="finance-status-pill is-failed"><span class="finance-status-dot"></span>失败</span>'
        };

        const emptyState = `
            <tr>
                <td colspan="6">
                    <div class="finance-empty-card">
                        <div class="finance-empty-icon">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><circle cx="11.5" cy="14.5" r="2.5"/><path d="M13.25 16.25L16 19"/></svg>
                        </div>
                        <strong>暂无资金分析记录</strong>
                        <p>当前数据集尚未运行资金分析。点击右上角“新建资金分析”，确认借贷与映射后将自动计算净流量与异动线索。</p>
                        <button class="btn-primary finance-btn-new" type="button" data-finance="new">
                            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
                            立即新建资金分析
                        </button>
                    </div>
                </td>
            </tr>
        `;

        if (!result.rows || result.rows.length === 0) {
            html($('finance-runs'), emptyState);
            return;
        }

        const rowsHtml = result.rows.map((row, index) => {
            const statusBadge = statusMap[row.status] || `<span class="finance-status-pill">${esc(row.status)}</span>`;
            const errorText = row.error ? esc(row.error) : '正常无异常';
            return `
                <tr>
                    <td class="finance-col-index">${index + 1}</td>
                    <td><span class="finance-id-pill">${esc(row.id.slice(0, 8))}</span></td>
                    <td>${statusBadge}</td>
                    <td>${esc(new Date(row.created_at).toLocaleString())}</td>
                    <td>${errorText}</td>
                    <td>
                        <div class="finance-actions-cell">
                            <button class="btn-secondary" type="button" data-finance="view" data-id="${row.id}">查看结果</button>
                            <button class="btn-danger-outline" type="button" data-finance="delete" data-id="${row.id}">删除</button>
                        </div>
                    </td>
                </tr>
            `;
        }).join('');

        html($('finance-runs'), rowsHtml);
        if (result.rows.some(row => ['queued', 'running'].includes(row.status))) {
            listTimer = setTimeout(() => { void refresh().catch(showError); }, 3000);
        }
    }

    function detail(value) {
        const result = value.result;
        const pending = ['queued', 'running'].includes(value.status);
        let body;
        if (result) {
            const invalidTone = result.counts.invalid > 0 ? ' is-warning' : ' is-muted';
            const duplicateTone = result.counts.duplicates > 0 ? ' is-warning' : ' is-muted';
            const tzOffset = result.window?.timezoneOffsetMinutes ?? value.config?.timezoneOffsetMinutes ?? 480;
            const groupedIssues = summarizeIssues(result.issues);
            body = `
                <div class="finance-result-hero">
                    <div class="finance-result-hero-copy">
                        <span class="finance-result-hero-hint">查看资金关系与逐笔流水</span>
                    </div>
                    <div class="finance-toolbar-row finance-flow-nav-actions">
                        <button id="finance-graph-open" type="button" class="btn-primary" aria-haspopup="dialog">打开资金关系图</button>
                        <button id="finance-flows-toggle" type="button" class="btn-secondary finance-flows-toggle-btn" aria-expanded="false" aria-controls="finance-flows-panel">账户往来与流水追溯</button>
                    </div>
                </div>
                <section id="finance-flows-panel" class="finance-flows-panel" aria-label="账户往来与流水追溯" hidden>
                    ${value.config.mapping.counterpartyAccount ? '' : '<p class="finance-flow-notice">补选对手账号后，可展开下一层账户往来。</p>'}
                    ${result.source?.truncated ? '<p class="finance-flow-notice">来源数据集标记为已截断，追溯仅覆盖已纳入分析的流水。</p>' : ''}
                    <p class="finance-flow-status" role="status"></p>
                    <div class="finance-flows-content"></div>
                </section>

                <div class="finance-summary-stats">
                    <div class="finance-stat-box is-accepted"><small>纳入计算</small><div class="finance-stat-value"><strong>${result.counts.accepted}</strong><span>/ ${result.counts.source} 行</span></div></div>
                    <div class="finance-stat-box${invalidTone}"><small>无效记录</small><div class="finance-stat-value"><strong>${result.counts.invalid}</strong><span>行</span></div></div>
                    <div class="finance-stat-box${duplicateTone}"><small>重复排除</small><div class="finance-stat-value"><strong>${result.counts.duplicates}</strong><span>行</span></div></div>
                </div>

                <div class="finance-result-block">
                    ${result.counts.missingTransactionId ? `<p class="finance-flow-notice">${result.counts.missingTransactionId} 行无交易编号，已保留且未按编号去重。</p>` : ''}
                    ${result.counts.conflictRows ? `<p class="finance-flow-notice">${result.counts.conflictRows} 行交易编号冲突，整组暂未计入收支。</p>` : ''}
                    ${result.counts.dateOnly ? `<p class="finance-flow-note">${result.counts.dateOnly} 行只有日期，未用于依赖具体时刻的线索。</p>` : ''}
                    <div class="finance-result-section-title">收支概览</div>
                    ${table(['币种', '收入', '支出', '净流量', '笔数'], result.currencies.map(row => [row.currency, row.income, row.expense, row.net, row.count]))}
                </div>

                ${result.counts.invalid ? `<details class="finance-section-card finance-disclosure"><summary>无效记录异常原因（${result.counts.invalid} 行）</summary>
                    <div class="finance-disclosure-body">
                        ${result.counts.invalid > result.issues.length ? `<p class="finance-flow-note">显示前 ${result.issues.length} 行异常记录汇总，请核对原始流水。</p>` : ''}
                        ${table(['异常原因', '行数', '来源行'], groupedIssues, { className: 'finance-issues-table', numbered: true })}
                    </div>
                </details>` : ''}

                ${result.counts.balanceWarnings ? `<details class="finance-section-card finance-disclosure"><summary>余额待核对（${result.counts.balanceWarnings} 行）</summary>
                    <p class="finance-flow-note">金额正常的交易仍参与收支计算。最多显示前 100 行。</p>
                    ${table(['来源行', '原因'], (result.warnings || []).map(row => [row.row, row.reason]))}
                </details>` : ''}

                <details class="finance-section-card finance-disclosure">
                    <summary>待核验线索${result.evidence.length ? `（${Object.values(result.hitCounts).reduce((sum, count) => sum + count, 0)} 项）` : ''}</summary>
                    <div class="finance-disclosure-body">
                        ${result.evidence.length ? `<label for="finance-evidence-rule">线索类型</label>
                            <select class="form-input" id="finance-evidence-rule">
                                <option value="">各类线索样例</option>
                                ${Object.entries(result.hitCounts).map(([rule, count]) => `<option value="${esc(rule)}">${esc(ruleLabels[rule])}（${esc(count)} 项）</option>`).join('')}
                            </select>
                            <p role="status" id="finance-evidence-status"></p>` : ''}
                        <div id="finance-evidence-rows">${evidenceTable(result.evidence)}</div>
                        <div id="finance-evidence-pages" class="workspace-pagination"></div>
                    </div>
                </details>

                <details class="finance-section-card finance-disclosure">
                    <summary>更多统计和说明</summary>
                    <div class="finance-disclosure-body">
                        <div class="finance-result-section-title">月度收支</div>
                        ${table(['币种', '月份', '收入', '支出', '净流量'], result.monthly.slice(0, 100).map(row => [row.currency, row.month, row.income, row.expense, row.net]), { numbered: true })}
                        <div class="finance-result-section-title">周度收支（周一开始）</div>
                        ${table(['币种', '周起始日', '收入', '支出'], result.weekly.slice(0, 100).map(row => [row.currency, row.week, row.income, row.expense]), { numbered: true })}
                        <div class="finance-result-section-title">对手方汇总</div>
                        ${table(['币种', '脱敏账户', '收入', '支出', '笔数', '窗口内首见', '来源行'], result.counterparties.map(row => [row.currency, row.account, row.income, row.expense, row.count, formatLocalTime(row.firstSeen, tzOffset), row.evidenceRows.join('、')]), { className: 'finance-counterparties-table', numbered: true })}
                        <div class="finance-result-section-title">分类汇总</div>
                        ${table(['币种', '分类', '收入', '支出'], result.categories.map(row => [row.currency, row.category, row.income, row.expense]), { numbered: true })}
                        <div class="finance-result-section-title">统计说明</div>
                        <p class="finance-flow-note">${result.caveats.map(esc).join('<br>')}</p>
                        <p class="finance-flow-note">规则版本 ${esc(result.ruleVersion.slice(0, 12))}</p>
                    </div>
                </details>

                <div class="finance-toolbar-row finance-result-actions mindmap-toolbar">
                    <div class="finance-result-actions-main">
                        <button class="btn-secondary" type="button" data-finance="rerun">修正映射重算</button>
                        <button class="btn-secondary" type="button" data-finance="docx" aria-label="生成 Word">生成 Word</button>
                        <button class="btn-secondary" type="button" data-finance="pdf" aria-label="生成 PDF">生成 PDF</button>
                        <button class="btn-secondary" type="button" data-finance="mindmap" aria-label="生成导图">生成导图</button>
                    </div>
                    <div class="finance-result-ai-group">
                        <label class="finance-ai-model-label" for="finance-ai-model">解读模型</label>
                        <select id="finance-ai-model" class="form-input finance-ai-model-select" data-pivot-app-model="finance" disabled><option value="">加载模型…</option></select>
                        <button class="btn-secondary finance-ai-run-btn" type="button" data-finance="ai" aria-label="AI 解读">AI 解读</button>
                    </div>
                </div>
                <div id="finance-outputs" class="finance-outputs-list"></div>
                <div id="finance-ai" class="finance-ai-box" role="status"></div>
            `;
        } else if (pending) {
            body = `<div class="finance-pending-state"><p id="finance-progress" role="status">${progressText(value)}</p>
                <button class="btn-secondary" type="button" data-finance="view" data-id="${esc(value.id)}" id="finance-progress-retry" hidden>重新查看进度</button></div>`;
        } else {
            body = `
                <div class="finance-pending-state">
                    <p>${esc(value.error || '分析尚未生成结果。')}</p>
                    <button class="btn-secondary" type="button" data-finance="rerun">重新配置分析</button>
                </div>
            `;
        }
        modal('资金分析结果', body);
        job = value;
        if (result) {
            const modelSelect = $('finance-ai-model');
            void window.Pivot.legacy.PivotAppModels?.refresh('finance', modelSelect, { isCurrent: () => modelSelect.isConnected });
            disposeFlows = app.mountTransactionFlows(dialog, value, request);
            bindEvidence(dialog, value);
            void outputs().catch(showError);
        } else if (pending) {
            pollResult(value.id);
        }
    }

    const evidenceTable = rows => table(['规则', '币种', '金额', '来源行'],
        rows.map(row => [ruleLabels[row.rule], row.currency, row.amount, row.rows.join('、')]));

    function bindEvidence(root, value) {
        const picker = root.querySelector('#finance-evidence-rule');
        if (!picker) return;
        const status = root.querySelector('#finance-evidence-status');
        const content = root.querySelector('#finance-evidence-rows');
        const pages = root.querySelector('#finance-evidence-pages');
        let requestId = 0;
        async function load(page = 1) {
            const current = ++requestId;
            pages.replaceChildren();
            const rule = picker.value;
            if (!rule) {
                status.textContent = '';
                html(content, evidenceTable(value.result.evidence));
                return;
            }
            content.replaceChildren();
            status.textContent = '正在读取线索…';
            try {
                const data = await request(`/${value.id}/evidence`, json({ rule, page }));
                if (!root.isConnected || current !== requestId) return;
                html(content, evidenceTable(data.rows));
                status.textContent = `共 ${data.total} 项。`;
                if (data.total > data.limit) window.Pivot.legacy.renderWorkspacePagination(pages, {
                    total: data.total, page, limit: data.limit, onPageChange: next => { void load(next); }
                });
            } catch (error) {
                if (root.isConnected && current === requestId) status.textContent = error.message;
            }
        }
        picker.addEventListener('change', () => { void load(); });
    }

    const progressText = value => value.status === 'queued' ? '正在排队，完成后会自动显示结果。' : '正在分析流水，完成后会自动显示结果。';

    function pollResult(id) {
        const version = sequence;
        dialogTimer = setTimeout(async () => {
            try {
                const { job: next } = await request(`/${id}`);
                if (version !== sequence || job?.id !== id) return;
                if (!['queued', 'running'].includes(next.status) || next.result) return detail(next);
                $('finance-progress').textContent = progressText(next);
                pollResult(id);
            } catch (error) {
                if (version !== sequence || job?.id !== id) return;
                $('finance-progress').textContent = error.message;
                $('finance-progress-retry').hidden = false;
            }
        }, 2000);
    }

    async function outputs() {
        const current = sequence;
        const requestId = ++outputSequence;
        const id = job.id;
        clearTimeout(dialogTimer);
        const result = await request(`/${id}/outputs`);
        if (current !== sequence || requestId !== outputSequence || job?.id !== id || !$('finance-outputs')) return;
        $('finance-outputs').replaceChildren();
        for (const output of result.rows) {
            const row = document.createElement('p');
            row.className = 'finance-output-item';
            const label = document.createElement('span');
            label.textContent = `${output.format.toUpperCase()}：${({ queued: '排队中', running: '生成中', succeeded: '已生成', failed: output.error })[output.status] || output.status}`;
            row.appendChild(label);
            if (output.status === 'succeeded') {
                const button = document.createElement('button');
                button.className = 'btn-secondary';
                button.type = 'button';
                button.dataset.finance = output.format === 'mindmap' ? 'open-map' : 'download';
                button.dataset.artifact = output.artifact_id;
                button.dataset.rendition = output.rendition_id;
                button.textContent = output.format === 'mindmap' ? '打开导图' : '下载';
                row.appendChild(button);
            }
            $('finance-outputs').appendChild(row);
        }
        if (result.rows.some(row => ['queued', 'running'].includes(row.status))) {
            dialogTimer = setTimeout(() => { void outputs().catch(showError); }, 2000);
        }
    }

    async function action(button) {
        const name = button.dataset.finance;
        if (name === 'close') { close(); return refresh(); }
        if (name === 'new') return configForm();
        if (name === 'refresh') return refresh();
        if (name === 'create') {
            const version = sequence;
            const response = await request('', json(app.transactionSetup.read(dialog, datasetId)));
            if (version !== sequence) return;
            detail(response.job);
            void refresh().catch(showError);
            return;
        }
        if (name === 'view') {
            const version = sequence;
            const selection = ++viewSequence;
            const response = await request(`/${button.dataset.id}`);
            if (version === sequence && selection === viewSequence) detail(response.job);
            return;
        }
        if (name === 'delete') {
            if (!window.confirm('删除此分析及关联报告、自动生成导图？此操作不能恢复，已下载或主动另存的副本由你管理。')) return;
            await request(`/${button.dataset.id}`, { method: 'DELETE' });
            return refresh();
        }
        if (name === 'rerun') {
            const config = job.config;
            return configForm(config);
        }
        if (['docx', 'pdf', 'mindmap'].includes(name)) {
            const version = sequence;
            await request(`/${job.id}/outputs`, json({ format: name }));
            if (version === sequence) await outputs();
            return;
        }
        if (name === 'ai') {
            const selector = $('finance-ai-model');
            if (!selector?.value || selector.disabled) throw new Error('请选择可用的解读模型。');
            const version = sequence;
            $('finance-ai').textContent = '正在生成基于已计算事实的解读…';
            if (explanation) return;
            const controller = explanation = new AbortController();
            let response;
            try {
                const thinkingEffort = window.Pivot.legacy.PivotAppModels?.getSelectedThinkingEffort?.('data-analysis', selector) || undefined;
                response = await request(`/${job.id}/ai`, { ...json({ model: selector.value, thinkingEffort }), signal: controller.signal });
            } catch (error) {
                if (controller.signal.aborted) return;
                if (version === sequence && $('finance-ai')) $('finance-ai').textContent = `解读失败：${error.message}`;
                throw error;
            } finally { if (explanation === controller) explanation = null; }
            if (version === sequence && $('finance-ai')) {
                const cards = (Array.isArray(response.observations) ? response.observations : []).map(item =>
                    `<article class="finance-section-card"><h4>事实依据</h4><p>${esc(item.fact?.text)}</p><h4>复核建议</h4><p>${esc(item.comment)}</p></article>`);
                html($('finance-ai'), cards.join('') || '<p>当前结果没有可解读的事实。</p>');
            }
            return;
        }
        if (name === 'open-map') {
            const id = button.dataset.artifact;
            close();
            return window.Pivot.moduleApi('workspaces.apps').showMindmapsAppFromRegistry({ artifactId: id });
        }
        if (name === 'download') {
            const response = await app.fetchJson(`/api/agents/renditions/${button.dataset.rendition}/download-token`, json({}));
            const anchor = document.createElement('a');
            anchor.href = `/api/agents/renditions/${button.dataset.rendition}/download?token=${encodeURIComponent(response.token)}`;
            anchor.rel = 'noopener';
            anchor.click();
        }
    }

    function mount() {
        const root = $('data-analysis-view');
        if (!root || $('data-analysis-transactions-panel')) return;
        const button = document.createElement('button');
        button.className = 'data-analysis-tab';
        button.type = 'button';
        button.dataset.dataAnalysisTab = 'transactions';
        button.textContent = '资金分析';
        const analysisGroup = root.querySelector('.data-analysis-nav-group[aria-label="分析"]');
        const assetsTab = analysisGroup?.querySelector('[data-data-analysis-tab="assets"]');
        if (analysisGroup && assetsTab) {
            analysisGroup.insertBefore(button, assetsTab);
        } else if (analysisGroup) {
            analysisGroup.appendChild(button);
        } else {
            root.querySelector('.data-analysis-tabs')?.appendChild(button);
        }

        const panel = document.createElement('section');
        panel.id = 'data-analysis-transactions-panel';
        panel.className = 'data-analysis-tab-panel hidden';
        html(panel, `
            <div class="finance-header">
                <div class="finance-header-left">
                    <div class="finance-header-icon-badge">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>
                    </div>
                    <div class="finance-header-intro">
                        <div class="finance-title-row">
                            <h5>资金分析工作台</h5>
                            <span class="finance-badge-safe">
                                <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
                                高精度金额与溯源审计
                            </span>
                        </div>
                        <p>按币种计算收支，查找重点账户、逐层查看资金往来，并回查原始流水。</p>
                    </div>
                </div>
                <div class="finance-header-actions">
                    <div class="finance-dataset-picker" title="切换分析数据集">
                        <div class="finance-dataset-prefix">
                            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>
                            <span>数据集</span>
                        </div>
                        <div class="finance-dataset-select-wrap">
                            <select class="form-input finance-dataset-select" id="finance-dataset" aria-label="分析数据集"></select>
                            <svg class="finance-dataset-chevron" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
                        </div>
                    </div>
                    <button class="btn-primary finance-btn-new" type="button" data-finance="new">
                        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
                        新建资金分析
                    </button>
                    <button class="btn-secondary finance-btn-refresh" type="button" data-finance="refresh">
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
                        刷新
                    </button>
                </div>
            </div>

            <div class="finance-features-grid">
                <div class="finance-feature-card">
                    <div class="finance-feature-icon">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M7 16V4m0 0L3 8m4-4l4 4m6 4v12m0 0l4-4m-4 4l-4-4"/></svg>
                    </div>
                    <div class="finance-feature-content">
                        <strong>双向借贷精确核对</strong>
                        <p>支持按方向标记与正负数值双模式自动冲正，精确统计多币种收支净流量。</p>
                    </div>
                </div>
                <div class="finance-feature-card">
                    <div class="finance-feature-icon">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
                    </div>
                    <div class="finance-feature-content">
                        <strong>账户往来与流水追溯</strong>
                        <p>选择账户，按收付方向逐层展开对手账户，核对交易时间、金额和来源行。</p>
                    </div>
                </div>
                <div class="finance-feature-card">
                    <div class="finance-feature-icon">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
                    </div>
                    <div class="finance-feature-content">
                        <strong>异动与风险线索审计</strong>
                        <p>内嵌大额、整数、短时快进快出及深夜频次审计规则，精准锁定线索证据行。</p>
                    </div>
                </div>
            </div>

            <div class="finance-runs-card">
                <div class="finance-runs-card-header">
                    <div class="finance-runs-card-title">
                        <strong>历史分析记录</strong>
                        <span class="finance-runs-badge" id="finance-runs-count">0 项记录</span>
                    </div>
                    <div class="finance-runs-card-hint">
                        数据生命周期到期前可随时导出 Word、PDF 及结构化思维导图
                    </div>
                </div>
                <div class="table-container">
                    <table class="data-table compact-table finance-runs-table">
                        <thead>
                            <tr>
                                <th class="finance-col-index">序号</th>
                                <th class="finance-col-id">分析编号</th>
                                <th class="finance-col-status">任务状态</th>
                                <th class="finance-col-time">创建时间</th>
                                <th>执行备注 / 错误信息</th>
                                <th class="finance-col-actions">操作</th>
                            </tr>
                        </thead>
                        <tbody id="finance-runs"></tbody>
                    </table>
                </div>
            </div>
        `);
        root.querySelector('.data-analysis-main').appendChild(panel);

        root.addEventListener('click', event => {
            const target = event.target.closest('[data-finance]');
            if (target) {
                target.disabled = true;
                void action(target).catch(error => {
                    const status = $('finance-dialog-status');
                    if (status && dialog?.contains(target)) {
                        status.textContent = messageFor(error);
                        status.scrollIntoView({ block: 'nearest' });
                    }
                    showError(error);
                }).finally(() => {
                    if (target.isConnected) target.disabled = false;
                });
            }
        });

        const updateDatasetTitle = () => {
            const selectEl = $('finance-dataset');
            if (!selectEl) return;
            const text = selectEl.options[selectEl.selectedIndex]?.text || '';
            selectEl.title = text ? `当前分析数据集：${text}` : '请选择数据集';
        };

        $('finance-dataset').addEventListener('change', () => {
            updateDatasetTitle();
            close();
            void refresh().catch(showError);
        });
    }

    const ensureView = app.ensureView;
    app.ensureView = function (...args) {
        const result = ensureView(...args);
        mount();
        return result;
    };

    const onTab = app.onDataAnalysisTabActivated;
    app.onDataAnalysisTabActivated = function (tab) {
        onTab?.(tab);
        const owner = String(window.Pivot.legacy.currentUser?.id || '');
        if (owner !== datasetOwner) {
            datasetOwner = owner;
            datasetId = '';
        }
        if (tab !== 'transactions') {
            close();
            clearTimeout(listTimer);
            listSequence++;
            return;
        }
        mount();
        const datasets = app.state.datasets || [];
        if (datasets.length === 0) {
            html($('finance-dataset'), '<option value="">暂无可用数据集</option>');
        } else {
            const options = ['<option value="">请选择数据集</option>'].concat(
                datasets.map(dataset => `<option value="${esc(dataset.id)}"${dataset.id === datasetId ? ' selected' : ''}>${esc(dataset.name)}</option>`)
            );
            html($('finance-dataset'), options.join(''));
        }
        $('finance-dataset').value = datasetId || '';
        const selectEl = $('finance-dataset');
        if (selectEl) {
            const text = selectEl.options[selectEl.selectedIndex]?.text || '';
            selectEl.title = text && selectEl.value ? `当前分析数据集：${text}` : '请选择数据集';
        }
        void refresh().catch(showError);
    };

    const resetAi = app.resetAiWorkspace;
    app.resetAiWorkspace = (...args) => {
        close();
        return resetAi?.(...args);
    };

    app.transactionReset = () => {
        close();
        clearTimeout(listTimer);
        listSequence++;
        datasetId = '';
    };
})();
