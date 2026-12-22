'use strict';

(function () {
    const api = name => window.Pivot.moduleApi(name);
    const bar = document.getElementById('chat-project-status');
    const badge = document.getElementById('chat-project-badge');
    if (!bar) return;
    const nameEl = (badge || bar).querySelector('[data-chat-project-name]');
    const detailEl = (badge || bar).querySelector('[data-chat-project-detail]');
    const picker = document.querySelector('[data-chat-tree]');
    const composer = () => api('chat.workspaceTurns');
    const account = () => window.Pivot.legacy.currentUser?.id;
    const sessionId = () => String(window.Pivot.legacy.currentSessionId || '');
    let active, sequence = 0, options = [], timer, current, loadingId = '', synced = false;
    let selection = '';
    const open = params => api('workspaces.navigation').openAppsWorkbench({ app: 'code-workspace', ...params });
    function clear() {
        clearTimeout(timer);
        sequence++;
        options = [];
        synced = false;
        picker.replaceChildren();
        bar.hidden = true;
        if (badge) badge.hidden = true;
        if (nameEl) nameEl.textContent = '';
        if (detailEl) detailEl.textContent = '';
    }
    function reset(disabled = false) {
        clear();
        if (disabled !== true) current = null;
        active = null;
        loadingId = '';
        selection = '';
        composer()?.clear();
    }
    async function catalog() {
        const response = await apiFetch(API_BASE + '/apps/catalog');
        return response.ok && (await response.json()).apps?.some(app => app.id === 'code-workspace' && app.enabled);
    }
    function select() {
        const chosen = options[picker.selectedIndex];
        composer()?.select(chosen, options.length > 2 && !chosen && picker.value !== '@new');
        for (const button of bar.querySelectorAll('[data-chat-project-action]:not([data-chat-project-action="manage"])')) {
            button.disabled = !chosen;
            button.hidden = !chosen;
        }
        if (chosen && detailEl) detailEl.textContent = chosen.tree.branch + ' · ' +
            (api('chat.taskState')?.labels[chosen.task.status] || '查看任务');
    }
    picker.addEventListener('change', () => { selection = picker.value; select(); });
    async function update(session = null) {
        const prior = current;
        const refreshing = Boolean(synced && prior?.binding && prior.id === String(session?.id) && prior.binding === session?.workspace_project_binding);
        if (refreshing) { clearTimeout(timer); sequence++; }
        else clear();
        loadingId = '';
        if (!session?.workspace_project_binding) composer()?.clear();
        current = session ? { id: String(session.id), binding: session.workspace_project_binding } : null;
        const bridge = window.pivotDesktop;
        const owner = account(), id = sessionId(), epoch = sequence;
        const valid = () => owner && owner === account() && sequence === epoch && id === sessionId();
        const binding = current?.id === id && current.binding;
        if (!binding || !owner || !bridge?.workspaceProjectAction) return;
        if (prior?.id !== id || prior.binding !== binding) selection = '';
        try {
            const status = await bridge.getLocalAuthorizationStatus();
            const projects = status.workspaceRegistry?.projects || [];
            if (!valid()) return;
            if (!projects.length || !await catalog()) { if (valid()) { clear(); composer()?.clear(); } return; }
            if (!valid()) return;
            const grant = status.grants.local_workspace;
            if (active?.activationId !== grant?.activationId) { selection = ''; synced = false; composer()?.clear(); }
            active = grant;
            const recorded = projects.find(item => binding.endsWith(':' + item.id));
            bar.hidden = false;
            if (badge) badge.hidden = false;
            select();
            if (nameEl) nameEl.textContent = recorded?.label || '原项目';
            const detail = detailEl;
            if (!recorded?.active || active?.projectId !== recorded.id) {
                if (detail) detail.textContent = recorded ? '未启用，请先切回原项目' : '本机未登记或已撤权';
                return;
            }
            if (detail && !refreshing) detail.textContent = '正在核对任务…';
            const data = await bridge.workspaceProjectAction({ action: 'overview', projectId: recorded.id,
                activationId: active.activationId, sessionId: id });
            if (!valid()) return;
            if (binding !== data.deviceId + ':' + data.projectId || data.activationId !== active.activationId) {
                synced = false;
                composer()?.clear();
                detail.textContent = '请在原设备核对授权';
                return;
            }
            options = [];
            picker.replaceChildren();
            for (const tree of data.worktrees.filter(item => !item.unavailable)) {
                const matches = data.tasks.filter(item => item.owner === tree.owner && item.sessionId === id);
                const task = matches.find(item => !item.readOnly) || matches[0];
                if (task) options.push({ tree, task });
            }
            if (options.length > 1) picker.add(new globalThis.Option('选择任务工作树', ''));
            for (const { task, tree } of options) picker.add(new globalThis.Option(tree.name + ' · ' + task.title, tree.name));
            picker.hidden = !options.length;
            if (options.length > 1) options.unshift(null);
            if (options.length) {
                picker.add(new globalThis.Option('新建隔离工作树', '@new'));
                options.push(null);
                if (selection && Array.from(picker.options).some(o => o.value === selection)) picker.value = selection;
            }
            synced = true;
            composer()?.bind({ account: owner, sessionId: id, binding, activationId: active.activationId, label: recorded.label, tasks: data.tasks, projectId: recorded.id, trial: data.trial, authorization: data.authorization });
            if (detail) detail.textContent = options.length ? '请选择工作树' : '已连接 · 主目录';
            select();
            if (data.tasks.some(task => !api('chat.taskState')?.isTerminal(task.status) && task.status !== 'needs_input')) {
                timer = setTimeout(() => { if (valid() && !document.hidden && document.body.dataset.activeWorkspace === 'chat') update(session); }, 4000);
            }
        } catch (_) {
            if (!valid()) return;
            if (!binding) return;
            synced = false;
            if (bar.hidden) return composer()?.clear();
            if (detailEl) detailEl.textContent = '设备未同步';
            select();
        }
    }
    for (const button of document.querySelectorAll('[data-chat-project-action]')) {
        button.addEventListener('click', async () => {
            if (button.disabled) return;
            const action = button.dataset.chatProjectAction;
            const chosen = options[picker.selectedIndex];
            button.disabled = true;
            try {
                if (action === 'manage') return await open({});
                if (!chosen || current?.id !== sessionId()) return;
                const scope = { projectId: active.projectId, activationId: active.activationId,
                    runId: chosen.task.id, worktreeName: chosen.tree.name };
                if (action === 'diff') return await open({ review: scope });
                await window.pivotDesktop.workspaceProjectAction({ ...scope, action: 'editor', editor: button.dataset.editor, mode: 'tree' });
            } catch (error) { showToast(error.message, 'error'); }
            finally { button.disabled = false; select(); }
        });
    }
    function bound(id, target) {
        if (target?.deviceId && target.projectId && sessionId() === String(id)) {
            void update({ id, workspace_project_binding: target.deviceId + ':' + target.projectId });
        }
    }
    const refresh = () => loadingId ? null : update(current && { id: current.id, workspace_project_binding: current.binding });
    // 恢复前台或切回聊天工作区时重新核对开关与项目，避免跨会话保留旧任务按钮或停滞轮询。
    window.addEventListener('focus', () => {
        if (document.body.dataset.activeWorkspace === 'chat' && current?.binding) void refresh();
    });
    document.addEventListener('pivot:chat-session-changing', reset);
    document.addEventListener('pivot:app-shown', () => { reset(); void update(); });
    document.addEventListener('pivot:local-connector-changed', refresh);
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && document.body.dataset.activeWorkspace === 'chat') void refresh();
    });
    if (typeof globalThis.MutationObserver === 'function') {
        new globalThis.MutationObserver(() => {
            if (document.body.dataset.activeWorkspace === 'chat' && current?.binding) void refresh();
        }).observe(document.body, { attributes: true, attributeFilter: ['data-active-workspace'] });
    }
    const hasBinding = () => Boolean(current?.binding && current?.id === sessionId());
    const begin = id => { reset(); loadingId = String(id); };
    const loading = () => Boolean(loadingId && loadingId === sessionId());
    const ready = () => Boolean(hasBinding() && synced);
    window.Pivot.exposeModule('chat.workspaceStatus', { update, reset, refresh, bound, hasBinding, begin, loading, ready, resetSelection: () => { selection = ''; } });
}());
