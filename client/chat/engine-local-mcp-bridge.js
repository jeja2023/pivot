// 对话页桌面连接器状态与授权摘要。
const CHAT_LOCAL_MCP_CHECK_TIMEOUT_MS = 5000;
let chatLocalMcpBridgeDebug = null;
let chatLocalMcpHeartbeatStarted = false;

function summarizeChatLocalMcpGrants(grants = {}) {
    return {
        local_database: grants.local_database?.authorized === true,
        local_report_dir: grants.local_report_dir?.authorized === true,
        local_browser: grants.local_browser?.authorized === true,
        local_browser_origin_count: Array.isArray(grants.local_browser?.allowedOrigins) ? grants.local_browser.allowedOrigins.length : 0
    };
}

function updateChatLocalMcpBridgeDebug(state = {}) {
    const next = {
        page: 'chat',
        checkedAt: new Date().toISOString(),
        ...state
    };
    chatLocalMcpBridgeDebug = next;
    return next;
}

function getChatLocalMcpBridgeDebugSnapshot() {
    return chatLocalMcpBridgeDebug || updateChatLocalMcpBridgeDebug({
        status: 'not_checked',
        reason: '聊天页尚未检查桌面端本机执行器。'
    });
}

async function readPersistentChatLocalMcpBridgeStatus(desktop, signal) {
    // v2 桌面连接器在 Electron 主进程独立执行签名心跳与任务轮询；网页不再上报
    // 自报 deviceId 或授权快照，避免旧内存桥接成为身份旁路。
    if (!desktop) {
        const helper = await window.Pivot?.moduleApi('local.helper')?.status?.({ signal }).catch(() => null);
        return {
            status: helper?.available ? 'persistent_connector_synced' : 'persistent_connector_unavailable',
            hasDesktopBridge: false,
            hasStatusBridge: Boolean(helper),
            hasExecuteBridge: helper?.available === true,
            statusAvailable: helper?.available === true,
            deviceName: helper?.deviceName || '',
            reason: helper?.message || '请在工具库本机授权中心配对 Windows 独立助手。'
        };
    }
    const authorization = typeof desktop?.getLocalAuthorizationStatus === 'function'
        ? await desktop.getLocalAuthorizationStatus().catch(() => null)
        : null;
    if (signal.aborted) return null;
    const grants = summarizeChatLocalMcpGrants(authorization?.grants || {});
    let sync = null;
    if (typeof desktop?.syncLocalMcpConnector === 'function') {
        try { sync = await desktop.syncLocalMcpConnector(); }
        catch (error) {
            return { status: 'persistent_connector_sync_failed', hasDesktopBridge: true, hasStatusBridge: Boolean(authorization), hasExecuteBridge: false, statusAvailable: Boolean(authorization), grants, reason: String(error.message || '桌面连接器同步失败。').slice(0, 300) };
        }
    }
    if (signal.aborted) return null;
    const status = typeof desktop?.getLocalMcpConnectorStatus === 'function'
        ? await desktop.getLocalMcpConnectorStatus().catch(() => null)
        : null;
    return {
        status: status?.running ? 'persistent_connector_synced' : 'persistent_connector_unavailable',
        hasDesktopBridge: true,
        hasStatusBridge: Boolean(authorization),
        hasExecuteBridge: Boolean(status?.running),
        statusAvailable: Boolean(authorization),
        deviceName: status?.identity?.deviceName || '',
        grants,
        originCount: grants.local_browser_origin_count,
        syncStatus: sync?.status || '',
        reason: status?.running ? '桌面连接器已同步当前授权。' : (status?.identity?.reason || '桌面连接器尚未运行。')
    };
}

async function syncChatLocalMcpBridgeBeforeSend(signal) {
    if (signal?.aborted) return null;
    const desktop = window.pivotDesktop;
    const controller = new AbortController();
    const interrupt = () => controller.abort();
    const interrupted = new Promise(resolve => controller.signal.addEventListener('abort', () => resolve(null), { once: true }));
    signal?.addEventListener('abort', interrupt, { once: true });
    const timer = setTimeout(interrupt, CHAT_LOCAL_MCP_CHECK_TIMEOUT_MS);
    try {
        // 桌面 IPC 无法撤回。先解除发送等待，迟到的结果不再写入本轮诊断。
        const status = readPersistentChatLocalMcpBridgeStatus(desktop, controller.signal).catch(() => ({
            status: 'persistent_connector_check_failed',
            hasDesktopBridge: Boolean(desktop),
            reason: '无法检查本机工具连接。请确认连接器在线后重试。'
        }));
        const state = await Promise.race([interrupted, status]);
        if (signal?.aborted) return null;
        return updateChatLocalMcpBridgeDebug(state || {
            status: 'persistent_connector_check_timeout',
            hasDesktopBridge: Boolean(desktop),
            reason: '检查本机工具连接超时。请确认连接器在线后重试。'
        });
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', interrupt);
    }
}

function startChatLocalMcpBridgeHeartbeat() {
    // 兼容函数保留，心跳由主进程持久化连接器负责。
    chatLocalMcpHeartbeatStarted = true;
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startChatLocalMcpBridgeHeartbeat, { once: true });
} else {
    startChatLocalMcpBridgeHeartbeat();
}
