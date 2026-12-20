'use strict';

// 主文档已返回后，冷启动加载脚本、字体等资源的时间不再计入连接超时。
async function loadWorkspace(window, url, { connectionMs = 8000, resourcesMs = 60000 } = {}) {
    const page = window.webContents;
    let timer, rejectLoad;
    const deadline = new Promise((_, reject) => { rejectLoad = reject; });
    function arm(ms, message) {
        clearTimeout(timer);
        timer = setTimeout(() => rejectLoad(Object.assign(new Error(message), { code: 'ETIMEDOUT' })), ms);
    }
    function connected(_event, target) {
        if (!/^https?:/.test(target) || new URL(target).origin !== new URL(url).origin) return;
        page.removeListener('did-navigate', connected);
        arm(resourcesMs, '页面资源加载超时，请检查设备负载和网络连接后重试。');
    }
    arm(connectionMs, '连接服务器超时，请检查网络连接或服务器配置。');
    page.on('did-navigate', connected);
    try { await Promise.race([window.loadURL(url), deadline]); }
    finally {
        clearTimeout(timer);
        page.removeListener('did-navigate', connected);
    }
}

module.exports = { loadWorkspace };
