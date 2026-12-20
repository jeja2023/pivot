'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');

async function sameFile(file) {
    try {
        const info = await fs.lstat(file.path);
        if (!info.isFile() || info.size !== file.bytes || !info.size || path.basename(file.path) !== file.name
            || path.relative(await fs.realpath(file.path), file.path)) return false;
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(file.path, { end: info.size - 1 })) hash.update(chunk);
        return hash.digest('hex') === file.digest;
    } catch (_) { return false; }
}
const { localBrowserToolDefinitions } = require('../server/services/local-browser-connector-tools');

const labels = new Map(localBrowserToolDefinitions({ sessions: true }).map(tool => [tool.name.slice(8), tool.title]));

// 本机路径只留在主进程，退出账号时清空。菜单不接收网页传来的路径、命令或会话编号。
function createInteractiveMenu({ Menu, dialog, shell, getWindow, manager }) {
    const files = [];
    function remember(output) {
        files.unshift({ name: output.filename, path: output.targetPath, bytes: output.bytes, digest: output.digest });
        files.length = Math.min(12, files.length);
    }
    function show() {
        const window = getWindow();
        if (!window || window.isDestroyed()) return;
        const items = [{ label: '独立浏览器会话', enabled: false }];
        const sessions = manager.sessionList();
        if (!sessions.length) items.push({ label: '当前没有打开的会话', enabled: false });
        for (const session of sessions) {
            const state = session.needsInspection ? '待核对' : labels.get(session.operation) || '等待下一步';
            const caption = session.browser + ' · ' + session.origin + ' · ' + session.tabCount + ' 个标签 · ' + state;
            items.push({
                label: caption.replaceAll('&', '&&'),
                submenu: [
                    { label: '查看当前标签', enabled: !session.operation, click: () => manager.focusSession(session.id).catch(() =>
                        dialog.showErrorBox('无法显示标签', '请检查浏览器会话和当前页面。')) },
                    { label: '结束此会话…', click: async () => {
                        const choice = await dialog.showMessageBox(window, {
                            type: 'warning', message: '结束独立会话并清理临时配置？', detail: caption + '\n未保存的内容将丢失，已经提交的操作不会撤销。',
                            buttons: ['结束会话', '取消'], defaultId: 1, cancelId: 1
                        });
                        if (choice.response === 0) await manager.endSession(session.id).catch(() =>
                            dialog.showErrorBox('会话已变化', '请重新打开菜单核对当前会话。'));
                    } }
                ]
            });
        }
        items.push({ type: 'separator' }, { label: '本次登录保存的网页和 Blender 文件', enabled: false });
        if (!files.length) items.push({ label: '暂无文件', enabled: false });
        for (const file of files) items.push({
            label: '定位 ' + file.name.replaceAll('&', '&&') + ' · ' + file.bytes.toLocaleString('zh-CN') + ' 字节',
            click: async () => {
                if (!files.includes(file)) return;
                const unchanged = await sameFile(file);
                if (!files.includes(file)) return;
                if (!unchanged) {
                    dialog.showErrorBox('文件已变化', '无法定位原文件，请检查保存目录。');
                    return;
                }
                shell.showItemInFolder(file.path);
            }
        });
        Menu.buildFromTemplate(items).popup({ window });
    }
    return { show, remember, reset() { files.length = 0; } };
}

module.exports = { createInteractiveMenu };
