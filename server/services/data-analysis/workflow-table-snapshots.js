'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { tempRoot, TMP_RETENTION_MS, MAX_UPLOAD_ROWS, MAX_UPLOAD_COLUMNS, resolveInside, withAnalysisSlot, bestEffortRemove } = require('./shared');
const { digestFile } = require('./bi/objects');

const MAX_SNAPSHOT_BYTES = 100 * 1024 * 1024;

function snapshotDirectory(user, source, ext) {
    const identity = [1, user.id, source.sha256, ext, MAX_UPLOAD_ROWS, MAX_UPLOAD_COLUMNS];
    const digest = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    return resolveInside(tempRoot, `workflow-snapshot-${digest}`);
}

async function readSnapshot(directory, signal) {
    const parquetPath = resolveInside(directory, 'data.parquet');
    try {
        const stat = await fs.lstat(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink() || Date.now() - stat.mtimeMs >= TMP_RETENTION_MS) return null;
        const [metadata, parquet] = await Promise.all([fs.lstat(resolveInside(directory, 'table.json')), fs.lstat(parquetPath)]);
        if (!metadata.isFile() || metadata.size > 512 * 1024 || !parquet.isFile() || parquet.size > MAX_SNAPSHOT_BYTES) return null;
        const table = JSON.parse(await fs.readFile(resolveInside(directory, 'table.json'), { encoding: 'utf8', signal }));
        if (!/^[a-f0-9]{64}$/.test(table?.parquetDigest || '')) return null;
        return { ...table, parquetPath };
    } catch (error) {
        signal?.throwIfAborted();
        if (['ENOENT', 'ENOTDIR'].includes(error.code) || error instanceof SyntaxError) return null;
        throw error;
    }
}

async function withWorkflowTableSnapshot(user, source, operation, signal) {
    const { withStagedWorkflowFile, ingestUpload } = require('./datasets');
    const ext = path.extname(source.name).toLowerCase();
    const directory = snapshotDirectory(user, source, ext);
    const existing = await readSnapshot(directory, signal);
    if (existing) {
        const working = await fs.mkdtemp(resolveInside(tempRoot, 'workflow-snapshot-read-'));
        try {
            const parquetPath = resolveInside(working, 'data.parquet');
            // 本次读取持有独立文件链接，快照清理可与查询并行。
            const linked = await fs.link(existing.parquetPath, parquetPath).then(() => true, error => {
                if (['ENOENT', 'EPERM', 'ENOTSUP'].includes(error.code)) return false;
                throw error;
            });
            if (linked && (await digestFile(parquetPath, signal)).digest === existing.parquetDigest) return await operation({ ...existing, parquetPath });
        } finally { await bestEffortRemove(working, { recursive: true }); }
    }

    return withStagedWorkflowFile(source, async (file, staging) => {
        const prepared = resolveInside(staging, 'prepared');
        await fs.mkdir(prepared, { mode: 0o700 });
        const ingest = await withAnalysisSlot(() => ingestUpload({ datasetDir: prepared, file, ext, withPreview: false }), { userId: user.id });
        const { columns, rowCount, sourceRowCount, truncated, parquetPath } = ingest;
        const rawTable = { columns, rowCount, sourceRowCount, truncated, parquetPath };
        const result = await operation(rawTable);
        signal?.throwIfAborted();
        const parquet = await fs.stat(parquetPath);
        if (parquet.size > MAX_SNAPSHOT_BYTES) return result;
        const { digest: parquetDigest } = await digestFile(parquetPath, signal);
        const table = { columns, rowCount, sourceRowCount, truncated, parquetDigest };
        await fs.unlink(ingest.sourcePath);
        await fs.writeFile(resolveInside(prepared, 'table.json'), JSON.stringify(table), { flag: 'wx', mode: 0o600 });
        try { await fs.rename(prepared, directory); }
        catch (error) {
            if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code) || !await fs.lstat(directory).catch(() => null)) throw error;
        }
        return result;
    });
}

module.exports = { withWorkflowTableSnapshot };
