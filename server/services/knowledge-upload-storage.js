'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { getKnowledgeLimits } = require('./resource-limits');
const { logger } = require('../logger');
const { clearDirSizeCache } = require('./dir-size-cache');

const projectRoot = path.resolve(__dirname, '../..');
const uploadRoot = process.env.PIVOT_UPLOAD_DIR || process.env.UPLOAD_DIR
    ? path.resolve(process.env.PIVOT_UPLOAD_DIR || process.env.UPLOAD_DIR)
    : path.join(projectRoot, 'uploads');
const knowledgeSourceRoot = path.join(uploadRoot, 'knowledge_docs');
const knowledgeSourceStageRoot = path.join(uploadRoot, '.knowledge-source-stage');
const allowedExtensions = new Set([
    '.txt', '.md', '.pdf',
    '.doc', '.docx',
    '.xls', '.xlsx',
    '.ofd',
    '.csv', '.json',
    '.html', '.htm',
    '.png', '.jpg', '.jpeg', '.webp', '.bmp'
]);
async function ensureKnowledgeSourceRoot() {
    await fs.promises.mkdir(knowledgeSourceRoot, { recursive: true });
}
async function hashFileSha256(filePath) {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    for await (const chunk of stream) hash.update(chunk);
    return hash.digest('hex');
}
function getSafeKnowledgeExtension(filename, { strict = false } = {}) {
    const ext = path.extname(String(filename || '')).toLowerCase();
    if (allowedExtensions.has(ext)) return ext;
    if (strict) {
        const error = new Error(`不支持的知识库文档格式: ${ext || '未知扩展名'}`);
        error.status = 400;
        error.statusCode = 400;
        throw error;
    }
    return '.txt';
}

function getKnowledgeSourcePath(relativePath) {
    if (!relativePath) return null;
    const normalized = String(relativePath).replace(/\\/g, '/');
    if (normalized.includes('%')) return null;
    if (!normalized.startsWith('uploads/knowledge_docs/') || normalized.includes('\0')) return null;
    const target = path.resolve(uploadRoot, normalized.slice('uploads/'.length));
    if (target !== knowledgeSourceRoot && !target.startsWith(knowledgeSourceRoot + path.sep)) return null;
    return target;
}

function toProjectRelativePath(filePath) {
    const uploadRelative = path.relative(uploadRoot, filePath).replace(/\\/g, '/');
    return uploadRelative ? `uploads/${uploadRelative}` : 'uploads';
}

async function persistUploadedKnowledgeFile(file, userId, docId) {
    await ensureKnowledgeSourceRoot();
    const safeUserId = String(Number.parseInt(userId, 10) || 'unknown');
    const ext = getSafeKnowledgeExtension(file.originalname, { strict: true });
    const targetDir = path.join(knowledgeSourceRoot, safeUserId);
    const targetPath = path.join(targetDir, `${docId}${ext}`);
    await fs.promises.mkdir(targetDir, { recursive: true });
    await fs.promises.rename(file.path, targetPath);
    const stat = await fs.promises.stat(targetPath);
    let sourceHash = '';
    try {
        sourceHash = await hashFileSha256(targetPath);
    } catch (error) {
        // 指纹只用于质量治理，不能让文件已经安全落地后因元数据计算失败而丢失任务。
        logger.warn({ err: error.message, docId }, '知识库文档指纹计算失败');
    }
    clearDirSizeCache();
    return {
        sourcePath: toProjectRelativePath(targetPath),
        sourceSize: stat.size,
        sourceHash
    };
}

async function discardUncommittedSourceUpload(userId, docId, title) {
    const target = path.join(knowledgeSourceRoot, String(userId), `${docId}${getSafeKnowledgeExtension(title)}`);
    await fs.promises.rm(target, { force: true }).catch(() => {});
}

async function pruneExpiredSourceStageFiles() {
    const entries = await fs.promises.readdir(knowledgeSourceStageRoot, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
    });
    const before = Date.now() - 24 * 60 * 60 * 1000;
    for (const entry of entries) {
        if (!entry.isFile() || !/^[a-f0-9-]{36}\.[a-z0-9]+$/iu.test(entry.name)) continue;
        const target = path.join(knowledgeSourceStageRoot, entry.name);
        const stat = await fs.promises.lstat(target).catch(() => null);
        if (stat?.isFile() && stat.mtimeMs < before) await fs.promises.rm(target, { force: true });
    }
}

async function hashSourceStream(stream, maxBytes = getKnowledgeLimits().uploadMaxBytes) {
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    for await (const chunk of stream) {
        bytes += chunk.length;
        if (bytes > maxBytes) throw new Error('资料超过知识库文件大小上限。');
        hash.update(chunk);
    }
    return hash.digest('hex');
}

async function openLocalSource(file, realRoot, fsPromises) {
    const resolved = await fsPromises.realpath(file.absolutePath);
    const relative = path.relative(realRoot, resolved);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error('文件已移出当前数据源目录。');
    }
    const expected = await fsPromises.lstat(resolved, { bigint: true });
    if (!expected.isFile() || expected.size > BigInt(getKnowledgeLimits().uploadMaxBytes)) throw new Error('资料已变化，请检查文件并重新同步。');
    const handle = await fsPromises.open(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    try {
        const actual = await handle.stat({ bigint: true });
        if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino || actual.size !== expected.size
            || actual.mtimeNs !== expected.mtimeNs || await fsPromises.realpath(file.absolutePath) !== resolved) {
            throw new Error('扫描期间文件发生变化，请重新同步。');
        }
        return handle;
    } catch (error) {
        await handle.close();
        throw error;
    }
}

async function stageSourceFile(file, stream, { fsPromises = fs.promises, signal } = {}) {
    await fsPromises.mkdir(knowledgeSourceStageRoot, { recursive: true });
    const ext = path.extname(file.name).toLowerCase();
    const target = path.join(knowledgeSourceStageRoot, `${crypto.randomUUID()}${ext}`);
    try {
        await pipeline(stream, fs.createWriteStream(target, { flags: 'wx' }), { signal });
    } catch (error) {
        await fsPromises.rm(target, { force: true }).catch(() => {});
        throw error;
    }
    return {
        path: target,
        originalname: file.name,
        mimetype: 'application/octet-stream',
        size: file.size
    };
}

module.exports = { hashSourceStream, openLocalSource, stageSourceFile, getKnowledgeSourcePath, hashFileSha256, persistUploadedKnowledgeFile,
    discardUncommittedSourceUpload, knowledgeSourceStageRoot, pruneExpiredSourceStageFiles };
