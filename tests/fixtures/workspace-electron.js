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
dialog.showMessageBox = async (_window, options) => {
    if (process.env.PIVOT_E2E_ORDER_PROJECT === 'true' && /^pivot_test_workspace_[a-f0-9]{20}$/.test(process.env.PG_TEST_SCHEMA)) {
        const [folder, ...files] = String(options?.detail || '').split('\n');
        const approved = options?.title === '确认创建隔离 Git 工作树' && folder === 'repo' && options.message.includes('分支 codex/stars ')
            || options?.title === '确认修改本机代码' && folder === 'stars' && files.length &&
                files.every(file => /^(?:替换|写入) (?:price|render)\.js$/.test(file))
            || options?.title === '确认运行隔离代码测试' && folder === 'stars' &&
                options.message === '将在本机断网容器的临时副本中运行 node_test cart.test.js extra.test.js。';
        fs.appendFileSync(path.join(profile, 'decisions.jsonl'), JSON.stringify({ action: options?.title, approved: !!approved }) + '\n');
        return { response: approved ? 0 : 1 };
    }
    return { response: ['初始化 Git 工程', '更新项目检查配置', '移除项目登记'].includes(options?.message) ? 0 : 1 };
};
dialog.showErrorBox = () => {};
require('../../desktop/main');
