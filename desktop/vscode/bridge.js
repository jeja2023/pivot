'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');

function digest(value) {
    return createHash('sha256').update(value).digest('hex');
}

// 只交换变更路径与定位信息。协作目录在用户主目录中，不写入工作树或 Git 元数据。
function bridgeFiles(root, home = os.homedir()) {
    const real = fs.realpathSync.native(root);
    const key = digest(process.platform === 'win32' ? real.toLowerCase() : real);
    const folder = path.join(fs.realpathSync.native(home), '.pivot', 'editor');
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (path.relative(fs.realpathSync.native(folder), folder)) throw new Error('本机协作目录不可用。');
    return { request: path.join(folder, key + '.json'), reply: path.join(folder, key + '.reply.json') };
}

function readMessage(file) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024 || path.relative(file, fs.realpathSync.native(file))) {
        throw new Error('协作记录无效，请从 Pivot 重新打开工作树。');
    }
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeMessage(file, data) {
    const temp = file + '.' + randomUUID();
    fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    try { fs.renameSync(temp, file); }
    finally { fs.rmSync(temp, { force: true }); }
}

function currentRequest(files) {
    const request = readMessage(files.request);
    if (request?.version !== 1 || !/^[a-f0-9-]{36}$/.test(request.id) || !Number.isSafeInteger(request.expires)
        || request.expires <= Date.now() || !Array.isArray(request.changes) || request.changes.length > 256) {
        throw new Error('协作记录已过期，请在 Pivot 重新开启协作。');
    }
    return request;
}

function localFile(root, relative) {
    if (typeof relative !== 'string' || relative.length > 240 || /[\\:\0-\x1f]/.test(relative)
        || relative.split('/').some(item => !item || /^(?:\.{1,2}|\.git|\.pivot-worktrees|node_modules)$/i.test(item) || /[. ]$/.test(item))) {
        throw new Error('请选取工作树内的文件。');
    }
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024 || path.relative(fs.realpathSync.native(file), file)) {
        throw new Error('请选取工作树内的普通文本文件。');
    }
    return file;
}

module.exports = { bridgeFiles, currentRequest, digest, localFile, readMessage, writeMessage };
