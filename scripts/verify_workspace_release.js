'use strict';

// 公钥须由管理员通过可信渠道提供。校验归档时只读文件，不调用 Docker 导入或改变桌面授权。
const fs = require('node:fs/promises');
const path = require('node:path');
const { digestFile } = require('../server/services/offline-backup-bundle');
const { verifySignedDefinition } = require('../server/services/agent-capability-worker');

async function verifyRelease(folder, publicKey, development = false) {
    if (!publicKey || !folder) throw new Error('请指定发布目录并配置独立核对过的发布公钥。');
    const location = path.resolve(folder, 'worker-trust.json');
    const stat = await fs.lstat(location);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('签名清单缺失或超过上限。');
    const manifest = JSON.parse(await fs.readFile(location, 'utf8'));
    const archives = manifest?.archives;
    if (manifest?.version !== 1 || !Array.isArray(archives) || !archives.length || archives.length > 64
        || !Array.isArray(manifest.images) || !manifest.signature || manifest.archiveSha256 !== archives[0]?.sha256) {
        throw new Error('请使用包含各归档摘要的工作区发布清单。');
    }
    const results = [];
    const seen = new Set();
    for (const [index, entry] of archives.entries()) {
        const file = index ? 'workspace-' + (index + 1) + '.tar' : 'workspace.tar';
        if (entry?.file !== file || !/^[a-f0-9]{64}$/.test(entry.sha256) || seen.has(entry.id)
            || !/^linux\/[a-z0-9_]+$/.test(entry.platform)) throw new Error('清单含重复镜像或无效归档。');
        seen.add(entry.id);
        for (const image of new Set([entry.id, entry.configId])) {
            if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('镜像标识无效。');
            const trust = verifySignedDefinition({ image, command: ['pivot-workspace-runner'] }, manifest, publicKey, location);
            if (!trust.verified || !development && manifest.development !== false) throw new Error('正式验收不接受演练签名。');
        }
        const archive = path.resolve(folder, file);
        const info = await fs.lstat(archive);
        if (!info.isFile() || info.nlink !== 1 || await digestFile(archive) !== entry.sha256) {
            throw new Error('归档核对失败，请重新获取 ' + file);
        }
        results.push({ file, image: entry.id, configId: entry.configId, platform: entry.platform, sha256: entry.sha256, bytes: info.size });
    }
    return { verified: true, development: Boolean(manifest.development), archives: results };
}

if (require.main === module) {
    const [folder, mode] = process.argv.slice(2);
    if (folder === '--help') console.log('核对离线归档 node scripts/verify_workspace_release.js <目录> [--development]');
    else if (process.argv.length > 4 || mode && mode !== '--development') {
        console.error('请指定归档目录，演练模式可追加 --development。');
        process.exitCode = 1;
    } else verifyRelease(folder, process.env.PIVOT_CAPABILITY_WORKER_SIGNING_PUBLIC_KEY, mode === '--development')
        .then(result => console.log(JSON.stringify(result)))
        .catch(error => {
            console.error('工作区归档未通过核验，请检查公钥、清单和归档文件。', error.code || error.name);
            process.exitCode = 1;
        });
}

module.exports = { verifyRelease };
