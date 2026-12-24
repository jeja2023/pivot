/* global apiFetch, API_BASE */
(function (scope) {
    'use strict';
    const api = name => scope.Pivot.moduleApi(name);
    const legacy = scope.Pivot.legacy;
    const { button, node, sandboxHost } = api('chat.presentationViewer');
    const { viewer } = api('chat.officeViewer');
    const { parse, formats } = api('chat.officeData');
    const mounted = new WeakMap();

    function init(card, language, source, data) {
        const format = formats[language];
        const owner = legacy.currentUser?.id;
        const sessionId = legacy.currentSessionId;
        const id = () => Number(card.closest('.message-content[data-message-id],.message[data-message-id]')?.dataset.messageId);
        const host = node('div', 'chat-office-host');
        card.append(host);
        const pre = card.querySelector('pre');
        const view = viewer(host, format, data.title, () => owner === legacy.currentUser?.id && sessionId === legacy.currentSessionId
            && card.dataset.chatOffice === language && card.contains(pre) && pre.querySelector('code')?.textContent === source);
        const { actions, area, notice, signal, valid } = view;
        view.show(data);
        mounted.set(card, view);
        const code = node('pre', 'chat-office-source');
        code.hidden = true;
        const toggle = button('查看源码', () => {
            area.hidden = !area.hidden;
            code.hidden = !area.hidden;
            code.textContent = area.hidden ? source : '';
            toggle.textContent = area.hidden ? '返回预览' : '查看源码';
        });
        view.box.insertBefore(code, actions);
        actions.append(toggle);
        const name = format.toUpperCase();
        const title = data.title + (data.title.toLowerCase().endsWith('.' + format) ? '' : '.' + format);
        let busy = false;
        async function deliver(local) {
            if (!valid() || busy) return;
            const messageId = id();
            if (!sessionId || !messageId) {
                notice.textContent = '请等待回复保存后再操作，或在原会话中打开文稿。';
                return;
            }
            const current = () => valid() && id() === messageId;
            busy = true;
            const buttons = Array.from(actions.querySelectorAll('button'));
            buttons.forEach(item => { item.disabled = true; });
            try {
                await view.exit();
                if (!current()) return;
                const action = local ? '保存到本机' : '下载';
                if (!await legacy.showConfirm('导出 ' + name + ' 文件', '由本站生成《' + data.title + '》并' + action + '？',
                    null, { confirmVariant: 'primary', confirmText: action })) {
                    notice.textContent = '已取消导出。';
                    return;
                }
                if (!current()) return;
                notice.textContent = '正在核对原回复并生成文件…';
                const response = await apiFetch(API_BASE + '/agents/chat-office-renditions', {
                    method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionId, messageId, source, language })
                });
                const result = await response.json().catch(() => ({}));
                if (!current()) return;
                if (!response.ok || !result.rendition?.id || result.rendition.format !== format) {
                    notice.textContent = result.error?.message || result.error || '生成文件失败，请刷新会话后重试。';
                    return;
                }
                const delivery = api('chat.codeDelivery');
                const submitted = await (local ? delivery.queueRenditionToDesktop : delivery.downloadRendition)(result.rendition, title, current);
                if (current()) notice.textContent = submitted ? (local ? '已提交本机保存请求。' : '已提交下载请求。') : '未提交文件，请重试。';
            } catch (_) {
                if (current()) notice.textContent = '导出未完成，请检查网络和文件权限后重试。';
            } finally {
                busy = false;
                buttons.forEach(item => { item.disabled = false; });
            }
        }
        if (scope.pivotDesktop?.getDeliveryStatus) actions.append(button('保存到本机', () => deliver(true)));
        actions.append(button('下载 ' + name, () => deliver(false), true));
        notice.textContent = format === 'docx' ? '分页和字体以下载文件为准。' : '按原值导出，公式仅作为文本保存。';
    }

    function render(root) {
        for (const card of root.querySelectorAll?.('[data-chat-office]') || []) {
            if (card.dataset.codePending === 'true' || mounted.get(card)?.valid()) continue;
            const language = card.dataset.chatOffice;
            const pre = card.querySelector('pre');
            if (!pre || !Object.hasOwn(formats, language)) continue;
            const source = pre.querySelector('code')?.textContent || '';
            const status = card.querySelector('[role="status"]');
            card.querySelector('.chat-office-host')?.remove();
            try {
                if (card.dataset.incomplete === 'true') throw new Error('文稿未接收完整，请重新生成。');
                const data = parse(source, formats[language]);
                pre.hidden = true;
                init(card, language, source, data);
                status?.remove();
            } catch (error) {
                pre.hidden = false;
                if (status) status.textContent = error.message;
            }
        }
    }

    async function sandbox(frame, file, name, current, download, format) {
        const { root, back } = sandboxHost(frame);
        const view = viewer(root, format, name, current);
        view.actions.append(back, button('下载 ' + format.toUpperCase(), async () => {
            try {
                await view.exit();
                if (view.valid()) await download(view.valid);
            } catch (_) { if (view.valid()) view.notice.textContent = '下载失败，请返回网页后重新生成。'; }
        }, true));
        view.notice.textContent = '正在本地读取文件…';
        back.focus({ preventScroll: true });
        try {
            const data = await api('chat.sandboxDocuments').read(file, format, view.signal);
            if (!view.valid()) return;
            view.show(data);
            view.notice.textContent = data.notice;
        } catch (_) {
            if (view.valid()) view.notice.textContent = '无法轻量预览该文件，请下载原文件查看或返回网页重新生成。';
        }
    }

    scope.Pivot.exposeModule('chat.office', { render, sandbox });
})(window);
