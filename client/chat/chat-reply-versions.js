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

    function node(tag, className, content) {
        const element = document.createElement(tag);
        if (className) element.className = className;
        if (content) element.textContent = content;
        return element;
    }

    async function open(trigger) {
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
            renderVersions(body, versions, loadPage, data.nextBeforeRevision);
        } catch (error) {
            if (activeDialog === dialog) status.textContent = error.message || '读取回答版本失败，请稍后重试。';
        }
    }

    function renderVersions(body, versions, loadPage, nextBeforeRevision, selection = {}) {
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
                        { primary: displayedVersion.value, comparison: comparisonVersion.value });
                    body.querySelector('select')?.focus();
                } catch (error) {
                    if (body.isConnected) window.Pivot.legacy.showToast(error.message || '无法加载更早版本。', 'error');
                } finally {
                    more.disabled = false;
                }
            });
            controls.appendChild(more);
        }
        const panels = node('div', 'chat-reply-version-panels');
        const render = () => {
            const primary = versions.find(version => String(version.revision) === displayedVersion.value);
            for (const option of comparisonVersion.options) option.disabled = option.value === displayedVersion.value;
            if (comparisonVersion.value === displayedVersion.value) comparisonVersion.value = '';
            const compared = versions.find(version => String(version.revision) === comparisonVersion.value);
            panels.classList.toggle('is-comparing', Boolean(compared));
            panels.replaceChildren(...[primary, compared].filter(Boolean).map(version => {
                const article = node('article', 'chat-reply-version-panel');
                const content = node('div', 'message-content');
                // 历史预览只渲染正文。引用的可见性已在服务端随版本重新核验。
                const text = String(version.content || '').replace(/<(thought|think|thinking)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '').trim();
                window.Pivot.legacy.PivotSafeHtml.setHtml(content, window.Pivot.legacy.renderMarkdown(text));
                article.append(node('h3', '', label(version)), content);
                return article;
            }));
        };
        displayedVersion.addEventListener('change', render);
        comparisonVersion.addEventListener('change', render);
        body.replaceChildren(controls, panels);
        render();
    }

    document.addEventListener('click', event => {
        const trigger = event.target.closest?.('[data-reply-versions]');
        if (trigger) void open(trigger);
    });
    document.addEventListener('pivot:chat-session-changing', close);
    document.addEventListener('pivot:app-shown', close);
    window.addEventListener('pagehide', close);
    window.Pivot.exposeModule('chat.replyVersions', { finishRegeneration });
})();
