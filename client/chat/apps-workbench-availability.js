(function () {
    let owner = '';
    let catalog = null;
    let pending = null;
    let sequence = 0;
    let checkedAt = 0;
    let visitedApp = '';
    let errorMessage = '';
    let activeCategory = 'all';
    let searchQuery = '';
    let lastRenderedApps = [];
    let publishedWorkflows = null;
    let publishedTotal = 0;
    let workflowsError = '';
    let workflowsLoading = false;
    let workflowSequence = 0;
    let workflowsCheckedAt = 0;
    const saving = new Set();
    const identity = () => String(window.Pivot.legacy.currentUser?.id || '');

    function syncOwner() {
        const current = identity();
        if (owner !== current) {
            owner = current;
            catalog = null;
            pending = null;
            checkedAt = 0;
            visitedApp = '';
            errorMessage = '';
            activeCategory = 'all';
            searchQuery = '';
            publishedWorkflows = null;
            publishedTotal = 0;
            workflowsError = '';
            workflowsLoading = false;
            workflowsCheckedAt = 0;
            workflowSequence += 1;
            saving.clear();
            sequence += 1;
            const searchInput = document.getElementById('apps-search-input');
            if (searchInput) searchInput.value = '';
        }
        return current;
    }

    function isEnabled(id) {
        syncOwner();
        return Boolean(catalog?.apps.some(app => app.id === id && app.enabled));
    }

    async function recordVisit(id) {
        const account = syncOwner();
        if (!id) { visitedApp = ''; return; }
        if (!account || visitedApp === id || document.body.dataset.activeWorkspace !== 'apps' || !isEnabled(id)) return;
        visitedApp = id;
        try {
            const response = await apiFetch(`${API_BASE}/apps/${encodeURIComponent(id)}/visits`, { method: 'POST' });
            if (response.ok) return;
        } catch (_) {
            // 上报失败不阻断应用加载，也不在恢复网络后用新的时间重放访问。
        }
        if (identity() === account && visitedApp === id) {
            visitedApp = '';
            showToast('应用访问记录未能确认，请检查网络或联系管理员。', 'warning');
        }
    }

    function isDesktopRuntime() {
        return Boolean(document.body?.classList?.contains('pivot-desktop-runtime') || window.pivotDesktop || window.electronAPI);
    }

    function visibleApps(apps) {
        syncOwner();
        return apps.filter(app => {
            if (app.id === 'code-workspace' && !isDesktopRuntime()) return false;
            return catalog?.apps.some(item => item.id === app.id);
        });
    }

    function matchesQuery(text, query) {
        if (!query) return true;
        return String(text || '').toLowerCase().includes(query);
    }

    function appMatchesQuery(app, query) {
        if (!query) return true;
        const haystack = [app.name, app.description, app.category, ...(app.tags || []), ...(app.keywords || [])].join(' ').toLowerCase();
        return haystack.includes(query);
    }

    function renderWorkflowsSection() {
        const section = document.getElementById('apps-workflows-section');
        const grid = document.getElementById('apps-workflows-grid');
        const empty = document.getElementById('apps-workflows-empty');
        if (!section || !grid || !empty) return;

        const navCount = document.getElementById('apps-workflows-nav-count');
        const headCount = document.getElementById('apps-workflows-count');
        const navBtn = document.getElementById('apps-nav-workflows');
        if (navBtn) navBtn.setAttribute('aria-pressed', String(activeCategory === '__workflows__'));

        const query = searchQuery.trim().toLowerCase();
        const showSection = activeCategory === 'all' || activeCategory === '__workflows__';
        section.classList.toggle('hidden', !showSection);

        const list = Array.isArray(publishedWorkflows) ? publishedWorkflows : [];
        const total = publishedTotal || list.length;
        if (navCount) navCount.textContent = String(total);
        if (headCount) headCount.textContent = String(total);
        if (!showSection) return;

        const filtered = query
            ? list.filter(wf => matchesQuery([wf.name, wf.description, wf.owner_name].join(' '), query))
            : list;

        if (workflowsLoading && publishedWorkflows === null) {
            PivotSafeHtml.setHtml(grid, '');
            empty.classList.remove('hidden');
            PivotSafeHtml.setHtml(empty, '正在读取已发布工作流…');
            return;
        }
        if (workflowsError) {
            PivotSafeHtml.setHtml(grid, '');
            empty.classList.remove('hidden');
            PivotSafeHtml.setHtml(empty, `${escapeAppsHtml(workflowsError)} <button class="btn-secondary" type="button" data-apps-workflows-retry>重试</button>`);
            return;
        }
        if (!filtered.length) {
            PivotSafeHtml.setHtml(grid, '');
            empty.classList.remove('hidden');
            PivotSafeHtml.setHtml(empty, query
                ? '没有匹配的已发布工作流，可更换关键词或点击「查看全部」检索。'
                : '暂无已发布工作流，在「自动化 → 工作流」发布后即可在此一键使用。');
            return;
        }

        empty.classList.add('hidden');
        PivotSafeHtml.setHtml(grid, filtered.map(wf => {
            const versionNo = Number(wf.published_version || 0);
            const versionBadge = versionNo > 0 ? `<span class="apps-wf-badge is-version">v${versionNo}</span>` : '';
            const ownerLabel = wf.can_edit ? '我的工作流' : (wf.owner_name || '共享工作流');
            const ownerClass = wf.can_edit ? 'is-mine' : 'is-shared';
            const desc = String(wf.description || '').trim() || '点击填写参数并运行该已发布工作流。';
            return `<button class="btn-secondary apps-wf-card" type="button" data-apps-open-workflow="${escapeAppsHtml(wf.id)}" aria-label="运行工作流 ${escapeAppsHtml(wf.name)}">
                <span class="apps-wf-card-head">
                    <strong class="apps-wf-card-title">${escapeAppsHtml(wf.name)}</strong>
                    <span class="apps-wf-badges">${versionBadge}<span class="apps-wf-badge ${ownerClass}">${escapeAppsHtml(ownerLabel)}</span></span>
                </span>
                <span class="apps-wf-card-desc">${escapeAppsHtml(desc)}</span>
            </button>`;
        }).join(''));
    }

    async function refreshPublishedWorkflows({ force = false, backgroundPoll = false } = {}) {
        if (!document.getElementById('apps-workflows-section')) return false;
        const requestOwner = syncOwner();
        if (!requestOwner) return false;
        if (!force && publishedWorkflows !== null && Date.now() - workflowsCheckedAt < 30000) return true;
        const seq = ++workflowSequence;
        workflowsLoading = true;
        workflowsError = '';
        if (publishedWorkflows === null) renderWorkflowsSection();
        try {
            const response = await apiFetch(`${API_BASE}/agents/workflows?view=published&page=1&limit=6`, { backgroundPoll });
            const payload = await response.json().catch(() => ({}));
            if (identity() !== requestOwner || seq !== workflowSequence) return false;
            if (!response.ok) throw new Error(payload.error || '已发布工作流读取失败，请重试。');
            publishedWorkflows = Array.isArray(payload.data) ? payload.data : [];
            publishedTotal = Number(payload.total ?? publishedWorkflows.length) || 0;
            workflowsCheckedAt = Date.now();
            workflowsError = '';
            return true;
        } catch (error) {
            if (identity() === requestOwner && seq === workflowSequence) {
                workflowsError = error?.message || '已发布工作流读取失败，请重试。';
            }
            return false;
        } finally {
            if (identity() === requestOwner && seq === workflowSequence) {
                workflowsLoading = false;
                renderWorkflowsSection();
            }
        }
    }

    function renderCategoryNav(allVisible) {
        const nav = document.getElementById('apps-category-nav');
        if (!nav) return;
        const counts = new Map();
        for (const app of allVisible) {
            const cat = app.category || '其他应用';
            counts.set(cat, (counts.get(cat) || 0) + 1);
        }
        if (activeCategory !== 'all' && activeCategory !== '__workflows__' && !counts.has(activeCategory)) {
            activeCategory = 'all';
        }
        const items = [['all', '全部应用', allVisible.length], ...Array.from(counts, ([cat, count]) => [cat, cat, count])];
        PivotSafeHtml.setHtml(nav, items.map(([key, label, count]) => `
            <button class="btn-secondary apps-nav-item" type="button" data-app-category="${escapeAppsHtml(key)}" aria-pressed="${activeCategory === key}">
                <span class="apps-nav-label">${escapeAppsHtml(label)}</span>
                <span class="apps-nav-count">${count}</span>
            </button>
        `).join(''));
    }

    function updateToolbarMeta(allVisible, shownApps) {
        const summary = document.getElementById('apps-filter-summary');
        const clearBtn = document.getElementById('apps-filter-clear');
        const query = searchQuery.trim();
        const filtering = Boolean(query) || activeCategory !== 'all';
        if (clearBtn) clearBtn.hidden = !filtering;
        if (!summary) return;
        if (activeCategory === '__workflows__') {
            summary.textContent = `已发布工作流 · 共 ${publishedTotal || (publishedWorkflows?.length || 0)} 个`;
            return;
        }
        const enabledCount = allVisible.filter(app => isEnabled(app.id)).length;
        if (filtering) {
            summary.textContent = `匹配 ${shownApps.length} / ${allVisible.length} 个应用`;
        } else {
            summary.textContent = `共 ${allVisible.length} 个专业应用 · 已开启 ${enabledCount} 个`;
        }
    }

    function render(apps) {
        syncOwner();
        lastRenderedApps = Array.isArray(apps) ? apps : [];
        const grid = document.getElementById('apps-grid');
        const empty = document.getElementById('apps-empty');
        const panelWrap = document.getElementById('apps-panel-wrap');
        if (!grid || !empty) return;
        const focused = document.activeElement;
        const focusId = grid.contains(focused) ? focused.dataset.appToggle || focused.dataset.appId : '';
        const focusAttribute = focused?.dataset.appToggle ? 'appToggle' : 'appId';
        const visible = visibleApps(lastRenderedApps);
        renderCategoryNav(visible);

        const query = searchQuery.trim().toLowerCase();
        const onlyWorkflows = activeCategory === '__workflows__';
        if (panelWrap) panelWrap.classList.toggle('hidden', onlyWorkflows);

        const filtered = visible.filter(app => {
            const cat = app.category || '其他应用';
            if (activeCategory !== 'all' && activeCategory !== '__workflows__' && cat !== activeCategory) return false;
            return appMatchesQuery(app, query);
        });

        updateToolbarMeta(visible, filtered);
        renderWorkflowsSection();
        if (onlyWorkflows) return;

        empty.classList.toggle('hidden', filtered.length > 0);
        if (!filtered.length) {
            PivotSafeHtml.setHtml(grid, '');
            PivotSafeHtml.setHtml(empty, errorMessage
                ? `${escapeAppsHtml(errorMessage)} <button class="btn-secondary" type="button" data-app-catalog-retry>重试</button>`
                : visible.length
                    ? '没有匹配的专业应用，请更换关键词或清除筛选。'
                    : catalog ? '暂无已开启的应用，请联系系统 admin。' : '正在加载应用…');
            return;
        }
        const renderCard = app => {
            const enabled = isEnabled(app.id);
            const busy = saving.has(app.id);
            const switchAction = enabled ? '关闭' : '开启';
            const switchAria = `${switchAction}${escapeAppsHtml(app.name)}`;
            const switchTitle = enabled ? '点击关闭应用' : '点击开启应用';
            const switchClass = enabled ? 'is-enabled' : 'is-disabled';
            const switchState = busy ? '保存中…' : switchAction;
            const statusLabel = !enabled ? '已关闭' : (app.status === 'available' ? '' : '规划中');
            const statusBadge = statusLabel
                ? `<span class="app-card-badges"><em class="app-card-status ${enabled ? '' : 'is-disabled'}">${statusLabel}</em></span>`
                : '';
            return `<article class="app-card ${catalog.canManage ? 'has-management' : ''} ${switchClass}">
                ${catalog.canManage ? `<div class="app-card-management">
                    <button class="btn-secondary app-card-switch ${switchClass}" type="button" role="switch" aria-checked="${enabled}" data-app-toggle="${escapeAppsHtml(app.id)}" aria-label="${switchAria}" ${busy ? 'disabled aria-busy="true"' : ''} title="${switchTitle}">
                        <span class="app-card-switch-track" aria-hidden="true"><span class="app-card-switch-thumb"></span></span>
                        <span class="app-card-switch-label sr-only">${switchState}</span>
                    </button>
                </div>` : ''}
                <button class="btn-secondary app-card-open" type="button" data-app-id="${escapeAppsHtml(app.id)}" aria-label="打开${escapeAppsHtml(app.name)}" ${enabled ? '' : 'disabled'}>
                    <span class="app-card-head">
                        <span class="app-card-icon app-card-icon-${escapeAppsHtml(app.id)}">${getAppIconSvg(app.icon)}</span>
                        <span class="app-card-title-group">
                            <strong class="app-card-title">${escapeAppsHtml(app.name)}</strong>
                            ${statusBadge}
                        </span>
                    </span>
                    <span class="app-card-main">
                        <span class="app-card-desc">${escapeAppsHtml(app.description)}</span>
                        <span class="app-card-bottom">
                            <span class="app-card-tags">${(app.tags || []).map(tag => `<span class="app-card-tag">${escapeAppsHtml(tag)}</span>`).join('')}</span>
                        </span>
                    </span>
                </button>
                ${app.id === 'code-workspace' ? '<button type="button" class="btn-secondary" data-workspace-authorizations>管理限时授权</button>' : ''}
            </article>`;
        };
        const groups = new Map();
        for (const app of filtered) {
            const category = app.category || '其他应用';
            if (!groups.has(category)) groups.set(category, []);
            groups.get(category).push(app);
        }
        PivotSafeHtml.setHtml(grid, Array.from(groups, ([category, items]) => `
            <section class="apps-category" data-app-count="${items.length}" aria-label="${escapeAppsHtml(category)}">
                <h3>${escapeAppsHtml(category)}<span class="apps-category-count">${items.length}</span></h3>
                <div class="apps-grid">${items.map(renderCard).join('')}</div>
            </section>
        `).join(''));
        if (focusId) {
            const replacement = Array.from(grid.querySelectorAll('button')).find(button => button.dataset[focusAttribute] === focusId && !button.disabled);
            replacement?.focus();
        }
    }

    function syncRelatedEntrances() {
        document.querySelectorAll('[data-data-analysis-tab]').forEach(button => {
            const id = button.dataset.dataAnalysisTab === 'modeling' ? 'data-modeling' : 'data-analysis';
            button.classList.toggle('hidden', !isEnabled(id));
        });
    }

    async function refresh({ backgroundPoll = false } = {}) {
        if (!identity() && typeof window.Pivot?.api?.waitForInitialAuth === 'function') {
            await window.Pivot.api.waitForInitialAuth();
        }
        const requestOwner = syncOwner();
        if (!requestOwner) return false;
        if (pending) return pending;
        const requestSequence = ++sequence;
        pending = (async () => {
            try {
                const response = await apiFetch(`${API_BASE}/apps/catalog`, { backgroundPoll });
                const data = await response.json();
                if (!response.ok || !Array.isArray(data.apps)) throw new Error('应用列表加载失败，请重试。');
                if (identity() !== requestOwner || sequence !== requestSequence) return false;
                catalog = data;
                if (!isEnabled('code-workspace')) window.Pivot.moduleApi?.('chat.workspaceStatus')?.reset?.(true);
                checkedAt = Date.now();
                errorMessage = '';
                syncRelatedEntrances();
                const modelingVisible = !document.getElementById('data-analysis-view')?.classList.contains('hidden')
                    && document.querySelector('.data-analysis-panel')?.classList.contains('is-modeling-immersive');
                const modelView = document.getElementById('modeling-3d-view');
                const active = modelView && !modelView.classList.contains('hidden') ? 'modeling-3d'
                    : modelingVisible ? 'data-modeling' : getStoredAppsActiveApp();
                if (active && !isEnabled(active)) {
                    showAppsHome({ force: true });
                    showToast('该应用已关闭，已返回应用中心。', 'warning');
                }
                void refreshPublishedWorkflows({ backgroundPoll });
                return true;
            } catch (_error) {
                if (identity() === requestOwner && sequence === requestSequence) {
                    catalog = null;
                    checkedAt = 0;
                    errorMessage = '应用列表加载失败，请重试。';
                }
                return false;
            } finally {
                if (identity() === requestOwner && sequence === requestSequence) {
                    pending = null;
                    renderAppsGrid();
                }
            }
        })();
        return pending;
    }

    async function ensureEnabled(id) {
        syncOwner();
        if (Date.now() - checkedAt > 1000 && !await refresh()) throw new Error('无法确认应用状态，请返回应用中心重试。');
        if (!isEnabled(id)) throw new Error('该应用已关闭，请联系系统 admin 开启。');
    }

    async function toggle(id) {
        const requestOwner = syncOwner();
        if (!catalog?.canManage || saving.has(id)) return;
        const app = catalog.apps.find(item => item.id === id);
        if (!app) return;
        saving.add(id);
        renderAppsGrid();
        try {
            const response = await apiFetch(`${API_BASE}/apps/${encodeURIComponent(id)}/availability`, {
                method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: !app.enabled })
            });
            const data = await response.json();
            const errorMessage = typeof data.error === 'string' ? data.error : data.error?.message || '应用状态保存失败，请重试。';
            if (!response.ok) throw new Error(errorMessage);
            if (identity() !== requestOwner) return;
            // 写入确认后重新读取，避免覆盖其他 admin 会话刚保存的状态。
            if (pending) await pending;
            await refresh();
            if (identity() === requestOwner) showToast(`${app.name}已${data.app.enabled ? '开启' : '关闭'}`);
        } catch (error) {
            if (identity() === requestOwner) showToast(error.message || '应用状态保存失败，请重试。', 'error');
        } finally {
            if (identity() === requestOwner) {
                saving.delete(id);
                renderAppsGrid();
                document.querySelector(`[data-app-toggle="${id}"]`)?.focus();
            }
        }
    }

    async function openPublishedWorkflow(workflowId) {
        const list = Array.isArray(publishedWorkflows) ? publishedWorkflows : [];
        const workflow = list.find(item => String(item.id) === String(workflowId));
        if (!workflow) return;
        const currentOwner = identity();
        try {
            const ready = await window.Pivot.moduleApi('workspaces.navigation')?.openAgentDagWorkbench?.({
                publishedWorkflow: workflow,
                launch: { from: 'apps' }
            });
            if (ready === false) throw new Error('工作流运行表单加载失败，请重新打开。');
        } catch (error) {
            if (identity() === currentOwner) showToast(error.message || '工作流运行表单加载失败。', 'error');
        }
    }

    document.addEventListener('click', event => {
        const toggleButton = event.target.closest('[data-app-toggle]');
        if (toggleButton) { void toggle(toggleButton.dataset.appToggle); return; }
        if (event.target.closest('[data-workspace-authorizations]')) {
            void window.Pivot.moduleApi('chat.workspaceGrants').open();
            return;
        }
        if (event.target.closest('[data-app-catalog-retry]')) { void refresh(); return; }
        const categoryBtn = event.target.closest('[data-app-category]');
        if (categoryBtn) {
            activeCategory = categoryBtn.dataset.appCategory || 'all';
            render(lastRenderedApps);
            return;
        }
        if (event.target.closest('#apps-filter-clear')) {
            activeCategory = 'all';
            searchQuery = '';
            const input = document.getElementById('apps-search-input');
            if (input) input.value = '';
            render(lastRenderedApps);
            return;
        }
        if (event.target.closest('#apps-workflows-more')) {
            window.Pivot.moduleApi('agent.workflowLauncher')?.open?.({ from: 'apps' });
            return;
        }
        if (event.target.closest('[data-apps-workflows-retry]')) {
            void refreshPublishedWorkflows({ force: true });
            return;
        }
        const wfCard = event.target.closest('[data-apps-open-workflow]');
        if (wfCard) {
            void openPublishedWorkflow(wfCard.dataset.appsOpenWorkflow);
        }
    });

    document.addEventListener('input', event => {
        if (event.target?.id === 'apps-search-input') {
            searchQuery = event.target.value || '';
            render(lastRenderedApps);
        }
    });

    setInterval(() => {
        const panel = document.getElementById('apps-workbench-modal');
        if (!document.hidden && panel && !panel.classList.contains('hidden')) void refresh({ backgroundPoll: true });
    }, 15000);
    window.Pivot.exposeModule('apps.availability', {
        render, refresh, refreshPublishedWorkflows, isEnabled, visibleApps, ensureEnabled, syncRelatedEntrances, recordVisit
    });
})();
