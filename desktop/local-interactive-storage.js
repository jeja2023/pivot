'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

// 仅在取得桌面单实例锁、连接器尚未启动时回收。旧版持久浏览器目录和用户输出均在此目录之外。
function storageRoot(userData) {
    return path.join(userData, 'interactive-temporary');
}
const pattern = /^(?:browser|model)_[a-f0-9]{32}$/;

async function createTemporaryDirectory(userData, kind, id = crypto.randomBytes(16).toString('hex')) {
    const name = kind + '_' + id;
    if (!pattern.test(name)) throw new Error('临时目录标识无效。');
    const root = storageRoot(userData);
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    if (!(await fs.lstat(root)).isDirectory() || path.relative(await fs.realpath(userData), path.dirname(await fs.realpath(root)))) {
        throw new Error('临时目录不可用，请检查本机配置。');
    }
    const directory = path.join(root, name);
    await fs.mkdir(directory, { mode: 0o700 });
    return directory;
}

async function clearTemporaryDirectory(directory) {
    const root = path.dirname(directory);
    if (!pattern.test(path.basename(directory)) || path.basename(root) !== 'interactive-temporary'
        || !(await fs.lstat(root)).isDirectory() || !(await fs.lstat(directory)).isDirectory()
        || path.relative(await fs.realpath(root), path.dirname(await fs.realpath(directory)))) {
        throw new Error('无法确认临时目录归属。');
    }
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
}

async function sweepTemporaryDirectories(userData) {
    const root = storageRoot(userData);
    const info = await fs.lstat(root).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
    });
    if (!info?.isDirectory()) return;
    const entries = await fs.readdir(root, { withFileTypes: true });
    for (const entry of entries) {
        if (!entry.isDirectory() || !pattern.test(entry.name)) continue;
        await clearTemporaryDirectory(path.join(root, entry.name)).catch(() => {
            console.warn('有临时目录尚未释放，将在下次启动时重试。');
        });
    }
}

module.exports = { createTemporaryDirectory, clearTemporaryDirectory, sweepTemporaryDirectories };
