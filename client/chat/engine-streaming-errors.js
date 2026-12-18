(function () {
    'use strict';

    function escapeErrorHtml(value) {
        return String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    async function readChatErrorMessage(response) {
        const fallback = `服务器拒绝 (${response.status})`;
        const responseType = response.headers.get('content-type') || '';
        try {
            if (responseType.includes('application/json')) {
                const data = await response.json();
                const message = data.error?.message || data.error || data.message;
                return message ? String(message) : fallback;
            }
            const text = await response.text();
            return text ? text.slice(0, 300) : fallback;
        } catch (e) {
            return fallback;
        }
    }

    function createRetryActionIcon() {
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('viewBox', '0 0 16 16');
        svg.setAttribute('width', '13');
        svg.setAttribute('height', '13');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '1.75');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        svg.setAttribute('aria-hidden', 'true');
        const arc = document.createElementNS(svgNS, 'path');
        arc.setAttribute('d', 'M13.2 8a5.2 5.2 0 1 1-1.4-3.55');
        const arrow = document.createElementNS(svgNS, 'path');
        arrow.setAttribute('d', 'M13.5 2.6v3h-3');
        svg.append(arc, arrow);
        return svg;
    }

    function renderRetryableChatError(textBody, message, { sessionId = '', regenerateMessageId = null, retryable = true, retry = null, append = false } = {}) {
        if (!textBody) return;
        const safeMsg = escapeErrorHtml(message || '生成失败');
        if (!retryable) {
            if (!append) PivotSafeHtml.setHtml(textBody, `<div class="error-detail">${safeMsg}</div>`);
            return;
        }
        const button = document.createElement('button');
        button.className = 'chat-retry-btn';
        button.type = 'button';
        button.dataset.chatRetrySessionId = sessionId;
        button.dataset.chatRetryMessageId = String(regenerateMessageId || '');
        const label = document.createElement('span');
        label.textContent = '重新尝试';
        button.append(createRetryActionIcon(), label);
        button._retryChatRequest = retry;

        if (!append) {
            PivotSafeHtml.setHtml(textBody, `<div class="chat-error-banner" role="alert"><div class="error-detail">${safeMsg}</div></div>`);
            const banner = textBody.querySelector('.chat-error-banner');
            const actions = document.createElement('div');
            actions.className = 'chat-error-actions';
            actions.append(button);
            (banner || textBody).append(actions);
            return;
        }

        const actions = document.createElement('div');
        actions.className = 'chat-error-actions is-attached';
        const hint = document.createElement('span');
        hint.className = 'chat-error-hint';
        hint.textContent = '本次生成未完成，可直接重新尝试';
        actions.append(hint, button);
        textBody.append(actions);
    }

    if (typeof document !== 'undefined') {
        document.addEventListener('click', (event) => {
            const retryBtn = event.target?.closest?.('[data-chat-retry-session-id]');
            if (!retryBtn || retryBtn.disabled) return;
            const targetSessionId = String(retryBtn.dataset.chatRetrySessionId || '');
            const activeSessionId = String(window.Pivot?.legacy?.currentSessionId || '');
            if (targetSessionId && activeSessionId && activeSessionId !== targetSessionId) {
                return;
            }
            const rawMsgId = Number.parseInt(retryBtn.dataset.chatRetryMessageId || '', 10);
            const operation = retryBtn._retryChatRequest || (rawMsgId > 0
                ? () => window.Pivot.legacy.sendMessage?.({ regenerate: true, regenerateMessageId: rawMsgId }) : null);
            if (!operation) return;
            retryBtn.disabled = true;
            void Promise.resolve().then(operation).then(saved => {
                if (saved && retryBtn.isConnected) {
                    const bubble = retryBtn.closest('.message.assistant');
                    if (!bubble?.dataset.messageId) bubble?.remove();
                    else (retryBtn.closest('.chat-error-actions') || retryBtn).remove();
                }
            }).catch(error => window.Pivot.legacy.showToast?.(error.message, 'warning')).finally(() => { retryBtn.disabled = false; });
        });
    }

    window.Pivot?.exposeModule?.('chat.streamingErrors', {
        readChatErrorMessage,
        renderRetryableChatError
    });
})();
