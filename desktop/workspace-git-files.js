'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createTwoFilesPatch } = require('diff');
const { isSensitiveSnapshotFile } = require('./workspace-recovery-snapshot');
const { workspaceError } = require('../server/services/local-workspace-connector-tools');

async function untrackedFiles(root, git) {
    return (await git(root, ['ls-files', '-z', '--others', '--exclude-standard', '--', '.', ':(exclude).pivot-worktrees']))
        .split('\0').filter(Boolean);
}

async function workspaceChanges(root, git, base = 'HEAD') {
    const tracked = await git(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-status', '-z', base, '--']);
    const fields = tracked.split('\0');
    const changes = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
        changes.push({ path: fields[i + 1], status: fields[i] });
    }
    return [...changes, ...(await untrackedFiles(root, git)).map(file => ({ path: file, status: 'A', untracked: true }))];
}

async function changedWorkspacePaths(root, git) {
    return (await workspaceChanges(root, git)).map(change => change.path);
}

async function workspaceDiff(root, task, git, extensions) {
    if (task.base) return git(root, ['diff', '--no-ext-diff', task.base + '...HEAD']);
    if (!task.worktreeName) return git(root, ['diff', '--no-ext-diff']);
    let diff = await git(root, ['diff', '--no-ext-diff', '--no-textconv', task.baseline || 'HEAD', '--']);
    // Git 默认不展示新建的未跟踪文件，补充受支持文本的预览，不改变暂存区。
    for (const relative of await untrackedFiles(root, git)) {
        if (!extensions.has(path.extname(relative).toLowerCase()) || isSensitiveSnapshotFile(relative)) continue;
        const file = path.resolve(root, relative);
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || path.relative(fs.realpathSync(file), file) || stat.size > 512 * 1024) continue;
        const content = fs.readFileSync(file, 'utf8');
        if (content.includes('\0')) continue;
        diff += createTwoFilesPatch('/dev/null', 'b/' + relative, '', content);
        if (Buffer.byteLength(diff) > 2 * 1024 * 1024) throw workspaceError('差异过大，请分批检查修改。', 'LOCAL_WORKSPACE_OUTPUT_LIMIT', 413);
    }
    return diff;
}

// 只取受控 Git 基线的普通文件，不切换分支、不写索引，也不执行仓库检出过滤器。
async function restoreGitFiles(root, git, env, head, excluded, target, result) {
    const listing = await git(root, ['ls-tree', '-rz', head]);
    const entries = [];
    for (const line of listing.split('\0')) {
        const match = /^(100644|100755) blob ([a-f0-9]+)\t(.+)$/s.exec(line);
        if (!match) continue;
        const [, mode, oid, relative] = match;
        if (excluded.has(relative) || isSensitiveSnapshotFile(relative) || relative.split('/').some(p => /^(?:\.git|node_modules)$/i.test(p))) continue;
        if (relative.includes('\\') || relative.includes(':') || relative.split('/').some(p => !p || p === '..' || p === '.')) {
            throw workspaceError('基线文件路径无法安全恢复。', 'LOCAL_WORKSPACE_PATH_DENIED', 403);
        }
        entries.push({ mode, oid, relative });
    }
    if (!entries.length) return result;
    const child = spawn('git', ['cat-file', '--batch'], { cwd: root, env, windowsHide: true, timeout: 120000, stdio: ['pipe', 'pipe', 'ignore'] });
    const done = new Promise(resolve => {
        child.on('error', () => resolve(false));
        child.on('close', code => resolve(code === 0));
    });
    child.stdin.on('error', () => child.kill());
    child.stdin.end(entries.map(entry => entry.oid + '\n').join(''));
    const invalid = () => workspaceError('无法读取完整 Git 基线，请确认原提交仍可用并检查恢复目录容量。', 'LOCAL_WORKSPACE_BASE_INVALID', 409);
    let index = 0;
    let header = '';
    let data = null;
    let offset = 0;
    try {
        for await (const chunk of child.stdout) {
            let buffer = chunk;
            while (buffer.length) {
                const entry = entries[index];
                // 对大文件只分配一次，避免每收到一块就复制此前累积的所有内容。
                if (!data) {
                    const end = buffer.indexOf(10);
                    header += buffer.toString('ascii', 0, end < 0 ? buffer.length : end);
                    if (header.length > 100) throw invalid();
                    if (end < 0) break;
                    const [oid, type, sizeText] = header.split(' ');
                    const size = Number(sizeText);
                    if (entry?.oid !== oid || type !== 'blob' || !Number.isSafeInteger(size) || size < 0 || size > 64 * 1024 * 1024
                        || result.restoredByteCount + size > 512 * 1024 * 1024) throw invalid();
                    data = Buffer.alloc(size);
                    header = '';
                    offset = 0;
                    buffer = buffer.subarray(end + 1);
                }
                const copied = buffer.copy(data, offset);
                offset += copied;
                buffer = buffer.subarray(copied);
                if (!buffer.length) break;
                if (buffer[0] !== 10 || offset !== data.length) throw invalid();
                const file = path.join(target, entry.relative);
                fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
                fs.writeFileSync(file, data, { flag: 'wx', mode: entry.mode === '100755' ? 0o700 : 0o600 });
                result.restoredByteCount += data.length;
                result.restoredFileCount++;
                index++;
                data = null;
                buffer = buffer.subarray(1);
            }
        }
        if (!await done || header || data || index !== entries.length) throw invalid();
        return result;
    } finally {
        if (child.exitCode === null) child.kill();
    }
}

module.exports = { changedWorkspacePaths, restoreGitFiles, workspaceChanges, workspaceDiff };
