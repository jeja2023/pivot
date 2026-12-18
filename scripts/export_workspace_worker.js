'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { run, sign } = require('./lib/ppt_master_release');
const { digestFile } = require('../server/services/offline-backup-bundle');

async function main() {
    const [image, directory, keyPath] = process.argv.slice(2);
    if (!/^sha256:[a-f0-9]{64}$/.test(image) || !directory || !keyPath) {
        throw new Error('请提供已验收的完整镜像 ID、新输出目录和发布私钥文件。临时演练可用 --development。');
    }
    const folder = path.resolve(directory);
    const development = keyPath === '--development';
    const key = development ? crypto.generateKeyPairSync('rsa', { modulusLength: 3072 }).privateKey
        : crypto.createPrivateKey(await fs.readFile(keyPath));
    if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < 2048) throw new Error('请使用至少 2048 位的 RSA 发布私钥。');
    const inspect = JSON.parse((await run('docker', ['image', 'inspect', image])).stdout)[0];
    if (inspect.Id !== image || inspect.Os !== 'linux' || inspect.Config.Cmd?.join(',') !== 'pivot-workspace-runner') {
        throw new Error('目标镜像与工作区执行器不符，请先检查镜像标识和入口。');
    }
    await fs.mkdir(path.dirname(folder), { recursive: true });
    await fs.mkdir(folder);
    const tar = path.join(folder, 'workspace.tar');
    await run('docker', ['image', 'save', '--output', tar, image]);
    const identity = JSON.parse((await run(process.platform === 'win32' ? 'python' : 'python3',
        ['scripts/lib/ppt_image_identity.py', tar])).stdout);
    if (!/^sha256:[a-f0-9]{64}$/.test(identity.configId) || identity.os !== inspect.Os || identity.architecture !== inspect.Architecture) {
        throw new Error('离线包平台与验收镜像不一致，请重新导出。');
    }
    const manifest = sign({ version: 1, development, archiveSha256: await digestFile(tar), platform: identity.os + '/' + identity.architecture,
        images: [...new Set([image, identity.configId])].map(id => ({ image: id, commands: ['pivot-workspace-runner'] })) }, key);
    const publicKey = crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' });
    await fs.writeFile(path.join(folder, 'publisher-public.pem'), publicKey, { flag: 'wx' });
    await fs.writeFile(path.join(folder, 'worker-trust.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
    console.log(development ? '演练包已导出，临时签名仅供开发验证。' : '工作区离线包已导出，请通过独立途径核对发布公钥。');
    console.log('镜像归档 SHA-256', manifest.archiveSha256);
}

main().catch(error => {
    console.error('工作区离线包导出失败，请检查镜像、签名配置和新目录。', error.code || error.name);
    process.exitCode = 1;
});
