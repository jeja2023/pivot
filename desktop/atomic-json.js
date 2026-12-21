const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function writeJsonAtomic(filePath, value) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    let renamed = false;
    try {
        fs.writeFileSync(tempPath, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(tempPath, 0o600); } catch (_) {}
        for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
                fs.renameSync(tempPath, filePath);
                renamed = true;
                break;
            } catch (error) {
                if (attempt === 2 || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error;
            }
        }
        try { fs.chmodSync(filePath, 0o600); } catch (_) {}
    } finally {
        if (!renamed) {
            try { fs.rmSync(tempPath, { force: true }); } catch (_) {}
        }
    }
}

module.exports = { writeJsonAtomic };
