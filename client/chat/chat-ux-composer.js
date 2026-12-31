/* 对话输入区 P2 生产力增强：斜杠快捷提示词模板（/）与流式生成期间排队待发队列 */
(function initializeChatUxComposer() {
    'use strict';

    const SEND_PHASE_LABELS = new Map([
        ['preparing', '正在准备发送'],
        ['attachments', '正在处理附件'],
        ['connector', '正在检查本机工具'],
        ['sending', '正在发送']
    ]);

    const BUSY_META_LABELS = new Map([
        ['preparing', '正在准备发送'],
        ['attachments', '正在处理附件'],
        ['connector', '检查本机工具'],
        ['sending', '正在连接模型'],
        ['generating', '正在生成回复']
    ]);

    const BUSY_PLACEHOLDER = '回答生成中，输入内容按 Enter 可加入排队…';

    const BUILTIN_SLASH_TEMPLATES = Object.freeze([
        {
            command: '/总结',
            title: '总结核心要点',
            desc: '按核心结论、关键事实、待办行动项输出结构化摘要',
            content: '请帮我总结以下内容，按「核心结论 / 关键事实 / 待办行动项」分点输出：\n'
        },
        {
            command: '/公文润色',
            title: '公文规范润色',
            desc: '优化正式公文的逻辑结构、措辞严谨度与行文节奏',
            content: '请按正式公文写作规范润色以下文稿，保留原意并提升表达的准确性与条理性：\n'
        },
        {
            command: '/翻译',
            title: '中英精准互译',
            desc: '保持专业术语一致，兼顾中文自然表达',
            content: '请将以下内容精准翻译（中文译为英文，英文译为中文），保留专有名词并确保行文自然：\n'
        },
        {
            command: '/表格',
            title: '整理为对比表格',
            desc: '将多段文本提炼为清晰的 Markdown 对比表',
            content: '请将以下信息按核心维度整理为 Markdown 对比表格，并在表后补充简要分析结论：\n'
        },
        {
            command: '/代码审查',
            title: '代码排查与审查',
            desc: '聚焦正确性、边界条件、安全隐患与最小修复方案',
            content: '请审查以下代码，指出潜在缺陷、边界问题、安全风险以及最小可落地的修复建议：\n'
        },
        {
            command: '/行动项',
            title: '提炼行动清单',
            desc: '抽出负责人、截止时间、交付物与依赖风险',
            content: '请从以下材料中提炼可执行的行动清单，标明任务事项、建议负责人、交付物与关注风险：\n'
        }
    ]);

    let slashPromptsCache = null;
    let slashPromptsOwner = '';
    let slashPromptsLoading = null;
    let slashSelectedIndex = 0;
    const queuedMessagesBySession = new Map();
    const restored = new Set();
    const QUEUE_LIMIT = 5;

    function currentUserId() {
        return String(window.Pivot?.legacy?.currentUser?.id || 'anonymous');
    }

    function currentSessionKey() {
        return String(window.Pivot?.legacy?.currentSessionId || '').trim();
    }

    function resolveApiFetch() {
        return window.Pivot?.legacy?.apiFetch || globalThis.apiFetch || window.fetch.bind(window);
    }

    function resolveApiBase() {
        return window.Pivot?.legacy?.API_BASE || (typeof globalThis.API_BASE === 'string' ? globalThis.API_BASE : '/api');
    }

    function resolveAuthHeaders() {
        return window.Pivot?.legacy?.authHeaders?.() || (typeof globalThis.authHeaders === 'function' ? globalThis.authHeaders() : {});
    }

    async function ensureSlashPromptsLoaded() {
        const uid = currentUserId();
        if (slashPromptsCache && slashPromptsOwner === uid) return slashPromptsCache;
        if (slashPromptsLoading) return slashPromptsLoading;
        slashPromptsLoading = (async () => {
            try {
                const res = await resolveApiFetch()(`${resolveApiBase()}/prompts?surface=chat`, { headers: resolveAuthHeaders() });
                if (!res.ok) throw new Error('提示词库加载失败');
                const rows = await res.json();
                slashPromptsCache = Array.isArray(rows)
                    ? rows.map(row => ({
                        command: `/${String(row.name || '').trim()}`,
                        title: String(row.name || '自定义模板').trim(),
                        desc: String(row.description || row.category || '个人/团队提示词模板').trim(),
                        content: `${String(row.content || '').trim()}\n`
                    })).filter(item => item.title && item.content.trim())
                    : [];
                slashPromptsOwner = uid;
            } catch (_) {
                slashPromptsCache = [];
                slashPromptsOwner = uid;
            } finally {
                slashPromptsLoading = null;
            }
            return slashPromptsCache;
        })();
        return slashPromptsLoading;
    }

    function getSlashQuery(value) {
        const text = String(value || '');
        if (!text.startsWith('/') || text.includes('\n')) return null;
        const body = text.slice(1);
        if (body.includes(' ')) return null;
        return body.trim().toLowerCase();
    }

    function closeSlashMenu() {
        const menu = document.getElementById('chat-slash-menu');
        if (!menu) return;
        menu.hidden = true;
        menu.replaceChildren();
        slashSelectedIndex = 0;
    }

    function applySlashTemplate(template) {
        const input = document.getElementById('user-input');
        if (!input || !template) return;
        const current = String(input.value || '');
        const trimmed = current.trim();
        // 输入框为空或正在输入斜杠指令时直接替换为模板；已有正文时保留原文并前置引导语
        if (!trimmed || getSlashQuery(current) !== null) {
            input.value = template.content;
        } else {
            input.value = `${template.content}${current}`;
        }
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
        window.Pivot?.legacy?.resizeUserInput?.();
        closeSlashMenu();
    }

    async function renderSlashMenu({ force = false } = {}) {
        const input = document.getElementById('user-input');
        const menu = document.getElementById('chat-slash-menu');
        if (!input || !menu) return;
        const rawQuery = getSlashQuery(input.value);
        if (rawQuery === null && !force) {
            closeSlashMenu();
            return;
        }
        const query = rawQuery === null ? '' : rawQuery;
        const remote = await ensureSlashPromptsLoaded();
        if (!force && getSlashQuery(input.value) !== rawQuery) return;

        const allTemplates = [...BUILTIN_SLASH_TEMPLATES, ...(remote || [])];
        const filtered = allTemplates.filter(item =>
            !query
            || item.command.toLowerCase().includes(query)
            || item.title.toLowerCase().includes(query)
            || item.desc.toLowerCase().includes(query)
        ).slice(0, 8);

        menu.replaceChildren();
        const head = document.createElement('div');
        head.className = 'chat-slash-menu-head';
        head.textContent = '快捷提示词模板（↑↓ 选择，Enter 插入）';
        menu.appendChild(head);

        if (!filtered.length) {
            const empty = document.createElement('div');
            empty.className = 'chat-outline-empty';
            empty.textContent = '未找到匹配的提示词模板';
            menu.appendChild(empty);
            menu.hidden = false;
            return;
        }

        slashSelectedIndex = Math.min(slashSelectedIndex, filtered.length - 1);
        filtered.forEach((item, index) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `btn-secondary chat-slash-item${index === slashSelectedIndex ? ' is-selected' : ''}`;
            btn.setAttribute('role', 'option');
            btn.dataset.slashIndex = String(index);
            const title = document.createElement('strong');
            title.textContent = `${item.command} · ${item.title}`;
            const desc = document.createElement('span');
            desc.textContent = item.desc;
            btn.append(title, desc);
            btn.addEventListener('mousedown', event => {
                event.preventDefault();
                applySlashTemplate(item);
            });
            btn.addEventListener('click', event => {
                if (event.detail === 0) applySlashTemplate(item);
            });
            menu.appendChild(btn);
        });
        menu._slashCandidates = filtered;
        menu.hidden = false;
    }

    function getSessionQueue(sessionId = currentSessionKey()) {
        const key = JSON.stringify([currentUserId(), sessionId]);
        if (!queuedMessagesBySession.has(key)) queuedMessagesBySession.set(key, []);
        return queuedMessagesBySession.get(key);
    }

    function removeEntry(queue, entry) {
        const index = queue.indexOf(entry);
        if (index < 0) return;
        queue.splice(index, 1);
        if (entry.consent && entry.snapshot.ownerId === currentUserId()) {
            window.Pivot.moduleApi('chat.generations')?.finishConsent?.(entry.snapshot.sessionId, entry.consent.messageId);
        }
        void window.Pivot.moduleApi('chat.sendRecovery')?.remove?.(entry.snapshot);
    }

    function discardQueue(id) {
        const key = JSON.stringify([currentUserId(), String(id)]);
        queuedMessagesBySession.delete(key);
        restored.delete(key);
    }

    async function restoreQueue() {
        const id = currentSessionKey();
        const owner = currentUserId();
        const recovery = window.Pivot.moduleApi('chat.sendRecovery');
        const key = JSON.stringify([owner, id]);
        if (!id || !recovery?.read || restored.has(key)) return;
        restored.add(key);
        const queue = getSessionQueue(id);
        const generations = window.Pivot.moduleApi('chat.generations');
        const current = () => owner === currentUserId() && id === currentSessionKey() && queuedMessagesBySession.get(key) === queue;
        const state = window.Pivot.moduleApi('chat.sendState');
        const revision = state.revision();
        for (const row of await recovery.read(owner, id)) {
            const { snapshot, requestId, consent } = row;
            if (!current()) { restored.delete(key); return; }
            if (queue.some(item => item.snapshot.requestId === requestId) || generations.hasLocalRequest?.(requestId, id)
                || generations.pendingSend?.(snapshot)) continue;
            let turn;
            try {
                const result = await resolveApiFetch()(`${resolveApiBase()}/chat/turns/${encodeURIComponent(requestId)}?sessionId=${encodeURIComponent(id)}`);
                if (result.ok) turn = (await result.json()).turn;
            } catch (_) { /* 离线时保留原请求标识，等待用户重试。 */ }
            if (!current()) { restored.delete(key); return; }
            if (!row.queued) snapshot.inputRevision = revision;
            if (turn?.user_message_id && !row.queued) state.consume(snapshot);
            // 已接纳的进行中请求由对话状态栏跟踪，刷新后不可再作为待发消息提交。
            if (turn && (!turn.user_message_id || turn.run_id || turn.assistant_message_id || turn.status === 'processing')) {
                void recovery.remove(snapshot);
                continue;
            }
            const waiting = (!turn || turn.outcome_status === 'awaiting_consent') ? consent : null;
            queue.push({ snapshot, consent: waiting, restored: true, direct: !row.queued, failed: !waiting });
        }
        if (current()) {
            queue.sort((a, b) => a.snapshot.createdAt - b.snapshot.createdAt);
            renderQueueBar();
        } else restored.delete(key);
    }

    function waitForConsent(generation, data) {
        if (generation.userId !== currentUserId()) return;
        const entry = getSessionQueue(generation.sessionId).find(item => item.snapshot.requestId === generation.requestId);
        if (!entry) return;
        entry.consent = { messageId: Number(data.userMessageId), routeOverrides: data.routeOverrides || {} };
        void window.Pivot.moduleApi('chat.sendRecovery')?.save?.(entry.snapshot, true, entry.consent);
        renderQueueBar();
    }

    function finishConsent(id, messageId) {
        const queue = getSessionQueue(id);
        const entry = queue[0];
        if (entry?.consent?.messageId === messageId) removeEntry(queue, entry);
        if (currentSessionKey() === id) {
            renderQueueBar();
            void flushNextQueuedMessage();
        }
    }

    function confirmQueuedRequest(id, requestId) {
        const queue = getSessionQueue(id);
        const entry = queue[0];
        if (!entry || entry.sending || entry.snapshot.requestId !== requestId) return;
        removeEntry(queue, entry);
        renderQueueBar();
        if (currentSessionKey() === id) void flushNextQueuedMessage();
    }

    function isPending(entry) {
        return !entry.sending && !entry.consent && !entry.failed && !entry.restored && !entry.retry;
    }

    function isQueueRow(entry) {
        return !entry.continuing && (!entry.sending || entry.consent);
    }

    function suspendQueuedConsent(id, messageId) {
        const entry = getSessionQueue(id)[0];
        if (entry?.consent?.messageId !== messageId) return;
        entry.continuing = true;
        renderQueueBar();
        return () => {
            entry.continuing = false;
            renderQueueBar();
        };
    }

    async function editQueuedMessage(queue, entry) {
        if (entry.editing || !isPending(entry)) return;
        const { snapshot } = entry;
        const current = () => queue === getSessionQueue() && queue.includes(entry);
        entry.editing = true;
        try {
            const text = await window.Pivot.legacy.showInputPrompt({
                title: '编辑排队消息', value: snapshot.inputValue, multiline: true, okText: '保存',
                message: '保留原有附件、引用和发送设置。', required: !snapshot.attachments.length,
                maxLength: Math.max(4000, snapshot.inputValue.length)
            });
            if (text == null || text === snapshot.inputValue || !current()) return;
            const updated = { ...snapshot, ...window.Pivot.moduleApi('chat.sendState').draftText(text, snapshot.quote) };
            const recovery = window.Pivot.moduleApi('chat.sendRecovery');
            if (recovery?.save && !await recovery.save(updated, true)) {
                // 修改未能持久化时禁止自动发出旧文本，允许用户明确重试或取消。
                entry.failed = true;
                return;
            }
            entry.snapshot = updated;
        } finally {
            entry.editing = false;
            if (current()) {
                renderQueueBar();
                void flushNextQueuedMessage();
            }
        }
    }

    function bindQueueMenu(row, queue, entry) {
        const menu = row.querySelector('details');
        const { snapshot } = entry;
        const edit = menu.querySelector('[data-queue-action="edit"]');
        // 已提交的请求必须按原内容重试；带 @ 选择的消息不能在编辑时沿用已删除的授权目标。
        const hasSelections = Object.values(snapshot.routeOverrides || {}).some(value => Array.isArray(value) && value.length);
        edit.hidden = !isPending(entry) || hasSelections;
        const copy = menu.querySelector('[data-queue-action="copy"]');
        copy.hidden = !snapshot.inputValue;
        menu.addEventListener('click', async event => {
            const action = event.target.closest('button')?.dataset.queueAction;
            if (!action || queue !== getSessionQueue()) return;
            menu.open = false;
            menu.querySelector('summary').focus();
            const { legacy } = window.Pivot;
            if (action === 'edit') await editQueuedMessage(queue, entry);
            if (action === 'copy') {
                try {
                    await legacy.chatDialogHelpers.writeTextToClipboard(snapshot.inputValue);
                    legacy.showToast('已复制消息', 'success');
                } catch (_) { legacy.showToast('无法复制消息', 'warning'); }
            }
            if (action === 'clear') {
                for (const item of queue.filter(isQueueRow)) removeEntry(queue, item);
                renderQueueBar();
                document.getElementById('user-input')?.focus();
            }
        });
    }

    function renderQueueBar() {
        const bar = document.getElementById('chat-send-queue-bar');
        const template = document.getElementById('chat-queued-message');
        if (!bar || !template) return;
        const queue = getSessionQueue();
        const visible = queue.filter(isQueueRow);
        const pending = visible.filter(isPending);
        bar.replaceChildren();
        bar.hidden = !visible.length;
        for (const entry of visible) {
            const { snapshot } = entry;
            const row = template.content.firstElementChild.cloneNode(true);
            const span = row.querySelector('.chat-send-queue-item-text');
            const preview = [snapshot.inputValue, ...snapshot.attachments.map(item => item.name)].filter(Boolean).join(' · ');
            span.textContent = preview;
            span.title = preview;
            const file = snapshot.attachments.find(item => item.file?.type?.startsWith('image/'))?.file;
            if (file instanceof Blob) {
                const thumb = document.createElement('img');
                thumb.alt = '';
                const url = URL.createObjectURL(file);
                thumb.onload = thumb.onerror = () => URL.revokeObjectURL(url);
                thumb.src = url;
                span.before(thumb);
            }
            const status = row.querySelector('.chat-queue-status');
            if (entry.consent) status.textContent = '等待工具授权';
            else if (entry.failed) status.textContent = '等待重试';
            else if (entry === pending[0]) {
                status.textContent = `待发 ${pending.length}/${QUEUE_LIMIT}`;
                status.title = '当前回复完成后按顺序自动发送';
            }
            if (entry.consent && entry.restored) {
                row.dataset.chatTraceItem = 'mcp-consent';
                // 复用按钮，保留续接失败后的原请求重试句柄。
                entry.consentButtons ||= [['mcp-consent', '允许并继续'], ['mcp-skip', '直接回答']].map(([action, label]) => {
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = 'btn-secondary btn-xs';
                    button.textContent = label;
                    button.dataset.chatTraceAction = action;
                    button.dataset.chatTraceUserMessageId = String(entry.consent.messageId);
                    button.dataset.chatTraceRouteOverrides = JSON.stringify(entry.consent.routeOverrides);
                    return button;
                });
                status.after(...entry.consentButtons);
            } else if (entry.failed && entry === queue[0]) {
                const retry = document.createElement('button');
                retry.type = 'button';
                retry.className = 'btn-secondary btn-xs';
                retry.textContent = '重新发送';
                retry.addEventListener('click', () => {
                    const generations = window.Pivot.moduleApi('chat.generations');
                    if (generations.busy?.() || generations.waitingForConsent?.()) {
                        window.Pivot.legacy.showToast?.('请先结束当前回复或处理工具授权。', 'info');
                        return;
                    }
                    entry.failed = false;
                    void flushNextQueuedMessage();
                });
                status.after(retry);
            }
            row.querySelector('.chat-queue-remove').addEventListener('click', () => {
                const first = entry === queue[0];
                removeEntry(queue, entry);
                renderQueueBar();
                if (first) void flushNextQueuedMessage();
            });
            bindQueueMenu(row, queue, entry);
            bar.appendChild(row);
        }
        window.Pivot?.moduleApi?.('chat.uxInteractions')?.syncComposerBarsVisibility?.();
    }

    async function enqueuePendingMessage(text) {
        if (!currentSessionKey()) return false;
        const sendState = window.Pivot.moduleApi('chat.sendState');
        const snapshot = sendState.capture?.({ rawText: text });
        const pending = window.Pivot.moduleApi('chat.generations')?.pendingDraft?.();
        if (snapshot && pending) {
            const ids = new Set(pending.attachments.map(item => item.id));
            snapshot.attachments = snapshot.attachments.filter(item => !ids.has(item.id));
            if (snapshot.inputRevision === pending.inputRevision && snapshot.inputValue === pending.inputValue) {
                if (!snapshot.attachments.length) return false;
                snapshot.inputValue = snapshot.content = snapshot.quote = '';
            }
        }
        if (!snapshot || (!snapshot.content && !snapshot.attachments.length)) return false;
        const queue = getSessionQueue();
        if (queue.filter(isPending).length >= QUEUE_LIMIT) {
            window.Pivot?.legacy?.showToast?.(`待发送队列最多保留 ${QUEUE_LIMIT} 条消息`, 'warning');
            return false;
        }
        if (queue.some(entry => entry.storing)) return false;
        const entry = { snapshot, storing: true };
        queue.push(entry);
        window.Pivot.moduleApi('chat.continuity')?.rememberDraft?.(snapshot);
        const recovery = window.Pivot.moduleApi('chat.sendRecovery');
        if (recovery?.save && !await recovery.save(snapshot, true)) {
            removeEntry(queue, entry);
            renderQueueBar();
            return false;
        }
        if (!queue.includes(entry)) return false;
        entry.storing = false;
        sendState.consume(snapshot);
        renderQueueBar();
        window.Pivot?.legacy?.showToast?.('已加入待发送队列，当前回复完成后将自动发送', 'info');
        if (queue === getSessionQueue() && !window.Pivot.moduleApi('chat.generations').busy?.()) void flushNextQueuedMessage();
        return true;
    }

    function retryRestored(snapshot) {
        const next = getSessionQueue()[0];
        if (!next?.direct || !next.failed || !window.Pivot.moduleApi('chat.sendState').sameDraft(snapshot, next.snapshot)) return;
        next.failed = false;
        return flushNextQueuedMessage();
    }

    async function flushNextQueuedMessage() {
        const generations = window.Pivot.moduleApi('chat.generations');
        if (generations.busy?.() || generations.waitingForConsent?.()) return;
        const queue = getSessionQueue();
        const next = queue[0];
        if (!next || next.sending || next.failed || next.storing || next.editing || next.consent) return;
        // 发送中的队首仍负责串行和失败恢复，但立即从待发列表与可取消范围移除。
        next.sending = true;
        next.generation = null;
        renderQueueBar();
        let saved;
        try {
            saved = next.retry ? await next.retry() : await window.Pivot.legacy.sendMessage?.({
                snapshot: next.snapshot,
                recoverDraft: next.direct,
                onRequest: (retry, generation) => { next.retry = retry; next.generation = generation; }
            });
        } catch (error) {
            window.Pivot.legacy.showToast?.(error.message, 'warning');
        }
        next.sending = false;
        // 用户明确停止已接纳的回复时，问题已送达，不再提示重新发送。
        const finished = saved || (next.generation?.stopped && next.generation.userMessageId);
        next.generation = null;
        if (finished) removeEntry(queue, next);
        else if (!next.consent) next.failed = true;
        renderQueueBar();
        if (finished && queue === getSessionQueue()) void flushNextQueuedMessage();
        return saved;
    }

    function countPendingAttachments() {
        const list = window.Pivot?.legacy?.pendingAttachments;
        if (Array.isArray(list)) return list.length;
        const preview = document.getElementById('attachment-preview');
        if (!preview || preview.classList.contains('hidden')) return 0;
        return preview.querySelectorAll('.attachment-chip, .attachment-item, [data-attachment-id]').length;
    }

    function isLatestAssistantThinking() {
        const container = document.getElementById('message-container');
        if (!container) return false;
        const assistants = container.querySelectorAll('.message.assistant');
        const latest = assistants[assistants.length - 1];
        return Boolean(latest?.querySelector('.thought-block.thinking'));
    }

    function syncComposerState() {
        const input = document.getElementById('user-input');
        const wrapper = input?.closest('.input-wrapper') || document.querySelector('.chat-workspace-view .input-wrapper');
        const sendBtn = document.getElementById('send-btn');
        const meta = document.getElementById('chat-composer-meta');
        const status = document.getElementById('chat-composer-send-status');
        const shortcuts = document.getElementById('chat-scene-shortcuts');
        const raw = String(input?.value || '');
        const trimmedLength = raw.trim().length;
        const isEmpty = trimmedLength === 0 && countPendingAttachments() === 0;
        const generations = window.Pivot?.moduleApi?.('chat.generations');
        const isBusy = Boolean(generations?.busy?.());
        const phase = String(generations?.phase?.() || '');
        const isThinking = isBusy && phase === 'generating' && isLatestAssistantThinking();
        const activeTask = !isBusy ? window.Pivot?.moduleApi?.('chat.tasks')?.activeSummary?.() : null;
        const isActive = isBusy || Boolean(activeTask);

        sendBtn?.classList.toggle('is-send-empty', isEmpty);
        if (wrapper) {
            wrapper.classList.toggle('is-generating', isActive);
            wrapper.classList.toggle('is-thinking', isThinking);
            if (isBusy && phase) wrapper.dataset.generationPhase = phase;
            else if (activeTask) wrapper.dataset.generationPhase = 'task';
            else delete wrapper.dataset.generationPhase;
        }
        if (input) {
            if (!input.dataset.defaultPlaceholder) {
                input.dataset.defaultPlaceholder = input.getAttribute('placeholder') || '';
            }
            const nextPlaceholder = isBusy
                ? BUSY_PLACEHOLDER
                : activeTask
                    ? (/approval|waiting|needs_input|awaiting/.test(activeTask.status) ? '任务等待确认，请先处理上方提示…' : '任务执行中，可随时查看上方执行记录或停止任务…')
                    : input.dataset.defaultPlaceholder;
            if (input.getAttribute('placeholder') !== nextPlaceholder) {
                input.setAttribute('placeholder', nextPlaceholder);
            }
        }

        const statusText = SEND_PHASE_LABELS.get(phase) || '';
        if (status && status.textContent !== statusText) status.textContent = statusText;

        if (meta) {
            if (isBusy) {
                const liveLabel = isThinking
                    ? '正在深度思考'
                    : (BUSY_META_LABELS.get(phase) || '正在生成回复');
                meta.textContent = trimmedLength ? `${trimmedLength} 字 · Enter 排队` : liveLabel;
                meta.classList.add('is-active', 'is-generating-meta');
            } else if (activeTask) {
                meta.textContent = trimmedLength ? `${trimmedLength} 字` : (activeTask.label || '任务执行中');
                meta.classList.add('is-active', 'is-generating-meta');
            } else {
                meta.textContent = trimmedLength ? `${trimmedLength} 字` : isEmpty ? 'Enter 发送' : '';
                meta.classList.toggle('is-active', trimmedLength > 0);
                meta.classList.remove('is-generating-meta');
            }
        }

        if (shortcuts) {
            shortcuts.hidden = !isEmpty || isActive;
        }
    }

    function resizeComposerInput() {
        const input = document.getElementById('user-input');
        if (!input) return;
        input.style.height = 'auto';
        input.style.height = `${Math.min(Math.max(input.scrollHeight, 50), 240)}px`;
        syncComposerState();
    }

    function toggleMentionTrigger() {
        const input = document.getElementById('user-input');
        const menu = document.getElementById('chat-route-mention-menu');
        if (!input) return;
        closeSlashMenu();
        if (menu && !menu.hidden) {
            window.Pivot?.moduleApi?.('chat.autoRoute')?.closeMentionMenu?.();
            input.focus();
            return;
        }
        const current = String(input.value || '');
        if (!/(?:^|\s)@[^\s@]*$/u.test(current)) {
            const prefix = current && !/\s$/u.test(current) ? `${current} ` : current;
            input.value = `${prefix}@`;
            // 取消菜单只移除按钮刚插入的占位符，保留手输的 @ 和后续编辑。
            const inserted = input.value;
            const originalSession = window.Pivot.legacy.currentSessionId;
            input.addEventListener('keydown', event => {
                if (event.key !== 'Escape' || event.isComposing || menu?.hidden || input.value !== inserted || originalSession !== window.Pivot.legacy.currentSessionId) return;
                input.value = current;
                input.dispatchEvent(new Event('input', { bubbles: true }));
            }, { capture: true, once: true });
        }
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        window.Pivot?.legacy?.resizeUserInput?.();
    }

    function bindEvents() {
        const input = document.getElementById('user-input');
        input?.addEventListener('input', () => {
            void renderSlashMenu();
            syncComposerState();
        });
        input?.addEventListener('keydown', event => {
            if (event.isComposing || event.keyCode === 229) return;
            const slashMenu = document.getElementById('chat-slash-menu');
            if (slashMenu && !slashMenu.hidden) {
                const candidates = slashMenu._slashCandidates || [];
                if (event.key === 'Escape') {
                    event.preventDefault();
                    closeSlashMenu();
                    return;
                }
                if (event.key === 'ArrowDown' && candidates.length) {
                    event.preventDefault();
                    slashSelectedIndex = (slashSelectedIndex + 1) % candidates.length;
                    void renderSlashMenu({ force: getSlashQuery(input.value) === null });
                    return;
                }
                if (event.key === 'ArrowUp' && candidates.length) {
                    event.preventDefault();
                    slashSelectedIndex = (slashSelectedIndex - 1 + candidates.length) % candidates.length;
                    void renderSlashMenu({ force: getSlashQuery(input.value) === null });
                    return;
                }
                if (event.key === 'Enter' && !event.shiftKey && candidates.length) {
                    event.preventDefault();
                    event.stopImmediatePropagation();
                    applySlashTemplate(candidates[slashSelectedIndex] || candidates[0]);
                    return;
                }
            }

            const mentionMenu = document.getElementById('chat-route-mention-menu');
            if (event.key === 'Enter' && !event.shiftKey && (!mentionMenu || mentionMenu.hidden)) {
                const generations = window.Pivot?.moduleApi?.('chat.generations');
                if (generations?.busy?.()) {
                    event.preventDefault();
                    event.stopImmediatePropagation();
                    const phase = generations.phase?.();
                    if (phase === 'sending' || phase === 'generating') enqueuePendingMessage(input.value);
                }
            }
        }, true);

        document.getElementById('chat-mention-trigger-btn')?.addEventListener('click', () => {
            toggleMentionTrigger();
        });

        document.getElementById('chat-slash-trigger-btn')?.addEventListener('click', event => {
            event.stopPropagation();
            const slashMenu = document.getElementById('chat-slash-menu');
            if (slashMenu && !slashMenu.hidden) {
                closeSlashMenu();
                return;
            }
            window.Pivot?.moduleApi?.('chat.autoRoute')?.closeMentionMenu?.();
            void renderSlashMenu({ force: true });
            input?.focus();
        });

        document.getElementById('chat-scene-shortcuts')?.addEventListener('click', event => {
            const chip = event.target.closest?.('.chat-scene-chip');
            if (!chip) return;
            if (chip.dataset.sceneAction === 'mention') {
                toggleMentionTrigger();
                return;
            }
            const rawPrompt = chip.dataset.scenePrompt || '';
            if (!rawPrompt || !input) return;
            input.value = rawPrompt.replace(/\\n/g, '\n');
            input.focus();
            input.setSelectionRange(input.value.length, input.value.length);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            window.Pivot?.legacy?.resizeUserInput?.();
        });

        const attachmentPreview = document.getElementById('attachment-preview');
        if (attachmentPreview && typeof window.MutationObserver === 'function') {
            const observer = new window.MutationObserver(() => syncComposerState());
            observer.observe(attachmentPreview, { childList: true, attributes: true, attributeFilter: ['class'] });
        }

        document.addEventListener('keydown', event => {
            if (event.key !== 'Escape') return;
            const queueMenu = document.querySelector('.chat-queue-more[open]');
            if (queueMenu) {
                queueMenu.open = false;
                queueMenu.querySelector('summary').focus();
            }
            const slashMenu = document.getElementById('chat-slash-menu');
            if (slashMenu && !slashMenu.hidden) closeSlashMenu();
        });

        document.addEventListener('click', event => {
            for (const menu of document.querySelectorAll('.chat-queue-more[open]')) {
                if (!menu.contains(event.target)) menu.open = false;
            }
            const slashMenu = document.getElementById('chat-slash-menu');
            const slashTrigger = document.getElementById('chat-slash-trigger-btn');
            if (
                slashMenu
                && !slashMenu.hidden
                && !slashMenu.contains(event.target)
                && event.target !== input
                && !(slashTrigger && slashTrigger.contains(event.target))
            ) {
                closeSlashMenu();
            }
        });

        document.addEventListener('pivot:chat-session-updated', () => {
            void restoreQueue();
            closeSlashMenu();
            renderQueueBar();
            resizeComposerInput();
        });

        document.addEventListener('pivot:chat-generation-state', event => {
            if (event.detail?.busy === false) {
                flushNextQueuedMessage();
            }
            syncComposerState();
        });

        syncComposerState();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindEvents);
    } else {
        bindEvents();
    }

    window.Pivot?.exposeModule?.('chat.uxComposer', {
        discardQueue, waitForConsent, suspendQueuedConsent, finishConsent, confirmQueuedRequest, retryRestored,
        closeSlashMenu,
        enqueuePendingMessage,
        renderQueueBar,
        resizeComposerInput,
        syncComposerState,
        toggleMentionTrigger
    });
})();
