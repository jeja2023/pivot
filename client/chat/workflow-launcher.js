/* 对话与应用共用发布版选择器。 */
(function () {
    const picker = document.getElementById('published-workflow-picker');
    if (!picker) return;
    const search = picker.querySelector('[data-published-workflow-search]');
    const input = search.querySelector('input');
    const status = picker.querySelector('[role="status"]');
    const items = picker.querySelector('[data-published-workflow-items]');
    const countLabel = picker.querySelector('[data-published-workflow-count]');
    const navigation = () => window.Pivot.moduleApi('workspaces.navigation');
    const owner = () => window.Pivot.legacy.currentUser?.id;
    let active;
    let searchTimer = null;

    function setStatus(text, stateName = '') {
        status.textContent = text;
        if (stateName) status.dataset.state = stateName;
        else delete status.dataset.state;
    }

    function setCount(text = '') {
        if (countLabel) countLabel.textContent = text;
    }

    function buildWorkflowCard(workflow, state, options, current) {
        const button = document.createElement('button');
        button.className = 'published-workflow-card';
        button.type = 'button';
        button.title = workflow.name;
        button.setAttribute('aria-label', workflow.name);

        const main = document.createElement('span');
        main.className = 'published-workflow-card-main';

        const top = document.createElement('span');
        top.className = 'published-workflow-card-top';

        const nameEl = document.createElement('span');
        nameEl.className = 'published-workflow-card-name';
        nameEl.textContent = workflow.name;
        top.append(nameEl);

        const badges = document.createElement('span');
        badges.className = 'published-workflow-card-badges';

        const versionNo = Number(workflow.published_version || 0);
        if (versionNo > 0) {
            const versionBadge = document.createElement('span');
            versionBadge.className = 'published-workflow-badge is-version';
            versionBadge.textContent = `v${versionNo}`;
            badges.append(versionBadge);
        }

        const ownerBadge = document.createElement('span');
        ownerBadge.className = `published-workflow-badge ${workflow.can_edit ? 'is-mine' : 'is-shared'}`;
        ownerBadge.textContent = workflow.can_edit ? '我的工作流' : (workflow.owner_name || '共享工作流');
        badges.append(ownerBadge);

        top.append(badges);
        main.append(top);

        const descText = String(workflow.description || '').trim();
        if (descText) {
            const descEl = document.createElement('span');
            descEl.className = 'published-workflow-card-desc';
            descEl.textContent = descText;
            main.append(descEl);
        }

        const arrow = document.createElement('span');
        arrow.className = 'published-workflow-card-arrow';
        arrow.setAttribute('aria-hidden', 'true');
        arrow.textContent = '→';

        button.append(main, arrow);
        button.addEventListener('click', async () => {
            if (!current()) return;
            active = null;
            picker.close();
            try {
                const ready = await navigation().openAgentDagWorkbench({ publishedWorkflow: workflow, launch: options });
                if (ready === false) throw new Error('工作流运行表单加载失败，请重新打开。');
            } catch (error) {
                if (owner() === state.ownerId) window.Pivot.legacy.showToast?.(error.message || '工作流运行表单加载失败。', 'error');
            }
        });
        return button;
    }

    async function load(options, page = 1) {
        const state = { options, ownerId: owner() };
        active = state;
        const current = () => active === state && picker.open && state.ownerId === owner();
        items.replaceChildren();
        setCount('');
        setStatus('正在读取已发布工作流…', 'loading');
        try {
            const query = new URLSearchParams({ view: 'published', query: input.value.trim(), page });
            const response = await window.Pivot.legacy.apiFetch(`/api/agents/workflows?${query}`);
            const payload = await response.json();
            if (!current()) return;
            if (!response.ok) throw new Error(payload.error || '工作流列表加载失败，请重试。');
            const list = Array.isArray(payload.data) ? payload.data : [];
            if (list.length) {
                setCount(`共 ${payload.total ?? list.length} 个已发布工作流`);
                if (options.source) setStatus(`待带入的来源：${options.source.name}`, 'source');
                else setStatus('');
            } else {
                setCount('0 个结果');
                setStatus(
                    options.source
                        ? `待带入的来源：${options.source.name}（没有匹配的已发布工作流）`
                        : '没有匹配的已发布工作流。',
                    'empty'
                );
            }
            for (const workflow of list) {
                items.append(buildWorkflowCard(workflow, state, options, current));
            }
            if (payload.total > payload.limit) {
                const pager = document.createElement('div');
                pager.className = 'workspace-pagination';
                items.append(pager);
                window.Pivot.legacy.renderWorkspacePagination?.(pager, {
                    total: payload.total, limit: payload.limit, page, onPageChange: next => load(options, next)
                });
            }
        } catch (error) {
            if (current()) {
                setCount('');
                setStatus(error.message || '工作流列表加载失败，请重试。', 'error');
            }
        }
    }

    search.addEventListener('submit', event => {
        event.preventDefault();
        clearTimeout(searchTimer);
        if (active) void load(active.options);
    });
    input.addEventListener('input', () => {
        clearTimeout(searchTimer);
        if (!active) return;
        const currentOptions = active.options;
        searchTimer = setTimeout(() => {
            if (active && picker.open) void load(currentOptions);
        }, 220);
    });
    picker.addEventListener('click', event => {
        if (event.target === picker) picker.close();
    });
    picker.addEventListener('close', () => {
        if (!picker.open) reset();
    });
    function reset() {
        clearTimeout(searchTimer);
        active = null;
        if (picker.open) picker.close();
        items.replaceChildren();
        setStatus('');
        setCount('');
        input.value = '';
    }
    async function open(options = {}) {
        const sessionId = options.from === 'chat' ? window.Pivot.legacy.currentSessionId || null : null;
        input.value = '';
        if (!picker.open) picker.showModal();
        input.focus();
        await load({ ...options, sessionId });
    }
    window.Pivot.registerModule('agent.workflowLauncher', { open, reset });
})();
