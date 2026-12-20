/** 桌面应用菜单组装，避免主进程入口累积 UI 行为。 */
function buildApplicationMenu(options = {}) {
    const Menu = options.Menu;
    const open = (label, key, mode) => ({ label, click: () => options.openWorkspaceEditor(key, mode) });
    const editor = (label, key) => ({ label, submenu: [
        open('打开工作树…', key, 'tree'), open('打开文件…', key, 'file'), open('查看文件差异…', key, 'diff')
    ] });
    return Menu.buildFromTemplate([
        {
            label: '页面',
            submenu: [
                { label: '刷新页面', accelerator: 'CmdOrCtrl+R', click: () => options.reloadDesktop() },
                { label: '清理缓存并刷新', accelerator: 'CmdOrCtrl+Shift+R', click: () => options.clearCacheAndReloadDesktop() }
            ]
        },
        {
            label: '显示',
            submenu: [
                { label: '实际大小', role: 'resetZoom' },
                { label: '放大', role: 'zoomIn' },
                { label: '缩小', role: 'zoomOut' },
                { type: 'separator' },
                { label: '切换全屏', accelerator: 'F11', role: 'togglefullscreen' }
            ]
        },
        {
            label: '客户端',
            submenu: [
                { label: '服务器连接配置...', accelerator: 'CmdOrCtrl+,', click: () => options.showServerConfigDialog() },
                { label: '配置文件交付目录...', click: () => { void options.configureDeliveryDirectory(); } },
                { label: '浏览器会话与本机文件…', click: () => options.showInteractiveMenu() },
                { label: '查看文件交付状态', click: () => { void options.showDeliveryStatus(); } },
                { id: 'external-editors', label: '外部编辑器', submenu: [
                    editor('VS Code', 'vscode'), editor('Cursor', 'cursor'), { type: 'separator' },
                    open('开启 VS Code 协作…', 'vscode', 'share'),
                    open('接收 VS Code 定位', 'vscode', 'receive'),
                    open('开启 Cursor 协作…', 'cursor', 'share'),
                    open('接收 Cursor 定位', 'cursor', 'receive'),
                    open('核对协作后的修改', 'vscode', 'review')
                ] },
                { type: 'separator' },
                { label: '检查客户端更新', click: () => options.checkForUpdates() },
                { type: 'separator' },
                { label: '关于 Pivot', click: () => options.showAboutDialog() },
                { type: 'separator' },
                { label: '退出客户端', accelerator: 'CmdOrCtrl+Q', click: () => options.quit() }
            ]
        }
    ]);
}

module.exports = { buildApplicationMenu };
