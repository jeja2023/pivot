'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createContentStore } = require('./content-addressed-files');
const { encryptSecret, decryptSecret } = require('../security');
const { logger } = require('../logger');

const root = path.resolve(process.env.DATA_DIR || path.join(__dirname, '../../data'), 'critical-write-journal');
const walRoot = path.join(root, 'wal');
const store = createContentStore({ rootResolver: () => root, durable: true, errorPrefix: 'CRITICAL_WRITE' });
const kinds = new Set(['auditLogs', 'modelUsageEvents']);
const filename = /^[a-f0-9-]{36}\.json$/;
const uuidPattern = /^[a-f0-9-]{36}$/;

const GROUP_COMMIT_MS = 10;
const GROUP_COMMIT_MAX_ITEMS = 64;
const MAX_SEGMENT_BYTES = 8 * 1024 * 1024;
const MAX_WAL_READ_BYTES = 64 * 1024 * 1024;
const MAX_RECORD_BYTES = 2 * 1024 * 1024;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

const kindStates = new Map();

function getKindState(kind) {
    let state = kindStates.get(kind);
    if (!state) {
        state = {
            kind,
            nextSeq: 1,
            activeSegment: null,
            closedSegments: new Map(),
            idToSegment: new Map(),
            pendingWrites: [],
            flushTimer: null,
            opChain: Promise.resolve()
        };
        kindStates.set(kind, state);
    }
    return state;
}

function enqueueOp(state, task) {
    const next = state.opChain.then(task, task);
    state.opChain = next.catch(() => {});
    return next;
}

function segmentName(kind, seq) {
    return `${kind}-${String(seq).padStart(12, '0')}.wal`;
}

function segmentRegex(kind) {
    return new RegExp(`^${kind}-(\\d{12})\\.wal$`);
}

function sha256Hex(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

async function syncDirectory(dirPath) {
    if (process.platform === 'win32') return;
    const handle = await fs.open(dirPath, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
}

async function syncData(handle) {
    if (typeof handle.datasync === 'function') await handle.datasync();
    else await handle.sync();
}

async function ensureWalDir() {
    await fs.mkdir(walRoot, { recursive: true, mode: DIR_MODE });
    const stat = await fs.lstat(walRoot);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error('关键写入 WAL 目录异常，已停止写入。');
    }
    const realRoot = await fs.realpath(root);
    const realWal = await fs.realpath(walRoot);
    if (realWal !== path.resolve(realRoot, 'wal')) {
        throw new Error('关键写入 WAL 目录越界，已停止写入。');
    }
}

async function writeAll(handle, buffer) {
    let offset = 0;
    while (offset < buffer.length) {
        const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
        if (bytesWritten <= 0) throw new Error('关键写入 WAL 写入字节数为 0。');
        offset += bytesWritten;
    }
}

async function ensureActiveSegment(state) {
    if (state.activeSegment?.handle) return state.activeSegment;
    await ensureWalDir();
    // 恢复可能因队列达到上限而暂停。新写入绝不能复用尚未扫描和登记的历史段。
    for (;;) {
        const seq = state.nextSeq++;
        const filePath = path.join(walRoot, segmentName(state.kind, seq));
        let handle;
        try { handle = await fs.open(filePath, 'ax', FILE_MODE); }
        catch (error) {
            if (error.code !== 'EEXIST') throw error;
            const existing = await fs.lstat(filePath);
            if (!existing.isFile() || existing.isSymbolicLink()) throw new Error('关键写入 WAL 分段文件异常。');
            continue;
        }
        try { await syncDirectory(walRoot); }
        catch (error) { await handle.close(); throw error; }
        state.activeSegment = { seq, filePath, handle, bytes: 0, pendingIds: new Set() };
        return state.activeSegment;
    }
}

async function closeActiveSegment(state, { unlinkIfEmpty = false } = {}) {
    const active = state.activeSegment;
    if (!active) return;
    state.activeSegment = null;
    if (active.handle) {
        await active.handle.close().catch(() => {});
        active.handle = null;
    }
    if (active.pendingIds.size === 0) {
        if (unlinkIfEmpty) {
            await fs.unlink(active.filePath).catch(err => {
                if (err.code !== 'ENOENT') throw err;
            });
            await syncDirectory(walRoot).catch(() => {});
        }
    } else {
        state.closedSegments.set(active.seq, { filePath: active.filePath, pendingIds: active.pendingIds });
    }
}

function scheduleFlush(state) {
    if (state.flushTimer) {
        clearTimeout(state.flushTimer);
        state.flushTimer = null;
    }
    if (!state.pendingWrites.length) return;
    enqueueOp(state, async () => {
        while (state.pendingWrites.length > 0) {
            let length = 0, bytes = 0;
            while (length < GROUP_COMMIT_MAX_ITEMS && length < state.pendingWrites.length) {
                const size = state.pendingWrites[length].lineBuffer.length;
                if (length && bytes + size > MAX_SEGMENT_BYTES) break;
                bytes += size;
                length++;
            }
            const batch = state.pendingWrites.splice(0, length);
            const combined = Buffer.concat(batch.map(entry => entry.lineBuffer));
            try {
                if (state.activeSegment && state.activeSegment.bytes + combined.length > MAX_SEGMENT_BYTES) {
                    await closeActiveSegment(state, { unlinkIfEmpty: true });
                }
                const segment = await ensureActiveSegment(state);
                await writeAll(segment.handle, combined);
                await syncData(segment.handle);
                segment.bytes += combined.length;
                for (const entry of batch) {
                    segment.pendingIds.add(entry.deliveryId);
                    state.idToSegment.set(entry.deliveryId, segment.seq);
                    entry.resolve(entry.record);
                }
                if (segment.bytes >= MAX_SEGMENT_BYTES) {
                    await closeActiveSegment(state, { unlinkIfEmpty: true });
                }
            } catch (error) {
                await closeActiveSegment(state, { unlinkIfEmpty: false }).catch(() => {});
                for (const entry of batch) entry.reject(error);
            }
        }
    });
}

function save(kind, item) {
    if (!kinds.has(kind)) return Promise.reject(new Error('关键写入类型未登记。'));
    const deliveryId = item.deliveryId || crypto.randomUUID();
    if (!filename.test(`${deliveryId}.json`)) return Promise.reject(new Error('关键写入标识无效。'));
    const record = { ...item, deliveryId };
    const serialized = JSON.stringify(record);
    if (Buffer.byteLength(serialized) > MAX_RECORD_BYTES) {
        return Promise.reject(new Error('关键写入记录超过安全上限，请缩短审计摘要。'));
    }
    const payload = encryptSecret(serialized, `pivot.critical-write:${kind}:${deliveryId}`);
    const frame = JSON.stringify({ id: deliveryId, c: payload, h: sha256Hex(payload) }) + '\n';
    const state = getKindState(kind);
    return new Promise((resolve, reject) => {
        state.pendingWrites.push({ deliveryId, record, lineBuffer: Buffer.from(frame, 'utf8'), resolve, reject });
        if (state.pendingWrites.length >= GROUP_COMMIT_MAX_ITEMS) {
            scheduleFlush(state);
        } else if (!state.flushTimer) {
            state.flushTimer = setTimeout(() => scheduleFlush(state), GROUP_COMMIT_MS);
        }
    });
}

async function appendAck(filePath, ids, activeHandle = null) {
    const line = Buffer.from(JSON.stringify({ ack: ids }) + '\n', 'utf8');
    const handle = activeHandle || await fs.open(filePath, 'a', FILE_MODE);
    let offset;
    try {
        offset = (await handle.stat()).size;
        await writeAll(handle, line);
    } catch (error) {
        // 写入中断时回到上一完整帧，不能在半条回执后继续追加。
        // Windows 追加句柄不允许直接截断，重新以可写模式打开同一受控文件。
        if (offset !== undefined) await fs.truncate(filePath, offset);
        throw error;
    } finally { if (!activeHandle) await handle.close(); }
    return line.length;
}

async function removeBatch(kind, deliveryIds = []) {
    if (!kinds.has(kind)) throw new Error('关键写入类型未登记。');
    const ids = [...new Set((deliveryIds || []).map(id => String(id || '')))];
    if (!ids.length) return { removed: 0, failed: 0, failedKeys: [] };
    for (const id of ids) {
        if (!filename.test(`${id}.json`)) throw new Error('关键写入标识无效。');
    }
    const state = getKindState(kind);
    return enqueueOp(state, async () => {
        const walAcksBySeq = new Map();
        const legacyIds = [];
        let removed = 0;
        for (const id of ids) {
            const seq = state.idToSegment.get(id);
            if (seq !== undefined) {
                let list = walAcksBySeq.get(seq);
                if (!list) { list = []; walAcksBySeq.set(seq, list); }
                list.push(id);
            } else {
                legacyIds.push(id);
            }
        }
        const failedKeys = [];
        let dirDirty = false;
        for (const [seq, seqIds] of walAcksBySeq.entries()) {
            const active = state.activeSegment?.seq === seq;
            const segment = active ? state.activeSegment : state.closedSegments.get(seq);
            if (!segment) throw new Error('关键写入分段尚未恢复，请重新核对。');
            if (segment.pendingIds.size > seqIds.length) {
                const written = await appendAck(segment.filePath, seqIds, segment.handle);
                if (active) segment.bytes += written;
            }
            for (const id of seqIds) {
                segment.pendingIds.delete(id);
                state.idToSegment.delete(id);
                removed++;
            }
            if (segment.pendingIds.size) continue;
            if (active) {
                await closeActiveSegment(state, { unlinkIfEmpty: true });
            } else {
                await fs.unlink(segment.filePath).catch(err => {
                    if (err.code !== 'ENOENT') failedKeys.push(...seqIds.map(id => `${kind}/${id}.json`));
                });
                state.closedSegments.delete(seq);
                dirDirty = true;
            }
        }
        if (dirDirty) await syncDirectory(walRoot).catch(() => {});
        if (legacyIds.length) {
            const legacyResult = await store.removeStorageFiles(legacyIds.map(id => `${kind}/${id}.json`));
            removed += legacyResult.removed;
            failedKeys.push(...legacyResult.failedKeys);
        }
        return { removed, failed: failedKeys.length, failedKeys };
    });
}

async function remove(kind, deliveryId) {
    if (!kinds.has(kind) || !filename.test(`${deliveryId}.json`)) throw new Error('关键写入标识无效。');
    const result = await removeBatch(kind, [deliveryId]);
    if (result.failed > 0) throw new Error('关键写入回执清理失败，将在恢复时复核。');
}

async function quarantine(kind, item, error) {
    if (!kinds.has(kind)) throw new Error('关键写入类型未登记。');
    const deliveryId = item?.deliveryId || crypto.randomUUID();
    if (!filename.test(`${deliveryId}.json`)) throw new Error('关键写入标识无效。');
    const envelope = {
        kind,
        deliveryId,
        quarantinedAt: new Date().toISOString(),
        errorCode: String(error?.code || ''),
        errorMessage: String(error?.message || error || '').slice(0, 500),
        item
    };
    const serialized = JSON.stringify(envelope);
    const payload = encryptSecret(serialized, `pivot.critical-write-dead-letter:${kind}:${deliveryId}`);
    const temp = await store.writeBufferToTemp(Buffer.from(payload));
    try { await store.promoteTempToStorage(temp, `dead-letter/${kind}/${deliveryId}.json`); }
    finally { await store.removeTempFile(temp); }
    await removeBatch(kind, [deliveryId]).catch(() => {});
    return { kind, deliveryId };
}

async function parseWalSegment(kind, filePath, unacked) {
    const stat = await fs.lstat(filePath).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
    });
    if (!stat) return false;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_WAL_READ_BYTES) {
        throw new Error('关键写入 WAL 分段文件异常或超限，请检查存储。');
    }
    const content = await fs.readFile(filePath);
    let end = content.length;
    while (end && content[end - 1] === 10) end--;
    let start = 0;
    for (; start < end;) {
        const newline = content.indexOf(10, start);
        const stop = newline < 0 ? content.length : newline;
        const raw = content.toString('utf8', start, stop);
        const isLastNonEmpty = stop >= end;
        const offset = start;
        start = stop + 1;
        if (!raw) continue;
        let frame;
        try {
            frame = JSON.parse(raw);
        } catch (_) {
            if (isLastNonEmpty) {
                return repairTail(filePath, content, offset);
            }
            throw new Error('关键写入 WAL 中部帧损坏，请检查存储。');
        }
        if (Array.isArray(frame?.ack)) {
            for (const ackId of frame.ack) {
                if (typeof ackId === 'string' && uuidPattern.test(ackId)) unacked.delete(ackId);
            }
            continue;
        }
        if (typeof frame?.id === 'string' && uuidPattern.test(frame.id) && typeof frame.c === 'string' && typeof frame.h === 'string') {
            if (sha256Hex(frame.c) !== frame.h) {
                if (isLastNonEmpty) {
                    return repairTail(filePath, content, offset);
                }
                throw new Error('关键写入 WAL 记录校验和损坏，请检查存储。');
            }
            const item = JSON.parse(decryptSecret(frame.c, `pivot.critical-write:${kind}:${frame.id}`));
            if (item.deliveryId !== frame.id) throw new Error('关键写入身份不匹配，请检查存储。');
            unacked.set(frame.id, item);
            continue;
        }
        if (isLastNonEmpty) {
            return repairTail(filePath, content, offset);
        }
        throw new Error('关键写入 WAL 存在未知帧格式，请检查存储。');
    }
    // 完整帧若只缺换行，也须先补齐分隔符，避免后续回执拼入同一行。
    if (content.length && content.at(-1) !== 10) await fs.appendFile(filePath, '\n', { flush: true });
}

async function repairTail(filePath, content, offset) {
    const dir = path.join(root, 'damaged-tails');
    await fs.mkdir(dir, { recursive: true, mode: DIR_MODE });
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('关键日志异常尾部归档目录无效。');
    const archive = await fs.open(path.join(dir, path.basename(filePath) + '-' + crypto.randomUUID()), 'wx', FILE_MODE);
    try {
        await writeAll(archive, content.subarray(offset));
        await archive.sync();
    } finally { await archive.close(); }
    await syncDirectory(dir);
    await syncDirectory(root);
    const handle = await fs.open(filePath, 'r+');
    try {
        if ((await handle.stat()).size !== content.length) throw new Error('关键日志恢复时发生变化，请重试。');
        await handle.truncate(offset);
        await handle.sync();
    } finally { await handle.close(); }
    logger.warn({ offset, bytes: content.length - offset }, '关键日志异常尾部已留档，恢复至最后一个完整帧');
}

async function recover(accept, { batchSize = 1 } = {}) {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 500) throw new Error('恢复批次大小无效。');
    await store.sweepTemporaryFiles();
    for (const kind of kinds) {
        const deliver = async items => batchSize === 1 ? accept(kind, items[0]) : accept(kind, items);
        const state = getKindState(kind);
        const segments = await enqueueOp(state, async () => {
            await closeActiveSegment(state);
            const entries = await fs.readdir(walRoot, { withFileTypes: true }).catch(error => {
                if (error.code === 'ENOENT') return [];
                throw error;
            });
            const pattern = segmentRegex(kind);
            const list = [];
            for (const entry of entries) {
                const match = pattern.exec(entry.name);
                if (!match) continue;
                if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('关键日志目录包含异常文件，请检查存储。');
                const seq = Number(match[1]);
                state.nextSeq = Math.max(state.nextSeq, seq + 1);
                list.push({ seq, filePath: path.join(walRoot, entry.name) });
            }
            return list.sort((a, b) => a.seq - b.seq);
        });
        let pending = [];
        // 1. 兼容恢复旧版逐条加密 JSON 文件
        let directory;
        try { directory = await fs.opendir(path.join(root, kind)); }
        catch (error) { if (error.code !== 'ENOENT') throw error; directory = null; }
        if (directory) {
            for await (const entry of directory) {
                if (!entry.isFile() || !filename.test(entry.name)) throw new Error('关键写入目录包含异常文件，请检查存储。');
                const deliveryId = entry.name.slice(0, -5);
                const stat = await fs.lstat(path.join(root, kind, entry.name));
                if (stat.size > 4 * 1024 * 1024) throw new Error('关键写入记录超限，请检查存储。');
                const text = await store.readStorageFile(`${kind}/${entry.name}`);
                const item = JSON.parse(decryptSecret(text.toString('utf8'), `pivot.critical-write:${kind}:${deliveryId}`));
                if (item.deliveryId !== deliveryId) throw new Error('关键写入身份不匹配，请检查存储。');
                pending.push(item);
                if (pending.length >= batchSize) {
                    if (!await deliver(pending)) return false;
                    pending = [];
                }
            }
            if (pending.length && !await deliver(pending)) return false;
        }
        // 每次只保留一个分段的正文，回调在串行文件操作之外执行，允许回执入队。
        for (const { seq, filePath } of segments) {
            const items = await enqueueOp(state, async () => {
                const unacked = new Map();
                if (await parseWalSegment(kind, filePath, unacked) === false) return [];
                if (!unacked.size) {
                    await fs.unlink(filePath);
                    state.closedSegments.delete(seq);
                    await syncDirectory(walRoot);
                    return [];
                }
                const pendingIds = new Set(unacked.keys());
                for (const id of pendingIds) state.idToSegment.set(id, seq);
                state.closedSegments.set(seq, { filePath, pendingIds });
                return Array.from(unacked.values());
            });
            for (let i = 0; i < items.length; i += batchSize) {
                if (!await deliver(items.slice(i, i + batchSize))) return false;
            }
        }
    }
    return true;
}

module.exports = { save, remove, removeBatch, quarantine, recover };
