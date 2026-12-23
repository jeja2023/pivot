'use strict';

const fs = require('node:fs');
const { validateOutputDirectory } = require('./delivery/output-grants');
const { writeDeliveryFile } = require('./delivery/atomic-write');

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

module.exports = { deliverLocalOutput };
