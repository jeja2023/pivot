'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createTwoFilesPatch } = require('diff');
const { isSensitiveSnapshotFile } = require('./workspace-recovery-snapshot');
const { safeRelativePath, workspaceError } = require('../server/services/local-workspace-connector-tools');
const { excluded } = require('./workspace-check');

const projectTextNames = new Set(['Dockerfile', '.dockerignore', '.gitignore', '.gitattributes', '.python-version',
    '.gitkeep', 'requirements.lock', 'preview-requirements.lock', 'Cargo.lock', 'Makefile', 'go.work']);

function supportedWorkspaceText(relative, extensions, action) {
    if (excluded(relative)) return false;
    const name = path.posix.basename(relative);
    // 按平台锁定的 Python 依赖只允许显式读取，不扩展补丁、冲突处理和搜索的范围。
    if (action === 'workspace.read' && /^requirements-\w[\w.-]*\.lock$/.test(name)) return true;
    return relative === '.env.example' || relative === '.githooks/pre-commit'
        || projectTextNames.has(name) || extensions.has(path.extname(relative).toLowerCase());
}

function regularWorkspaceText(root, relative, extensions, action) {
    if (!supportedWorkspaceText(relative, extensions, action)) return false;
    try {
        if (safeRelativePath(relative) !== relative) return false;
        const file = path.join(root, relative);
        const stat = fs.lstatSync(file);
        return stat.isFile() && stat.nlink === 1 && !path.relative(file, fs.realpathSync.native(file));
    } catch (_) { return false; }
}

async function searchWorkspace(root, task, git, extensions) {
    // 先按项目清单筛选，避免搜索私人配置、链接和其他任务的工作树。每批控制 Windows 参数长度。
    const list = await git(root, ['--literal-pathspecs', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', task.path]);
    const files = [...new Set(list.split('\0').filter(Boolean))];
    if (files.length > 20000) throw workspaceError('搜索目录过大，请指定更小的目录。', 'LOCAL_WORKSPACE_CHECK_SIZE_LIMIT', 413);
    const matches = [];
    let batch = [], size = 0;
    async function searchBatch() {
        const result = await git(root, ['--literal-pathspecs', 'grep', '-n', '-I', '-E', '-z', '--untracked', '--exclude-standard',
            '-e', task.query, '--', ...batch], { allowNoMatch: true });
        for (const line of result.split('\n')) {
            const [file, number, content] = line.split('\0');
            if (content == null || !batch.includes(file) || !/^\d+$/.test(number)) continue;
            matches.push(file + ':' + number + ':' + content.slice(0, 2000));
            if (matches.length > task.limit) break;
        }
        batch = [];
        size = 0;
    }
    for (const file of files) {
        if (!regularWorkspaceText(root, file, extensions)) continue;
        batch.push(file);
        size += file.length + 3;
        if (size >= 20000) await searchBatch();
        if (matches.length > task.limit) break;
    }
    if (batch.length) await searchBatch();
    return { action: task.action, query: task.query, matches: matches.slice(0, task.limit), truncated: matches.length > task.limit };
}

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

function newFilePatch(root, relative, extensions) {
    if (!regularWorkspaceText(root, relative, extensions)) return '';
    const file = path.resolve(root, relative);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || path.relative(fs.realpathSync(file), file) || stat.size > 512 * 1024) return '';
    const content = fs.readFileSync(file, 'utf8');
    if (content.includes('\0')) return '';
    return createTwoFilesPatch('/dev/null', 'b/' + relative, '', content);
}

async function workspaceDiff(root, task, git, extensions) {
    if (task.base || !task.worktreeName) {
        const refs = task.base ? [task.base + '...HEAD'] : [];
        const options = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames'];
        const paths = await git(root, [...options, '--name-only', '-z', ...refs, '--']);
        if (paths.split('\0').some(file => file && excluded(file))) {
            throw workspaceError('差异包含受保护文件，请先在本机核对。', 'LOCAL_WORKSPACE_DIFF_PROTECTED', 403);
        }
        return git(root, [...options, ...refs, '--']);
    }
    let diff = await git(root, ['diff', '--no-ext-diff', '--no-textconv', task.baseline || 'HEAD', '--']);
    // Git 默认不展示新建的未跟踪文件，补充受支持文本的预览，不改变暂存区。
    for (const relative of await untrackedFiles(root, git)) {
        diff += newFilePatch(root, relative, extensions);
        if (Buffer.byteLength(diff) > 2 * 1024 * 1024) throw workspaceError('差异过大，请分批检查修改。', 'LOCAL_WORKSPACE_OUTPUT_LIMIT', 413);
    }
    return diff;
}

// 仅用于查看。交付、合并和推送仍调用严格的 workspaceDiff，不能使用分批结果生成版本证明。
async function previewLargeDiff(root, task, git, extensions, check) {
    const managed = task.worktreeName && !task.base;
    const refs = task.base ? [task.base + '...HEAD'] : managed ? [task.baseline || 'HEAD'] : [];
    const options = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames'];
    check();
    const stats = await git(root, [...options, '--numstat', '-z', ...refs, '--']);
    const files = stats.split('\0').filter(Boolean).map(line => {
        const [added, deleted, ...parts] = line.split('\t');
        return { path: parts.join('\t'), added, deleted };
    });
    if (managed) {
        for (const file of await untrackedFiles(root, git)) files.push({ path: file, untracked: true });
    }
    if (files.some(file => !file.path || excluded(file.path))) {
        throw workspaceError('差异包含受保护文件，请先在本机核对。', 'LOCAL_WORKSPACE_DIFF_PROTECTED', 403);
    }
    // 限制 Git 子进程数量和送入规划上下文的文本，避免一个大文件耗尽其余文件的预览空间。
    const batch = files.slice(0, 40);
    const limit = Math.floor(32768 / Math.max(batch.length, 1));
    let diff = '', shown = 0;
    for (const file of batch) {
        check();
        let patch, prefix;
        try {
            patch = file.untracked ? newFilePatch(root, file.path, extensions)
                : await git(root, ['--literal-pathspecs', ...options, ...refs, '--', file.path], {
                    onOutputLimit: text => { prefix = text.slice(0, limit); }
                });
        } catch (error) {
            if (error.code !== 'LOCAL_WORKSPACE_OUTPUT_LIMIT') throw error;
            patch = prefix;
        }
        if (!patch) {
            file.omitted = true;
            continue;
        }
        shown++;
        file.truncated = Boolean(prefix) || patch.length > limit;
        diff += file.truncated ? patch.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '') + '\n…\n' : patch;
    }
    check();
    return { truncated: true, preview: { total: files.length, shown, files: batch }, diff,
        warning: '差异超过安全上限，已按文件分批预览 ' + shown + '/' + files.length + ' 个文件。请按路径核对未展示的内容，预览不能用于交付核验。' };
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

module.exports = { changedWorkspacePaths, restoreGitFiles, workspaceChanges, workspaceDiff, previewLargeDiff, supportedWorkspaceText, regularWorkspaceText, searchWorkspace };
