'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const acorn = require('acorn');

const root = path.resolve(__dirname, '..');
const outRoot = path.join(root, 'client', 'common', 'vendor', 'sandbox');
const provenancePath = path.join(outRoot, 'provenance.json');
const buildScriptPath = path.join(__dirname, 'build_sandbox_vendor.js');

const ALLOWED_SELECTED_LICENSES = new Set(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0']);
const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.css', '.txt', '.json']);
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function digestFile(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if (TEXT_EXTENSIONS.has(ext)) {
        const normalized = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
        return digest(Buffer.from(normalized, 'utf8'));
    }
    return digest(fs.readFileSync(filePath));
}

if (!fs.existsSync(provenancePath)) {
    throw new Error('缺少离线沙箱库 provenance.json，请先运行 npm run build:sandbox-vendor。');
}

const manifest = JSON.parse(fs.readFileSync(provenancePath, 'utf8'));
if (manifest.buildSha256 !== digestFile(buildScriptPath)) {
    throw new Error('scripts/build_sandbox_vendor.js 已变更，请重新运行 npm run build:sandbox-vendor。');
}
if (!Array.isArray(manifest.packages) || manifest.packages.length < 15) {
    throw new Error('离线沙箱库清单不完整。');
}
for (const pkg of manifest.packages) {
    if (!ALLOWED_SELECTED_LICENSES.has(pkg.license)) {
        throw new Error(`离线沙箱库 ${pkg.name} 包含未审核许可：${pkg.license}`);
    }
}

const listed = Object.entries(manifest.files || {});
if (!listed.length) throw new Error('离线沙箱库文件摘要清单为空。');

for (const [rel, expected] of listed) {
    const target = path.join(outRoot, rel);
    if (!fs.existsSync(target)) throw new Error(`离线沙箱库缺少文件：${rel}`);
    if (digestFile(target) !== expected) {
        throw new Error(`离线沙箱库文件校验失败：${rel}`);
    }
    if (rel.endsWith('.mjs')) {
        acorn.parse(fs.readFileSync(target, 'utf8'), { ecmaVersion: 'latest', sourceType: 'module' });
    } else if (rel.endsWith('.js')) {
        new vm.Script(fs.readFileSync(target, 'utf8'), { filename: rel });
    }
}

function walkRelativeFiles(dir, base = dir, list = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkRelativeFiles(full, base, list);
        else if (entry.isFile()) list.push(path.relative(base, full).replace(/\\/g, '/'));
    }
    return list;
}

const actualFiles = new Set(walkRelativeFiles(outRoot).filter(file => file !== 'provenance.json'));
for (const rel of actualFiles) {
    if (!Object.prototype.hasOwnProperty.call(manifest.files, rel)) {
        throw new Error(`离线沙箱库存在未登记文件：${rel}`);
    }
}

console.log(`离线沙箱前端库检查通过：${manifest.packages.length} 个库、${listed.length} 个文件摘要与许可均有效。`);
