'use strict';

const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const sealed = require('./backup-sealed-files');
const { manifestName, createEncryptedBundle, openEncryptedBundle } = require('./offline-backup-encryption');
const LEGACY_BACKUP_SOURCES = ['cas', 'uploads', 'document-processing', 'analysis', 'agent-blobs', 'agent-runtime-packs', 'agent-skills'];
const BACKUP_SOURCES = Object.freeze([...LEGACY_BACKUP_SOURCES, 'critical-writes']);
const OPTIONAL_SOURCES = new Set(['document-processing', 'analysis', 'agent-blobs', 'agent-runtime-packs', 'agent-skills', 'critical-writes']);
const TEMPORARY_ROOTS = new Set(['document-processing', 'analysis']);

function backupPaths(env = process.env, root = path.resolve(__dirname, '../..')) {
    const data = path.resolve(env.DATA_DIR || path.join(root, 'data'));
    return {
        cas: path.resolve(env.PIVOT_ARTIFACT_CAS_DIR || path.join(data, 'agent-artifact-objects')),
        uploads: path.resolve(env.PIVOT_UPLOAD_DIR || env.UPLOAD_DIR || path.join(root, 'uploads')),
        'document-processing': path.resolve(env.PIVOT_DOCUMENT_PROCESSING_DIR || path.join(data, 'document-processing')),
        analysis: path.resolve(env.PIVOT_ANALYSIS_DIR || path.join(data, 'analysis')),
        'agent-blobs': path.resolve(env.AGENT_BLOB_DIR || path.join(data, 'agent-blobs')),
        'agent-runtime-packs': path.resolve(env.PIVOT_RUNTIME_PACK_ROOT || path.join(data, 'agent-runtime-packs')),
        'agent-skills': require('./agent-skill-storage').resolveSkillStorageRoot(env, root),
        'critical-writes': path.join(data, 'critical-write-journal')
    };
}

async function digestFile(file) {
    const hash = crypto.createHash('sha256');
    for await (const chunk of require('fs').createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}

async function collectFiles(root, relative = '', { excludeTemporary = false } = {}) {
    const files = [];
    for (const item of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
        if (excludeTemporary && !relative && item.name.toLowerCase() === 'tmp') continue;
        const name = path.join(relative, item.name);
        if (item.isSymbolicLink()) throw new Error('备份目录含符号链接，请先确认实际存储位置。');
        if (item.isDirectory()) files.push(...await collectFiles(root, name, { excludeTemporary }));
        else if (item.isFile()) files.push(name);
        else throw new Error('备份目录含不支持的文件类型。');
    }
    return files;
}

function validateManifest(manifest) {
    if (!Array.isArray(manifest.files) || !manifest.files.length || !manifest.files.some(item => item.path === 'database.dump')) {
        throw new Error('备份清单格式或数据库备份缺失。');
    }
    const names = manifest.version === 1 ? ['cas', 'uploads'] : manifest.version === 2 ? LEGACY_BACKUP_SOURCES : BACKUP_SOURCES;
    if (manifest.version >= 2) {
        if (!manifest.sources || Object.keys(manifest.sources).length !== names.length || names.some(name => !['included', 'absent'].includes(manifest.sources[name]))) throw new Error('备份来源清单不完整。');
        for (const name of names) {
            if (!OPTIONAL_SOURCES.has(name) && manifest.sources[name] !== 'included') throw new Error('必需备份来源缺失。');
        }
    }
    const expected = new Set(['manifest.json']);
    for (const item of manifest.files) {
        const parts = String(item.path || '').split('/');
        if (!(item.path === 'database.dump' || names.includes(parts[0]) && parts.length > 1 && !String(item.path).includes('\\'))
            || item.path.split('/').some(part => part === '..' || part === '.' || !part)
            || manifest.version >= 2 && item.path !== 'database.dump' && (manifest.sources[parts[0]] !== 'included' || TEMPORARY_ROOTS.has(parts[0]) && parts[1].toLowerCase() === 'tmp')
            || expected.has(item.path)) throw new Error('备份清单含非法或重复路径。');
        if (!Number.isSafeInteger(item.bytes) || item.bytes < 0 || !/^[a-f0-9]{64}$/.test(item.sha256)) throw new Error('备份文件长度或摘要无效。');
        expected.add(item.path);
    }
    return { names, expected };
}

async function verifyBackupBundle(root, { keyFile } = {}) {
    return checkBundle(root, keyFile, false);
}

async function checkBundle(root, keyFile, creating) {
    const actual = (await collectFiles(root)).map(name => name.split(path.sep).join('/'));
    if (creating) {
        const index = actual.indexOf('incomplete');
        if (index >= 0) actual.splice(index, 1);
    }
    if (actual.includes(manifestName)) {
        const { manifest, files } = await openEncryptedBundle(root, keyFile, actual, validateManifest);
        for (const file of files) await sealed.verifyFile(file);
        return manifest;
    }
    if (keyFile) throw new Error('指定了加密校验，但未找到加密备份清单。');
    const manifest = JSON.parse(await fs.readFile(path.join(root, 'manifest.json'), 'utf8'));
    if (![1, 2, 3].includes(manifest.version)) throw new Error('备份清单格式或数据库备份缺失。');
    const { names, expected } = validateManifest(manifest);
    if (manifest.version >= 2) {
        for (const name of names) {
            if (!(await fs.lstat(path.join(root, name))).isDirectory()) throw new Error('备份来源目录缺失。');
        }
    }
    for (const item of manifest.files) {
        const file = path.join(root, item.path);
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.size !== item.bytes || await digestFile(file) !== item.sha256) throw new Error(`备份文件校验失败：${item.path}`);
    }
    if (actual.some(name => !expected.has(name))) throw new Error('备份目录包含未登记文件。');
    return manifest;
}

async function unpackBackupBundle(root, { output, keyFile }) {
    const { manifest, files } = await openEncryptedBundle(root, keyFile, await collectFiles(root), validateManifest);
    const target = path.resolve(output);
    if (await fs.realpath(path.dirname(target)) !== path.dirname(target)) throw new Error('解包目录的父目录必须为真实路径。');
    if (sealed.inside(await fs.realpath(root), target)) throw new Error('请在备份目录之外解包。');
    await fs.mkdir(target, { mode: 0o700 });
    await sealed.privateDirectory(target);
    await fs.writeFile(path.join(target, 'incomplete'), '解包尚未完成。', { flag: 'wx', mode: 0o600 });
    for (const name of BACKUP_SOURCES) await fs.mkdir(path.join(target, name), { mode: 0o700 });
    for (const [i, file] of files.entries()) {
        const destination = path.resolve(target, manifest.files[i].path);
        if (!sealed.inside(target, destination)) throw new Error('解包路径越界。');
        await sealed.restoreFile({ ...file, destination });
    }
    const plain = { ...manifest, version: 3 };
    await fs.writeFile(path.join(target, 'manifest.json'), JSON.stringify(plain), { mode: 0o600, flag: 'wx' });
    await checkBundle(target, undefined, true);
    await fs.unlink(path.join(target, 'incomplete'));
    return plain;
}

async function createBackupBundle({ output, maintenanceConfirmed, env = process.env, root, dumpDatabase, keyFile }) {
    if (maintenanceConfirmed !== true) throw new Error('请先停止所有应用写入与后台任务，再显式确认维护窗口。');
    const sources = backupPaths(env, root);
    const requested = path.resolve(output);
    const target = path.join(await fs.realpath(path.dirname(requested)), path.basename(requested));
    const sourceStates = {};
    const resolvedSources = [];
    const inventory = new Map();
    for (const [name, source] of Object.entries(sources)) {
        let realSource;
        try { realSource = await fs.realpath(source); }
        catch (error) {
            const explicitlyConfigured = (name === 'document-processing' && env.PIVOT_DOCUMENT_PROCESSING_DIR) || (name === 'analysis' && env.PIVOT_ANALYSIS_DIR)
                || (name === 'agent-blobs' && env.AGENT_BLOB_DIR) || (name === 'agent-runtime-packs' && env.PIVOT_RUNTIME_PACK_ROOT)
                || (name === 'agent-skills' && String(env.AGENT_SKILL_ROOT || '').trim());
            if (error.code !== 'ENOENT' || !OPTIONAL_SOURCES.has(name) || explicitlyConfigured) throw error;
            sourceStates[name] = 'absent';
            continue;
        }
        const relative = path.relative(realSource, target);
        if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) throw new Error('备份输出目录不得位于被备份目录内。');
        for (const other of resolvedSources) {
            const forward = path.relative(other, realSource), backward = path.relative(realSource, other);
            if (!forward || !backward || (!forward.startsWith('..') && !path.isAbsolute(forward)) || (!backward.startsWith('..') && !path.isAbsolute(backward))) throw new Error('备份来源目录不得相互包含。');
        }
        resolvedSources.push(realSource);
        sourceStates[name] = 'included';
        inventory.set(name, await collectFiles(source, '', { excludeTemporary: TEMPORARY_ROOTS.has(name) }));
    }
    // 不覆盖旧备份；失败留下 incomplete 标记，禁止把半包当成成功恢复点。
    await fs.mkdir(target, { mode: 0o700 });
    await fs.writeFile(path.join(target, 'incomplete'), '备份尚未完成。', { mode: 0o600 });
    if (keyFile) {
        const result = await createEncryptedBundle({ target, keyFile, sources, sourceStates, inventory, dumpDatabase });
        await checkBundle(target, keyFile, true);
        await fs.unlink(path.join(target, 'incomplete'));
        await sealed.syncDirectory(target);
        return result;
    }
    const files = [];
    await dumpDatabase(path.join(target, 'database.dump'));
    for (const [name, source] of Object.entries(sources)) {
        await fs.mkdir(path.join(target, name));
        if (sourceStates[name] === 'absent') continue;
        for (const relative of inventory.get(name)) {
            const destination = path.join(target, name, relative);
            await fs.mkdir(path.dirname(destination), { recursive: true });
            await fs.copyFile(path.join(source, relative), destination, require('fs').constants.COPYFILE_EXCL);
        }
    }
    for (const relative of await collectFiles(target)) {
        if (relative === 'incomplete') continue;
        const file = path.join(target, relative);
        files.push({ path: relative.split(path.sep).join('/'), bytes: (await fs.stat(file)).size, sha256: await digestFile(file) });
    }
    const manifest = { version: 3, createdAt: new Date().toISOString(), maintenanceConfirmed: true, sources: sourceStates, files };
    await fs.writeFile(path.join(target, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    await checkBundle(target, undefined, true);
    await fs.unlink(path.join(target, 'incomplete'));
    return manifest;
}

module.exports = { BACKUP_SOURCES, backupPaths, collectFiles, createBackupBundle, verifyBackupBundle, unpackBackupBundle, digestFile };
