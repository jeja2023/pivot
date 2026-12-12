/* 会话分支、选定轮次共享及收件箱。 */
(() => {
    'use strict';
    const legacy = window.Pivot.legacy;
    const inbox = document.getElementById('chat-inbox-btn');
    let inboxRequest = 0;
    let activeDialog = null;

    function showInboxDot(hasNew) {
        if (!inbox) return;
        inbox.querySelector('.sidebar-inbox-dot').hidden = !hasNew;
        if (hasNew) inbox.setAttribute('aria-description', '有新分享');
        else inbox.removeAttribute('aria-description');
    }

    async function refreshInbox() {
        const request = ++inboxRequest;
        const userId = legacy.currentUser?.id;
        if (!inbox || !userId || document.hidden) return;
        try {
            const response = await legacy.apiFetch(`${legacy.API_BASE || '/api'}/chat-shares/inbox`);
            if (!response.ok) return;
            const data = await response.json();
            if (request === inboxRequest && userId === legacy.currentUser?.id) showInboxDot(data.hasNew);
        } catch (_) { /* 连接恢复或页面重新可见时补查。 */ }
    }

    function node(tag, className, text) {
        const element = document.createElement(tag);
        if (className) element.className = className;
        if (text) element.textContent = text;
        return element;
    }

    function button(label, run, className = 'btn-secondary btn-sm') {
        const element = node('button', className, label);
        element.type = 'button';
        element.addEventListener('click', run);
        return element;
    }

    function openDialog(trigger, title) {
        activeDialog?.close();
        const dialog = node('dialog', 'workspace-modal chat-history-dialog');
        dialog.setAttribute('aria-label', title);
        const header = node('header', 'workspace-modal-header');
        const close = button('关闭', () => dialog.close(), 'btn-secondary btn-danger-outline workspace-modal-close');
        header.append(node('h3', '', title), close);
        const body = node('div', 'workspace-modal-body');
        const controller = new AbortController();
        const status = node('p', '', '');
        status.setAttribute('role', 'status');
        dialog.append(header, body, status);
        document.body.append(dialog);
        activeDialog = dialog;
        dialog.addEventListener('close', () => {
            controller.abort();
            dialog.remove();
            if (activeDialog === dialog) {
                activeDialog = null;
                if (trigger?.isConnected && !trigger.closest('.collapsed, .hidden')) trigger.focus({ preventScroll: true });
            }
        }, { once: true });
        dialog.showModal();
        const api = async (path, options = {}) => {
            const response = await legacy.apiFetch(`${legacy.API_BASE || '/api'}${path}`, { ...options, signal: controller.signal });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.error || '操作失败，请稍后重试。');
            return data;
        };
        const handleError = error => {
            if (dialog.open && error.name !== 'AbortError') status.textContent = error.message || '操作失败，请稍后重试。';
        };
        return { dialog, body, status, api, handleError };
    }

    function sessionPath(sessionId) { return `/sessions/${encodeURIComponent(sessionId)}`; }

    function openBranches(trigger, sessionId) {
        if (!sessionId) return;
        const { dialog, body, status, api, handleError } = openDialog(trigger, '会话分支');
        const rows = new Map();
        const list = node('ul', 'chat-history-list');
        const more = button('加载更多分支', () => void load(next));
        body.append(list, more);
        more.hidden = true;
        let next = null;
        function selectBranch(id, title, options) {
            dialog.close();
            if (window.matchMedia('(max-width: 720px)').matches) {
                window.Pivot.moduleApi('chat.sidebar').setChatSidebarDrawerOpen(false, { persist: false });
            }
            void legacy.selectSession(id, title, options);
        }
        function renderTree(parent, items) {
            for (const item of items) {
                const li = node('li');
                const target = button(item.title || '未命名会话', () => selectBranch(item.id, item.title));
                if (item.id === sessionId) target.setAttribute('aria-current', 'page');
                li.append(target);
                if (item.parent_session_id || Number(item.source_round)) {
                    const label = Number(item.source_round) ? `源会话第 ${item.source_round} 轮` : '源轮次';
                    if (item.source_active && item.forked_from_message_id) {
                        li.append(button(label, () => {
                            selectBranch(item.parent_session_id, undefined, { targetMessageId: item.forked_from_message_id });
                        }, 'btn-secondary btn-xs'));
                    } else li.append(node('span', '', label + ' · 来源不可用'));
                }
                parent.append(li);
                const children = [...rows.values()].filter(branch => branch.parent_session_id === item.id);
                if (children.length) {
                    const nested = node('ul', 'chat-history-list');
                    li.append(nested);
                    renderTree(nested, children);
                }
            }
        }
        async function load(after = null) {
            status.textContent = '正在读取分支…';
            more.disabled = true;
            try {
                const page = await api(`${sessionPath(sessionId)}/branches${after ? '?after=' + encodeURIComponent(after) : ''}`);
                if (!dialog.open) return;
                for (const row of page.branches) rows.set(row.id, row);
                next = page.nextAfter;
                more.hidden = !next;
                list.replaceChildren();
                renderTree(list, [...rows.values()].filter(row => !rows.has(row.parent_session_id)));
                status.textContent = rows.size > 1 ? '' : '当前会话暂无其他分支。';
            } catch (error) { handleError(error); }
            finally { more.disabled = false; }
        }
        void load();
    }

    function openKnowledge(trigger, sessionId, title, replyId, onSaved) {
        if (!sessionId) return;
        const { dialog, body, status, api, handleError } = openDialog(trigger, '沉淀至知识库');
        window.Pivot.moduleApi('chat.contentPicker').mount({
            panel: body, sessionId, title, replyId, knowledge: true, api, status, handleError,
            current: () => dialog.open,
            onSaved() {
                dialog.close();
                legacy.showToast?.('已保存到知识库草稿，可在知识库工作台查看。', 'success');
                onSaved?.();
            }
        });
    }

    function openShares(trigger, sessionId, title, replyId) {
        const { dialog, body, status, api, handleError } = openDialog(trigger, sessionId ? '对话分享' : '收到的分享');
        const tabs = node('div', 'tab-switcher-mini');
        const panel = node('div', 'chat-history-panel');
        if (sessionId) {
            const caption = node('p', 'chat-history-title', title || '新对话');
            caption.title = caption.textContent;
            body.append(caption, tabs);
        }
        body.append(panel);
        let currentTab = '';
        let view = 0;

        function createPage(token) {
            window.Pivot.moduleApi('chat.contentPicker').mount({
                panel, sessionId, title, replyId, api, status, handleError,
                current: () => view === token && dialog.open,
                onSaving(saving) {
                    for (const tab of tabs.children) tab.disabled = saving;
                },
                onSaved() {
                    switchTab('sent');
                    status.textContent = '只读分享已创建。';
                }
            });
        }

        async function showShare(id) {
            const token = ++view;
            try {
                const share = await api(`/chat-shares/${encodeURIComponent(id)}`);
                if (view !== token || !dialog.open) return;
                const heading = node('h4', 'chat-share-heading', share.title);
                const back = button('返回列表', () => switchTab(currentTab));
                const save = button('建立知识库草稿', async () => {
                    save.disabled = true;
                    try {
                        await api('/knowledge/drafts/from-chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ shareId: id }) });
                        status.textContent = '已保存到知识库草稿。';
                    } catch (error) { handleError(error); }
                    finally { save.disabled = false; }
                });
                const toolbar = node('div', 'chat-share-toolbar');
                toolbar.append(back, save);
                panel.replaceChildren(toolbar, heading);
                body.scrollTop = 0;
                back.focus({ preventScroll: true });
                for (const row of share.messages) {
                    const article = node('article', 'chat-reply-version-panel');
                    const label = row.role === 'assistant' ? `助手 · 版本 ${Number(row.revision) + 1}` : '用户';
                    const content = node('div', 'message-content');
                    legacy.PivotSafeHtml.setHtml(content, legacy.renderMarkdown(row.content || ''));
                    article.append(node('h4', '', label), content);
                    for (const [index, key] of row.citationKeys.entries()) {
                        const link = node('a', 'btn-secondary btn-xs', `资料引用 ${index + 1}`);
                        link.href = `${legacy.API_BASE || '/api'}/knowledge/citations/${encodeURIComponent(key)}`;
                        link.target = '_blank';
                        link.rel = 'noopener noreferrer';
                        article.append(link);
                    }
                    panel.append(article);
                }
                status.textContent = '';
            } catch (error) { if (view === token) handleError(error); }
        }

        function showList(tab, token) {
            const list = node('ul', 'chat-share-list');
            const more = button('加载更多分享', () => void load(before));
            more.hidden = true;
            panel.replaceChildren(list, more);
            let before = null;
            async function load(cursor = null) {
                more.disabled = true;
                try {
                    const params = new URLSearchParams(tab === 'sent' ? { sessionId } : {});
                    if (cursor) params.set('before', cursor);
                    const page = await api(`/chat-shares?${params}`);
                    if (view !== token || !dialog.open) return;
                    before = page.nextBefore;
                    more.hidden = !before;
                    for (const item of page.items) {
                        const li = node('li');
                        const label = `${item.owned ? '发给' : '来自'} ${item.other_user}`;
                        const read = button('', () => void showShare(item.id), 'btn-secondary chat-share-record');
                        const date = new Date(item.created_at).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
                        read.append(node('span', '', label), node('small', '', `${date} · ${item.message_count} 条消息`));
                        read.disabled = Boolean(item.revoked_at);
                        li.append(read);
                        if (item.revoked_at) li.append(node('span', 'chat-share-state', '已撤销'));
                        else if (!item.owned) li.append(button('查看', () => void showShare(item.id)));
                        if (item.owned && !item.revoked_at) {
                            const revoke = button('撤销分享', async () => {
                                revoke.disabled = true;
                                try {
                                    await api(`/chat-shares/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
                                    if (dialog.open && view === token) switchTab('sent');
                                } catch (error) { handleError(error); revoke.disabled = false; }
                            }, 'btn-secondary btn-danger-outline btn-xs');
                            li.append(revoke);
                        }
                        list.append(li);
                    }
                    if (!cursor) {
                        status.textContent = '';
                        if (!page.items.length) {
                            const received = tab === 'received';
                            const empty = node('div', 'chat-share-empty');
                            empty.setAttribute('role', 'status');
                            empty.append(node('strong', '', received ? '还没有收到分享' : '尚未分享此对话'),
                                node('p', '', received ? '其他人分享给你的对话会显示在这里。' : '创建只读分享后，可在这里查看或撤销。'));
                            panel.replaceChildren(empty);
                        }
                    }
                    if (tab === 'received') {
                        const ids = page.items.filter(item => item.unseen).map(item => item.id);
                        if (ids.length) {
                            await api('/chat-shares/inbox', {
                                method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids })
                            });
                        }
                        void refreshInbox();
                    }
                } catch (error) { handleError(error); }
                finally { more.disabled = false; }
            }
            void load();
        }

        const available = sessionId ? [['create', '新建分享'], ['sent', '已发出']] : [];
        function switchTab(tab) {
            currentTab = tab;
            body.scrollTop = 0;
            status.textContent = '正在加载…';
            const token = ++view;
            for (const item of tabs.children) {
                const active = item.dataset.tab === tab;
                item.classList.toggle('active', active);
                item.setAttribute('aria-pressed', String(active));
            }
            if (tab === 'create') void createPage(token);
            else showList(tab, token);
        }
        for (const [id, label] of available) {
            const tab = button(label, () => { if (currentTab !== id) switchTab(id); }, 'tab-btn-mini');
            tab.dataset.tab = id;
            tabs.append(tab);
        }
        switchTab(sessionId ? 'create' : 'received');
    }

    window.Pivot.exposeModule('chat.history', { openBranches, openShares, openKnowledge });
    inbox?.addEventListener('click', () => openShares(inbox));
    document.addEventListener('pivot:chat-session-changing', () => activeDialog?.close());
    document.addEventListener('pivot:app-shown', () => {
        activeDialog?.close();
        showInboxDot(false);
        void refreshInbox();
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) void refreshInbox(); });
    window.Pivot.moduleApi('chat.tasks')?.subscribe?.(type => {
        if (['connected', 'realtime.resync', 'chat.inbox_changed'].includes(type)) void refreshInbox();
    });
})();
