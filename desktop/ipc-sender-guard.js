'use strict';

/**
 * 桌面端特权 IPC 发送者守卫：
 * 强制校验发送者来自受信任窗口的主帧（senderFrame === sender.mainFrame），
 * 防止页面内嵌子帧或非受信任窗口越权调用桌面特权 IPC。
 */
function createIpcSenderGuard({
    getMainWindow,
    isServerConfigSender = () => false,
    isTrustedMainRendererUrl,
    isTrustedServerConfigUrl
}) {
    function buildUntrustedError(message = '已拦截来自非受信渲染进程或子帧的特权桌面 IPC 调用。') {
        const error = new Error(message);
        error.code = 'PIVOT_UNTRUSTED_RENDERER';
        return error;
    }

    function assertTrustedIpcSender(event, options = {}) {
        const sender = event?.sender;
        const senderFrame = event?.senderFrame;
        if (!sender || !senderFrame || senderFrame !== sender.mainFrame) {
            throw buildUntrustedError('特权桌面 IPC 仅允许来自窗口主帧，已拦截子帧或未知发送方请求。');
        }

        const mainWindow = typeof getMainWindow === 'function' ? getMainWindow() : null;
        const isMainSender = Boolean(mainWindow && !mainWindow.isDestroyed() && sender === mainWindow.webContents);
        const allowServerConfig = options.allowServerConfigWindow === true;
        const isConfigSender = allowServerConfig && Boolean(isServerConfigSender(sender));

        if (!isMainSender && !isConfigSender) {
            throw buildUntrustedError('特权桌面 IPC 仅允许来自受信任的客户端窗口。');
        }

        const senderUrl = String(senderFrame.url || sender.getURL?.() || '');
        if (isConfigSender && !isMainSender) {
            if (!isTrustedServerConfigUrl(senderUrl)) {
                throw buildUntrustedError('服务器连接配置窗口来源校验失败。');
            }
            return true;
        }

        if (!isTrustedMainRendererUrl(senderUrl)) {
            throw buildUntrustedError('已拦截来自非受信渲染进程源的特权桌面 IPC 调用。');
        }
        return true;
    }

    return { assertTrustedIpcSender };
}

module.exports = {
    createIpcSenderGuard
};
