/* 仅为三维建模应用内的固定隔离页提供参数、项目与逐次确认的本机操作。 */
(function () {
    'use strict';
    const api = name => window.Pivot.moduleApi(name);
    const root = '/apps/modeling-3d';
    const outputs = ['png', 'blend', 'glb', 'obj', 'stl'];
    const views = ['perspective', 'front', 'top', 'side'];
    const lights = ['studio', 'soft', 'contrast'];

    async function request(path, signal, body) {
        const response = await apiFetch(API_BASE + path, {
            cache: 'no-store', signal,
            ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
        });
        const value = await response.json().catch(() => null);
        if (!response.ok || !value) throw new Error(value?.error?.message || value?.error || '请求失败，请检查授权或稍后重试。');
        return value;
    }

    function createCombinedAbortSignal(signals) {
        const activeSignals = signals.filter(Boolean);
        if (activeSignals.length <= 1) return { signal: activeSignals[0], cleanup: () => {} };
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
            return { signal: AbortSignal.any(activeSignals), cleanup: () => {} };
        }
        const controller = new AbortController();
        const onAbort = event => {
            controller.abort(event?.target?.reason);
        };
        for (const item of activeSignals) {
            if (item.aborted) {
                controller.abort(item.reason);
                return { signal: controller.signal, cleanup: () => {} };
            }
            item.addEventListener('abort', onAbort, { once: true });
        }
        return {
            signal: controller.signal,
            cleanup: () => {
                for (const item of activeSignals) item.removeEventListener('abort', onAbort);
            }
        };
    }

    function bind({ signal, active, post, owner, options }) {
        const projects = api('apps.modelingProjects');
        const modelStorageKey = 'pivot_app_model:' + owner + ':modeling-3d';
        const thinkingKey = id => 'pivot_app_thinking:' + owner + ':modeling-3d:' + id;
        const thinkingStops = ['off', 'low', 'high', 'xhigh'];
        let selectedModelId = '';
        let selectedThinkingEffort = '';
        let availableModelIds = new Set();
        let modelMetaById = new Map();
        const readSavedModel = () => {
            try { return String(window.localStorage?.getItem(modelStorageKey) || '').trim(); }
            catch (_) { return ''; }
        };
        const saveSelectedModel = id => {
            try {
                if (id) window.localStorage?.setItem(modelStorageKey, id);
                else window.localStorage?.removeItem(modelStorageKey);
            } catch (_) { /* 隐私模式或受限环境无法存储时仅保留当前会话选择。 */ }
        };
        const readSavedThinking = id => {
            if (!id) return '';
            try {
                const raw = String(window.localStorage?.getItem(thinkingKey(id)) || '').trim().toLowerCase();
                return thinkingStops.includes(raw) ? raw : '';
            } catch (_) { return ''; }
        };
        const saveSelectedThinking = (id, effort) => {
            if (!id) return;
            try {
                if (thinkingStops.includes(effort)) window.localStorage?.setItem(thinkingKey(id), effort);
                else window.localStorage?.removeItem(thinkingKey(id));
            } catch (_) { /* 隐私模式或受限环境无法存储时仅保留当前会话选择。 */ }
        };
        const resolveThinkingFor = id => {
            const meta = modelMetaById.get(id);
            if (!meta?.supportsThinking) return '';
            return readSavedThinking(id) || meta.defaultThinkingEffort || 'high';
        };
        const modelId = () => selectedModelId || document.getElementById('model-selector')?.value || undefined;
        const confirm = window.Pivot.legacy.showConfirm;
        const storageKey = 'pivot_modeling_operation:' + owner;
        let sessionId = options.sessionId || '';
        let operation, timer, pending, assistant, processing = false;
        const send = (type, data = {}) => { if (active()) post({ type: 'studio-' + type, ...data }); };
        const report = error => send('error', { message: error.message || '操作未完成，请重试。' });
        const remember = value => {
            operation = value;
            try {
                if (value) sessionStorage.setItem(storageKey, JSON.stringify(value));
                else sessionStorage.removeItem(storageKey);
            } catch (_) { /* 浏览器限制存储时可通过对话查看原操作。 */ }
        };
        const loadScene = async () => {
            if (!options.runId) return;
            const data = await request(root + '/scenes/' + encodeURIComponent(options.runId), signal);
            if (!active()) return;
            sessionId = data.sessionId;
            send('scene', { parameters: projects.scene(data.parameters), output: options.output });
        };
        const connect = async () => {
            try {
                const value = await request(root + '/capabilities', signal);
                send('connection', { text: !value.enabled ? '受控任务已关闭' : value.online
                    ? 'Blender 已连接 · ' + value.online + ' 台' : 'Blender 未连接', online: !!value.enabled && !!value.online });
            } catch (_) { send('connection', { text: '检查 Blender 连接' }); }
        };
        const loadModels = async () => {
            try {
                let rows = [];
                let defaultId = '';
                if (typeof window.Pivot.legacy.loadSelectableModels === 'function') {
                    const result = await window.Pivot.legacy.loadSelectableModels();
                    if (!active()) return;
                    rows = (result?.models || []).map(model => {
                        const id = String(model.id);
                        const supportsThinking = Number(model?.supports_reasoning || 0) === 1
                            && String(model?.thinking_control_mode || 'auto').trim().toLowerCase() !== 'none';
                        const configured = String(model?.thinking_effort || '').trim().toLowerCase();
                        const defaultThinkingEffort = !supportsThinking ? ''
                            : (Number(model?.chat_thinking_enabled || 0) !== 1 ? 'off'
                                : (['low', 'high', 'xhigh'].includes(configured) ? configured : 'high'));
                        return {
                            id,
                            name: `${String(model.name || model.model_name || '未命名模型')}${model.user_id ? '（个人）' : ''}`,
                            supportsThinking,
                            defaultThinkingEffort,
                            thinkingEffort: supportsThinking ? (readSavedThinking(id) || defaultThinkingEffort) : ''
                        };
                    });
                    defaultId = String(result?.defaultModelId || '');
                } else {
                    const fallback = document.getElementById('model-selector');
                    rows = Array.from(fallback?.options || [])
                        .filter(option => option.value)
                        .map(option => ({ id: String(option.value), name: String(option.textContent || '').trim(), supportsThinking: false, defaultThinkingEffort: '', thinkingEffort: '' }));
                }
                availableModelIds = new Set(rows.map(item => item.id));
                modelMetaById = new Map(rows.map(item => [item.id, item]));
                const saved = readSavedModel();
                const chatCurrent = String(document.getElementById('model-selector')?.value || '').trim();
                const chosen = [saved, chatCurrent, defaultId].find(id => id && availableModelIds.has(id)) || rows[0]?.id || '';
                selectedModelId = chosen;
                selectedThinkingEffort = resolveThinkingFor(chosen);
                if (chosen) saveSelectedModel(chosen);
                send('models', { rows, selected: chosen, thinkingEffort: selectedThinkingEffort });
            } catch (_) {
                if (active()) send('models', { rows: [], selected: '', error: '模型列表加载失败' });
            }
        };
        const getSession = async () => {
            if (!sessionId) {
                const created = await api('chat.sessions').createSession('三维建模');
                if (!created?.id || !active()) throw new Error('无法创建建模对话，请重试。');
                sessionId = created.id;
                window.Pivot.legacy.loadSessions?.();
            }
            return sessionId;
        };
        async function follow() {
            clearTimeout(timer);
            const job = operation;
            if (!active() || !job) return;
            try {
                if (!job.runId) {
                    const { turn } = await request('/chat/turns/' + encodeURIComponent(job.key) + '?sessionId=' + encodeURIComponent(job.sessionId), signal);
                    if (!active() || operation !== job) return;
                    if (turn?.run_id) { job.runId = turn.run_id; remember(job); }
                    else if (!turn || turn.status !== 'processing') {
                        remember(null);
                        return send('job', { text: '未收到运行标识，请先在原对话核对状态。' });
                    } else { timer = setTimeout(follow, 2000); return; }
                }
                const feed = await request('/agents/runs/' + encodeURIComponent(job.runId) + '/chat-feed?limit=5', signal);
                if (!active() || operation !== job) return;
                if (feed.run?.session_id !== job.sessionId || feed.run.application !== 'blender') throw new Error('建模记录已变化，请在原对话核对。');
                pending = feed.approval;
                const done = feed.run.terminal || ['needs_input', 'awaiting_commit'].includes(feed.run.status);
                const text = done ? feed.run.final_answer || feed.run.error_message || feed.run.statusText
                    : pending ? '等待确认 · ' + pending.title : feed.run.statusText;
                if (done) remember(null);
                send('job', { text, busy: !done, approval: !!pending });
                if (!done) timer = setTimeout(follow, pending ? 4500 : 1500);
            } catch (_) {
                send('job', { text: '无法同步本机操作，请重查进度或在原对话核对。', busy: true, retry: true });
            }
        }
        async function dispatch(data) {
            if (operation || !outputs.includes(data.output)) throw new Error('请先处理当前的 Blender 操作。');
            const parameters = projects.scene(data.parameters);
            if (data.output === 'png') {
                if (!views.includes(data.view) || !lights.includes(data.lighting)) throw new Error('请选择渲染视角和灯光。');
                Object.assign(parameters, { view: data.view, lighting: data.lighting });
            }
            const id = await getSession();
            if (!active()) return;
            const job = { key: Array.from(window.crypto.getRandomValues(new Uint32Array(4))).join('-'), sessionId: id };
            const content = '三维建模 · 输出 ' + data.output.toUpperCase();
            const body = { content, sessionId: id, clientRequestId: job.key, modelId: modelId(), blenderMode: true,
                ragEnabled: false, mcpToolAllowlist: api('chat.inputMenu')?.getMcpToolAllowlist?.() ?? null,
                modelingScene: { selected: data.selected, parameters, output: data.output } };
            const parserApi = api('chat.streaming');
            let reason;
            const parser = parserApi.createBrowserSseParser({ onData: payload => {
                const event = JSON.parse(payload);
                if (event.type === 'agent_handoff') job.runId = event.runId;
                if (event.error || event.role === 'assistant') reason = event.content || event.detail || event.error;
            } });
            remember(job);
            send('job', { text: '正在核对 Blender 设备和授权…', busy: true });
            try {
                const response = await apiFetch(API_BASE + '/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body), signal });
                if (!response.ok) {
                    const value = await response.json().catch(() => ({}));
                    reason = value.error || '启动失败，请稍后重试。';
                } else { parser.write(await response.text()); parser.end(); }
            } catch (_) { /* 网络中断时按同一请求标识检查运行状态，禁止重复派发。 */ }
            if (!active()) return;
            if (!job.runId && reason) { remember(null); send('job', { text: String(reason) }); return; }
            remember(job);
            await follow();
        }
        async function control(action) {
            const job = operation;
            if (!job) return;
            clearTimeout(timer);
            if (!job.runId || action === 'refresh') return follow();
            const path = '/agents/runs/' + encodeURIComponent(job.runId);
            const approval = pending;
            try {
                if (action === 'cancel') {
                    if (await confirm('停止本次 Blender 操作？', '已保存的本机文件会保留。') && active() && job === operation) {
                        await request(path + '/cancel', signal, {});
                    }
                } else if (approval?.binding && ['approve', 'reject'].includes(action)) {
                    const detail = approval.fields.map(field => field.label + '　' + field.value).join('\n');
                    if (await confirm(action === 'approve' ? '仅允许本次操作 · ' + approval.title : '拒绝本次 Blender 操作？', detail)
                        && active() && job === operation) {
                        await request(path + '/approval', signal, { ...approval.binding, approve: action === 'approve' });
                    }
                }
            } finally { await follow(); }
        }
        async function handle(data) {
            if (!active()) return;
            if (data.action === 'ready') {
                void connect();
                void loadModels();
                try {
                    const job = JSON.parse(sessionStorage.getItem(storageKey));
                    if (job?.sessionId && job.key) { operation = job; sessionId ||= job.sessionId; void follow(); }
                } catch (_) { /* 无可恢复的运行 */ }
                if (options.runId) await loadScene();
                else if (options.openProjectId) {
                    const row = await projects.access(owner, active, 'open', { id: options.openProjectId });
                    send('project', { row, opening: true });
                }
                return;
            }
            if (data.action === 'back-projects' || data.action === 'close-app') {
                const back = data.action === 'back-projects';
                const message = data.imported
                    ? '本地导入模型只保存在当前三维视图，离开后将释放且不会进入参数项目。请先导出需要保留的模型。'
                    : '未保存的改动将丢失。要保留当前场景，请取消并先保存项目。';
                if (data.dirty && (!await confirm(back ? '返回项目列表？' : '离开三维建模？', message) || !active())) return;
                if (back) options.onBackToProjects?.();
                else options.onClose?.();
                return;
            }
            if (data.action === 'confirm-import') {
                if (data.dirty && (!await confirm('导入并替换当前场景？', '当前有未保存的改动，导入本地模型会替换当前画布内容。要保留当前场景，请取消并先保存项目。') || !active())) return;
                send('import-allowed');
                return;
            }
            if (data.action === 'select-model') {
                const candidate = String(data.modelId || '').trim();
                if (candidate && availableModelIds.has(candidate)) {
                    selectedModelId = candidate;
                    selectedThinkingEffort = resolveThinkingFor(candidate);
                    saveSelectedModel(candidate);
                }
                return;
            }
            if (data.action === 'select-thinking') {
                const effort = String(data.thinkingEffort || '').trim().toLowerCase();
                if (selectedModelId && modelMetaById.get(selectedModelId)?.supportsThinking && thinkingStops.includes(effort)) {
                    selectedThinkingEffort = effort;
                    saveSelectedThinking(selectedModelId, effort);
                    const meta = modelMetaById.get(selectedModelId);
                    if (meta) meta.thinkingEffort = effort;
                }
                return;
            }
            if (data.action === 'connect') return connect();
            if (data.action === 'stop-ai') return assistant?.abort();
            if (processing) return;
            processing = true;
            try {
                if (data.action === 'save') {
                    const row = await projects.access(owner, active, 'save', data);
                    send('project', { row, sceneRevision: data.sceneRevision });
                } else if (data.action === 'assistant') {
                    assistant = new AbortController();
                    const combined = createCombinedAbortSignal([signal, assistant.signal]);
                    try {
                        const value = await request(root + '/assistant', combined.signal, {
                            parameters: projects.scene(data.parameters), instruction: data.instruction, history: data.history,
                            selected: data.selected, modelId: modelId(), thinkingEffort: selectedThinkingEffort || undefined
                        });
                        send('suggestion', { value, revision: data.revision });
                    } finally {
                        combined.cleanup();
                    }
                } else if (data.action === 'blender') await dispatch(data);
                else if (['approve', 'reject', 'cancel', 'refresh'].includes(data.action)) await control(data.action);
                else if (data.action === 'chat') {
                    const parameters = data.parameters && projects.scene(data.parameters);
                    const id = operation?.sessionId || await getSession();
                    if (!active() || !await confirm('返回建模对话？', '离开会关闭当前视图，请先保存项目。未确认的 Blender 操作可在对话中处理。') || !active()) return;
                    await api('chat.sessions').selectSession(id, '三维建模', { refreshSidebar: true });
                    if (owner !== window.Pivot.legacy.currentUser?.id || String(window.Pivot.legacy.currentSessionId) !== id) return;
                    api('chat.autoRoute').setBlenderActive(true, parameters ? { parameters, selected: data.selected } : null);
                    document.getElementById('user-input')?.focus();
                }
            } catch (error) {
                if (assistant?.signal.aborted) send('error', { message: '已停止生成，原场景已保留。' });
                else report(error);
            } finally { processing = false; assistant = null; send('idle'); }
        }
        signal.addEventListener('abort', () => { clearTimeout(timer); assistant?.abort(); }, { once: true });
        return data => handle(data).catch(report);
    }
    window.Pivot.exposeModule('apps.modelingBridge', { bind, request });
}());
