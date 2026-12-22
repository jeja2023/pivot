'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { workspaceError } = require('../server/services/local-workspace-connector-tools');
const { isSensitiveSnapshotFile } = require('./workspace-recovery-snapshot');

const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const labels = { write: '写入', create: '新建', replace: '替换', rename: '重命名', delete: '删除' };
const digest = data => crypto.createHash('sha256').update(data).digest('hex');

function readSource(file, limit = MAX_SOURCE_BYTES) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || stat.isFile() && stat.nlink !== 1)) {
        throw workspaceError('不能通过链接读取或修改工作区文件。', 'LOCAL_WORKSPACE_PATH_DENIED', 403);
    }
    if (!stat?.isFile()) throw workspaceError('工作区中没有指定文件。', 'LOCAL_WORKSPACE_FILE_NOT_FOUND', 404);
    if (stat.size > limit) throw workspaceError('文件超过读取上限，请按行读取或拆分文件。', 'LOCAL_WORKSPACE_FILE_TOO_LARGE', 413);
    const data = fs.readFileSync(file);
    if (data.includes(0) || !require('node:buffer').isUtf8(data)) throw workspaceError('只支持 UTF-8 文本文件。', 'LOCAL_WORKSPACE_FILE_TYPE_DENIED');
    return { content: data.toString('utf8'), digest: digest(data), bytes: data.length, mode: stat.mode & 0o777 };
}

function readWorkspaceFile(file, task) {
    const { content, digest, bytes } = readSource(file, task.startLine ? MAX_SOURCE_BYTES : task.maxBytes);
    const result = { action: task.action, path: task.path, digest, bytes };
    if (!task.startLine) return { ...result, content };
    const lines = content.split(/(?<=\n)/);
    const page = lines.slice(task.startLine - 1, task.endLine).join('');
    if (Buffer.byteLength(page) > task.maxBytes) throw workspaceError('选定内容超过读取上限，请缩小行范围。', 'LOCAL_WORKSPACE_FILE_TOO_LARGE', 413);
    return { ...result, content: page, startLine: task.startLine, endLine: Math.min(task.endLine, lines.length), totalLines: lines.length };
}

function replaceOnce(content, oldText, newText) {
    const start = content.indexOf(oldText);
    if (start < 0 || content.indexOf(oldText, start + 1) !== -1) {
        throw workspaceError('替换原文未唯一匹配，请重新读取并补充上下文。', 'LOCAL_WORKSPACE_MATCH_CONFLICT', 409);
    }
    return content.slice(0, start) + newText + content.slice(start + oldText.length);
}

function prepareEdits(root, task, resolvePath, ensureTextFile) {
    const edits = [];
    const seen = new Set();
    function locate(relative) {
        const target = resolvePath(root, relative, { forWrite: true });
        ensureTextFile(target);
        const key = process.platform === 'win32' ? target.toLowerCase() : target;
        if (seen.has(key)) throw workspaceError('同一批次不能重复修改同一路径。', 'LOCAL_WORKSPACE_DUPLICATE_PATH', 409);
        seen.add(key);
        if (path.relative(path.resolve(root, relative), target) || isSensitiveSnapshotFile(target)
            || (process.platform === 'win32' && relative.split('/').some(part => /[. ]$/.test(part)))
            || /(^|\/)(?:\.git|\.pivot-worktrees|node_modules)(\/|$)/i.test(relative)
            || fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
            throw workspaceError('不能通过链接或受保护目录修改工作区。', 'LOCAL_WORKSPACE_PATH_DENIED', 403);
        }
        return target;
    }
    for (const change of task.changes) {
        const file = locate(change.path);
        const exists = fs.existsSync(file);
        const current = exists ? readSource(file) : null;
        if (change.op === 'create' && exists) throw workspaceError('目标文件已存在，不能新建。', 'LOCAL_WORKSPACE_FILE_EXISTS', 409);
        if (!exists && !['write', 'create'].includes(change.op)) throw workspaceError('找不到要修改的文件。', 'LOCAL_WORKSPACE_FILE_NOT_FOUND', 404);
        if (change.expectedDigest && (current?.digest ?? digest('')) !== change.expectedDigest) {
            throw workspaceError('文件已变化，请重新读取后再提交修改。', 'LOCAL_WORKSPACE_DIGEST_MISMATCH', 409);
        }
        if (exists && task.worktreeName && change.op === 'write' && !change.expectedDigest) {
            throw workspaceError('覆盖已有文件前请先读取最新摘要。', 'LOCAL_WORKSPACE_DIGEST_REQUIRED', 409);
        }
        if (change.op === 'rename') {
            const target = locate(change.to);
            if (fs.existsSync(target)) throw workspaceError('重命名目标已存在。', 'LOCAL_WORKSPACE_FILE_EXISTS', 409);
            edits.push({ file: target, relative: change.to, before: null, after: current.content, mode: current.mode });
        }
        const after = change.op === 'replace' ? replaceOnce(current.content, change.oldText, change.newText) : change.content ?? null;
        if (after !== null && Buffer.byteLength(after) > MAX_SOURCE_BYTES) throw workspaceError('文件修改后超过上限。', 'LOCAL_WORKSPACE_FILE_TOO_LARGE', 413);
        edits.push({ file, relative: change.path, before: current, after, mode: current?.mode ?? 0o600 });
    }
    return edits;
}

function checkCurrent(root, edit, resolvePath, expected) {
    if (path.relative(resolvePath(root, edit.relative, { forWrite: true }), edit.file) ||
        fs.lstatSync(edit.file, { throwIfNoEntry: false })?.isSymbolicLink() ||
        (fs.existsSync(edit.file) ? readSource(edit.file).digest : null) !== expected) {
        throw workspaceError('文件已变化，已停止写入，请重新核对。', 'LOCAL_WORKSPACE_DIGEST_MISMATCH', 409);
    }
}

function saveText(file, content, mode, create, directories) {
    if (content === null) return fs.unlinkSync(file);
    const parent = path.dirname(file);
    for (let dir = parent; !fs.existsSync(dir) && path.dirname(dir) !== dir; dir = path.dirname(dir)) {
        directories.add(dir);
    }
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    const tmp = path.join(parent, '.pivot-edit-' + crypto.randomUUID());
    try {
        fs.writeFileSync(tmp, content, { flag: 'wx', mode });
        if (create) fs.linkSync(tmp, file);
        else fs.renameSync(tmp, file);
    } finally { fs.rmSync(tmp, { force: true }); }
}

function versionPath(root, relative) {
    const { resolvePath } = require('./local-workspace-automation');
    const file = resolvePath(root, relative, { forWrite: true });
    if (require('../server/services/local-workspace-connector-tools').safeRelativePath(relative) !== relative ||
        path.relative(file, path.resolve(root, relative)) || isSensitiveSnapshotFile(file) ||
        relative.split('/').some(part => /^(?:node_modules|\.git|\.pivot-worktrees)$/i.test(part) || /[. ]$/.test(part))) {
        throw workspaceError('路径已变化，请核对工作树。', 'LOCAL_WORKSPACE_PATH_DENIED', 403);
    }
    for (let dir = file; dir !== root; dir = path.dirname(dir)) {
        if (dir === path.dirname(dir) || fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
            throw workspaceError('不能还原链接文件。', 'LOCAL_WORKSPACE_PATH_DENIED', 403);
        }
    }
    return file;
}

function currentVersion(root, relative) {
    const file = versionPath(root, relative);
    return fs.existsSync(file) ? readSource(file) : null;
}

function restoreVersion(root, relative, desired, expected) {
    const file = versionPath(root, relative);
    if (desired && digest(desired.content) !== desired.digest) throw new Error('恢复材料已变化，请先核对。');
    // 移开原件后再次核对，创建目标使用排他链接，避免覆盖检查期间新建或保存的内容。
    const backup = path.join(path.dirname(file), '.pivot-edit-' + crypto.randomUUID());
    if (expected) fs.renameSync(file, backup);
    try {
        if (expected) {
            const actual = readSource(backup);
            if (actual.digest !== expected.digest || actual.mode !== expected.mode) throw new Error('检测到外部编辑。');
        }
        if (desired) {
            saveText(versionPath(root, relative), desired.content, desired.mode, true, new Set());
            fs.chmodSync(file, desired.mode);
        }
    } catch (error) {
        if (expected && !fs.existsSync(file)) { fs.linkSync(backup, file); fs.unlinkSync(backup); }
        throw error;
    }
    if (expected) fs.unlinkSync(backup);
}

async function applyWorkspaceEdits({ root, task, resolvePath, ensureTextFile, confirm, finalize, begin }) {
    const edits = prepareEdits(root, task, resolvePath, ensureTextFile);
    const files = task.changes.map(c => labels[c.op] + ' ' + c.path + (c.to ? ' → ' + c.to : ''));
    await confirm({ kind: 'workspace_patch', title: '确认修改本机代码', message: '请核对以下 ' + files.length + ' 项文件操作。', workspace: path.basename(root), files });
    const journal = await begin?.(edits);
    const applied = [];
    const directories = new Set();
    try {
        for (const edit of edits) {
            checkCurrent(root, edit, resolvePath, edit.before?.digest ?? null);
            saveText(edit.file, edit.after, edit.mode, !edit.before, directories);
            applied.push(edit);
        }
        const changed = edits.map(edit => edit.after === null ? { path: edit.relative, deleted: true }
            : { path: edit.relative, digest: digest(edit.after), bytes: Buffer.byteLength(edit.after) });
        const result = await finalize(changed);
        if (journal) {
            for (const edit of edits) checkCurrent(root, edit, resolvePath, edit.after === null ? null : digest(edit.after));
            result.turnChanges = journal.finish();
        }
        return result;
    } catch (error) {
        // 快照登记失败也要撤销本批操作；并发写入的内容留给用户核对。
        const failed = [];
        for (const edit of applied.reverse()) {
            try {
                checkCurrent(root, edit, resolvePath, edit.after === null ? null : digest(edit.after));
                saveText(edit.file, edit.before?.content ?? null, edit.mode, edit.after === null, directories);
            } catch (_) { failed.push(edit.relative); }
        }
        for (const dir of [...directories].sort((a, b) => b.length - a.length)) {
            try { fs.rmdirSync(dir); } catch (_) { /* 仅清理仍为空的新目录。 */ }
        }
        if (!failed.length) journal?.rollback();
        if (failed.length) throw workspaceError('部分文件无法恢复，请核对工作树中的 ' + failed.join('、'), 'LOCAL_WORKSPACE_ROLLBACK_INCOMPLETE', 409);
        throw error;
    }
}

module.exports = { applyWorkspaceEdits, readWorkspaceFile, currentVersion, restoreVersion };
