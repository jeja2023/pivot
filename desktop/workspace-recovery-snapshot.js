'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const MAX_FILES = 1000;
const MAX_BYTES = 20 * 1024 * 1024;
function snapshotError(message, code) { const error = new Error(message); error.code = code; return error; }
function snapshotRoot(env = process.env) { return path.resolve(String(env.PIVOT_AGENT_RECOVERY_SNAPSHOT_ROOT || '').trim() || path.join(String(env.DATA_DIR || '').trim() || path.join(os.homedir(), '.pivot'), 'workspace-recovery-snapshots')); }
function isWithin(root, target) { const relative = path.relative(root, target); return relative && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative); }
function isSensitiveSnapshotFile(target) {
    const normalized = String(target || '').replace(/\\/g, '/');
    const name = path.basename(normalized).toLowerCase();
    if (normalized === '.env.example' || name === '.env.example') return false;
    return name === '.env' || name.startsWith('.env.') || name === '.npmrc' || name === '.pypirc'
        || name === '.netrc' || name === '.yarnrc' || name === '.yarnrc.yml'
        || name === 'credentials.json' || name === 'config.json'
        || /(?:^|\/)(?:\.ssh|\.aws)(?:\/|$)/i.test(normalized)
        || /(?:^|\.)pem$|(?:^|\.)key$|\.pfx$|\.p12$|\.kdbx$/.test(name);
}
function collectFiles(root) {
    const output = [];
    const visit = current => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.pivot-worktrees') continue;
            const target = path.join(current, entry.name);
            if (entry.isSymbolicLink()) continue;
            if (entry.isDirectory()) visit(target);
            else if (entry.isFile() && !isSensitiveSnapshotFile(target)) output.push(target);
            if (output.length > MAX_FILES) throw snapshotError('工作区恢复快照文件数超过安全上限。', 'AGENT_WORKSPACE_RECOVERY_SNAPSHOT_TOO_MANY_FILES');
        }
    };
    visit(root); return output;
}
function repositoryId(root) {
    return crypto.createHash('sha256').update(fs.realpathSync(root)).digest('hex');
}

function createWorkspaceRecoverySnapshot({ root, worktreeName, branch = '', head = '', revision = '', env = process.env, changedPaths, primaryRoot } = {}) {
    const workspace = fs.realpathSync(String(root || ''));
    if (!fs.statSync(workspace).isDirectory()) throw snapshotError('恢复快照必须来自目录工作区。', 'AGENT_WORKSPACE_RECOVERY_SNAPSHOT_ROOT_INVALID');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(String(worktreeName || ''))) throw snapshotError('恢复快照必须关联受控影子工作树。', 'AGENT_WORKSPACE_RECOVERY_SNAPSHOT_WORKTREE_INVALID');
    let bytes = 0;
    const delta = Array.isArray(changedPaths);
    const paths = delta ? [...new Set(changedPaths)] : collectFiles(workspace).map(file => path.relative(workspace, file).replace(/\\/g, '/'));
    if (paths.length > MAX_FILES) throw snapshotError('工作区修改文件超过快照上限。', 'AGENT_WORKSPACE_RECOVERY_SNAPSHOT_TOO_MANY_FILES');
    const files = paths.map(relative => {
        const file = path.resolve(workspace, relative);
        if (!isWithin(workspace, file) || isSensitiveSnapshotFile(file) || relative.split('/').some(part => /^(?:\.git|\.pivot-worktrees|node_modules)$/i.test(part))) {
            throw snapshotError('修改包含受保护的文件，请移出本次操作。', 'AGENT_WORKSPACE_RECOVERY_PATH_DENIED');
        }
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!stat) return { path: relative, deleted: true };
        if (!stat.isFile() || stat.nlink !== 1 || path.relative(fs.realpathSync(file), file)) throw snapshotError('无法为链接或特殊文件生成快照。', 'AGENT_WORKSPACE_RECOVERY_PATH_DENIED');
        bytes += stat.size;
        if (bytes > MAX_BYTES) throw snapshotError('工作区恢复快照超过 20MB 安全上限。', 'AGENT_WORKSPACE_RECOVERY_SNAPSHOT_TOO_LARGE');
        return { path: relative, content: fs.readFileSync(file).toString('base64'), executable: Boolean(stat.mode & 0o111) };
    });
    const archive = { version: delta ? 2 : 1, worktreeName, branch: String(branch).slice(0, 160), head: String(head).slice(0, 64), revision: String(revision).slice(0, 64), files };
    if (delta) archive.repositoryId = repositoryId(primaryRoot);
    const payload = zlib.gzipSync(Buffer.from(JSON.stringify(archive)), { level: 9 });
    const archiveDigest = crypto.createHash('sha256').update(payload).digest('hex');
    const rootDir = snapshotRoot(env); fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    const target = path.join(rootDir, `${archiveDigest}.json.gz`);
    if (!isWithin(rootDir, target)) throw snapshotError('恢复快照路径无效。', 'AGENT_WORKSPACE_RECOVERY_SNAPSHOT_PATH_INVALID');
    if (!fs.existsSync(target)) fs.writeFileSync(target, payload, { mode: 0o600, flag: 'wx' });
    else if (!fs.readFileSync(target).equals(payload)) throw snapshotError('已有恢复归档损坏，请检查快照目录。', 'AGENT_WORKSPACE_RECOVERY_RESTORE_DIGEST_MISMATCH');
    return { archiveDigest, restoreHandle: `local-recovery:${archiveDigest}`, fileCount: files.length, byteCount: bytes };
}
function restoreWorkspaceRecoverySnapshot({ archiveDigest, restoreHandle, targetRoot, env = process.env, primaryRoot, restoreBase } = {}) {
    const digest = String(archiveDigest || '').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(digest) || restoreHandle !== `local-recovery:${digest}`) throw snapshotError('恢复句柄或归档摘要无效。', 'AGENT_WORKSPACE_RECOVERY_RESTORE_HANDLE_INVALID');
    const target = path.resolve(String(targetRoot || ''));
    if (!target || fs.existsSync(target)) throw snapshotError('恢复目标必须是不存在的新目录，不能覆盖现有工作区。', 'AGENT_WORKSPACE_RECOVERY_RESTORE_TARGET_EXISTS');
    const source = path.join(snapshotRoot(env), `${digest}.json.gz`);
    const payload = fs.readFileSync(source);
    if (crypto.createHash('sha256').update(payload).digest('hex') !== digest) throw snapshotError('恢复归档摘要校验失败。', 'AGENT_WORKSPACE_RECOVERY_RESTORE_DIGEST_MISMATCH');
    let archive;
    try { archive = JSON.parse(zlib.gunzipSync(payload, { maxOutputLength: 32 * 1024 * 1024 }).toString('utf8')); } catch (_) { throw snapshotError('恢复归档格式无效。', 'AGENT_WORKSPACE_RECOVERY_RESTORE_ARCHIVE_INVALID'); }
    if (!Array.isArray(archive.files) || archive.files.length > MAX_FILES) throw snapshotError('恢复归档文件清单无效。', 'AGENT_WORKSPACE_RECOVERY_RESTORE_ARCHIVE_INVALID');
    if (archive.version === 2 && (!primaryRoot || archive.repositoryId !== repositoryId(primaryRoot)
        || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(archive.head) || typeof restoreBase !== 'function')) {
        throw snapshotError('请在原授权仓库恢复该增量快照。', 'AGENT_WORKSPACE_RECOVERY_BASE_REQUIRED');
    }
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.mkdirSync(target, { mode: 0o700 });
    let bytes = 0;
    try {
        for (const item of archive.files) {
            const relative = String(item?.path || '').replace(/\\/g, '/');
            const output = path.resolve(target, relative);
            if (!relative || relative.split('/').includes('..') || !isWithin(target, output)) throw snapshotError('恢复归档包含越界路径。', 'AGENT_WORKSPACE_RECOVERY_RESTORE_PATH_DENIED');
            if (item.deleted) continue;
            const content = Buffer.from(String(item?.content || ''), 'base64'); bytes += content.length;
            if (bytes > MAX_BYTES) throw snapshotError('恢复归档超过安全上限。', 'AGENT_WORKSPACE_RECOVERY_RESTORE_TOO_LARGE');
            fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 }); fs.writeFileSync(output, content, { mode: item.executable ? 0o700 : 0o600, flag: 'wx' });
        }
    } catch (error) { fs.rmSync(target, { recursive: true, force: true }); throw error; }
    const result = { worktreeName: String(archive.worktreeName || ''), restoredFileCount: archive.files.filter(f => !f.deleted).length, restoredByteCount: bytes, archiveDigest: digest, restoreHandle };
    if (archive.version !== 2) return result;
    return restoreBase(archive.head, new Set(archive.files.map(file => file.path)), target, result)
        .catch(error => { fs.rmSync(target, { recursive: true, force: true }); throw error; });
}
module.exports = { createWorkspaceRecoverySnapshot, restoreWorkspaceRecoverySnapshot, snapshotRoot, isSensitiveSnapshotFile };
