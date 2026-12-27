'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { encryptSecretWithKey, decryptSecretWithKey } = require('../../../security');
const { canonicalHash } = require('./canonical');
const { biError } = require('./errors');

const MAX_ENTRY_BYTES = 1024 * 1024;
const EMPTY_HASH = '0'.repeat(64);

function unavailable() { return biError('ANALYSIS_SECURITY_JOURNAL_UNAVAILABLE', '独立安全记录不可验证，已停止数据读取；请联系维护者核对安全日志和密钥。', 503); }
function within(root, target) { const relative = path.relative(root, target); return !relative || !relative.startsWith('..') && !path.isAbsolute(relative); }

async function journalConfiguration() {
    const root = String(process.env.DATA_ANALYSIS_SECURITY_JOURNAL_DIR || '').trim();
    const keyFile = String(process.env.DATA_ANALYSIS_SECURITY_KEY_FILE || '').trim();
    if (!root || !keyFile || !path.isAbsolute(root) || !path.isAbsolute(keyFile)) throw unavailable();
    const resolved = path.resolve(root), keyPath = path.resolve(keyFile);
    const primaryRoots = [process.env.DATA_DIR || path.resolve(__dirname, '../../../../data'), ...Object.values(require('../../offline-backup-bundle').backupPaths())];
    for (const primary of primaryRoots) if (within(path.resolve(primary), resolved) || within(resolved, path.resolve(primary)) || within(path.resolve(primary), keyPath)) throw unavailable();
    if (within(resolved, keyPath)) throw unavailable();
    await fs.mkdir(resolved, { recursive: true, mode: 0o700 });
    const rootStat = await fs.lstat(resolved), keyStat = await fs.lstat(keyPath);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !keyStat.isFile() || keyStat.isSymbolicLink() || keyStat.size > 4096 || process.platform !== 'win32' && (rootStat.mode & 0o077)) throw unavailable();
    const actual = await fs.realpath(resolved), actualKey = await fs.realpath(keyPath);
    if (actual !== resolved || actualKey !== keyPath) throw unavailable();
    const key = (await fs.readFile(keyPath, 'utf8')).trim();
    if (!/^[a-f0-9]{64,128}$/i.test(key) || process.platform !== 'win32' && (keyStat.mode & 0o077)) throw unavailable();
    return { root: resolved, key, durability: process.platform === 'win32' ? 'file-fsync-windows-local-validation' : 'file-and-directory-fsync' };
}

async function syncDirectory(directory) {
    let handle;
    try { handle = await fs.open(directory, 'r'); await handle.sync(); }
    catch (error) { if (process.platform !== 'win32' || !['EISDIR', 'EPERM', 'EINVAL', 'EBADF'].includes(error.code)) throw error; }
    finally { await handle?.close(); }
}

function padPosition(position) {
    return `${String(position).padStart(16, '0')}.entry`;
}

async function prepareChainDirectory(config, originId) {
    if (!/^[a-f0-9-]{36}$/i.test(originId)) throw unavailable();
    if ((await fs.readdir(config.root)).some(name => /^[a-f0-9-]{36}$/i.test(name) && name !== originId)) throw unavailable();
    const directory = path.join(config.root, originId);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || process.platform !== 'win32' && (stat.mode & 0o077)) throw unavailable();
    await syncDirectory(config.root);
    const names = (await fs.readdir(directory)).sort();
    return { directory, names };
}

async function readChainRange(config, originId, directory, names, startIndex, initial, options = {}) {
    const retainRecords = options.retainRecords !== false;
    const entries = initial ? initial.entries.slice() : [];
    const byId = initial ? new Map(initial.byId) : new Map();
    let previous = initial ? initial.hash : EMPTY_HASH;
    let last = initial ? initial.last : null;
    for (let index = startIndex; index < names.length; index++) {
        const name = names[index];
        if (!/^\d{16}\.entry$/.test(name)) throw unavailable();
        const position = entries.length + 1;
        if (name !== padPosition(position)) throw unavailable();
        const file = path.join(directory, name), info = await fs.lstat(file);
        if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_ENTRY_BYTES) throw unavailable();
        const envelope = JSON.parse(await fs.readFile(file, 'utf8'));
        if (envelope.position !== position || envelope.previous !== previous || envelope.originId !== originId || !String(envelope.sealed).startsWith('enc:v2:')) throw unavailable();
        const record = JSON.parse(decryptSecretWithKey(envelope.sealed, config.key, `pivot.bi.security:${originId}:${position}:${previous}`));
        if (record.origin_id !== originId || !record.event_id || byId.has(record.event_id)) throw unavailable();
        const hash = canonicalHash(envelope);
        const recordHash = canonicalHash(record);
        // 常驻运行缓存只需保留摘要、位置和事件编号，避免将历史完整记录负载常驻堆内存。
        const stored = retainRecords
            ? { position, hash, eventId: record.event_id, recordHash, record }
            : { position, hash, eventId: record.event_id, recordHash };
        entries.push(stored); byId.set(record.event_id, stored); previous = hash;
        last = info;
    }
    return { directory, entries, byId, names: names.slice(), position: entries.length, hash: previous, last, retainRecords };
}

async function readChain(config, originId, options = {}) {
    const { directory, names } = await prepareChainDirectory(config, originId);
    return readChainRange(config, originId, directory, names, 0, null, { retainRecords: options?.retainRecords !== false });
}

// 仅从已校验前缀尾部增量读取新追加条目；若前缀或排序连续性存疑则回退全量重检。
async function readChainTail(config, originId, base, lastStat, options = {}) {
    const { directory, names } = await prepareChainDirectory(config, originId);
    if (directory !== base.directory || names.length < base.position) return null;
    for (let index = 0; index < base.position; index++) {
        if (names[index] !== padPosition(index + 1)) return null;
    }
    let currentLast = null;
    if (base.position > 0) {
        if (!lastStat) return null;
        currentLast = await fs.lstat(path.join(directory, padPosition(base.position)));
        if (!currentLast.isFile() || currentLast.isSymbolicLink() || currentLast.size !== lastStat.size || currentLast.mtimeMs !== lastStat.mtimeMs) return null;
    }
    const retainRecords = options?.retainRecords !== undefined ? Boolean(options.retainRecords) : base?.retainRecords !== false;
    return readChainRange(config, originId, directory, names, base.position, { ...base, last: currentLast }, { retainRecords });
}

async function appendSecurityRecord(config, chain, record) {
    const recordHash = canonicalHash(record);
    const duplicate = chain.byId.get(record.event_id);
    if (duplicate) {
        const existingHash = duplicate.recordHash || (duplicate.record ? canonicalHash(duplicate.record) : '');
        if (existingHash !== recordHash) throw unavailable();
        return duplicate.record ? duplicate : { ...duplicate, record };
    }
    const position = chain.position + 1;
    const envelope = { version: 1, originId: record.origin_id, position, previous: chain.hash,
        sealed: encryptSecretWithKey(JSON.stringify(record), config.key, `pivot.bi.security:${record.origin_id}:${position}:${chain.hash}`) };
    const bytes = Buffer.from(JSON.stringify(envelope));
    if (bytes.length > MAX_ENTRY_BYTES) throw unavailable();
    const entryName = padPosition(position);
    const file = path.join(chain.directory, entryName);
    const temporary = path.join(config.root, `pending-${crypto.randomUUID()}`);
    const handle = await fs.open(temporary, 'wx', 0o600);
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    try {
        // 仅发布完全写入的字节；硬链接是原子的，不会像 POSIX 上的 rename 那样覆盖其他写入方的条目。

        await fs.link(temporary, file);
        await syncDirectory(chain.directory);
    } finally { await fs.unlink(temporary).catch(() => {}); await syncDirectory(config.root); }
    const stat = await fs.stat(file);
    const hash = canonicalHash(envelope);
    const retainRecords = chain.retainRecords !== false;
    const stored = retainRecords
        ? { position, hash, eventId: record.event_id, recordHash, record, stat }
        : { position, hash, eventId: record.event_id, recordHash };
    chain.entries.push(stored); chain.byId.set(record.event_id, stored); chain.position = position; chain.hash = hash; chain.last = stat;
    if (Array.isArray(chain.names)) chain.names.push(entryName);
    return retainRecords ? stored : { ...stored, record, stat };
}

module.exports = { configuration: journalConfiguration, readChain, readChainTail, append: appendSecurityRecord, unavailable, EMPTY_HASH };
