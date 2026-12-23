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
if (manifest.extrasSha256 !== digestFile(require.resolve('./build_sandbox_extras'))
    || manifest.catalogSha256 !== digestFile(require.resolve('../client/common/sandbox-library-catalog'))) {
    throw new Error('离线库清单或构建流程已变更，请重新运行 npm run build:sandbox-vendor。');
}
const { reviewedLicense, checkHighcharts } = require('./sandbox-library-licenses');
if (manifest.policySha256 !== digestFile(require.resolve('./sandbox-library-licenses'))) {
    throw new Error('离线库专项许可规则已更新，请重新构建。');
}
checkHighcharts(manifest);
const { newPackages, collectNotices } = require('./build_sandbox_extras');
if (manifest.noticesSha256 !== digest(JSON.stringify(collectNotices(root)))) {
    throw new Error('沙箱第三方许可声明已变更，请重新构建。');
}
const lock = require('../package-lock.json');
if (!Array.isArray(manifest.packages) || newPackages.some(name => !manifest.packages.some(pkg => pkg.name === name))) {
    throw new Error('离线沙箱库清单不完整。');
}
for (const pkg of manifest.packages) {
    if (lock.packages['node_modules/' + pkg.name]?.version !== pkg.version) {
        throw new Error('离线库与锁定版本不一致，请重新构建：' + pkg.name);
    }
    const special = ['gsap', 'p5'].includes(pkg.name);
    if (special ? !reviewedLicense(pkg) || lock.packages['node_modules/' + pkg.name].license !== pkg.license
        : !ALLOWED_SELECTED_LICENSES.has(pkg.license)) {
        throw new Error(`离线沙箱库 ${pkg.name} 包含未审核许可：${pkg.license}`);
    }
}

const { SANDBOX_OFFLINE_LIBRARIES, THREE_ADDONS, GSAP_PLUGINS } = require('../client/common/sandbox-library-catalog');
const { buildAllowedAssetMap } = require('../server/services/sandbox-preview-assets');
const allowed = buildAllowedAssetMap();
const expectedAssets = SANDBOX_OFFLINE_LIBRARIES.flatMap(lib => [lib.global, lib.esm, lib.css, lib.darkCss].filter(Boolean))
    .concat(THREE_ADDONS.map(name => 'three/addons/' + name))
    .concat(GSAP_PLUGINS.flatMap(name => ['gsap/' + name + '.min.js', 'gsap/' + name + '.mjs']));
for (const asset of expectedAssets) {
    if (!allowed.has(asset) || !fs.existsSync(allowed.get(asset))) throw new Error('运行时引用的离线资源不可用：' + asset);
}
for (const name of ['policy.js', 'budget.mjs', 'formats.mjs', 'gltf.mjs', 'codecs.mjs', 'worker.mjs', 'solids.mjs']) {
    const file = 'sandbox-model-' + name;
    if (manifest.workerSources?.[file] !== digestFile(path.join(root, 'client/common', file))) {
        throw new Error('工作线程源码已变更，请重新构建离线库：' + file);
    }
}
if (!allowed.has('model/vendor/sandbox/model-codecs/worker.mjs')) throw new Error('缺少模型工作线程入口。');
if (!allowed.has('model/vendor/sandbox/model-codecs/solids.mjs')) throw new Error('缺少布尔运算工作线程入口。');
for (const source of ['draco/gltf/draco_decoder.wasm', 'draco/gltf/draco_wasm_wrapper.js', 'meshopt_decoder.module.js']) {
    const file = path.join(root, 'node_modules/three/examples/jsm/libs', source);
    if (manifest.decoderSources?.[source] !== digestFile(file)) throw new Error('请复核离线解码器来源：' + source);
}
for (const [codec, license] of [['draco', 'Apache License'], ['meshopt', 'MIT License']]) {
    const file = allowed.get('model-codecs/' + codec + '.mjs');
    if (!file || !fs.readFileSync(file, 'utf8').includes(license)) throw new Error('缺少离线解码器或许可：' + codec);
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
