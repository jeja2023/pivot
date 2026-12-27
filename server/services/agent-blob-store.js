const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');

const MAX_INLINE_BYTES = 64 * 1024;

function blobRoot() {
    return path.resolve(process.env.AGENT_BLOB_DIR || path.join(process.env.DATA_DIR || path.join(__dirname, '../../data'), 'agent-blobs'));
}

async function putAgentBlob(value, options = {}) {
    const serialized = typeof value === 'string' ? value : JSON.stringify(value ?? {});
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes <= MAX_INLINE_BYTES) return { inline: true, bytes, ref: null };
    const digest = crypto.createHash('sha256').update(serialized).digest('hex');
    const runId = String(options.runId || 'unassigned').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'unassigned';
    const root = path.join(blobRoot(), runId);
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const filePath = path.join(root, `${digest}.json`);
    try {
        await fs.access(filePath);
    } catch (_) {
        await fs.writeFile(filePath, serialized, { encoding: 'utf8', mode: 0o600 });
    }
    return { inline: false, bytes, ref: `agent-blob://${runId}/${digest}`, filePath };
}

async function cleanupExpiredAgentBlobs({ retentionDays = 30, limit = 500, nowMs = Date.now(), queryFn = null } = {}) {
    const safeDays = Math.max(1, Number.parseInt(retentionDays, 10) || 30);
    const safeLimit = Math.min(2000, Math.max(1, Number.parseInt(limit, 10) || 500));
    const cutoffMs = nowMs - safeDays * 24 * 60 * 60 * 1000;
    const root = blobRoot();
    const dirs = await fs.readdir(root, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
    });
    const runDirs = dirs.filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && /^[a-zA-Z0-9._-]{1,80}$/.test(entry.name));
    // 截断到 80 字符的目录名可能与活跃任务冲突，仅对未超长目录执行关联检查清理。
    const checkableRunIds = runDirs.map(entry => entry.name).filter(name => name !== 'unassigned' && name.length < 80);
    const activeRuns = new Set();
    if (checkableRunIds.length > 0) {
        const read = queryFn || require('../db/client').query;
        for (let offset = 0; offset < checkableRunIds.length; offset += 500) {
            const batch = checkableRunIds.slice(offset, offset + 500);
            const rows = await read('SELECT id FROM agent_runs WHERE id = ANY(?::text[]) AND deleted_at IS NULL', [batch]);
            for (const row of (rows || [])) activeRuns.add(String(row.id));
        }
    }
    let deletedFiles = 0;
    let removedDirs = 0;
    for (const entry of runDirs) {
        if (deletedFiles >= safeLimit) break;
        const dirName = entry.name;
        if (dirName !== 'unassigned' && (dirName.length >= 80 || activeRuns.has(dirName))) continue;
        const dirPath = path.join(root, dirName);
        const files = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
        for (const file of files) {
            if (deletedFiles >= safeLimit) break;
            if (!file.isFile() || file.isSymbolicLink() || !/^[a-f0-9]{64}\.json$/i.test(file.name)) continue;
            const filePath = path.join(dirPath, file.name);
            const stat = await fs.lstat(filePath).catch(() => null);
            if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.mtimeMs >= cutoffMs) continue;
            await fs.unlink(filePath).catch(() => {});
            deletedFiles += 1;
        }
        if (dirName !== 'unassigned') {
            const remaining = await fs.readdir(dirPath).catch(() => ['keep']);
            if (remaining.length === 0) {
                await fs.rmdir(dirPath).catch(() => {});
                removedDirs += 1;
            }
        }
    }
    return { deletedFiles, removedDirs, retentionDays: safeDays };
}

module.exports = { MAX_INLINE_BYTES, putAgentBlob, cleanupExpiredAgentBlobs };
