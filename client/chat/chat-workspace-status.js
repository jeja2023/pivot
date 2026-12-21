'use strict';

(function () {
    const api = name => window.Pivot.moduleApi(name);
    const bar = document.getElementById('chat-project-status');
    const sidebar = document.getElementById('chat-project-sidebar');
    if (!bar || !sidebar) return;
    const picker = bar.querySelector('[data-chat-tree]');
    const links = document.getElementById('chat-project-links');
    const account = () => window.Pivot.legacy.currentUser?.id;
    const sessionId = () => String(window.Pivot.legacy.currentSessionId || '');
    let active, sequence = 0, options = [], timer, current;
    const open = params => api('workspaces.navigation').openAppsWorkbench({ app: 'code-workspace', ...params });
    function clear() {
        clearTimeout(timer);
        sequence++;
        options = [];
        picker.replaceChildren();
        bar.hidden = true;
        bar.querySelector('[data-chat-project-name]').textContent = '';
        bar.querySelector('[data-chat-project-detail]').textContent = '';
    }
    function reset() {
        clear();
        current = null;
        active = null;
        links.replaceChildren();
        sidebar.hidden = true;
        document.getElementById('chat-project-sidebar-name').textContent = '';
    }
    async function catalog() {
        const response = await apiFetch(API_BASE + '/apps/catalog');
        return response.ok && (await response.json()).apps?.some(app => app.id === 'code-workspace' && app.enabled);
    }
    function select() {
        const chosen = options[picker.selectedIndex];
        for (const button of bar.querySelectorAll('[data-chat-project-action]:not([data-chat-project-action="manage"])')) {
            button.disabled = !chosen;
        }
        if (chosen) bar.querySelector('[data-chat-project-detail]').textContent = chosen.tree.branch + ' · ' +
            (api('chat.taskState')?.labels[chosen.task.status] || '查看任务');
    }
    picker.addEventListener('change', select);
    async function update(session = null) {
        const last = options[picker.selectedIndex];
        clear();
        current = session ? { id: String(session.id), binding: session.workspace_project_binding } : null;
        const bridge = window.pivotDesktop;
        const owner = account(), id = sessionId(), epoch = sequence;
        const valid = () => owner && owner === account() && sequence === epoch && id === sessionId();
        if (!owner || !bridge?.workspaceProjectAction) return reset();
        const binding = current?.id === id && current.binding;
        try {
            const status = await bridge.getLocalAuthorizationStatus();
            const projects = status.workspaceRegistry?.projects || [];
            if (!valid()) return;
            if (!projects.length || !await catalog()) { if (valid()) reset(); return; }
            if (!valid()) return;
            const project = projects.find(item => item.active);
            active = status.grants.local_workspace;
            sidebar.hidden = false;
            document.getElementById('chat-project-sidebar-name').textContent = project?.label || '选择已登记项目';
            links.replaceChildren();
            if (project) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'btn-secondary';
                button.textContent = '项目对话';
                button.onclick = () => open({ sessions: true });
                links.append(button);
            }
            if (!binding) return;
            const recorded = projects.find(item => binding.endsWith(':' + item.id));
            bar.hidden = false;
            select();
            bar.querySelector('[data-chat-project-name]').textContent = recorded?.label || '原项目';
            const detail = bar.querySelector('[data-chat-project-detail]');
            if (!recorded?.active || active?.projectId !== recorded.id) {
                detail.textContent = recorded ? '未启用，请先切回原项目' : '本机未登记或已撤权';
                return;
            }
            detail.textContent = '正在核对任务…';
            const data = await bridge.workspaceProjectAction({ action: 'overview', projectId: recorded.id,
                activationId: active.activationId, sessionId: id });
            if (!valid()) return;
            if (binding !== data.deviceId + ':' + data.projectId || data.activationId !== active.activationId) {
                detail.textContent = '请在原设备核对授权';
                return;
            }
            for (const tree of data.worktrees.filter(item => !item.unavailable)) {
                const task = data.tasks.find(item => item.owner === tree.owner && item.sessionId === id);
                if (task) options.push({ tree, task });
            }
            if (options.length !== 1) picker.add(new globalThis.Option('选择任务工作树', ''));
            for (const { task, tree } of options) picker.add(new globalThis.Option(tree.name + ' · ' + task.title, tree.name));
            picker.hidden = options.length < 2;
            if (options.length > 1) {
                options.unshift(null);
                if (last && options.some(o => o?.task.id === last.task.id && o.tree.name === last.tree.name)) picker.value = last.tree.name;
            }
            detail.textContent = options.length ? '请选择本次操作的工作树' : '暂无可用工作树';
            select();
            if (data.tasks.some(task => !api('chat.taskState')?.isTerminal(task.status))) {
                timer = setTimeout(() => { if (valid() && !document.hidden && document.body.dataset.activeWorkspace === 'chat') update(session); }, 12000);
            }
        } catch (_) {
            if (!valid()) return;
            if (!binding) return;
            if (bar.hidden) return reset();
            bar.querySelector('[data-chat-project-detail]').textContent = '设备未同步，请到项目管理刷新';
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
    const refresh = () => update(current && { id: current.id, workspace_project_binding: current.binding });
    // 恢复前台或切回聊天工作区时重新核对开关与项目，避免跨会话保留旧任务按钮或停滞轮询。
    window.addEventListener('focus', () => {
        if (document.body.dataset.activeWorkspace === 'chat' && current?.binding) void refresh();
    });
    document.addEventListener('pivot:chat-session-changing', () => { clear(); current = null; });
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
    window.Pivot.exposeModule('chat.workspaceStatus', { update, reset, refresh, bound });
}());
