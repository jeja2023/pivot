'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
    assertRealPathInside,
    resolveNonConflictingPath,
    resolveWithinRoot
} = require('../server/services/agent-path-safety');

const WINDOWS_FORBIDDEN_ENV_KEYS = ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'windir', 'SystemRoot'];
const POSIX_FORBIDDEN_ROOTS = [
    '/etc', '/bin', '/sbin', '/usr', '/var', '/boot', '/dev', '/proc', '/sys',
    '/lib', '/lib64', '/root', '/System', '/Library', '/Applications'
];

function writeError(message, code = 'DELIVERY_WRITE_FAILED', retryable = true) {
    const error = new Error(message);
    error.code = code;
    error.retryable = retryable;
    return error;
}

function grantError(message, code = 'DELIVERY_GRANT_INVALID') {
    const error = new Error(message);
    error.code = code;
    error.category = 'permission';
    return error;
}

function comparablePath(value, platform) {
    const text = path.resolve(String(value || ''));
    return platform === 'win32' ? text.replace(/\\+$/, '').toLowerCase() : text.replace(/\/+$/, '');
}

function isInside(parent, child, platform) {
    const from = comparablePath(parent, platform);
    const to = comparablePath(child, platform);
    if (!from || !to || from === to) return false;
    const relative = path.relative(from, to);
    return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function isSamePath(left, right, platform) {
    return Boolean(left) && Boolean(right) && comparablePath(left, platform) === comparablePath(right, platform);
}

function forbiddenSystemDirs(platform, env = process.env) {
    if (platform === 'win32') {
        return WINDOWS_FORBIDDEN_ENV_KEYS
            .map(key => env[key])
            .filter(value => typeof value === 'string' && value.trim())
            .map(value => path.resolve(value));
    }
    return POSIX_FORBIDDEN_ROOTS.filter(item => fs.existsSync(item)).map(item => path.resolve(item));
}

function assertWritableDirectory(directory) {
    const resolved = path.resolve(String(directory || ''));
    if (!resolved || !String(directory || '').trim()) throw writeError('缺少写入目录。', 'DELIVERY_DIR_REQUIRED', false);
    let stats;
    try {
        stats = fs.statSync(resolved);
    } catch (_) {
        throw writeError('保存目录不存在或已被移动，请重新选择后再试。', 'DELIVERY_DIR_MISSING', false);
    }
    if (!stats.isDirectory()) throw writeError('保存目标不是目录，请重新选择一个真实文件夹。', 'DELIVERY_DIR_INVALID', false);
    try {
        fs.accessSync(resolved, fs.constants.W_OK);
    } catch (_) {
        throw writeError('当前系统权限不足，无法写入所选目录。', 'DELIVERY_DIR_NOT_WRITABLE', false);
    }
    return resolved;
}

/** 校验单次保存所选目录：拒绝磁盘根、用户主目录本身/上级目录以及系统目录。 */
function validateOutputDirectory(directory, options = {}) {
    const platform = String(options.platform || process.platform);
    const homeDir = String(options.homeDir || os.homedir() || '');
    const raw = String(directory || '').trim();
    if (!raw) throw writeError('缺少写入目录。', 'DELIVERY_DIR_REQUIRED', false);
    const candidate = path.resolve(raw);
    let resolved = candidate;
    try {
        const stats = fs.statSync(candidate);
        if (!stats.isDirectory()) throw writeError('保存目标不是目录，请重新选择一个真实文件夹。', 'DELIVERY_DIR_INVALID', false);
        resolved = fs.realpathSync(candidate);
    } catch (error) {
        if (error?.code === 'DELIVERY_DIR_INVALID') throw error;
        throw writeError('保存目录不存在或已被移动，请重新选择后再试。', 'DELIVERY_DIR_MISSING', false);
    }
    const parsed = path.parse(resolved);
    if (isSamePath(resolved, parsed.root, platform)) {
        throw grantError('不允许保存到磁盘根目录，请选择一个具体的子文件夹。', 'DELIVERY_GRANT_ROOT_DENIED');
    }
    if (homeDir && isSamePath(resolved, homeDir, platform)) {
        throw grantError('不允许直接保存到用户主目录，请选择其中一个具体的子文件夹。', 'DELIVERY_GRANT_HOME_DENIED');
    }
    if (homeDir && isInside(resolved, homeDir, platform)) {
        throw grantError('不允许保存到包含用户主目录的上级目录，请选择更具体的子文件夹。', 'DELIVERY_GRANT_HOME_PARENT_DENIED');
    }
    const forbidden = forbiddenSystemDirs(platform, options.env || process.env);
    const hit = forbidden.find(item => isSamePath(resolved, item, platform) || isInside(item, resolved, platform));
    if (hit) {
        throw grantError('不允许保存到系统目录（如 Program Files、Windows 或系统盘保留目录）。', 'DELIVERY_GRANT_SYSTEM_DENIED');
    }
    assertWritableDirectory(resolved);
    const base = path.basename(resolved);
    const parent = path.basename(path.dirname(resolved));
    return { directory: resolved, pathHint: (base && parent ? `${parent}/${base}` : (base || resolved)).slice(0, 255) };
}

function webStreamToAsyncIterable(stream) {
    return {
        async *[Symbol.asyncIterator]() {
            const reader = stream.getReader();
            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) return;
                    if (value) yield Buffer.from(value);
                }
            } finally {
                try { reader.releaseLock(); } catch (_) {}
            }
        }
    };
}

function eventStreamToAsyncIterable(stream) {
    const pending = [];
    let finished = false;
    let failure = null;
    let wake = null;
    const notify = () => {
        const resolve = wake;
        wake = null;
        if (resolve) resolve();
    };
    stream.on('data', chunk => { pending.push(Buffer.from(chunk)); notify(); });
    stream.on('end', () => { finished = true; notify(); });
    stream.on('error', error => { failure = error; finished = true; notify(); });
    stream.on('aborted', () => {
        failure = failure || writeError('下载连接已中断。', 'DELIVERY_DOWNLOAD_ABORTED');
        finished = true;
        notify();
    });
    return {
        async *[Symbol.asyncIterator]() {
            for (;;) {
                if (pending.length) {
                    yield pending.shift();
                    continue;
                }
                if (failure) throw failure;
                if (finished) return;
                await new Promise(resolve => { wake = resolve; });
            }
        }
    };
}

function toAsyncIterable(source) {
    if (source === null || source === undefined) throw writeError('缺少可读取的字节流。', 'DELIVERY_SOURCE_REQUIRED', false);
    if (Buffer.isBuffer(source)) return [source];
    if (typeof source === 'string') return [Buffer.from(source, 'utf8')];
    if (source instanceof Uint8Array) return [Buffer.from(source)];
    if (typeof source[Symbol.asyncIterator] === 'function') return source;
    if (typeof source.getReader === 'function') return webStreamToAsyncIterable(source);
    if (typeof source.on === 'function') return eventStreamToAsyncIterable(source);
    throw writeError('不支持的字节流类型。', 'DELIVERY_SOURCE_UNSUPPORTED', false);
}

function safeUnlink(targetPath) {
    try { fs.unlinkSync(targetPath); } catch (_) {}
}

function syncDirectory(directory) {
    if (process.platform === 'win32') {
        try { fs.readdirSync(directory); } catch (_) {}
        return;
    }
    try {
        const fd = fs.openSync(directory, 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch (_) {}
}

function resolveDeliveryTargetPath(directory, filename, { allowOverwrite = false } = {}) {
    const root = assertWritableDirectory(directory);
    const desiredPath = resolveWithinRoot(root, filename, { allowSubdirectories: false });
    const desiredName = path.basename(desiredPath);
    if (allowOverwrite) {
        return { root, targetPath: desiredPath, filename: desiredName, overwritten: fs.existsSync(desiredPath) };
    }
    const targetPath = resolveNonConflictingPath(root, desiredName);
    assertRealPathInside(root, targetPath);
    return { root, targetPath, filename: path.basename(targetPath), overwritten: false };
}

/** 原子写入文件：临时文件 + SHA-256 摘要校验 + fsync + 防同名覆盖硬链接发布。 */
async function writeDeliveryFile(options = {}) {
    const {
        directory,
        filename,
        expectedDigest = '',
        source,
        allowOverwrite = false,
        maxBytes = 0,
        hooks = {}
    } = options;
    const target = resolveDeliveryTargetPath(directory, filename, { allowOverwrite });
    const tempPath = path.join(target.root, `.pivot-delivery-${crypto.randomBytes(8).toString('hex')}.tmp`);
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    let fd = null;
    try {
        fd = fs.openSync(tempPath, 'wx', 0o600);
        for await (const chunk of toAsyncIterable(source)) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            bytes += buffer.length;
            if (maxBytes && bytes > Number(maxBytes)) {
                throw writeError('内容超过单次写入体积上限，已中止写入。', 'DELIVERY_SIZE_LIMIT_EXCEEDED', false);
            }
            hash.update(buffer);
            let offset = 0;
            while (offset < buffer.length) {
                const size = fs.writeSync(fd, buffer, offset, buffer.length - offset);
                if (!size) throw writeError('写入未完成，请检查可用空间。', 'DELIVERY_WRITE_INCOMPLETE');
                offset += size;
            }
        }
        fs.fsyncSync(fd);
    } catch (error) {
        if (fd !== null) {
            try { fs.closeSync(fd); } catch (_) {}
            fd = null;
        }
        safeUnlink(tempPath);
        throw error;
    }
    try { fs.closeSync(fd); } catch (_) {}
    const digest = hash.digest('hex');
    const expected = String(expectedDigest || '').trim().toLowerCase();
    if (expected && digest !== expected) {
        safeUnlink(tempPath);
        const error = writeError('文件内容摘要与登记摘要不一致，已删除临时文件且不重试。', 'DELIVERY_DIGEST_MISMATCH', false);
        error.actualDigest = digest;
        error.expectedDigest = expected;
        throw error;
    }
    try {
        if (typeof hooks.beforeRename === 'function') await hooks.beforeRename({ tempPath, targetPath: target.targetPath, digest, bytes });
        if (allowOverwrite) fs.renameSync(tempPath, target.targetPath);
        else {
            fs.linkSync(tempPath, target.targetPath);
            safeUnlink(tempPath);
        }
    } catch (error) {
        safeUnlink(tempPath);
        throw error;
    }
    syncDirectory(target.root);
    return {
        targetPath: target.targetPath,
        filename: target.filename,
        directory: target.root,
        digest,
        bytes,
        overwritten: target.overwritten === true
    };
}

// 每次只授权本次生成的文件。模型不能指定本机目标目录或替换已有文件。
async function deliverLocalOutput({ filename, source, maxBytes, choose, check, onOutput, expectedDigest, prepare }) {
    const picked = await choose({ title: '选择本次保存目录 · ' + filename, properties: ['openDirectory', 'createDirectory'] });
    if (picked.canceled || !picked.filePaths?.[0]) {
        const error = new Error('已取消本机保存。');
        if (expectedDigest) error.code = 'LOCAL_SAVE_CANCELLED';
        throw error;
    }
    const { directory } = validateOutputDirectory(picked.filePaths[0]);
    await check();
    const initial = fs.statSync(directory);
    await prepare?.(directory);
    const output = await writeDeliveryFile({
        directory, filename, source, maxBytes, expectedDigest,
        hooks: { beforeRename: async ({ bytes, targetPath }) => {
            await check();
            const current = fs.statSync(directory);
            if (current.dev !== initial.dev || current.ino !== initial.ino || !bytes || fs.existsSync(targetPath) || validateOutputDirectory(directory).directory !== directory) {
                throw new Error('输出为空或保存目录发生变化，请重新选择。');
            }
        } }
    });
    onOutput?.(output);
    return { fileName: output.filename, bytes: output.bytes, digest: output.digest, retained: true, location: '本机' };
}

module.exports = { deliverLocalOutput, validateOutputDirectory, writeDeliveryFile };
