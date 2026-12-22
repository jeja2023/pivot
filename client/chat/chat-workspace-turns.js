'use strict';

(function () {
    const panel = document.getElementById('chat-workspace-composer');
    if (!panel) return;
    const api = name => window.Pivot.moduleApi(name);
    const legacy = window.Pivot.legacy;
    const input = document.getElementById('user-input');
    const mode = panel.querySelector('[data-workspace-mode]');
    const modeSwitcher = panel.querySelector('[data-workspace-mode-switcher]');
    const modeMenu = panel.querySelector('[data-workspace-mode-menu]');
    const modeLabel = panel.querySelector('[data-workspace-mode-label]');
    const modePerm = panel.querySelector('[data-workspace-mode-perm]');
    const modeOptions = [...panel.querySelectorAll('[data-workspace-mode-option]')];
    const implement = panel.querySelector('[data-workspace-implement]');
    const retest = panel.querySelector('[data-workspace-retest]');
    const hint = panel.querySelector('[data-workspace-hint]');
    const grant = panel.querySelector('[data-workspace-grant]');
    const tree = panel.querySelector('[data-chat-tree]');
    const descriptions = { ask: '只读查看和解释', plan: '只读调研，讨论实施计划', code: '隔离工作树内修改和检查，逐次确认' };
    const modeMeta = {
        ask: { label: '问答', perm: '只读' },
        plan: { label: '计划', perm: '只读' },
        code: { label: '编程', perm: '可改写' }
    };
    let currentMode = 'ask';
    function setModeMenuOpen(open) {
        if (!modeMenu) return;
        modeMenu.hidden = !open;
        mode.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    function setModeValue(next) {
        const value = Object.hasOwn(descriptions, next) ? next : 'ask';
        currentMode = value;
        mode.dataset.mode = value;
        mode.value = value;
        const meta = modeMeta[value] || modeMeta.ask;
        if (modeLabel) modeLabel.textContent = meta.label;
        if (modePerm) modePerm.textContent = meta.perm;
        for (const option of modeOptions) {
            const active = option.dataset.workspaceModeOption === value;
            option.setAttribute('aria-checked', active ? 'true' : 'false');
            option.classList.toggle('is-active', active);
        }
    }
    let context, selection, ambiguous, pending, busy, proposal, expiration;
    const memoryConsents = new Set();
    const consentStorageKey = account => `pivot_workspace_read_consent:${account}`;
    const consentIdentity = (data, modelId) => JSON.stringify([data.binding || data.projectId || '', modelId || '']);
    function hasReadConsent(data, modelId) {
        const account = data.account;
        const identity = consentIdentity(data, modelId);
        const memKey = `${account}:${identity}`;
        if (memoryConsents.has(memKey)) return true;
        try {
            const raw = localStorage.getItem(consentStorageKey(account));
            const list = raw ? JSON.parse(raw) : [];
            return Array.isArray(list) && list.includes(identity);
        } catch (_) {
            return false;
        }
    }
    function saveReadConsent(data, modelId) {
        const account = data.account;
        const identity = consentIdentity(data, modelId);
        memoryConsents.add(`${account}:${identity}`);
        try {
            const storageKey = consentStorageKey(account);
            const raw = localStorage.getItem(storageKey);
            const list = raw ? JSON.parse(raw) : [];
            const next = Array.isArray(list) ? list.filter(item => item !== identity) : [];
            next.push(identity);
            localStorage.setItem(storageKey, JSON.stringify(next.slice(-100)));
        } catch (_) { /* 存储不可用时退回当前页面内存记忆。 */ }
    }
    const key = data => JSON.stringify([data.account, data.sessionId, data.binding, data.activationId]);
    const valid = data => context && key(context) === key(data) && legacy.currentUser?.id === data.account
        && String(legacy.currentSessionId) === data.sessionId;
    function clear() {
        clearTimeout(expiration);
        setModeMenuOpen(false);
        panel.hidden = true;
        context = selection = proposal = busy = pending = null;
        ambiguous = false;
        setModeValue('ask');
    }
    function render() {
        if (!context) return;
        panel.hidden = false;
        mode.disabled = tree.disabled = Boolean(busy);
        if (busy) setModeMenuOpen(false);
        const active = context.tasks.find(task => task.mode && !api('chat.taskState')?.isTerminal(task.status) && task.status !== 'needs_input');
        const disabled = Boolean(busy || active);
        implement.hidden = !proposal || currentMode === 'code';
        implement.disabled = disabled || Boolean(input.value.trim()) ||
            !context.tasks.some(task => task.id === proposal?.runId && task.status === 'completed');
        implement.textContent = proposal?.mode === 'plan' ? '开始实施' : '切换到编程并实施';
        const historical = selection && !selection.task.sameActivation;
        retest.hidden = !selection || historical || currentMode !== 'code';
        retest.disabled = disabled || Boolean(input.value.trim());
        const auth = context.authorization;
        if (grant) {
            grant.hidden = !auth && !(context.trial && selection && !historical && currentMode === 'code');
            grant.textContent = auth ? '撤销 ' + auth.worktreeName + ' 授权' : '限时授权';
            grant.disabled = !auth && disabled;
            grant.title = auth ? auth.paths.concat(auth.commands.map(c => JSON.stringify(c))).join('、') : '仅当前会话和指定工作树';
        }
        const permission = auth && auth.worktreeName === selection?.tree.name && currentMode === 'code'
            ? '已授权至 ' + new Date(auth.expires).toLocaleTimeString() + '，范围外逐次确认' : descriptions[currentMode];
        hint.textContent = busy ? '正在发送…' : ambiguous ? '请选择工作树或新建隔离工作树'
            : historical ? '原工作树仅供查看，请返回原任务或新建工作树'
            : active ? '正在处理，可直接补充要求或询问进度'
                : [selection?.tree.branch || (tree.value === '@new' ? '新工作树' : context.label), permission].filter(Boolean).join(' · ');
        mode.title = (modeMeta[currentMode]?.label || '问答') + '（' + (modeMeta[currentMode]?.perm || '只读') + '）：' + (descriptions[currentMode] || '');
    }
    function bind(data) {
        if (!context || key(context) !== key(data)) {
            clear();
            const last = data.tasks.find(task => task.mode && task.sameActivation);
            setModeValue(last?.mode || 'ask');
            if (last?.canImplement && last.status === 'completed') proposal = { mode: last.mode, runId: last.id };
            try {
                const stored = sessionStorage.getItem('pivot:workspace:mode:' + key(data));
                if (Object.hasOwn(descriptions, stored)) setModeValue(stored);
            } catch (_) {}
        }
        context = data;
        clearTimeout(expiration);
        if (data.authorization) expiration = setTimeout(() => {
            if (!valid(data)) return;
            context.authorization = null;
            render();
            void api('chat.workspaceStatus').refresh();
        }, Math.max(0, data.authorization.expires - Date.now()));
        render();
    }
    function select(item, multiple) {
        selection = item;
        ambiguous = multiple;
        render();
    }
    function changeMode(next = currentMode) {
        if (!context) return;
        setModeValue(next);
        try { sessionStorage.setItem('pivot:workspace:mode:' + key(context), currentMode); } catch (_) {}
        setModeMenuOpen(false);
        render();
    }
    async function requestId(data, details) {
        const fingerprint = JSON.stringify(details);
        if (pending?.fingerprint === fingerprint) return pending.id;
        let id = globalThis.crypto?.randomUUID?.() || Date.now() + '-' + Math.random().toString(36).slice(2);
        const storage = 'pivot:workspace:retry:' + key(data);
        try {
            // 刷新后可按同一请求重试，不在浏览器存储项目消息正文。
            const bytes = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(fingerprint));
            const digest = Array.from(new Uint8Array(bytes)).join('-');
            const previous = JSON.parse(sessionStorage.getItem(storage) || 'null');
            if (previous?.digest === digest) id = previous.id;
            else sessionStorage.setItem(storage, JSON.stringify({ digest, id }));
        } catch (_) {}
        if (valid(data)) pending = { id, fingerprint, storage };
        return id;
    }
    async function send(action = '', linked = null) {
        const data = context;
        if (busy || !data || !valid(data)) return;
        if (!api('chat.workspaceStatus')?.ready()) return showToast('项目尚未同步，请检查本机连接。', 'warning');
        const original = input.value;
        const revision = api('chat.sendState')?.revision();
        const replacing = action === 'replace';
        if (replacing && !legacy.pendingAttachments?.length) {
            input.focus();
            return showToast('请先在输入框附带本轮全部有效资料，再点击「替换附件并继续」。', 'warning');
        }
        if (action && !replacing && (original.trim() || legacy.pendingAttachments?.length)) return showToast('已保留草稿，请先处理待发送内容。', 'warning');
        const message = replacing ? '替换本轮附件并继续原任务。' : action === 'implement' && proposal ? '请按上一轮讨论的方案开始实施，保留原要求和限制。'
            : action === 'paths' ? linked.message : linked ? '继续' : action === 'retest' ? '只复测当前工作树，原样重跑相关命令和必测项，查看完整差异。' : original.trim() || (legacy.pendingAttachments?.length
                ? data.tasks.some(t => t.mode && !api('chat.taskState')?.isTerminal(t.status) && t.status !== 'needs_input')
                    ? '请同时参考本次附带资料。' : '请分析本轮附件，先解释，不要修改。' : '');
        if (!message) return;
        if (!linked && ambiguous && (currentMode === 'code' || action)) {
            tree.focus();
            return showToast('请先选择工作树或新建隔离工作树。', 'warning');
        }
        if (action === 'implement' && !proposal) return;
        if (selection && !selection.task.sameActivation && (action || currentMode === 'code')) {
            return showToast('请返回原任务或选择新建隔离工作树。', 'warning');
        }
        const model = document.getElementById('model-selector');
        const modelId = model?.value || '';
        const details = { message, sessionId: data.sessionId, activationId: data.activationId, mode: action === 'implement' || linked ? 'code' : currentMode, modelId,
            ...(selection?.task.sameActivation ? { worktreeName: selection.tree.name } : tree.value === '@new' ? { newTree: true } : {}) };
        if (replacing) {
            delete details.newTree;
            delete details.worktreeName;
            details.mode = linked.workspaceMode;
            details.replaceMaterials = linked.id;
        } else if (linked) {
            details.worktreeName = linked.worktreeName;
            if (action === 'paths' && !linked.worktreeName) {
                delete details.worktreeName;
                details.newTree = true;
            } else delete details.newTree;
            details.sourceRunId = linked.sourceRunId;
            details.actionRef = linked.actionRef;
        }
        const attempt = {};
        busy = attempt;
        render();
        try {
            const attachmentApi = api('chat.attachments');
            const pendingItems = Array.isArray(legacy.pendingAttachments) ? legacy.pendingAttachments.slice() : [];
            if (action === 'implement') {
                const response = await apiFetch(API_BASE + '/agents/runs/' + encodeURIComponent(proposal.runId) + '/chat-feed?limit=1');
                const source = response.ok && (await response.json()).run;
                const view = source?.workspaceAction;
                if (!valid(data) || view?.action !== 'implement' || source.session_id !== data.sessionId ||
                    view.worktreeName && view.worktreeName !== details.worktreeName) throw new Error('计划或目标工作树已变化，请刷新后核对。');
                if (!await legacy.showConfirm('按此计划开始实施？', (details.worktreeName || '创建隔离工作树') + '\n' + source.final_answer)) return;
                Object.assign(details, { actionRef: view.actionRef, sourceRunId: view.sourceRunId });
            }
            if (pendingItems.length) {
                if (pendingItems.length > 5 || pendingItems.some(item => item.sessionId && item.sessionId !== data.sessionId ||
                    !/\.(png|jpe?g|webp|gif|txt|log|md)$/i.test(item.name))) throw new Error('请选择本会话的截图或小型文本日志，最多 5 份。');
                if (!await legacy.showConfirm('发送本轮附件？', '以下资料将上传并发送给所选模型，仅用于本轮。请先移除敏感信息。\n' +
                    pendingItems.map(item => item.name).join('\n'))) return;
                if (!valid(data) || busy !== attempt) return;
                const prepared = await attachmentApi?.preparePendingAttachmentsForSend?.(data.sessionId, { items: pendingItems });
                if (!prepared?.items || prepared.aborted || prepared.skippedCount || !valid(data)) throw new Error('附件尚未上传完成，请重试。');
                const ids = prepared.items.map(item => Number(item?.attachmentId)).filter(Number.isSafeInteger);
                if (ids.length !== prepared.items.length || ids.length > 5) throw new Error('项目对话最多附带 5 个已上传附件。');
                details.attachmentIds = ids;
            }
            if (!hasReadConsent(data, modelId)) {
                const label = model?.selectedOptions?.[0]?.textContent || '所选模型';
                if (!await legacy.showConfirm('确认项目读取范围', '「' + data.label + '」的会话记录、规范、源码片段、差异与测试诊断可能发送给' + label +
                    '。限时授权范围外的本机修改和检查仍需逐次确认，未提交的主目录改动不会带入新工作树。', null,
                { confirmVariant: 'primary', confirmText: '确认并发送' })) return;
                if (busy !== attempt || !valid(data) || !api('chat.workspaceStatus')?.ready() || (model?.value || '') !== modelId) return;
                saveReadConsent(data, modelId);
            }
            if ((model?.value || '') !== modelId || !valid(data) || busy !== attempt ||
                pendingItems.some(item => !legacy.pendingAttachments.some(live => live.id === item.id))) return;
            let readinessProof;
            if (selection && /合并|交付|发布/.test(message) && /能|吗|可|是否|条件|[?？]/.test(message)) {
                try {
                    const snapshot = await window.pivotDesktop.workspaceProjectAction({ action: 'readiness', projectId: data.projectId,
                        activationId: data.activationId, worktreeName: details.worktreeName, runId: selection.task.id });
                    readinessProof = snapshot.proof;
                } catch (_) { /* 本机不可用时仍保存服务端已确认的回执与未知项。 */ }
            }
            const id = await requestId(data, details);
            if (busy !== attempt || !valid(data)) return;
            const response = await apiFetch(API_BASE + '/apps/code-workspace/turns', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...details, readinessProof, requestId: id })
            });
            const result = await response.json();
            if (busy !== attempt || !valid(data)) return;
            if (!response.ok || !result.data?.runId) throw new Error(result.error || '未能确认消息，请重试。');
            const turn = result.data;
            if (action === 'implement') { changeMode('code'); }
            try { sessionStorage.removeItem(pending.storage); } catch (_) {}
            pending = null;
            if (!action && input.value === original && revision === api('chat.sendState')?.revision()) {
                api('chat.sessions')?.clearSessionDraft?.(data.sessionId);
                input.value = '';
                input.dispatchEvent(new Event('input', { bubbles: true }));
            }
            if (turn.kind === 'resume') void api('chat.tasks')?.refreshRun?.(turn.runId);
            if (turn.kind === 'run') {
                proposal = turn.offerImplementation ? { runId: turn.runId, mode: details.mode } : null;
                api('chat.taskDrafts').mountInitialTaskMessage({ ...turn, goal: message, modelId }, { clearInput: false, sessionId: data.sessionId });
            } else if (!turn.replay) {
                api('chat.messageVirtualizer')?.prepareForLiveAppend?.();
                appendMessage('user', message);
                appendMessage('assistant', turn.answer);
            }
            if (details.attachmentIds?.length) attachmentApi?.removeSentAttachments?.(pendingItems);
            if (details.newTree) api('chat.workspaceStatus').resetSelection();
            void api('chat.workspaceStatus').refresh();
            if (turn.kind === 'run') legacy.scrollMessagesToBottom?.();
        } catch (error) {
            if (busy === attempt && valid(data)) showToast(error.message || '未能确认项目消息，请重试。', 'error');
        } finally {
            if (busy === attempt) {
                busy = null;
                render();
                if (valid(data) && document.activeElement === document.body) input.focus();
            }
        }
    }
    async function taskAction(run, action, index) {
        const data = context;
        if (!data || !valid(data) || data.sessionId !== run.session_id) throw new Error('请在原项目对话核对当前工作树。');
        if (action === 'workspace-receipt') {
            await window.pivotDesktop.workspaceProjectAction({ action: 'receipt', projectId: data.projectId, activationId: data.activationId, runId: run.id });
            if (valid(data)) showToast('已找回本机操作回执，请核对后继续。', 'success');
            return;
        }
        if (action === 'workspace-replace' && run.workspaceAction?.action === 'replace_materials') return send('replace', run);
        if (action === 'workspace-paths' && run.workspaceAction?.action === 'confirm_paths') {
            if (busy || input.value.trim() || legacy.pendingAttachments?.length) return showToast('已保留草稿，请先处理待发送内容。', 'warning');
            const view = run.workspaceAction;
            const paths = await legacy.showInputPrompt({ title: '确认修改路径', message: (view.worktreeName || '新建隔离工作树') +
                '。请输入允许修改的确切相对路径，多个文件用顿号分隔。沿用原任务目标和禁止事项。', value: '', maxLength: 1500,
                required: true, requiredMessage: '请填写相对路径。' });
            if (!paths?.trim() || !valid(data) || run.workspaceAction?.actionRef !== view.actionRef) return;
            const message = '只修改 ' + paths.trim().split(/[、，,]/).map(value => value.trim()).join('、');
            return send('paths', { ...view, message });
        }
        if (action === 'workspace-continue') {
            if (run.workspaceAction?.action !== 'continue_tree') return;
            return send('continue', run.workspaceAction);
        }
        if (action === 'workspace-source') return legacy.openChatAgentRunDetail(run.workspaceSource);
        if (action === 'workspace-image') {
            const response = await apiFetch(API_BASE + '/apps/code-workspace/turns/' + encodeURIComponent(run.id) + '/images/' + encodeURIComponent(index));
            if (!response.ok) throw new Error('截图已失效或无权访问，请重新上传。');
            const blob = await response.blob();
            if (!valid(data) || blob.type !== 'image/png') return;
            const preview = document.createElement('dialog');
            preview.className = 'workspace-modal workspace-permissions';
            preview.setAttribute('aria-label', '本轮截图');
            const image = document.createElement('img');
            image.src = URL.createObjectURL(blob);
            image.alt = '本轮用户附带的项目截图';
            const close = document.createElement('button');
            close.className = 'btn-secondary';
            close.textContent = '关闭';
            close.onclick = () => preview.close();
            preview.append(image, close);
            document.body.append(preview);
            const timer = setInterval(() => { if (!valid(data)) preview.close(); }, 500);
            preview.onclose = () => { clearInterval(timer); URL.revokeObjectURL(image.src); preview.remove(); };
            preview.showModal();
            return;
        }
        const changes = run.turnChanges;
        const review = { projectId: data.projectId, activationId: data.activationId, runId: run.id,
            worktreeName: changes.name, round: action !== 'workspace-total', file: changes.files[Number(index)]?.path };
        return api('workspaces.navigation').openAppsWorkbench({ app: 'code-workspace', review });
    }
    grant?.addEventListener('click', async () => {
        const data = context, item = selection;
        if (!data || !valid(data)) return;
        const worktreeName = data.authorization?.worktreeName || item?.tree.name;
        const target = { projectId: data.projectId, activationId: data.activationId, sessionId: data.sessionId, worktreeName,
            runId: item?.task.id || data.tasks[0]?.id };
        try {
            if (data.authorization) await window.pivotDesktop.workspaceProjectAction({ ...target, action: 'revoke' });
            else await api('chat.workspaceTimeline').authorize(target, () => valid(data) && selection?.tree.name === worktreeName);
        } catch (error) { showToast(error.message || '授权未确认，请重新同步设备。', 'error'); }
        finally { if (valid(data)) void api('chat.workspaceStatus').refresh(); }
    });
    mode.addEventListener('click', event => {
        event.stopPropagation();
        if (mode.disabled) return;
        setModeMenuOpen(modeMenu?.hidden !== false);
    });
    modeOptions.forEach(option => {
        option.addEventListener('click', event => {
            event.stopPropagation();
            changeMode(option.dataset.workspaceModeOption);
        });
    });
    document.addEventListener('click', event => {
        if (!modeMenu || modeMenu.hidden) return;
        if (modeSwitcher && !modeSwitcher.contains(event.target)) setModeMenuOpen(false);
    });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && modeMenu && !modeMenu.hidden) {
            setModeMenuOpen(false);
            mode.focus();
        }
    });
    setModeValue('ask');
    input.addEventListener('input', render);
    implement.addEventListener('click', () => void send('implement'));
    retest.addEventListener('click', () => void send('retest'));
    window.Pivot.exposeModule('chat.workspaceTurns', { bind, clear, select, send, taskAction });
}());
