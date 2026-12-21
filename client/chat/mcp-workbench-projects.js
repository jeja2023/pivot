// 项目清单来自本机授权桥。页面只能传递登记标识，不能指定本机路径或命令行。
(function () {
    function render(registry, escape) {
        const { projects, requiredTests } = registry;
        const current = projects.find(item => item.active);
        const option = (value, label, selected, disabled = false) => `<option value="${escape(value)}"${selected ? ' selected' : ''}${disabled ? ' disabled' : ''}>${escape(label)}</option>`;
        const action = (key, text, primary = false) => `<button type="button" class="${primary ? 'btn-primary' : 'btn-secondary'}" data-project-action="${key}">${text}</button>`;
        const templates = [['node', 'Node.js'], ['python', 'Python'], ['go', 'Go'], ['rust', 'Rust'], ['cpp', 'C++ / CMake'],
            ['java', 'Java / Gradle'], ['maven', 'Java / Maven'], ['dotnet', 'C# / .NET 8'], ['empty', '基础 Git 工程']];
        const profile = current?.profile;
        const summary = profile ? [...profile.languages, ...profile.buildTools, ...profile.frameworks].join(' · ') : '';
        const dependencies = profile?.dependencies?.length ? '依赖线索 ' + profile.dependencies.slice(0, 8).join('、') : '';
        const readiness = profile?.readiness || '';
        const testOption = name => {
            const disabled = profile?.supportedTests?.length && !profile.supportedTests.includes(name);
            const suffix = disabled ? '（未识别对应清单）' : profile?.suggestedTests?.includes(name) ? '（建议）' : '';
            return option(name, name + suffix, name === current.requiredTest, disabled);
        };
        return `<div class="mcp-local-browser-grant mcp-code-projects">
            <footer class="cw-project-actions">
                ${action('register', '添加仓库', !projects.length)}
                <button type="button" class="btn-secondary" data-project-dialog-open>新建工程</button>
                <span class="cw-inline-hint">通过「项目对话」输入任务指令和开发要求，审批在原对话处理。</span>
            </footer>
            ${current ? `<div class="cw-modal-backdrop hidden" data-project-sessions-dialog role="dialog" aria-modal="true" aria-label="项目对话">
                <div class="cw-modal-card cw-modal-card-wide">
                    <div class="cw-modal-head">
                        <h4>项目对话 · ${escape(current.label)}</h4>
                        <button type="button" class="btn-secondary cw-modal-close" data-project-sessions-close aria-label="关闭弹窗">关闭</button>
                    </div>
                    <div class="cw-modal-body cw-settings-body">
                        <div class="cw-sessions-list" data-project-history aria-live="polite">暂无项目对话。</div>
                    </div>
                    <footer class="cw-modal-foot">
                        ${action('new', '新建项目对话', true)}
                    </footer>
                </div>
            </div>` : ''}
            ${projects.length ? `<div class="cw-modal-backdrop hidden" data-project-manage-dialog role="dialog" aria-modal="true" aria-label="项目设置">
                <div class="cw-modal-card cw-modal-card-wide">
                    <div class="cw-modal-head">
                        <h4>项目设置${current ? ` · ${escape(current.label)}` : ''}</h4>
                    </div>
                    <div class="cw-modal-body cw-settings-body">
                        ${current ? `<div class="cw-env-summary">
                            <strong>${escape(summary || '未识别根目录清单，可通过工作区检查查看详情。')}</strong>
                            <small>${escape([dependencies, readiness].filter(Boolean).join(' · ') || '项目清单尚未提供测试建议。')}</small>
                            ${profile?.checks ? `<small role="status">${escape(profile.environment + ' · ' + profile.checks.message)}</small>` : ''}
                        </div>
                        <label><span>断网开发镜像</span><input class="form-input" data-code-image maxlength="71" placeholder="留空使用设备默认镜像" value="${escape(current.image)}"></label>
                        <small class="cw-field-help">专用镜像需填写完整 sha256 ID，并列入本机已签名清单。</small>
                        <div class="cw-field-grid">
                            <label><span>交付前必须通过的测试</span><select class="form-input" data-code-test>
                                ${option('', '按任务选择相关测试', !current.requiredTest)}${requiredTests.map(testOption).join('')}
                            </select></label>
                            <label><span>远程交付授权</span><select class="form-input" data-mcp-local-workspace-provider>
                                ${option('none', '不授权', !current.gitProvider || current.gitProvider === 'none')}
                                ${option('github_cli', 'GitHub CLI', current.gitProvider === 'github_cli')}
                                ${option('gitlab_cli', 'GitLab CLI', current.gitProvider === 'gitlab_cli')}
                            </select></label>
                        </div>
                        <small class="cw-field-help">远程查询、推送和合并请求需另行确认。切换项目后重新核对授权。</small>` : ''}
                        ${projects.length > 1 ? `<details class="cw-advanced-switch"><summary>快速切换项目</summary>
                            <label><span>已登记项目（${projects.length}）</span>
                                <select class="form-input" data-code-project>${projects.map(item => option(item.id,
                                    (item.active ? '当前 · ' : '') + item.label + ' · ' + item.id.slice(0, 8) + ' · ' + item.treeCount + ' 个工作树', item.active)).join('')}</select></label>
                            <footer>${action('switch', '切换到所选项目')}</footer>
                        </details>` : ''}
                    </div>
                    ${current ? `<footer class="cw-modal-foot">
                        <button type="button" class="btn-secondary" data-project-manage-close>取消</button>
                        ${action('configure', '保存设置', true)}
                    </footer>` : ''}
                </div>
            </div>` : ''}
            <div class="cw-modal-backdrop hidden" data-project-dialog role="dialog" aria-modal="true" aria-label="从空目录新建工程">
                <div class="cw-modal-card">
                    <div class="cw-modal-head">
                        <h4>从空目录新建工程</h4>
                    </div>
                    <div class="cw-modal-body">
                        <label><span>工程模板</span><select class="form-input" data-code-template>${templates.map(([id, name]) => option(id, name)).join('')}</select></label>
                        <small>创建基础文件并完成首次本地提交。测试需预装对应工具链和离线依赖。</small>
                    </div>
                    <footer class="cw-modal-foot">
                        <button type="button" class="btn-secondary" data-project-dialog-close>取消</button>
                        ${action('create', '选择空目录并创建', true)}
                    </footer>
                </div>
            </div>
        </div>`;
    }

    let sessionRequestSeq = 0;

    async function projectSessions(body, current, create, cursor = '') {
        const panel = body.querySelector('[data-project-history]');
        const id = current.id;
        const seq = ++sessionRequestSeq;
        const stillCurrent = async () => {
            if (!panel?.isConnected || seq !== sessionRequestSeq) return false;
            const status = await window.pivotDesktop.getLocalAuthorizationStatus();
            return seq === sessionRequestSeq && panel.isConnected && body.contains(panel) && status?.grants?.local_workspace?.projectId === id;
        };
        const open = async session => {
            if (!await stillCurrent()) return;
            window.Pivot.moduleApi('mcp.localAuth')?.closeMcpLocalAuthorizationCenter?.();
            await window.Pivot.moduleApi('chat.sessions').selectSession(session.id, session.title, { refreshSidebar: true });
        };
        if (!create && !cursor && panel) panel.textContent = '正在读取项目对话…';
        if (!await stillCurrent()) return;
        const query = new URLSearchParams({ workspaceProjectId: id, limit: '10', includeTotal: 'false' });
        if (cursor) query.set('cursor', cursor);
        const response = await apiFetch(API_BASE + '/sessions' + (create ? '' : '?' + query), create ? {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: ('编程 · ' + current.label).slice(0, 80), workspaceProjectId: id })
        } : {});
        if (!response.ok) throw new Error('无法读取或创建项目对话，请检查当前项目和设备同步状态。');
        const result = await response.json();
        if (!await stillCurrent()) return;
        if (create) return open(result);
        if (!cursor) panel.replaceChildren();
        panel.hidden = false;
        if (!result.data?.length && !cursor) panel.textContent = '暂无项目对话。';
        const addButton = (label, callback, extraClass = '') => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = extraClass ? `btn-secondary ${extraClass}` : 'btn-secondary';
            button.textContent = label;
            button.onclick = async () => {
                button.disabled = true;
                try { await callback(); } catch (error) { showToast(error.message, 'error'); }
                finally { button.disabled = false; }
            };
            panel.appendChild(button);
            return button;
        };
        for (const session of result.data || []) addButton(session.title || '未命名对话', () => open(session), 'cw-session-item');
        if (result.nextCursor) {
            const more = addButton('加载更多', async () => {
                await projectSessions(body, current, false, result.nextCursor);
                more.remove();
            });
        }
    }

    function bind(body, registry, request) {
        const field = selector => body.querySelector(selector)?.value || '';
        const current = registry.projects.find(item => item.active);
        const selector = body.querySelector('[data-code-project]');
        const toggle = () => {
            const button = body.querySelector('[data-project-action="switch"]');
            if (button) button.disabled = current?.id === selector?.value;
            for (const item of body.querySelectorAll('[data-project-action="new"]')) {
                item.disabled = !current;
            }
        };
        selector?.addEventListener('change', toggle);
        toggle();
        const restoreFocus = dialogEl => {
            const opener = dialogEl?._cwOpener;
            if (opener && opener.isConnected && typeof opener.focus === 'function') opener.focus();
            if (dialogEl) dialogEl._cwOpener = null;
        };
        const dialog = body.querySelector('[data-project-dialog]');
        const closeDialog = () => { dialog?.classList.add('hidden'); restoreFocus(dialog); };
        body.querySelector('[data-project-dialog-open]')?.addEventListener('click', event => {
            if (dialog) dialog._cwOpener = event.currentTarget;
            dialog?.classList.remove('hidden');
            dialog?.querySelector('[data-code-template]')?.focus();
        });
        body.querySelectorAll('[data-project-dialog-close]').forEach(btn => btn.addEventListener('click', closeDialog));
        dialog?.addEventListener('click', event => { if (event.target === dialog) closeDialog(); });
        dialog?.addEventListener('keydown', event => { if (event.key === 'Escape') closeDialog(); });
        const manageDialog = body.querySelector('[data-project-manage-dialog]');
        const closeManage = () => { manageDialog?.classList.add('hidden'); restoreFocus(manageDialog); };
        body.querySelectorAll('[data-project-manage-close]').forEach(btn => btn.addEventListener('click', closeManage));
        manageDialog?.addEventListener('click', event => { if (event.target === manageDialog) closeManage(); });
        manageDialog?.addEventListener('keydown', event => { if (event.key === 'Escape') closeManage(); });
        const sessionsDialog = body.querySelector('[data-project-sessions-dialog]');
        const closeSessions = () => { sessionsDialog?.classList.add('hidden'); restoreFocus(sessionsDialog); };
        body.querySelectorAll('[data-project-sessions-close]').forEach(btn => btn.addEventListener('click', closeSessions));
        sessionsDialog?.addEventListener('click', event => { if (event.target === sessionsDialog) closeSessions(); });
        sessionsDialog?.addEventListener('keydown', event => { if (event.key === 'Escape') closeSessions(); });
        body.querySelectorAll('[data-project-action]').forEach(button => {
            button.addEventListener('click', async () => {
                const action = button.dataset.projectAction;
                button.disabled = true;
                try {
                    if (action === 'new' || action === 'sessions') return await projectSessions(body, current, action === 'new');
                    await request('local_workspace', {
                        action, projectId: action === 'configure' ? current?.id : field('[data-code-project]'),
                        template: field('[data-code-template]'), image: field('[data-code-image]').trim(),
                        requiredTest: field('[data-code-test]'), gitProvider: action === 'configure' ? field('[data-mcp-local-workspace-provider]') : 'none'
                    });
                    if (action === 'create') closeDialog();
                } catch (error) { showToast(error.message || '项目操作失败，请刷新重试。', 'error'); }
                finally { button.disabled = false; toggle(); }
            });
        });
    }
    window.Pivot.exposeModule('mcp.projects', { render, bind, projectSessions });
}());
