'use strict';

const { app, BrowserWindow, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const profile = process.argv.at(-1);
if (!/^pivot-code-window-[\w-]+$/.test(path.basename(profile)) || !fs.existsSync(path.join(profile, 'config.json'))
    || process.env.PIVOT_E2E_ISOLATED !== 'true') throw new Error('请在隔离桌面测试中使用。');
app.setPath('userData', profile);
app.setPath('sessionData', profile);
BrowserWindow.prototype.show = () => {};
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path.join(profile, 'repo')] });
dialog.showMessageBox = async (_window, options) => ({ response: ['初始化 Git 工程', '更新项目检查配置', '移除项目登记']
    .includes(options?.message) ? 0 : 1 });
dialog.showErrorBox = () => {};
require('../../desktop/main');
