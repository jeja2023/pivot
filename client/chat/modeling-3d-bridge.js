/* 仅为三维建模应用内的固定隔离页提供参数、项目与逐次确认的本机操作。 */
(function () {
    'use strict';
    const api = name => window.Pivot.moduleApi(name);
    const root = '/apps/modeling-3d';
    const outputs = ['png', 'blend', 'glb', 'obj', 'stl', 'exr'];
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

    async function resources({ op, input }, projectId, signal, active, confirm) {
        const responseData = async (url, body) => {
            const response = await apiFetch(API_BASE + root + url, { cache: 'no-store', signal,
                ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
            if (!response.ok) {
                const value = await response.json().catch(() => null);
                throw new Error(value?.error?.message || value?.error || '读取失败，请核对授权与版本。');
            }
            return response;
        };
        if (op === 'set-piece' || op === 'lighting') {
            const lighting = op === 'lighting';
            const available = lighting ? api('chat.modelScene').environments : api('chat.modelScene').sets;
            if (input.edition !== 1 || !available.includes(input.model)) throw new Error('内置素材标识无效。');
            const response = await responseData((lighting ? '/lighting/1/' : '/sets/1/') + input.model);
            if (response.headers.get('content-type')?.split(';')[0] !== (lighting ? 'application/octet-stream' : 'model/gltf-binary')) throw new Error('内置素材格式无效。');
            const data = await response.arrayBuffer();
            if (data.byteLength > 16777216 || data.byteLength < 28) throw new Error('内置素材大小异常。');
            const digest = response.headers.get('X-Content-SHA256');
            if (window.crypto?.subtle) {
                const bytes = new Uint8Array(await window.crypto.subtle.digest('SHA-256', data));
                if (Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('') !== digest) throw new Error('内置素材校验失败，请重试。');
            }
            return { data };
        }
        if (op === 'preview') {
            const response = await responseData('/preview', input);
            const type = response.headers.get('content-type')?.split(';')[0];
            if (type === 'application/json') return response.json();
            if (type !== (input.tiles ? 'application/octet-stream' : 'model/gltf-binary')) throw new Error('代理格式无效，请检查资源。');
            const data = await response.arrayBuffer();
            if (data.byteLength > 16777216) throw new Error('代理超过大小限制。');
            return { data };
        }
        const page = encodeURIComponent(input.page || 1);
        if (op === 'catalog') return request(root + '/assets?page=' + page, signal);
        if (!projectId || projectId !== input.projectId) throw new Error('请先保存或打开项目。');
        if (op === 'jobs') return request(root + '/renders?projectId=' + encodeURIComponent(projectId) + '&page=' + page, signal);
        if (typeof input.id !== 'string' || !/^[\w-]{16,80}$/.test(input.id)) throw new Error('任务标识无效，请刷新列表。');
        const target = '/renders/' + input.id;
        if (op === 'submit') {
            const { movie, high } = input.settings;
            const spec = movie || input.settings.still;
            const detail = '第 ' + input.revision + ' 版 · ' + spec.resolution + ' · ' + spec.samples + ' 次采样 · '
                + spec.format.toUpperCase() + (high ? ' · 高模' : ' · 标准')
                + (input.settings.frame != null ? ' · 已保存路线第 ' + (input.settings.frame + 1) + ' 帧' : '')
                + (movie ? ' · ' + movie.seconds + ' 秒 · ' + movie.fps + ' 帧/秒，按已保存路线逐帧渲染，可能耗时较长' : '')
                + '。服务器保存结果 24 小时。';
            if (await confirm('提交服务器 GPU 渲染？', detail, null, { confirmVariant: 'primary' }) && active() && !signal.aborted) {
                return request(root + '/renders', signal, input);
            }
        } else if (op === 'cancel' || op === 'retry') {
            if (await confirm(op === 'cancel' ? '取消服务器渲染？' : '重新提交服务器渲染？',
                '任务 ' + input.id.slice(0, 12) + '，重试沿用原版本和机位。') && active() && !signal.aborted) {
                return request(root + target + '/' + op, signal, {});
            }
        } else if (op === 'download' && await confirm('下载服务器渲染结果？', input.format === 'mp4'
            ? '下载本次任务生成的 MP4 漫游视频。' : '仅下载本次任务生成的 PNG 或 EXR 静帧。',
            null, { confirmVariant: 'primary' }) && active() && !signal.aborted) {
            const response = await responseData(target + '/result');
            const type = response.headers.get('content-type')?.split(';')[0];
            const blob = await response.blob();
            if (!active() || signal.aborted) return;
            const head = new DataView(await blob.slice(0, 24).arrayBuffer());
            const video = input.format === 'mp4';
            const valid = head.byteLength === 24 && (video ? type === 'video/mp4' && head.getUint32(4) === 0x66747970
                : type === 'image/png' ? head.getUint32(0) === 0x89504e47 && head.getUint32(4) === 0x0d0a1a0a
                : type === 'image/x-exr' && head.getUint32(0, true) === 20000630);
            if (!valid || blob.size > (video ? 134217728 : 67108864) || !/^[a-f0-9]{64}$/.test(input.digest) || response.headers.get('X-Content-SHA256') !== input.digest) {
                throw new Error('结果格式、摘要或大小异常，请重新渲染。');
            }
            if (window.crypto?.subtle) {
                const digest = await window.crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
                if (Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('') !== input.digest) {
                    throw new Error('下载内容与渲染结果不一致，请重新下载。');
                }
            }
            if (!active() || signal.aborted) return;
            const link = document.createElement('a');
            link.href = URL.createObjectURL(blob);
            link.download = 'Pivot-' + input.id + (video ? '.mp4' : type === 'image/png' ? '.png' : '.exr');
            link.click();
            setTimeout(() => URL.revokeObjectURL(link.href), 30000);
        }
        return null;
    }

    // 子页只能提供固定尺寸的像素，PNG 容器和下载名由宿主生成，确认后再核对当前项目。
    async function saveStill(data, projectId, active, signal, confirm) {
        const { height, pixels, frame, revision } = data;
        const width = height * 16 / 9;
        if (!projectId || data.projectId !== projectId || ![1080, 2160].includes(height)
            || !(pixels instanceof Uint8ClampedArray) || pixels.length !== width * height * 4
            || !Number.isSafeInteger(frame) || frame < 0 || frame >= 1800 || !Number.isSafeInteger(revision) || revision < 1) {
            throw new Error('静帧内容或版本无效，请重新渲染。');
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        let file;
        try {
            canvas.getContext('2d').putImageData(new globalThis.ImageData(pixels, width, height), 0, 0);
            file = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
        } finally { canvas.width = canvas.height = 1; }
        if (!file?.size || file.size > 64 * 1048576) throw new Error('图片编码失败或超过 64 MiB，请降低分辨率。');
        if (!active() || signal.aborted || !await confirm('下载本机渲染的 PNG 静帧？',
            '第 ' + revision + ' 版 · 第 ' + (frame + 1) + ' 帧 · ' + width + ' × ' + height + ' · '
                + (file.size / 1048576).toFixed(2) + ' MiB。', null, { confirmVariant: 'primary' })) return false;
        if (!active() || signal.aborted) return false;
        const row = await api('apps.modelingProjects').access(active, 'open', { id: projectId }, signal);
        const scene = api('chat.modelScene');
        const value = row.versions[row.versions.length - 1]?.parameters;
        const tour = value?.tour;
        if (row.id !== projectId || revision !== row.revision || !value
            || frame >= (tour ? tour.seconds * tour.fps : 144) || scene.visible(value).some(scene.resource)) {
            throw new Error('项目版本或可见资产已变化，请重新打开项目后出片。');
        }
        if (!active() || signal.aborted) return false;
        const link = document.createElement('a');
        link.href = URL.createObjectURL(file);
        link.download = 'Pivot-v' + revision + '-frame-' + (frame + 1) + '.png';
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 30000);
        return true;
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
        let projectId = options.openProjectId;
        let operation, timer, pending, assistant, renderCaps, processing = false, poll = 0, connection = 0;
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
            send('scene', { parameters: api('chat.modelScene').validate(data.parameters), output: options.output });
        };
        const connect = async () => {
            const requestId = ++connection;
            try {
                const value = await request(root + '/capabilities', signal);
                if (!active() || requestId !== connection) return;
                renderCaps = value.enabled && value.online && value.longRender ? api('chat.modelPolicy').renderCaps(value.renderCaps) : null;
                send('connection', { assets: value.assets, renderQueue: value.renderQueue,
                    renderCaps, longRender: value.longRender, multiple: value.multiple, text: !value.enabled ? '受控任务已关闭' : value.online
                    ? 'Blender 已连接 · ' + value.online + ' 台' : 'Blender 未连接', online: !!value.enabled && !!value.online });
            } catch (_) {
                if (requestId !== connection) return;
                renderCaps = null;
                send('connection', { text: '检查 Blender 连接' });
            }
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
            const sequence = ++poll;
            const job = operation;
            if (!active() || !job) return;
            try {
                if (!job.runId) {
                    const { turn } = await request('/chat/turns/' + encodeURIComponent(job.key) + '?sessionId=' + encodeURIComponent(job.sessionId), signal);
                    if (!active() || operation !== job || sequence !== poll) return;
                    if (turn?.run_id) { job.runId = turn.run_id; remember(job); }
                    else if (!turn || turn.status !== 'processing') {
                        remember(null);
                        return send('job', { text: '未收到运行标识，请先在原对话核对状态。' });
                    } else { timer = setTimeout(follow, 2000); return; }
                }
                const feed = await request('/agents/runs/' + encodeURIComponent(job.runId) + '/chat-feed?limit=5', signal);
                if (!active() || operation !== job || sequence !== poll) return;
                if (feed.run?.session_id !== job.sessionId || feed.run.application !== 'blender') throw new Error('建模记录已变化，请在原对话核对。');
                pending = feed.approval;
                const done = feed.run.terminal || ['needs_input', 'awaiting_commit'].includes(feed.run.status);
                const progress = feed.run.stillProgress;
                const detail = progress?.message && (progress.format === 'blend' ? '工程 · ' : '静帧 · ') + progress.message;
                const text = done ? progress && ['failed', 'cancelled', 'uncertain'].includes(progress.stage) ? detail
                    : feed.run.final_answer || feed.run.error_message || feed.run.statusText
                    : pending ? '等待确认 · ' + pending.title : detail || feed.run.statusText;
                if (done) remember(null);
                send('job', { text, busy: !done, approval: !!pending, rendering: !!progress && !done && !pending });
                if (!done) timer = setTimeout(follow, pending ? 4500 : 1500);
            } catch (_) {
                if (!active() || operation !== job || sequence !== poll) return;
                send('job', { text: '无法同步本机操作，请重查进度或在原对话核对。', busy: true, retry: true });
            }
        }
        async function dispatch(data) {
            if (operation || !outputs.includes(data.output)) throw new Error('请先处理当前的 Blender 操作。');
            const parameters = api('chat.modelPolicy').validateModelParameters(data.parameters, false);
            let settings;
            if (data.still !== undefined) {
                const still = api('chat.modelPolicy').validateStill(data.still, renderCaps);
                if (still.format !== data.output || typeof data.includeBlend !== 'boolean') throw new Error('请重新选择静帧格式。');
                settings = { still, includeBlend: data.includeBlend };
            } else if (data.output === 'exr') throw new Error('请选择静帧参数并重新提交。');
            else if (data.output === 'png') {
                if (!views.includes(data.view) || !lights.includes(data.lighting)) throw new Error('请选择渲染视角和灯光。');
                Object.assign(parameters, { view: data.view, lighting: data.lighting });
            }
            const id = await getSession();
            if (!active()) return;
            const job = { key: Array.from(window.crypto.getRandomValues(new Uint32Array(4))).join('-'), sessionId: id };
            const content = '三维建模 · 输出 ' + data.output.toUpperCase() + (settings?.includeBlend ? ' + BLEND' : '');
            const body = { content, sessionId: id, clientRequestId: job.key, modelId: modelId(), blenderMode: true,
                ragEnabled: false, mcpToolAllowlist: api('chat.inputMenu')?.getMcpToolAllowlist?.() ?? null,
                modelingScene: { selected: data.selected, parameters, output: data.output, ...settings } };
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
            poll++;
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
        const pendingReads = new Map();
        let preparingMovie = false;
        async function handle(data) {
            if (!active()) return;
            if (data.action === 'still') {
                if (preparingMovie || signal.aborted) return;
                preparingMovie = true;
                try {
                    const current = () => active() && owner === window.Pivot.legacy.currentUser?.id;
                    send('still', { approved: await saveStill(data, projectId, current, signal, confirm) });
                } catch (error) {
                    send('still', { error: /[\u3400-\u9fff]/.test(error.message) ? error.message : '静帧生成失败，请降低分辨率后重试。' });
                } finally { preparingMovie = false; }
                return;
            }
            if (data.action === 'movie') {
                if (preparingMovie || signal.aborted) return;
                preparingMovie = true;
                try {
                    const current = () => active() && !signal.aborted && owner === window.Pivot.legacy.currentUser?.id;
                    const tour = api('chat.modelScene').validateTour(data.tour);
                    const { makeMovie } = await import('../common/modeling-tour-mp4.mjs');
                    if (data.dialogue != null && !(data.dialogue instanceof File)) throw new Error('请重新选择本机对白。');
                    const movie = await makeMovie(tour, data.frames, current, data.dialogue);
                    if (!current()) return;
                    const detail = [tour.height * 16 / 9 + ' × ' + tour.height, tour.fps + ' 帧/秒', tour.seconds + ' 秒',
                        (movie.size / 1048576).toFixed(1) + ' MiB', data.dialogue ? 'MP4（VP9，含所选 WAV 对白原声）' : 'MP4（VP9，无声）'].join(' · ');
                    const approved = await confirm('下载漫游视频？', detail, null, { confirmVariant: 'primary' });
                    if (!current()) return;
                    if (approved) {
                        const link = document.createElement('a');
                        link.href = URL.createObjectURL(movie);
                        link.download = 'Pivot-漫游-' + tour.height + 'p-' + Date.now() + '.mp4';
                        link.click();
                        setTimeout(() => URL.revokeObjectURL(link.href), 30000);
                    }
                    send('movie', { approved });
                } catch (error) {
                    send('movie', { error: /[\u3400-\u9fff]/.test(error.message) ? error.message : '视频封装失败，请关闭其他页面并重试。' });
                } finally { preparingMovie = false; }
                return;
            }
            if (data.action === 'abort-resource') return pendingReads.get(data.ticket)?.abort();
            if (data.action === 'resource') {
                const ticket = data.ticket;
                if (!Number.isSafeInteger(ticket) || pendingReads.has(ticket)) return;
                const abort = new AbortController();
                const combined = createCombinedAbortSignal([signal, abort.signal]);
                pendingReads.set(ticket, abort);
                try {
                    if (pendingReads.size > 6) throw new Error('请求较多，请稍后重试。');
                    let value;
                    if (data.op === 'review') {
                        const { input } = data;
                        if (!projectId || input.projectId !== projectId) throw new Error('请重新打开当前项目。');
                        const selected = modelId();
                        if (!selected) throw new Error('请在 AI 助手中选择视觉模型。');
                        if (!Array.isArray(input.references) || input.references.length > 3 || input.frames?.length !== 3
                            || input.originalFrames && input.originalFrames.length !== 3) throw new Error('请重新采集试拍画面。');
                        const name = modelMetaById.get(selected)?.name || '所选视觉模型';
                        const ok = await confirm('向“' + name + '”发送第 ' + (input.round || 1) + ' 轮试拍画面？',
                            '本次发送第 ' + input.baseRevision + ' 版的 3 张试拍帧'
                            + (input.originalFrames ? '、3 张优化前画面' : '')
                            + (input.references.length ? '、' + input.references.length + ' 张压缩参考图' : '')
                            + '及镜头、灯光和角色参数。会使用模型额度，不发送原声。每轮单独确认，建议不会自动保存。');
                        if (!ok || !active() || combined.signal.aborted || modelId() !== selected) throw new Error('已取消画面比对。');
                        value = await request(root + '/review', combined.signal, { ...input, modelId: selected });
                        if (combined.signal.aborted || !active() || modelId() !== selected) throw new Error('本轮模型或页面已变化，请重新检查。');
                    } else value = await resources(data, projectId, combined.signal, active, confirm);
                    send('resource', { ticket, value });
                } catch (error) {
                    send('resource', { ticket, error: error.message || '资源操作失败，请重试。' });
                } finally { pendingReads.delete(ticket); combined.cleanup(); }
                return;
            }
            if (data.action === 'ready') {
                void connect();
                void loadModels();
                try {
                    const job = JSON.parse(sessionStorage.getItem(storageKey));
                    if (job?.sessionId && job.key) { operation = job; sessionId ||= job.sessionId; void follow(); }
                } catch (_) { /* 无可恢复的运行 */ }
                if (options.runId) await loadScene();
                else if (options.draft) send('draft', { draft: options.draft });
                else if (options.openProjectId) {
                    const row = await projects.access(active, 'open', { id: options.openProjectId }, signal);
                    send('project', { row, opening: true, autoTour: options.autoTourRevision === row.revision && row.revision === 1 });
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
                    if (data.id && projectId !== data.id) throw new Error('当前项目已变化，请重新打开。');
                    const row = await projects.access(active, 'save', data, signal);
                    projectId = row.id;
                    send('project', { row, sceneRevision: data.sceneRevision });
                } else if (data.action === 'patch') {
                    if (!projectId && options.draft && data.patch?.baseRevision === 0) {
                        const row = await projects.access(active, 'save', { name: options.draft.name, initialPatch: data.patch }, signal);
                        if (row.revision !== 1) throw new Error('项目已创建且有后续修改，请从列表打开最新版本。');
                        projectId = row.id;
                        send('patch', { revision: data.revision, created: row, autoTour: options.draft.movie,
                            receipt: { patchId: data.patch.patchId, version: row.versions[0], revision: row.revision } });
                        return;
                    }
                    if (!projectId || projectId !== data.projectId) throw new Error('请重新打开当前项目。');
                    const receipt = await request(root + '/projects/' + encodeURIComponent(projectId) + '/patches', signal, data.patch);
                    if (!receipt.version || receipt.currentRevision !== receipt.revision) throw new Error('补丁已保存，项目又有新版本，请重新打开。');
                    api('chat.modelScene').validate(receipt.version.parameters);
                    send('patch', { receipt, revision: data.revision });
                } else if (data.action === 'assistant') {
                    assistant = new AbortController();
                    const combined = createCombinedAbortSignal([signal, assistant.signal]);
                    try {
                        const creating = !projectId && options.draft && data.baseRevision === 0;
                        if (!creating && (!projectId || data.projectId !== projectId)) throw new Error('请先保存当前项目。');
                        const value = await request(root + '/assistant', combined.signal, {
                            ...(creating ? { create: true } : { projectId }), baseRevision: data.baseRevision, selectedId: data.selectedId,
                            selectedIds: data.selectedIds, pendingPatch: data.pendingPatch,
                            instruction: data.instruction, history: data.history, modelId: modelId(), thinkingEffort: selectedThinkingEffort || undefined
                        });
                        if (!combined.signal.aborted) send('suggestion', { value, revision: data.revision });
                    } finally {
                        combined.cleanup();
                    }
                } else if (data.action === 'blender') await dispatch(data);
                else if (['approve', 'reject', 'cancel', 'refresh'].includes(data.action)) await control(data.action);
                else if (data.action === 'chat') {
                    const parameters = data.parameters && api('chat.modelPolicy').validateModelParameters(data.parameters, false);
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
