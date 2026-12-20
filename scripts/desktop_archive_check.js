'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');

// 打包器先生成目录与摘要，再依次写入文件。源文件中途保存时，后续文件的偏移量也可能失效。
function verifyDesktopArchive(file, requiredFiles = []) {
    const missing = new Set(requiredFiles);
    const { header, headerSize } = require('@electron/asar').getRawHeader(file);
    const fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(1024 * 1024);
    const start = headerSize + 8;
    let count = 0;
    let end = start;
    const invalid = name => new Error('桌面归档与清单不符，请在稳定的源码副本中重新构建。首个异常文件为 ' + name);
    function visit(entry, relative) {
        if (entry.files) {
            for (const [name, child] of Object.entries(entry.files)) visit(child, relative ? relative + '/' + name : name);
            return;
        }
        if (entry.unpacked || entry.link) return;
        const offset = start + Number(entry.offset);
        if (!Number.isSafeInteger(offset) || offset < start || !Number.isSafeInteger(entry.size) || entry.size < 0
            || entry.integrity?.algorithm !== 'SHA256') throw invalid(relative);
        const hash = createHash('sha256');
        let read = 0;
        while (read < entry.size) {
            const bytes = fs.readSync(fd, buffer, 0, Math.min(buffer.length, entry.size - read), offset + read);
            if (!bytes) throw invalid(relative);
            hash.update(buffer.subarray(0, bytes));
            read += bytes;
        }
        if (hash.digest('hex') !== entry.integrity.hash) throw invalid(relative);
        if (entry.size > 0) missing.delete(relative);
        end = Math.max(end, offset + read);
        count++;
    }
    try {
        visit(header, '');
        if (!count || end !== fs.fstatSync(fd).size) throw invalid('app.asar');
        if (missing.size) throw new Error('桌面归档缺少必要文件，请检查打包过滤规则。' + [...missing].join('、'));
        return count;
    } finally { fs.closeSync(fd); }
}

module.exports = { verifyDesktopArchive };
