// 聊天 MCP 授权确认与工具自动启用辅助函数 Chat MCP consent and automatic tool activation helpers
async function confirmChatMcpUse() {
    const title = '允许调用工具库工具';
    const message = '工具库工具可能访问已保存的外部服务、数据库结构或数据库查询结果。数据库工具会继续受只读限制保护；确认后本浏览器会话内不再重复提醒。';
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
window.Pivot.exposeModule?.('chat.mcpTools', { clearChatMcpConsent, hasChatMcpConsent, ensureChatMcpConsent });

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
