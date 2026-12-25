// 聊天 MCP 授权确认与工具自动启用辅助函数 Chat MCP consent and automatic tool activation helpers
async function confirmChatMcpUse() {
    const title = '允许调用工具库工具';
    const message = '工具可能访问已连接的服务和只读数据库。本次选择在当前浏览器会话内有效。需要审批的操作仍会逐次请你确认。';
    if (typeof window.Pivot.legacy.showConfirm !== 'function') return Boolean(window.confirm(message));
    return Boolean(await window.Pivot.legacy.showConfirm(title, message));
}

function getChatMcpConsentKey() {
    const uid = String(window.Pivot.legacy?.currentUser?.id || 'anonymous');
    return `pivot_chat_mcp_consent_session:${uid}`;
}

function hasChatMcpConsent() {
    try {
        return sessionStorage.getItem(getChatMcpConsentKey()) === 'true';
    } catch (_e) {
        return false;
    }
}

function rememberChatMcpConsent() {
    try {
        sessionStorage.setItem(getChatMcpConsentKey(), 'true');
    } catch (_e) {
        // 忽略浏览器存储限制，当前这次确认仍然有效。
    }
}

function clearChatMcpConsent() {
    try {
        sessionStorage.removeItem(getChatMcpConsentKey());
        sessionStorage.removeItem('pivot_chat_mcp_consent_session');
    } catch (_e) { /* 忽略存储异常 */ }
}

async function ensureChatMcpConsent() {
    if (hasChatMcpConsent()) return true;
    const confirmed = await confirmChatMcpUse();
    if (confirmed) rememberChatMcpConsent();
    return confirmed;
}

window.Pivot.legacy.confirmChatMcpUse = confirmChatMcpUse;
window.Pivot.legacy.hasChatMcpConsent = hasChatMcpConsent;
window.Pivot.legacy.ensureChatMcpConsent = ensureChatMcpConsent;
function renderChatToolApproval(root, event, { sessionId, isCurrent, signal }) {
    const panel = window.Pivot.moduleApi('chat.streaming').ensureAssistantTracePanel(root);
    panel.querySelector('[data-chat-trace-item="mcp"]')?.remove();
    const card = document.createElement('section');
    card.className = 'chat-answer-trace-item is-warning chat-tool-approval';
    card.setAttribute('aria-label', '工具调用审批');
    const add = (parent, tag, text) => {
        const element = document.createElement(tag);
        element.textContent = text;
        parent.appendChild(element);
        return element;
    };
    const risk = ({ low: '低风险', medium: '中风险', high: '高风险', critical: '严重风险' })[event.riskLevel] || '风险待核对';
    add(card, 'strong', `确认调用「${event.actionName || event.toolName}」`);
    add(card, 'span', `${risk} · ${event.reason}`);
    const target = [event.serverName, event.toolFullName, event.connectionId && `连接账户 #${event.connectionId}`].filter(Boolean);
    add(card, 'div', target.join(' · '));
    const notice = event.sideEffect ? '可能修改数据或发送信息。' : '';
    add(card, 'div', notice + (event.network ? '将向所列服务发送以下参数。' : '请核对操作参数。') + '仅对本次调用有效。');
    const details = add(card, 'details', '');
    details.open = true;
    add(details, 'summary', '查看执行参数（敏感字段已遮盖）');
    add(details, 'pre', event.inputPreview);
    const approve = add(card, 'button', '允许本次执行');
    const reject = add(card, 'button', '拒绝');
    approve.className = 'btn-primary';
    reject.className = 'btn-secondary';
    approve.type = reject.type = 'button';
    const status = add(card, 'span', `请在 ${Math.ceil(event.ttlMs / 1000)} 秒内确认`);
    status.setAttribute('role', 'status');
    panel.appendChild(card);
    panel.classList.remove('hidden');
    let finished = false;
    let expired = false;
    const timer = setTimeout(() => {
        expired = true;
        approve.disabled = reject.disabled = true;
        status.textContent = '已超时，正在核对结果…';
    }, event.ttlMs);
    async function submit(allow) {
        if (finished || expired || signal.aborted || !isCurrent() || approve.disabled || reject.disabled) return;
        approve.disabled = reject.disabled = true;
        status.textContent = '正在提交…';
        try {
            const response = await apiFetch(API_BASE + '/chat/turns/' + encodeURIComponent(event.requestId) + '/tool-approval', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
                body: JSON.stringify({ sessionId, key: event.key, approve: allow })
            });
            if (finished || expired || signal.aborted) return;
            if (response.status === 409) status.textContent = '已处理或已失效，请查看当前回复。';
            else if (response.ok) status.textContent = allow ? '已确认，正在复核权限…' : '已拒绝，正在结束调用…';
            else throw new Error('审批提交失败');
        } catch (_) {
            if (finished || expired || signal.aborted) return;
            approve.disabled = reject.disabled = false;
            status.textContent = '未收到提交回执，请检查网络后重试。';
        }
    }
    approve.addEventListener('click', () => submit(true));
    reject.addEventListener('click', () => submit(false));
    return { key: event.key, close() {
        finished = true;
        clearTimeout(timer);
        card.remove();
        if (!panel.childElementCount) panel.remove();
    } };
}

function createToolStream(root, request, { signal, isCurrent, ownsRequest, updateStatus }) {
    let pending;
    const completed = new Set();
    function close() {
        pending?.close();
        pending = null;
    }
    function handle(data) {
        if (data.type === 'chart') return true;
        if (data.type === 'mcp_approval_required') {
            if (!request.inlineToolApproval || data.requestId !== request.clientRequestId || signal.aborted || !ownsRequest()) return true;
            close();
            pending = renderChatToolApproval(root, data, { sessionId: request.sessionId, signal, isCurrent });
            const body = root.querySelector('.text-body');
            if (body) PivotSafeHtml.setHtml(body, '');
            if (isCurrent()) window.Pivot.moduleApi('chat.scroll')?.followBottomIfPinned?.(120);
            else showToast('原会话中的工具调用等待你确认。', 'info');
            return true;
        }
        if (data.type === 'mcp_approval_resolved') {
            if (pending && pending.key === data.key) {
                close();
                if (data.decision === 'approved') updateStatus('已确认，正在复核工具权限…');
            }
            return true;
        }
        if (data.type !== 'mcp') return false;
        if (data.status === 'done' && data.actionName) completed.add(data.actionName);
        window.Pivot.legacy.renderAssistantTraceEvent?.(root, completed.size && data.status === 'done'
            ? { ...data, completedTools: [...completed] } : data);
        updateStatus(data.message || '正在处理工具库工具');
        if (data.status === 'error') showToast(data.message || '工具库工具调用失败', 'warning');
        return true;
    }
    return { handle, close };
}

window.Pivot.exposeModule?.('chat.mcpTools', { clearChatMcpConsent, hasChatMcpConsent, ensureChatMcpConsent, createToolStream });

function isChatToolEnabled(id, storageKey) {
    const button = document.getElementById(id);
    const wrapper = button?.closest?.('.chat-tool-toggle');
    const stateNode = wrapper || button;
    if (button?.dataset.enabled === 'true' || stateNode?.dataset.enabled === 'true') return true;
    if (button?.dataset.enabled === 'false' || stateNode?.dataset.enabled === 'false') return false;
    if (button?.getAttribute('aria-pressed') === 'true' || stateNode?.getAttribute('aria-pressed') === 'true') return true;
    if (button?.getAttribute('aria-pressed') === 'false' || stateNode?.getAttribute('aria-pressed') === 'false') return false;
    if (typeof button?.checked === 'boolean') return button.checked;
    return localStorage.getItem(storageKey) === 'true';
}
