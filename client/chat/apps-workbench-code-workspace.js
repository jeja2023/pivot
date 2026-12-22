'use strict';

(function () {
    const api = name => window.Pivot.moduleApi(name);
    const esc = value => escapeAppsHtml(value);
    const bridge = () => window.pivotDesktop;
    const account = () => window.Pivot.legacy.currentUser?.id;
    const labels = () => api('chat.taskState').labels;
    const time = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—';
    const outcome = { verified: '已通过', partial: '部分完成', needs_input: '待处理', failed: '未通过' };
    let current, sequence = 0;
    function suspend() {
        sequence++;
        if (!current) return;
        current.controller.abort();
        clearInterval(current.timer);
        current.view.replaceChildren();
        current.view.classList.add('hidden');
        current = null;
    }
    const valid = state => state === current && state.owner === account() && document.body.dataset.activeWorkspace === 'apps'
        && api('apps.availability').isEnabled('code-workspace');
    const button = (key, label, disabled = false) => `<button type="button" class="btn-secondary btn-sm" data-cw="${key}" ${disabled ? 'disabled' : ''}>${esc(label)}</button>`;
    function message(node, value) { node.textContent = value; }
    function worktrees(data, task) {
        return data.worktrees.filter(tree => tree.owner === task.owner);
    }
    const checks = task => task.tests.map(test => `<li>${esc(test.worktreeName)} · <code>${esc([test.command, ...test.args].join(' '))}</code>
        ${test.postgres ? ' · PostgreSQL' : ''} · ${test.passed ? '通过' : '未通过'} · 退出码 ${test.exitCode ?? '未知'} · ${test.durationMs ?? '—'} 毫秒
        ${test.failures ? ' · 累计失败 ' + test.failures + ' 次' : ''} ${esc(test.diagnostic)}
        <small>源码 ${esc(test.sourceDigest || '未记录')} · 镜像 ${esc(test.image || '未记录')}</small></li>`).join('');
    function detail(data, task) {
        const waiting = task.status === 'needs_input';
        const live = !api('chat.taskState').isTerminal(task.status);
        const recovery = task.workspaceAction || task.recovery;
        const waitingControl = ['reverify', 'reauthorize'].includes(recovery?.action) && recovery.token ? button('reverify', recovery.action === 'reauthorize' ? '复查授权' : recovery.reason === 'workspace_review_unavailable' ? '重试审查' : '重新核验')
            : !recovery || recovery.action === 'resume' ? button('resume', '核对后继续') : '';
        const controls = live ? (waiting ? waitingControl : !api('chat.taskState').isWaiting(task.status) ? button('pause', '暂停') : '')
            + (task.status === 'awaiting_commit' ? '' : button('cancel', '停止任务')) : recovery?.action === 'continue_tree' ? button('continue-tree', recovery.label) : '';
        const trees = worktrees(data, task).map(tree => `<div class="cw-toolbar" data-tree="${esc(tree.name)}">
            <strong>${esc(tree.name)}</strong><code>${esc(tree.branch)}</code>
            <span>${tree.unavailable ? '工作树不可用' : (tree.dirty ? '有未提交修改' : '工作树干净') + ' · ' + esc(tree.head.slice(0, 10))}</span>
            ${task.mode && !task.readOnly && task.sameActivation ? button('round', '本轮变更与恢复', tree.unavailable) : ''}
            ${button('diff', '差异与交付', tree.unavailable)}${button('vscode', 'VS Code', tree.unavailable)}${button('cursor', 'Cursor', tree.unavailable)}
        </div>`).join('');
        const isActive = !api('chat.taskState').isTerminal(task.status);
        const remaining = task.tokenBudget ? Math.max(0, task.tokenBudget - task.tokensUsed - task.reserved) : null;
        return `<section class="cw-detail" aria-label="任务详情">
            <div class="cw-detail-head">
                <div class="cw-detail-head-top">
                    <div class="cw-detail-title-group">
                        ${button('list', '返回任务列表')}
                        <h4>${esc(task.title)}</h4>
                        <span class="cw-status-badge${isActive ? ' is-active' : ''}">${esc(task.recovery?.label || labels()[task.status] || '状态待确认')}</span>
                    </div>
                    <div class="cw-detail-actions">
                        ${task.sessionId ? button('chat', '继续原对话') : ''}${button('run', '运行与审批详情')}${controls}${button('reload', '刷新')}
                    </div>
                </div>
                <div class="cw-detail-metrics">
                    <div><span>时间范围</span><strong>${time(task.createdAt)} → ${time(task.completedAt || task.updatedAt)}</strong></div>
                    <div><span>执行步数</span><strong>${task.lastStep} / ${task.maxSteps || '按策略'} 步</strong></div>
                    <div><span>已用 Token</span><strong>${Number(task.tokensUsed || 0).toLocaleString('zh-CN')}</strong></div>
                    ${remaining !== null ? `<div><span>剩余 / 预留</span><strong>${remaining.toLocaleString('zh-CN')} / ${Number(task.reserved || 0).toLocaleString('zh-CN')}</strong></div>` : ''}
                </div>
            </div>
            ${task.error ? `<p role="status" class="cw-notice">${esc(task.error)}</p>` : ''}
            ${live && !/approval|commit/.test(task.status) ? `<div class="cw-detail-steer"><label>补充执行要求<textarea class="form-input" data-instruction maxlength="1200" rows="2"></textarea></label>${button('steer', waiting ? '补充并继续' : '发送要求')}</div>` : ''}
            <section class="cw-detail-section">
                <h5>任务工作树</h5>
                ${trees || '<p class="cw-detail-empty">此任务暂无可用的本机工作树。请核对任务进度、设备和项目登记。</p>'}
            </section>
            ${task.progress?.length ? `<details class="cw-detail-card" open><summary>本机操作回执</summary><div class="cw-detail-card-body"><ul class="cw-detail-list">${task.progress.map(line => '<li>' + esc(line) + '</li>').join('')}</ul></div></details>` : ''}
            <div data-review-panel></div>
            <details class="cw-detail-card" open><summary>执行时间线</summary><div class="cw-detail-card-body cw-events-scroll" data-events role="status">正在读取执行记录…</div></details>
            <details class="cw-detail-card" open><summary>测试回执 · ${task.tests.length}</summary><div class="cw-detail-card-body"><ul class="cw-detail-list">${checks(task) || '<li class="cw-detail-empty">暂无已核验回执</li>'}</ul></div></details>
            <details class="cw-detail-card" open><summary>独立审查 · ${task.reviews.length}</summary><div class="cw-detail-card-body">
            ${task.reviews.map(r => `<p class="cw-detail-review-head"><strong>${esc(r.worktreeName)}</strong> · <span class="cw-status-badge${r.passed ? ' is-active' : ''}">${r.passed ? '通过' : '未通过'}</span> · ${esc(r.summary)}</p>
                <ul class="cw-detail-list">${r.gaps.map(g => `<li>${esc(g)}</li>`).join('')}</ul>`).join('') || '<p class="cw-detail-empty">暂无审查回执</p>'}
            ${task.worktrees.filter(w => w.gaps?.length).map(w => `<p class="cw-detail-empty">${esc(w.gaps.join(' · '))}</p>`).join('')}</div></details></section>`;
    }
    function table(data, offline) {
        const pageSize = Number(data.pageSize) || 15;
        const start = (Math.max(1, Number(data.page) || 1) - 1) * pageSize;
        const title = (task, num) => `<tr>
            <td>${start + num + 1}</td>
            <td><strong>${esc(task.title)}</strong></td>
            <td>${esc(task.recovery?.label || labels()[task.status] || '状态待确认')}</td>
            <td>${esc(worktrees(data, task).map(tree => tree.name).join('、') || task.worktrees.map(tree => tree.name).join('、') || '—')}</td>
            <td>${esc(task.tests.map(check => check.exitCode ?? '未知').join('、') || '—')}</td>
            <td>${task.reviews.length ? task.reviews.every(r => r.passed) ? '通过' : '待处理' : '未审查'}</td>
            <td>${esc(outcome[task.verificationStatus] || '未验收')}</td>
            <td>${time(task.updatedAt)}</td>
            <td><button type="button" class="btn-secondary btn-sm" data-cw="detail" data-task="${num}">详情</button></td></tr>`;
        const total = Number.isFinite(Number(data.total)) ? Number(data.total) : data.tasks.length;
        const totalPages = Math.max(1, Number.isFinite(Number(data.totalPages)) ? Number(data.totalPages) : Math.ceil(total / pageSize));
        const atFirst = data.page <= 1;
        const atLast = !data.hasMore && data.page >= totalPages;
        return `<h3>编程任务</h3><div class="table-container"><table class="data-table compact-table">
            <thead><tr><th class="cw-col-idx">序号</th><th>任务</th><th class="cw-col-sm">状态</th><th class="cw-col-tree">工作树</th><th class="cw-col-sm">测试退出码</th><th class="cw-col-sm">独立审查</th><th class="cw-col-sm">任务验收</th><th class="cw-col-time">更新时间</th><th class="cw-col-detail">详情</th></tr></thead>
            <tbody>${data.tasks.map(title).join('') || `<tr><td colspan="9">${offline ? '任务记录暂不可用，请重试同步。' : '本页暂无可查看的项目任务。'}</td></tr>`}</tbody></table></div>
            <div class="workspace-pagination">${button('first', '首页', atFirst)}${button('prev', '上一页', atFirst)}<span class="workspace-pagination-info">第 ${data.page} / ${totalPages} 页（共 ${total} 条，每页 ${pageSize} 条）</span>${button('next', '下一页', atLast)}${button('last', '末页', atLast)}</div>`;
    }
    function projectsTable(registry, state) {
        const list = registry.projects || [];
        const pageSize = 15;
        const total = list.length;
        const totalPages = Math.max(1, Math.ceil(total / pageSize));
        const page = Math.min(Math.max(1, state.projectPage || 1), totalPages);
        state.projectPage = page;
        const start = (page - 1) * pageSize;
        const rows = list.slice(start, start + pageSize);
        const providerLabel = p => p === 'github_cli' ? 'GitHub CLI' : p === 'gitlab_cli' ? 'GitLab CLI' : '未授权';
        const body = rows.map((item, idx) => `<tr>
            <td>${start + idx + 1}</td>
            <td class="cw-nowrap"><strong>${esc(item.label)}</strong></td>
            <td class="cw-nowrap"><span class="cw-cell-sub">${esc(item.id.slice(0, 8))}</span></td>
            <td>${item.active ? '<span class="cw-status-badge is-active">当前启用</span>' : '<span class="cw-status-badge">已登记</span>'}</td>
            <td>${item.treeCount || 0} 棵</td>
            <td>${esc(item.requiredTest || '按任务选择')}</td>
            <td>${esc(providerLabel(item.gitProvider))}</td>
            <td class="cw-row-actions">
                <button type="button" class="btn-secondary btn-sm" data-cw="enter-project" data-project-id="${esc(item.id)}">编程任务</button>
                ${item.active ? `<button type="button" class="btn-secondary btn-sm" data-cw="open-sessions" data-project-id="${esc(item.id)}">对话</button><button type="button" class="btn-secondary btn-sm" data-cw="open-settings" data-project-id="${esc(item.id)}">设置</button>` : ''}
                <button type="button" class="btn-secondary btn-sm cw-modal-close" data-cw="forget-project" data-project-id="${esc(item.id)}">删除</button>
            </td>
        </tr>`).join('') || '<tr><td colspan="8">暂未登记任何代码项目，请点击上方「添加仓库」或「新建工程」。</td></tr>';
        const atFirst = page <= 1;
        const atLast = page >= totalPages;
        return `<h3>项目管理</h3><div class="table-container"><table class="data-table compact-table">
            <thead><tr><th class="cw-col-idx">序号</th><th>项目名称</th><th class="cw-col-id">项目标识</th><th class="cw-col-sm">状态</th><th class="cw-col-sm">工作树</th><th>必跑测试</th><th>远程授权</th><th class="cw-col-actions">操作</th></tr></thead>
            <tbody>${body}</tbody></table></div>
            <div class="workspace-pagination">${button('proj-first', '首页', atFirst)}${button('proj-prev', '上一页', atFirst)}<span class="workspace-pagination-info">第 ${page} / ${totalPages} 页（共 ${total} 条，每页 ${pageSize} 条）</span>${button('proj-next', '下一页', atLast)}${button('proj-last', '末页', atLast)}</div>`;
    }
    function renderTasks(state, focus = true) {
        const container = state.view.querySelector('[data-task-view]');
        const { data, task, offline, registry } = state;
        if (state.viewMode !== 'tasks' && !task) {
            PivotSafeHtml.setHtml(container, projectsTable(registry || { projects: [] }, state));
            return;
        }
        PivotSafeHtml.setHtml(container, task ? detail(data, task) : table(data, offline));
        if (task) {
            if (focus) container.querySelector('[data-cw="list"]').focus();
            void history(state, task);
        }
    }
    async function request(route, body, signal) {
        const response = await apiFetch(API_BASE + route, { signal, ...(body ? { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
        const value = await response.json();
        const textError = typeof value?.error === 'string' ? value.error : '';
        if (!response.ok) throw new Error(value?.error?.message || textError || '任务操作失败，请刷新后重试。');
        return value;
    }
    async function history(state, task, before = 0) {
        const container = state.view.querySelector('[data-events]');
        if (!container) return;
        try {
            const feed = await request('/agents/runs/' + encodeURIComponent(task.id) + '/chat-feed?limit=40' +
                (before ? '&before=' + before : ''), null, state.controller.signal);
            if (!valid(state) || !container.isConnected || task !== state.task) return;
            const rows = [...(feed.legacySteps || []), ...(feed.events || [])].map(item =>
                `<li><time>${time(item.at)}</time> ${esc(item.title)} ${esc(item.detail || item.description)} ${item.durationMs ? item.durationMs + ' 毫秒' : ''}</li>`).join('');
            const existingList = before ? container.querySelector('ol') : null;
            if (existingList && rows) {
                const temp = document.createElement('ol');
                PivotSafeHtml.setHtml(temp, rows);
                existingList.append(...temp.children);
                container.querySelector('[data-cw-history-more]')?.remove();
            } else {
                PivotSafeHtml.setHtml(container, `<ol>${rows || '<li>暂无执行记录</li>'}</ol>`);
            }
            if (feed.older?.hasMore && feed.older.before) {
                const more = document.createElement('button');
                more.type = 'button';
                more.className = 'btn-secondary';
                more.dataset.cwHistoryMore = '1';
                more.textContent = '查看更早记录';
                more.onclick = async () => {
                    more.disabled = true;
                    try { await history(state, task, feed.older.before); }
                    finally { if (more.isConnected) more.disabled = false; }
                };
                container.append(more);
            }
        } catch (_) {
            if (valid(state) && container.isConnected && task === state.task) {
                if (before) showToast('更早记录暂不可用，请重试。', 'warning');
                else message(container, '执行记录暂不可用，请刷新重试。');
            }
        }
    }
    const scope = (state, tree) => ({ projectId: state.project.id, activationId: state.activationId, runId: state.task.id, worktreeName: tree });
    async function review(state, name, round = false, file) {
        const task = state.task;
        const root = state.view.querySelector('[data-review-panel]');
        const target = scope(state, name);
        await api('apps.workspaceReview').show(root, {
            task, name, round, file, provider: state.project.gitProvider,
            active: () => valid(state) && task === state.task && root.isConnected,
            invoke: fields => bridge().workspaceProjectAction({ ...fields, ...target }),
            feedback: async (instruction, action) => {
                if (state.busy) throw new Error('正在处理其他操作，请稍候。');
                state.busy = true;
                try {
                    if (task.mode) {
                        const message = action === 'retest' ? '只复测当前工作树，原样重跑相关命令和必测项，查看完整差异。' : instruction;
                        const modelId = document.getElementById('model-selector')?.value || '';
                        const requestId = globalThis.crypto?.randomUUID?.() || Date.now() + '-' + Math.random().toString(36).slice(2);
                        if (!await window.Pivot.legacy.showConfirm('在原项目对话中继续？', '将向所选模型提供原会话、相关源码、差异与测试诊断。本机修改和检查仍需逐项确认。')) return;
                        if (!valid(state) || task !== state.task) return;
                        const result = await request('/apps/code-workspace/turns', { message, modelId, requestId,
                            sessionId: task.sessionId, mode: 'code', worktreeName: name, activationId: state.activationId }, state.controller.signal);
                        if (valid(state) && result.data?.runId) await api('chat.sessions').selectSession(task.sessionId, task.sessionTitle, { refreshSidebar: true });
                        return;
                    }
                    return await control(state, 'repair', instruction);
                }
                finally { state.busy = false; }
            },
            refresh: () => refresh(state, { runId: task.id })
        });
    }
    async function control(state, action, text) {
        const task = state.task;
        const base = '/agents/runs/' + encodeURIComponent(task.id);
        const instruction = text || state.view.querySelector('[data-instruction]')?.value.trim();
        if (action === 'steer' && !instruction) throw new Error('请先填写补充要求。');
        if (['resume', 'reverify', 'repair', 'steer'].includes(action)) {
            const snapshot = await bridge().workspaceProjectAction({ action: 'overview', projectId: state.project.id,
                activationId: state.activationId, runId: task.id });
            if (!valid(state) || state.task !== task || snapshot.tasks[0]?.status !== task.status || snapshot.tasks[0]?.owner !== task.owner) {
                throw new Error('任务状态已变化，请刷新后核对。');
            }
        }
        if (action === 'cancel' && !(state.confirmStop > Date.now())) {
            state.confirmStop = Date.now() + 10000;
            showToast('停止后保留已完成的操作。请再次点击停止任务确认。', 'warning');
            return;
        }
        state.confirmStop = false;
        const steer = ['repair', 'steer'].includes(action);
        const resume = steer && ['completed', 'partial', 'needs_input'].includes(task.status);
        const result = await request(base + '/' + (resume ? 'resume' : steer ? 'control-messages' : action),
            action === 'reverify' ? { token: task.recovery?.token } : resume ? { workspaceInstruction: instruction } : steer ? { type: 'steer', payload: { instruction } } : {}, state.controller.signal);
        if (!valid(state)) return;
        showToast('操作已提交，请核对最新执行记录。', 'success');
        await refresh(state, { runId: result.run?.id || task.id });
    }
    async function click(state, node) {
        if (!valid(state) || state.busy) return;
        state.busy = true;
        const key = node.dataset.cw, name = node.closest('[data-tree]')?.dataset.tree;
        // 模态框打开前禁用触发按钮会使浏览器丢失关闭后应恢复的焦点。
        if (key !== 'authorizations') node.disabled = true;
        try {
            if (key === 'detail' && state.data.tasks[Number(node.dataset.task)]?.mode) {
                return await refresh(state, { runId: state.data.tasks[Number(node.dataset.task)].id });
            }
            if (key === 'detail' || key === 'list') {
                state.confirmStop = false;
                state.task = key === 'detail' ? state.data.tasks[Number(node.dataset.task)] : null;
                if (!state.task && state.single) return await refresh(state);
                return renderTasks(state);
            }
            if (key === 'continue-tree') {
                const task = state.task;
                const view = task.workspaceAction;
                if (view?.action !== 'continue_tree' || !await window.Pivot.legacy.showConfirm('在原工作树继续？',
                    '将使用同一目标与约束核对 ' + view.worktreeName + '，创建关联轮次并按现有授权继续。')) return;
                if (!valid(state) || task !== state.task) return;
                await request('/apps/code-workspace/turns', { sessionId: task.sessionId, message: '继续', mode: 'code',
                    activationId: state.activationId, worktreeName: view.worktreeName, requestId: globalThis.crypto.randomUUID(),
                    modelId: document.getElementById('model-selector')?.value || '', sourceRunId: task.id, actionRef: view.actionRef }, state.controller.signal);
                if (!valid(state)) return;
                return api('chat.sessions').selectSession(task.sessionId, task.sessionTitle, { refreshSidebar: true });
            }
            if (key === 'chat') return await api('chat.sessions').selectSession(state.task.sessionId, state.task.sessionTitle, { refreshSidebar: true });
            if (key === 'run') return await window.Pivot.legacy.openChatAgentRunDetail(state.task.id);
            if (key === 'diff' || key === 'round') return await review(state, name, key === 'round');
            if (key === 'vscode' || key === 'cursor') return await bridge().workspaceProjectAction({ ...scope(state, name), action: 'editor', mode: 'tree', editor: key });
            if (['pause', 'resume', 'reverify', 'cancel', 'steer'].includes(key)) return await control(state, key);
            if (key === 'authorizations') return await api('chat.workspaceGrants').open();
            if (key === 'sync') {
                await bridge().syncLocalMcpConnector();
                document.dispatchEvent(new globalThis.Event('pivot:local-connector-changed'));
            }
            if (key === 'back-projects') {
                state.viewMode = 'projects';
                state.task = null;
                state.single = false;
                return await refresh(state);
            }
            if (key === 'proj-first') { state.projectPage = 1; return renderTasks(state, false); }
            if (key === 'proj-prev') { state.projectPage = Math.max(1, (state.projectPage || 1) - 1); return renderTasks(state, false); }
            if (key === 'proj-next') { state.projectPage = (state.projectPage || 1) + 1; return renderTasks(state, false); }
            if (key === 'proj-last') {
                const total = state.registry?.projects?.length || 0;
                state.projectPage = Math.max(1, Math.ceil(total / 15));
                return renderTasks(state, false);
            }
            if (key === 'enter-project') {
                const targetId = node.dataset.projectId;
                if (state.project?.id !== targetId) {
                    const result = await bridge().requestLocalAuthorization('local_workspace', { action: 'switch', projectId: targetId });
                    if (!valid(state) || result?.canceled) return;
                    let syncFailed = false;
                    try { await bridge().syncLocalMcpConnector(); } catch (_) { syncFailed = true; }
                    document.dispatchEvent(new globalThis.Event('pivot:local-connector-changed'));
                    if (syncFailed) showToast('项目已切换，设备同步失败，请点击同步设备。', 'warning');
                }
                state.viewMode = 'tasks';
                state.page = 1;
                return await refresh(state);
            }
            if (key === 'open-settings') {
                const dialog = state.view.querySelector('[data-project-manage-dialog]');
                if (dialog && state.project) {
                    const imageInput = dialog.querySelector('[data-code-image]');
                    const testSelect = dialog.querySelector('[data-code-test]');
                    const providerSelect = dialog.querySelector('[data-mcp-local-workspace-provider]');
                    if (imageInput) imageInput.value = state.project.image || '';
                    if (testSelect) testSelect.value = state.project.requiredTest || '';
                    if (providerSelect) providerSelect.value = state.project.gitProvider || 'none';
                    dialog._cwOpener = node;
                    dialog.classList.remove('hidden');
                    (imageInput || dialog.querySelector('[data-project-manage-close]'))?.focus();
                }
                return;
            }
            if (key === 'open-sessions') {
                const dialog = state.view.querySelector('[data-project-sessions-dialog]');
                if (dialog && state.project) {
                    dialog._cwOpener = node;
                    dialog.classList.remove('hidden');
                    dialog.querySelector('[data-project-sessions-close]')?.focus();
                    const manager = state.view.querySelector('.code-workspace-manager');
                    try { await api('mcp.projects').projectSessions(manager, state.project, false); }
                    catch (error) { showToast(error.message || '无法读取项目对话，请检查设备同步状态。', 'error'); }
                }
                return;
            }
            if (key === 'forget-project') {
                const targetId = node.dataset.projectId;
                const result = await bridge().requestLocalAuthorization('local_workspace', { action: 'forget', projectId: targetId });
                if (!valid(state) || result?.canceled) return;
                let syncFailed = false;
                try { await bridge().syncLocalMcpConnector(); } catch (_) { syncFailed = true; }
                document.dispatchEvent(new globalThis.Event('pivot:local-connector-changed'));
                if (syncFailed) showToast('项目已移除，设备同步失败，请点击同步设备。', 'warning');
                return await refresh(state);
            }
            if (key === 'first') state.page = 1;
            if (key === 'last') {
                const pageSize = Number(state.data?.pageSize) || 15;
                const total = Number.isFinite(Number(state.data?.total)) ? Number(state.data.total) : state.data?.tasks?.length || 0;
                state.page = Math.max(1, Number.isFinite(Number(state.data?.totalPages)) ? Number(state.data.totalPages) : Math.ceil(total / pageSize));
            }
            if (key === 'next' || key === 'prev') state.page = Math.max(1, state.page + (key === 'next' ? 1 : -1));
            await refresh(state, { runId: state.task?.id });
        } catch (error) { if (valid(state)) showToast(error.message || '操作失败，请重试。', 'error'); }
        finally { node.disabled = false; state.busy = false; }
    }
    async function refresh(state, options = {}) {
        if (!valid(state)) return;
        const epoch = ++sequence;
        const ok = () => epoch === sequence && valid(state);
        const { view } = state;
        const fail = reason => {
            if (ok()) PivotSafeHtml.setHtml(view, `<div class="code-workspace-page" role="status">${esc(reason)} ${button('reload', '重新加载')}</div>`);
        };
        if (!bridge()?.workspaceProjectAction) return fail('请使用已更新的完整桌面客户端管理本机代码项目。网页端可以继续查看原对话。');
        try {
            const status = await bridge().getLocalAuthorizationStatus({ includeProjects: true });
            const registry = status.workspaceRegistry;
            const project = registry.projects.find(item => item.active);
            const activationId = status.grants.local_workspace?.activationId;
            let data = { tasks: [], worktrees: [], page: state.page }, offline = false;
            const runId = options.review?.runId || options.runId;
            if (options.review && (options.review.projectId !== project?.id || options.review.activationId !== activationId)) {
                return fail('项目已切换，请回原项目重新打开差异。');
            }
            if (project) {
                try {
                    data = await bridge().workspaceProjectAction({ action: 'overview', projectId: project.id, activationId, page: state.page, runId });
                    if (data.projectId !== project.id || data.activationId !== activationId) throw new Error();
                } catch (_) { offline = true; }
            }
            if (!ok()) return;
            const latest = await bridge().getLocalAuthorizationStatus({ includeProjects: false });
            if (!ok()) return;
            if (latest.grants.local_workspace?.activationId !== activationId) return fail('项目已切换，请刷新。');
            if (options.review || options.runId) state.viewMode = 'tasks';
            else if (!project && !runId) state.viewMode = 'projects';
            else if (!state.viewMode) state.viewMode = 'projects';
            if (Number.isFinite(Number(data.page)) && Number(data.page) >= 1) state.page = Number(data.page);
            Object.assign(state, { data, offline, project, registry, activationId, task: runId && data.tasks.find(t => t.id === runId), single: !!runId });
            const inTasks = state.viewMode === 'tasks' || !!state.task;
            const sectionLabel = inTasks ? '项目任务' : '项目管理';
            PivotSafeHtml.setHtml(view, `<div class="code-workspace-page">
                <div class="cw-top-bar">
                    <div class="cw-toolbar">
                        ${inTasks ? `${button('back-projects', '返回项目列表')}<strong class="cw-toolbar-title">${esc(project?.label || '未选择项目')}</strong>${project ? `<span>${project.treeCount} 棵工作树</span>` : ''}` : ''}
                        ${button('sync', '同步设备')}${button('reload', '刷新状态')}${button('authorizations', '管理限时授权')}
                    </div>
                    <section class="code-workspace-manager" aria-label="项目管理"${inTasks ? ' hidden' : ''}>${api('mcp.projects').render(registry, esc)}</section>
                </div>
                ${offline && inTasks ? '<p role="status" class="cw-notice">设备未同步、任务无权访问或服务不可用。请先同步设备再刷新。</p>' : ''}
                <section data-task-view aria-label="${sectionLabel}"></section></div>`);
            const manager = view.querySelector('.code-workspace-manager');
            api('mcp.projects').bind(manager, registry, async (type, input) => {
                if (!ok() || state.busy) return;
                state.busy = true;
                try {
                    const result = await bridge().requestLocalAuthorization(type, input);
                    if (!ok() || result.canceled) return;
                    state.page = 1;
                    let failed = false;
                    try { await bridge().syncLocalMcpConnector(); } catch (_) { failed = true; }
                    if (!ok()) return;
                    document.dispatchEvent(new globalThis.Event('pivot:local-connector-changed'));
                    if (failed) showToast('登记已保存，设备同步失败，请点击同步设备。', 'warning');
                    await refresh(state);
                } finally { state.busy = false; }
            });
            renderTasks(state);
            if (options.sessions && project) {
                const sessionsDialog = manager.querySelector('[data-project-sessions-dialog]');
                if (sessionsDialog) {
                    sessionsDialog.classList.remove('hidden');
                    sessionsDialog.querySelector('[data-project-sessions-close]')?.focus();
                    api('mcp.projects').projectSessions(manager, project, false).catch(err => {
                        if (valid(state)) showToast(err.message || '无法读取项目对话，请重试。', 'error');
                    });
                }
            }
            if (options.review && state.task) await review(state, options.review.worktreeName, options.review.round, options.review.file);
        } catch (error) { fail(error.message || '项目加载失败，请重试。'); }
    }
    async function show(options = {}) {
        suspend();
        const view = document.getElementById('code-workspace-view');
        const state = { owner: account(), controller: new AbortController(), page: 1, view };
        current = state;
        for (const other of view.parentElement.children) if (other !== view && other.id.endsWith('-view')) other.classList.add('hidden');
        view.classList.remove('hidden');
        const back = document.getElementById('apps-back-btn');
        back?.classList.remove('hidden');
        back?.focus();
        api('workspaces.apps').setAppsTitle('代码开发', '在本机管理 Git 项目、审查差异和交付代码');
        api('workspaces.apps').setStoredAppsActiveApp('code-workspace');
        view.addEventListener('click', event => {
            const button = event.target.closest('[data-cw]');
            if (button) void click(state, button);
        }, { signal: state.controller.signal });
        state.timer = setInterval(async () => {
            if (!valid(state) || state.busy || document.hidden || state.polling || !state.data || state.offline) return;
            const task = state.task;
            if (view.querySelector('.cw-review, .mcp-code-projects details[open], .cw-modal-backdrop:not(.hidden)') ||
                view.querySelector('input:focus, select:focus, textarea:focus') || view.querySelector('[data-instruction]')?.value) return;
            if (!state.data.tasks.some(item => !api('chat.taskState').isTerminal(item.status))) return;
            state.polling = true;
            const epoch = sequence;
            try {
                const data = await bridge().workspaceProjectAction({ action: 'overview', projectId: state.project.id,
                    activationId: state.activationId, page: state.page, runId: state.single ? task?.id : undefined });
                if (!valid(state) || epoch !== sequence || state.task !== task || state.busy || view.querySelector('.cw-review')
                    || view.querySelector('[data-instruction]')?.value) return;
                const next = task && data.tasks.find(row => row.id === task.id);
                if (task && !next) return;
                if (view.querySelector('[data-task-view] :focus')) return;
                state.task = next;
                state.data = data;
                renderTasks(state, false);
            } catch (_) {
                if (valid(state) && epoch === sequence) {
                    const notice = view.querySelector('.cw-notice');
                    if (notice) message(notice, '实时更新中断，请同步设备并刷新。');
                    else showToast('实时更新中断，请同步设备并刷新。', 'warning');
                }
            } finally { state.polling = false; }
        }, 15000);
        message(view, '正在核对本机授权与项目任务…');
        await refresh(state, options);
    }
    window.Pivot.exposeModule('apps.codeWorkspace', { show, suspend, refresh: () => current && refresh(current) });
}());
