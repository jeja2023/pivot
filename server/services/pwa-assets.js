'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

async function collectFiles(root, files = []) {
    for (const entry of await fs.promises.readdir(root, { withFileTypes: true })) {
        const target = path.join(root, entry.name);
        if (entry.isDirectory()) await collectFiles(target, files);
        else if (entry.isFile()) files.push(target);
    }
    return files;
}

async function vendorRevision(root) {
    const digest = createHash('sha256');
    // 保留原有路径、排序和字节序列，已有客户端不因实现变化重新下载。
    for (const file of (await collectFiles(root)).sort()) {
        digest.update(path.relative(root, file));
        for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
    }
    return `vendor-${digest.digest('hex').slice(0, 16)}`;
}

function createPwaAssets(clientRoot, production) {
    let pending;
    let rendered;
    function revision() {
        if (!pending) pending = vendorRevision(path.join(clientRoot, 'common/vendor')).catch(error => {
            pending = null;
            throw error;
        });
        return pending;
    }

    async function serviceWorker() {
        if (production && rendered) return rendered;
        const [source, version] = await Promise.all([
            fs.promises.readFile(path.join(clientRoot, 'sw.js'), 'utf8'), revision()
        ]);
        rendered = source.replace('__PIVOT_VENDOR_REVISION__', version);
        return rendered;
    }
    return { revision, serviceWorker };
}

module.exports = { createPwaAssets };
