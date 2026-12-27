'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const sealed = require('./backup-sealed-files');

const manifestName = 'manifest.sealed';
const manifestContext = 'offline-bundle:v4';
const objectName = index => String(index).padStart(10, '0') + '.sealed';
const fileContext = (id, name) => manifestContext + ':' + id + ':' + name;

async function createEncryptedBundle({ target, keyFile, sources, sourceStates, inventory, dumpDatabase }) {
    const key = await sealed.readKey(keyFile, target);
    for (const source of Object.values(sources)) {
        if (sealed.inside(source, keyFile)) throw new Error('请将备份密钥移出所有备份来源目录。');
    }
    const id = crypto.randomUUID();
    const files = [];
    async function sealBundleEntry(source, name) {
        const destination = path.join(target, objectName(files.length));
        const { sha256, bytes } = await sealed.sealFile({ source, destination, key, context: fileContext(id, name) });
        files.push({ path: name, sha256, bytes });
    }

    // 数据库转储只在本机私有临时目录短暂停留，不在备份介质写入明文。
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-offline-dump-'));
    try {
        const dump = path.join(temp, 'database.dump');
        await dumpDatabase(dump);
        await sealBundleEntry(dump, 'database.dump');
        await fs.unlink(dump);
        for (const [name, source] of Object.entries(sources)) {
            for (const relative of inventory.get(name) || []) {
                await sealBundleEntry(path.join(source, relative), name + '/' + relative.split(path.sep).join('/'));
            }
        }
        const manifest = { version: 4, id, createdAt: new Date().toISOString(), maintenanceConfirmed: true, sources: sourceStates, files };
        const input = path.join(temp, 'manifest.json');
        await fs.writeFile(input, JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
        await sealed.sealFile({ source: input, destination: path.join(target, manifestName), key, context: manifestContext });
        return manifest;
    } finally {
        await fs.rm(temp, { recursive: true, force: true });
    }
}

async function openEncryptedBundle(root, keyFile, actual, validateManifest) {
    if (!keyFile) throw new Error('加密备份需要独立密钥文件，请指定 --key-file。');
    const key = await sealed.readKey(keyFile, root);
    const manifest = await sealed.readJson({ source: path.join(root, manifestName), key, context: manifestContext });
    if (manifest.version !== 4 || !manifest.id) throw new Error('加密备份清单版本无效。');
    validateManifest(manifest);
    const names = new Set(actual);
    if (names.size !== manifest.files.length + 1 || !names.has(manifestName)) throw new Error('加密备份文件数量不一致。');
    const files = manifest.files.map((item, index) => {
        const name = objectName(index);
        if (!names.has(name)) throw new Error('加密备份缺少已登记的文件。');
        return { source: path.join(root, name), key, context: fileContext(manifest.id, item.path),
            expectedBytes: item.bytes, expectedDigest: item.sha256 };
    });
    return { manifest, files };
}

module.exports = { manifestName, createEncryptedBundle, openEncryptedBundle };
