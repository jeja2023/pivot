'use strict';

// 在独立桌面执行进程中停在两个文件之间，父测试收到通知后强制退出此进程。
const fs = require('node:fs');
const path = require('node:path');
const edits = require('../../desktop/workspace-edits');
const { workspaceAction } = require('../../desktop/workspace-project-dashboard');

process.once('message', async ({ grant, task, folder, preview }) => {
    if (!process.send || !/^pivot-project-[\w-]+$/.test(path.basename(folder)) ||
        path.dirname(fs.realpathSync(grant.path)) !== folder || task.id !== 'crash') throw new Error('需要隔离的测试工作树。');
    const restore = edits.restoreVersion;
    edits.restoreVersion = (...args) => {
        restore(...args);
        process.send({ restored: args[1] });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
        throw new Error('中断测试超过等待时间。');
    };
    await workspaceAction({ action: 'undo', worktreeName: 'stars', preview }, {
        grant, task, current() {}, recheck: async () => task, folder, confirm: async () => true, audit: async () => {}
    });
});
