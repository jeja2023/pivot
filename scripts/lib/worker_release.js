'use strict';

/**
 * 通用能力 Worker 离线发布辅助（命令执行与 RSA-SHA256 清单签名）。
 */
const crypto = require('node:crypto');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { canonicalJson } = require('../../server/services/canonical-json');

const ROOT = path.resolve(__dirname, '../..');

async function run(file, args, options = {}) {
    const { input = '', ...settings } = options;
    return new Promise((resolve, reject) => {
        const child = execFile(file, args, { cwd: ROOT, windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 30 * 60 * 1000, ...settings }, (error, stdout, stderr) => {
            if (error) { error.stdout = stdout; error.stderr = stderr; reject(error); }
            else resolve({ stdout, stderr });
        });
        child.stdin.on('error', () => {});
        child.stdin.end(input);
    });
}

function sign(body, key) {
    return {
        ...body,
        signatureAlgorithm: 'RSA-SHA256',
        signature: crypto.sign('RSA-SHA256', Buffer.from(canonicalJson(body)), key).toString('base64')
    };
}

module.exports = { run, sign };
