/* 从服务器读取历史回复，在独立窗口中按版本查看和对比。 */
(function initializeChatReplyVersions() {
    'use strict';

    let activeDialog;

    async function finishRegeneration({ sessionId, savedMessageId, messageId, viewing, owned }) {
        if (!savedMessageId) throw new Error('未收到已保存的新回复，仍可查看原回复。');
        if (viewing && document.body?.dataset.activeWorkspace === 'chat') {
            await window.Pivot.legacy.selectSession(sessionId, undefined, { targetMessageId: messageId });
        } else if (owned) {
            window.Pivot.legacy.showToast('重新回答已保存，可切回原会话查看。', 'info');
        }
    }

    function close() {
        activeDialog?.close();
        activeDialog?.remove();
        activeDialog = null;
    }

    function node(tag, className = '', content) {
        const element = document.createElement(tag);
        if (className) element.className = className;
        if (content) element.textContent = content;
        return element;
    }

    function createStopIcon() {
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('viewBox', '0 0 16 16');
        svg.setAttribute('width', '12');
        svg.setAttribute('height', '12');
        svg.setAttribute('aria-hidden', 'true');
        const rect = document.createElementNS(svgNS, 'rect');
        rect.setAttribute('x', '3.5');
        rect.setAttribute('y', '3.5');
        rect.setAttribute('width', '9');
        rect.setAttribute('height', '9');
        rect.setAttribute('rx', '2');
        rect.setAttribute('fill', 'currentColor');
        svg.append(rect);
        return svg;
    }

    function beginPreview({ editMessageId, replaceReplyId, snapshot, generation, statusHint = '' }) {
        const id = Number(editMessageId || replaceReplyId);
        if (!Number.isSafeInteger(id)) return;
        const target = document.querySelector(`#message-container .message.${editMessageId ? 'user' : 'assistant'}[data-message-id="${id}"]`);
        if (!target) return;
        if (replaceReplyId) window.Pivot.moduleApi('chat.messageEdit')?.closeForReply?.(target);
        const body = editMessageId && target.querySelector('.text-body');
        const original = body && Array.from(body.childNodes);
        const hidden = [];
        // 编辑成功会替换该提问之后的整个分支，提交前只暂时隐藏。
        if (body) {
            body.textContent = snapshot.content;
            target.classList.add('is-resending');
            for (let item = target.nextElementSibling; item; item = item.nextElementSibling) {
                if (item.matches('.message')) hidden.push(item);
            }
        } else hidden.push(target);
        hidden.forEach(item => item.classList.add('reply-suspended'));
        const row = node('div', 'message assistant reply-preview');
        const shell = node('div', 'message-content');
        const status = node('div', 'reply-progress');
        status.setAttribute('role', 'status');
        const initialTitle = String(statusHint || '').trim() || '正在生成回答…';
        const label = node('span', '', initialTitle);
        const stop = node('button', 'reply-stop-btn');
        stop.type = 'button';
        stop.append(createStopIcon(), node('span', '', '停止生成'));
        stop.onclick = () => {
            if (generation.sessionId === String(window.Pivot.legacy.currentSessionId)) {
                window.Pivot.moduleApi('chat.generations').stop();
            }
        };
        status.append(node('span', 'workspace-style-gate-spinner'), label);
        const header = node('div', 'reply-preview-header');
        header.append(status, stop);
        const lines = node('div', 'reply-skeleton');
        lines.setAttribute('aria-hidden', 'true');
        lines.append(node('i'), node('i'), node('i'));
        shell.append(header, lines);
        row.append(shell);
        if (body) target.after(row);
        else target.before(row);
        let follow;
        let releasePreview;
        const virtualizer = window.Pivot.moduleApi('chat.messageVirtualizer');
        // 原位重新生成也需要向虚拟列表登记预览行，否则滚动或窗口重排会误删预览节点。
        releasePreview = body
            ? virtualizer?.trackEditPreview?.(target, row, { placement: 'after', hideTail: true })
            : virtualizer?.trackEditPreview?.(target, row, { placement: 'before', hideTail: false });
        const hasLaterMessage = !body && Boolean((() => {
            for (let item = target.nextElementSibling; item; item = item.nextElementSibling) {
                if (item.matches('.message')) return true;
            }
            return false;
        })());
        if (body || !hasLaterMessage) {
            window.Pivot.legacy.scrollMessagesToBottom?.({ duration: 0 });
            // 首段正文、思考区或代码预览可能一次撑高数屏。用户主动上滑后由共享滚动模块暂停跟随。
            if (typeof ResizeObserver === 'function') {
                follow = new ResizeObserver(() => {
                    if (row.isConnected && generation.sessionId === String(window.Pivot.legacy.currentSessionId)) {
                        window.Pivot.moduleApi('chat.scroll')?.pinBottomNow?.();
                    }
                });
                follow.observe(row);
            }
        } else header.scrollIntoView({ block: 'nearest' });
        let partial = '';
        let started = false;
        return {
            mount(content, text) {
                text.replaceChildren();
                content.prepend(header, lines);
                shell.replaceWith(content);
            },
            status(message) {
                const next = String(message || '').trim();
                if (!next || started) return;
                if (statusHint && next === '正在处理请求，请稍候…') return;
                if (label.textContent !== next) label.textContent = next;
            },
            stream(text) {
                if (!started) {
                    lines.remove();
                    started = true;
                }
                const title = /^\s*<(think|thought|thinking)\b/i.test(text) && !/<\/(think|thought|thinking)>/i.test(text)
                    ? '正在思考…' : '正在生成回答…';
                if (label.textContent !== title) label.textContent = title;
            },
            stop(text) { partial = text; },
            finish(saved) {
                follow?.disconnect();
                releasePreview?.();
                hidden.forEach(item => item.classList.remove('reply-suspended'));
                target.classList.remove('is-resending');
                if (body && !saved) body.replaceChildren(...original);
                if (!saved && partial.trim() && generation.stopped && row.isConnected) {
                    const details = node('details', 'reply-interrupted');
                    details.append(node('summary', '', '已停止生成，查看未保存的内容'), node('div', 'text-body', partial));
                    row.replaceWith(details);
                } else row.remove();
            }
        };
    }

    async function open(trigger, showCandidates = false) {
        const message = trigger.closest('.message.assistant');
        const sessionId = String(window.Pivot.legacy.currentSessionId || '');
        if (!sessionId || !message?.dataset.messageId) return;
        close();
        const dialog = node('dialog', 'workspace-modal chat-reply-versions-dialog');
        dialog.setAttribute('aria-label', '回答版本');
        const header = node('header', 'workspace-modal-header');
        const dismiss = node('button', 'btn-secondary btn-danger-outline workspace-modal-close', '关闭');
        dismiss.type = 'button';
        dismiss.addEventListener('click', close);
        header.append(node('h3', '', '回答版本'), dismiss);
        const body = node('div', 'workspace-modal-body');
        const status = node('p', '', '正在读取回答版本…');
        status.setAttribute('role', 'status');
        body.appendChild(status);
        dialog.append(header, body);
        document.body.appendChild(dialog);
        activeDialog = dialog;
        const abort = new AbortController();
        const workspace = trigger.closest('.chat-workspace-view');
        const messages = message.closest('.message-container');
        const centerDialog = () => {
            if (!workspace || !messages) return;
            const area = workspace.getBoundingClientRect();
            const content = messages.getBoundingClientRect();
            dialog.style.setProperty('--reply-versions-left', `${content.left}px`);
            dialog.style.setProperty('--reply-versions-right', `${window.innerWidth - content.right}px`);
            dialog.style.setProperty('--reply-versions-top', `${area.top}px`);
            dialog.style.setProperty('--reply-versions-bottom', `${window.innerHeight - area.bottom}px`);
        };
        const layoutObserver = new ResizeObserver(centerDialog);
        if (workspace) layoutObserver.observe(workspace);
        if (messages) layoutObserver.observe(messages);
        window.addEventListener('resize', centerDialog);
        centerDialog();
        dialog.addEventListener('close', () => {
            abort.abort();
            layoutObserver.disconnect();
            window.removeEventListener('resize', centerDialog);
            if (activeDialog === dialog) activeDialog = null;
            dialog.remove();
            if (trigger.isConnected) trigger.focus({ preventScroll: true });
        }, { once: true });
        dialog.showModal();

        async function loadPage(beforeRevision = null) {
            const api = window.Pivot.legacy.API_BASE || '/api';
            const cursor = beforeRevision == null ? '' : `?beforeRevision=${encodeURIComponent(beforeRevision)}`;
            const response = await window.Pivot.legacy.apiFetch(`${api}/sessions/${encodeURIComponent(sessionId)}/messages/${message.dataset.messageId}/versions${cursor}`, { signal: abort.signal });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || '读取回答版本失败，请稍后重试。');
            return data;
        }

        try {
            const data = await loadPage();
            if (activeDialog !== dialog) return;
            const versions = data.versions || [];
            if (!versions.length) throw new Error('当前回复暂无可用版本。');
            const openCandidates = () => renderCandidates(body, sessionId, message.dataset.messageId, abort.signal,
                () => renderVersions(body, versions, loadPage, data.nextBeforeRevision, {}, openCandidates));
            if (showCandidates) openCandidates();
            else renderVersions(body, versions, loadPage, data.nextBeforeRevision, {}, openCandidates);
        } catch (error) {
            if (activeDialog === dialog) status.textContent = error.message || '读取回答版本失败，请稍后重试。';
        }
    }

    function renderComparisonPanels(panels, entries, label, action = () => null) {
        panels.classList.toggle('is-comparing', entries.length > 1);
        panels.replaceChildren(...entries.map(entry => {
            const article = node('article', 'chat-reply-version-panel');
            const content = node('div', 'message-content');
            const text = String(entry.content || '').replace(/<(thought|think|thinking)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '').trim();
            window.Pivot.legacy.PivotSafeHtml.setHtml(content, window.Pivot.legacy.renderMarkdown(text));
            article.append(node('h3', '', label(entry)), content);
            const control = action(entry);
            if (control) article.append(control);
            return article;
        }));
    }

    function renderVersions(body, versions, loadPage, nextBeforeRevision, selection = {}, openCandidates) {
        const controls = node('div', 'modal-form-grid chat-reply-version-controls');
        const displayedVersion = node('select', 'form-input');
        displayedVersion.setAttribute('aria-label', '选择回答版本');
        const comparisonVersion = node('select', 'form-input');
        comparisonVersion.setAttribute('aria-label', '选择对比版本');
        comparisonVersion.append(new Option('选择对比版本', ''));
        const latest = versions.at(-1).revision;
        const label = version => [`版本 ${version.revision + 1}${version.revision === latest ? '（当前）' : ''}`, version.modelName].filter(Boolean).join(' · ');
        versions.forEach(version => {
            displayedVersion.append(new Option(label(version), version.revision));
            comparisonVersion.append(new Option(label(version), version.revision));
        });
        displayedVersion.value = selection.primary || String(latest);
        comparisonVersion.value = selection.comparison || '';
        for (const [select, title] of [[displayedVersion, '回答版本'], [comparisonVersion, '对比版本']]) {
            const field = node('label', 'modal-form-field');
            field.append(node('span', 'modal-form-label', title), select);
            controls.appendChild(field);
        }
        if (nextBeforeRevision != null) {
            const more = node('button', 'btn-secondary', '加载更早版本');
            more.type = 'button';
            more.classList.add('btn-sm');
            more.addEventListener('click', async () => {
                more.disabled = true;
                try {
                    const next = await loadPage(nextBeforeRevision);
                    if (!body.isConnected) return;
                    const merged = new Map([...versions, ...next.versions].map(item => [item.revision, item]));
                    renderVersions(body, [...merged.values()].sort((a, b) => a.revision - b.revision), loadPage, next.nextBeforeRevision,
                        { primary: displayedVersion.value, comparison: comparisonVersion.value }, openCandidates);
                    body.querySelector('select')?.focus();
                } catch (error) {
                    if (body.isConnected) window.Pivot.legacy.showToast(error.message || '无法加载更早版本。', 'error');
                } finally {
                    more.disabled = false;
                }
            });
            controls.appendChild(more);
        }
        const candidates = node('button', 'btn-secondary btn-sm', '双模型候选');
        candidates.type = 'button';
        candidates.addEventListener('click', openCandidates);
        controls.append(candidates);
        const panels = node('div', 'chat-reply-version-panels');
        const render = () => {
            const primary = versions.find(version => String(version.revision) === displayedVersion.value);
            for (const option of comparisonVersion.options) option.disabled = option.value === displayedVersion.value;
            if (comparisonVersion.value === displayedVersion.value) comparisonVersion.value = '';
            const compared = versions.find(version => String(version.revision) === comparisonVersion.value);
            renderComparisonPanels(panels, [primary, compared].filter(Boolean), label);
        };
        displayedVersion.addEventListener('change', render);
        comparisonVersion.addEventListener('change', render);
        body.replaceChildren(controls, panels);
        render();
    }

    function renderCandidates(body, sessionId, messageId, signal, back) {
        const legacy = window.Pivot.legacy;
        const models = (legacy._cachedModels || []).filter(model => Number(model.is_enabled ?? 1)
            && window.Pivot.moduleApi('chat.ui')?.isSelectableModelForCurrentUser?.(model) !== false);
        const api = `${legacy.API_BASE || '/api'}/sessions/${encodeURIComponent(sessionId)}/messages/${messageId}/candidates`;
        const top = node('div', 'modal-form-grid chat-reply-version-controls');
        const status = node('p', '', '正在读取候选…');
        status.setAttribute('role', 'status');
        const panels = node('div', 'chat-reply-version-panels');
        const choices = [0, 1].map(index => {
            const field = node('label', 'modal-form-field');
            const select = node('select', 'form-input');
            for (const model of models) select.append(new Option(model.name || model.model_name, model.id));
            select.selectedIndex = Math.min(index, models.length - 1);
            field.append(node('span', 'modal-form-label', `模型 ${index + 1}`), select);
            top.append(field);
            return select;
        });
        const generate = node('button', 'btn-primary btn-sm', '生成两份候选');
        const returnButton = node('button', 'btn-secondary btn-sm', '回答版本');
        generate.type = returnButton.type = 'button';
        generate.disabled = models.length < 2;
        returnButton.addEventListener('click', back);
        top.append(generate, returnButton);
        body.replaceChildren(top, status, panels);
        const visible = () => !signal.aborted && panels.isConnected && String(legacy.currentSessionId) === sessionId;
        let refreshId = 0;

        function showCandidates(rows) {
            const button = candidate => {
                const use = node('button', 'btn-primary btn-sm', '采用这份回答');
                use.type = 'button';
                use.disabled = !candidate.available;
                use.addEventListener('click', async () => {
                    use.disabled = true;
                    try {
                        const response = await legacy.apiFetch(`${api}/${encodeURIComponent(candidate.id)}/select`, { method: 'POST', signal });
                        const data = await response.json();
                        if (!response.ok) throw new Error(data.error || '无法采用候选回答。');
                        if (!visible()) return;
                        close();
                        await legacy.selectSession(sessionId, undefined, { targetMessageId: messageId });
                    } catch (error) {
                        if (visible()) status.textContent = error.message || '应用候选失败，请重试。';
                        use.disabled = !candidate.available;
                    }
                });
                return use;
            };
            renderComparisonPanels(panels, rows, candidate => candidate.modelName || '候选回答', button);
        }

        async function refresh(selectedIds = []) {
            const current = ++refreshId;
            const response = await legacy.apiFetch(api, { signal });
            const data = await response.json();
            if (!visible() || current !== refreshId) return;
            if (!response.ok) throw new Error(data.error || '读取候选失败。');
            const candidates = data.candidates || [];
            const shown = selectedIds.length ? selectedIds.map(id => candidates.find(row => row.id === id)).filter(Boolean) : candidates.slice(0, 2);
            showCandidates(shown);
            status.textContent = shown.length ? '选择一份候选作为当前回复。' : (models.length < 2 ? '需要两个可用模型才能生成候选。' : '请选择两个不同模型。');
        }

        generate.addEventListener('click', async () => {
            const modelIds = choices.map(select => select.value);
            if (modelIds[0] === modelIds[1]) { status.textContent = '请选择两个不同模型。'; return; }
            if (window.Pivot.moduleApi('chat.generations')?.busy?.()) { status.textContent = '请等待当前回答结束。'; return; }
            refreshId++;
            generate.disabled = returnButton.disabled = true;
            panels.replaceChildren();
            choices.forEach(item => { item.disabled = true; });
            try {
                const savedIds = [];
                for (const [index, modelId] of modelIds.entries()) {
                    if (!visible()) return;
                    status.textContent = `正在生成模型 ${index + 1} 的候选…`;
                    const id = await legacy.sendMessage({ regenerate: true, replaceReplyId: messageId, overrideModelId: modelId, candidateReply: true });
                    if (id) savedIds.push(id);
                }
                if (!visible()) return;
                await refresh(savedIds);
                if (savedIds.length < 2) status.textContent = `已保存 ${savedIds.length} 份新候选，生成失败的模型可重试。`;
            } catch (error) {
                if (visible()) status.textContent = error.message || '生成候选失败，请重试。';
            } finally {
                generate.disabled = returnButton.disabled = false;
                choices.forEach(item => { item.disabled = false; });
            }
        });
        void refresh().catch(error => { if (visible()) status.textContent = error.message; });
    }

    document.addEventListener('click', event => {
        const trigger = event.target.closest?.('[data-reply-versions]');
        if (trigger) void open(trigger);
    });
    document.addEventListener('pivot:chat-session-changing', close);
    document.addEventListener('pivot:app-shown', close);
    window.addEventListener('pagehide', close);
    window.Pivot.exposeModule('chat.replyVersions', { beginPreview, finishRegeneration, openCandidates: trigger => open(trigger, true) });
})();
