/* 对话分享和知识库草稿共用的内容范围选择。 */
(() => {
    'use strict';

    function mount({ panel, sessionId, title, replyId, knowledge, api, current, status, onSaved, onSaving, handleError }) {
        const form = document.getElementById('chat-content-picker').content.firstElementChild.cloneNode(true);
        const input = form.querySelector('.form-input');
        const options = form.querySelector('fieldset');
        const list = form.querySelector('.chat-round-list');
        const preview = form.querySelector('.chat-scope-preview');
        const summary = form.querySelector('[role="status"]');
        const more = form.querySelector('[data-picker-more]');
        const submit = form.querySelector('[type="submit"]');
        const selected = new Map();
        const path = `/sessions/${encodeURIComponent(sessionId)}`;
        let total = null;
        let reply = null;
        let before = null;
        let saving = false;
        let loading = false;
        form.querySelector('[data-picker-label]').textContent = knowledge ? '草稿标题' : '接收者登录账号';
        input.placeholder = knowledge ? '输入知识库草稿标题' : '输入对方的登录账号';
        input.maxLength = knowledge ? 255 : 100;
        if (knowledge) input.value = (title || '对话知识草稿').slice(0, 255);
        submit.textContent = knowledge ? '保存草稿' : '创建只读分享';
        options.hidden = Boolean(replyId);
        form.elements.scope.value = knowledge ? 'all' : 'rounds';
        panel.replaceChildren(form);

        function selection() {
            if (replyId) return reply && { scope: 'reply', messageIds: [reply.id], revisions: { [reply.id]: reply.revision } };
            if (form.elements.scope.value === 'all') {
                return total?.snapshot && total.messages ? { scope: 'all', snapshot: total.snapshot } : null;
            }
            const ids = new Set();
            const revisions = {};
            for (const round of selected.values()) {
                for (const id of round.messageIds) {
                    ids.add(id);
                    revisions[id] = round.revisions[id];
                }
            }
            if (!ids.size || ids.size > total?.limit) return null;
            return { scope: 'rounds', messageIds: [...ids], revisions };
        }

        function update() {
            const all = !replyId && form.elements.scope.value === 'all';
            const chosen = selection();
            list.hidden = Boolean(replyId) || all || list.childElementCount === 1;
            preview.hidden = !replyId && !all;
            if (replyId) {
                preview.textContent = reply ? reply.preview || '该回复没有可预览的文字。' : '';
                summary.textContent = '单条回复 · 不含提问和其他消息';
            } else if (all) {
                preview.textContent = total?.tooLarge ? '会话过长，请指定轮次分批操作。'
                    : !total ? '' : !total.messages ? '当前会话暂无可用消息。'
                        : `包含当前会话的全部提问和回复，共 ${total.rounds} 轮、${total.messages} 条消息。`;
                summary.textContent = '附件仅保留文件名';
            } else {
                summary.textContent = !chosen && selected.size ? '选择过多，请分批操作。'
                    : `已选 ${selected.size} 轮，共 ${chosen?.messageIds.length || 0} 条消息`;
            }
            submit.disabled = loading || saving || !chosen || !input.value.trim();
            more.disabled = loading || saving;
        }

        function appendRound(round) {
            const option = document.createElement('label');
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.disabled = !round.available;
            const number = document.createElement('span');
            number.textContent = `第 ${round.number} 轮`;
            const text = document.createElement('span');
            text.textContent = (round.preview || '附件或空白提问') + (round.available ? '' : ' · 来源不可用');
            checkbox.addEventListener('change', () => {
                if (checkbox.checked) selected.set(round.messageIds[0], round);
                else selected.delete(round.messageIds[0]);
                update();
            });
            option.append(checkbox, number, text);
            list.insertBefore(option, more);
        }

        async function load() {
            if (loading) return;
            loading = true;
            status.textContent = before ? '正在加载更早的轮次…' : '正在读取对话…';
            update();
            try {
                const params = replyId ? '?replyId=' + encodeURIComponent(replyId) : before ? '?before=' + encodeURIComponent(before) : '';
                const page = await api(path + '/share-rounds' + params);
                if (!current()) return;
                if (replyId) reply = page.reply;
                else {
                    if (!before) total = page.summary;
                    for (const round of page.rounds) appendRound(round);
                    before = page.nextBefore;
                    more.hidden = !before;
                }
                status.textContent = !replyId && !total?.rounds && !total?.tooLarge ? '当前会话暂无可选轮次。' : '';
            } catch (error) {
                if (current()) handleError(error);
            } finally {
                loading = false;
                update();
            }
        }

        more.addEventListener('click', load);
        options.addEventListener('change', update);
        input.addEventListener('input', update);
        form.addEventListener('submit', async event => {
            event.preventDefault();
            const chosen = selection();
            const value = input.value.trim();
            if (!current() || saving || loading || !chosen || !value) return;
            const data = knowledge ? { ...chosen, sessionId, title: value } : { ...chosen, recipient: value };
            saving = true;
            onSaving?.(true);
            input.disabled = options.disabled = true;
            list.inert = true;
            update();
            status.textContent = knowledge ? '正在保存草稿…' : '正在创建只读分享…';
            try {
                await api(knowledge ? '/knowledge/drafts/from-chat' : path + '/shares', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
                });
                if (current()) onSaved();
            } catch (error) {
                if (current()) handleError(error);
            } finally {
                saving = false;
                onSaving?.(false);
                input.disabled = options.disabled = false;
                list.inert = false;
                update();
            }
        });
        void load();
    }

    window.Pivot.exposeModule('chat.contentPicker', { mount });
})();
