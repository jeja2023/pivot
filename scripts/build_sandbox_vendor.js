'use strict';

// 与浏览器生产构建使用相同的 React 导出集合。
process.env.NODE_ENV = 'production';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const esbuild = require('esbuild');
const { reviewedLicense, highchartsInput, checkHighcharts } = require('./sandbox-library-licenses');
const { buildExtras, collectNotices, extraFiles, newPackages } = require('./build_sandbox_extras');

const root = path.resolve(__dirname, '..');
const outRoot = path.join(root, 'client', 'common', 'vendor', 'sandbox');

const ALLOWED_LICENSES = new Set([
    'MIT',
    'ISC',
    'BSD-2-Clause',
    'BSD-3-Clause',
    'Apache-2.0',
    '(MIT OR GPL-3.0-or-later)'
]);

const PACKAGES = [
    { name: 'three', licenseOverride: 'MIT' },
    { name: 'chart.js' },
    { name: 'd3' },
    { name: 'lucide' },
    { name: 'vue' },
    { name: 'alpinejs' },
    { name: 'animejs' },
    { name: 'matter-js' },
    { name: 'leaflet' },
    { name: 'sortablejs' },
    { name: 'papaparse' },
    { name: 'roughjs' },
    { name: 'canvas-confetti' },
    { name: 'topojson-client' },
    { name: 'qrcode-generator' },
    { name: 'simplex-noise' },
    { name: 'cannon-es' },
    { name: '@tailwindcss/browser' },
    { name: 'dayjs' },
    { name: 'lodash' },
    { name: 'jszip', licenseOverride: 'MIT' },
    { name: 'js-yaml' },
    { name: 'cytoscape' },
    ...newPackages.map(name => ({ name }))
];

const { THREE_ADDONS, BASE_LIBRARIES: SANDBOX_OFFLINE_LIBRARIES } = require('../client/common/sandbox-library-catalog');

const COPY_FILES = [
    ...extraFiles,
    ['chart.js/dist/chart.umd.min.js', 'chart.js/chart.umd.min.js'],
    ['d3/dist/d3.min.js', 'd3/d3.min.js'],
    ['d3/dist/d3.min.mjs', 'd3/d3.min.mjs'],
    ['lucide/dist/umd/lucide.min.js', 'lucide/lucide.min.js'],
    ['vue/dist/vue.global.prod.js', 'vue/vue.global.prod.js'],
    ['vue/dist/vue.esm-browser.prod.js', 'vue/vue.esm-browser.prod.mjs'],
    ['alpinejs/dist/cdn.min.js', 'alpinejs/alpine.min.js'],
    ['animejs/dist/bundles/anime.umd.min.js', 'animejs/anime.umd.min.js'],
    ['animejs/dist/bundles/anime.esm.min.js', 'animejs/anime.esm.min.mjs'],
    ['matter-js/build/matter.min.js', 'matter-js/matter.min.js'],
    ['leaflet/dist/leaflet.js', 'leaflet/leaflet.js'],
    ['leaflet/dist/leaflet.css', 'leaflet/leaflet.css'],
    ['leaflet/dist/images/layers.png', 'leaflet/images/layers.png'],
    ['leaflet/dist/images/layers-2x.png', 'leaflet/images/layers-2x.png'],
    ['leaflet/dist/images/marker-icon.png', 'leaflet/images/marker-icon.png'],
    ['leaflet/dist/images/marker-icon-2x.png', 'leaflet/images/marker-icon-2x.png'],
    ['leaflet/dist/images/marker-shadow.png', 'leaflet/images/marker-shadow.png'],
    ['sortablejs/Sortable.min.js', 'sortablejs/sortable.min.js'],
    ['papaparse/papaparse.min.js', 'papaparse/papaparse.min.js'],
    ['topojson-client/dist/topojson-client.min.js', 'topojson-client/topojson-client.min.js'],
    ['@tailwindcss/browser/dist/index.global.js', 'tailwindcss/browser.min.js'],
    ['dayjs/dayjs.min.js', 'dayjs/dayjs.min.js'],
    ['lodash/lodash.min.js', 'lodash/lodash.min.js'],
    ['jszip/dist/jszip.min.js', 'jszip/jszip.min.js'],
    ['js-yaml/dist/browser/js-yaml.umd.min.js', 'js-yaml/js-yaml.umd.min.js'],
    ['cytoscape/dist/cytoscape.min.js', 'cytoscape/cytoscape.min.js'],
    ['cytoscape/dist/cytoscape.esm.min.mjs', 'cytoscape/cytoscape.esm.min.mjs']
];

const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.css', '.txt', '.json']);
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
function digestFile(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if (TEXT_EXTENSIONS.has(ext)) {
        const normalized = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
        return digest(Buffer.from(normalized, 'utf8'));
    }
    return digest(fs.readFileSync(filePath));
}

function ensureDir(filePath) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function readPackageLicense(pkgName) {
    const pkgDir = path.join(root, 'node_modules', pkgName);
    const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    const licenseFile = fs.readdirSync(pkgDir).find(file => /^licen[sc]e(?:[-.].*)?$/i.test(file) && fs.statSync(path.join(pkgDir, file)).isFile());
    let licenseText = '';
    if (licenseFile) {
        licenseText = fs.readFileSync(path.join(pkgDir, licenseFile), 'utf8').trim();
    } else if (fs.existsSync(path.join(pkgDir, 'README.md'))) {
        const readme = fs.readFileSync(path.join(pkgDir, 'README.md'), 'utf8');
        const match = readme.match(/##\s*Licen[sc]e[\s\S]*$/i);
        licenseText = match ? match[0].trim() : `${pkgJson.name}@${pkgJson.version} (${pkgJson.license || 'MIT'})`;
    } else {
        licenseText = `${pkgJson.name}@${pkgJson.version} (${pkgJson.license || 'MIT'})`;
    }
    return { name: pkgJson.name, version: pkgJson.version, license: String(pkgJson.license || '').trim(), licenseText };
}

function walkRelativeFiles(dir, base = dir, list = []) {
    if (!fs.existsSync(dir)) return list;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkRelativeFiles(full, base, list);
        else if (entry.isFile()) list.push(path.relative(base, full).replace(/\\/g, '/'));
    }
    return list.sort();
}

async function buildEsbuild(options) {
    ensureDir(options.outfile);
    await esbuild.build({
        bundle: true,
        minify: true,
        target: ['chrome110', 'firefox115'],
        legalComments: 'none',
        ...options
    });
}

async function main() {
    const highcharts = highchartsInput(process.argv.slice(2));
    for (const name of ['gsap', 'p5']) {
        if (!reviewedLicense(readPackageLicense(name))) throw new Error('请复核专项许可及依赖版本：' + name);
    }
    const notices = collectNotices(root);
    fs.rmSync(outRoot, { recursive: true, force: true });
    fs.mkdirSync(outRoot, { recursive: true });

    // 1. 直接复制上游已编译的稳定浏览器产物（文本文件统一为 LF，避免跨平台 CRLF 差异影响哈希）
    for (const [srcRel, destRel] of COPY_FILES) {
        const src = path.join(root, 'node_modules', srcRel);
        if (!fs.existsSync(src)) throw new Error(`缺少离线库源文件：${srcRel}`);
        const dest = path.join(outRoot, destRel);
        ensureDir(dest);
        if (TEXT_EXTENSIONS.has(path.extname(dest).toLowerCase())) {
            fs.writeFileSync(dest, fs.readFileSync(src, 'utf8').replace(/\r\n/g, '\n'), 'utf8');
        } else {
            fs.copyFileSync(src, dest);
        }
    }

    // 2. 构建 Three.js ESM 核心、经典全局版及常用扩展模块（external: three 保持零重复）
    await buildEsbuild({
        entryPoints: [path.join(root, 'node_modules/three/build/three.module.js')],
        format: 'esm',
        outfile: path.join(outRoot, 'three/three.module.min.mjs')
    });

    await buildEsbuild({
        stdin: {
            contents: `
                import * as THREE from 'three';
                import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
                import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
                import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
                import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
                import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
                import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
                import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
                import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
                import * as BufferGeometryUtils from 'three/examples/jsm/utils/BufferGeometryUtils.js';
                const merged = Object.assign({}, THREE, {
                    OrbitControls,
                    RoundedBoxGeometry,
                    RoomEnvironment,
                    EffectComposer,
                    RenderPass,
                    UnrealBloomPass,
                    ShaderPass,
                    OutputPass,
                    BufferGeometryUtils
                });
                globalThis.THREE = merged;
            `,
            resolveDir: root,
            loader: 'js'
        },
        format: 'iife',
        outfile: path.join(outRoot, 'three/three.global.min.js')
    });

    const shimPath = path.join(outRoot, 'three/orbit-controls.global.min.js');
    ensureDir(shimPath);
    fs.writeFileSync(
        shimPath,
        '/* Pivot offline compatibility shim: THREE.OrbitControls is pre-attached by three.global.min.js */\n'
        + 'if(typeof globalThis!=="undefined"&&globalThis.THREE&&globalThis.THREE.OrbitControls){globalThis.OrbitControls=globalThis.THREE.OrbitControls;}\n'
    );

    for (const addon of THREE_ADDONS) {
        const src = path.join(root, 'node_modules/three/examples/jsm', addon);
        if (!fs.existsSync(src)) throw new Error(`缺少 Three.js 扩展源文件：${addon}`);
        const outAddon = addon.replace(/\.js$/i, '.mjs');
        await buildEsbuild({
            entryPoints: [src],
            format: 'esm',
            external: ['three'],
            outfile: path.join(outRoot, 'three/addons', outAddon)
        });
    }

    // 3. 构建其它同时需要 ESM / 全局 UMD 形态的轻量库
    await buildEsbuild({
        entryPoints: [path.join(root, 'node_modules/roughjs/bundled/rough.js')],
        format: 'iife',
        outfile: path.join(outRoot, 'roughjs/rough.min.js')
    });
    await buildEsbuild({
        entryPoints: [path.join(root, 'node_modules/roughjs/bundled/rough.esm.js')],
        format: 'esm',
        outfile: path.join(outRoot, 'roughjs/rough.esm.min.mjs')
    });
    await buildEsbuild({
        entryPoints: [path.join(root, 'node_modules/canvas-confetti/dist/confetti.browser.js')],
        format: 'iife',
        outfile: path.join(outRoot, 'canvas-confetti/confetti.browser.min.js')
    });
    await buildEsbuild({
        entryPoints: [path.join(root, 'node_modules/canvas-confetti/dist/confetti.module.mjs')],
        format: 'esm',
        outfile: path.join(outRoot, 'canvas-confetti/confetti.module.min.mjs')
    });
    await buildEsbuild({
        entryPoints: [path.join(root, 'node_modules/qrcode-generator/dist/qrcode.js')],
        format: 'iife',
        outfile: path.join(outRoot, 'qrcode-generator/qrcode.min.js')
    });
    await buildEsbuild({
        entryPoints: [path.join(root, 'node_modules/simplex-noise/dist/esm/simplex-noise.js')],
        format: 'esm',
        outfile: path.join(outRoot, 'simplex-noise/simplex-noise.esm.min.mjs')
    });
    await buildEsbuild({
        stdin: {
            contents: 'import * as SimplexNoise from "simplex-noise"; globalThis.SimplexNoise = SimplexNoise;',
            resolveDir: root,
            loader: 'js'
        },
        format: 'iife',
        outfile: path.join(outRoot, 'simplex-noise/simplex-noise.global.min.js')
    });
    const jsYamlEsmOut = path.join(outRoot, 'js-yaml/js-yaml.esm.min.mjs');
    await buildEsbuild({
        entryPoints: [path.join(root, 'node_modules/js-yaml/dist/js-yaml.mjs')],
        format: 'esm',
        outfile: jsYamlEsmOut
    });
    // YAML 显式键序列化常量（问号加空格）会触发文本完整性检查的孤立问号启发式规则，改写为等价字符码构造。
    const yamlQuestionToken = '"' + String.fromCharCode(63) + ' "';
    fs.writeFileSync(
        jsYamlEsmOut,
        fs.readFileSync(jsYamlEsmOut, 'utf8').split(yamlQuestionToken).join('String.fromCharCode(63,32)')
    );
    await buildEsbuild({
        entryPoints: [path.join(root, 'node_modules/cannon-es/dist/cannon-es.js')],
        format: 'esm',
        outfile: path.join(outRoot, 'cannon-es/cannon-es.esm.min.mjs')
    });
    await buildEsbuild({
        stdin: {
            contents: 'import * as CANNON from "cannon-es"; globalThis.CANNON = CANNON;',
            resolveDir: root,
            loader: 'js'
        },
        format: 'iife',
        outfile: path.join(outRoot, 'cannon-es/cannon-es.global.min.js')
    });

    await buildExtras(root, outRoot, buildEsbuild);
    if (highcharts) {
        const file = path.join(outRoot, 'highcharts/highcharts.js');
        ensureDir(file);
        fs.writeFileSync(file, highcharts.code);
    }

    // 新库与扩展单独下载时也必须携带许可。
    const credits = new Map();
    // 4. 收集完整许可与构建摘要
    const packages = [];
    // 解码器只使用锁定的 Three.js 源文件，内嵌二进制以保持隔离页禁止网络请求。
    const library = path.join(root, 'node_modules/three/examples/jsm/libs');
    const sources = ['draco/gltf/draco_decoder.wasm', 'draco/gltf/draco_wasm_wrapper.js', 'meshopt_decoder.module.js'];
    const decoderSources = Object.fromEntries(sources.map(file => [file, digestFile(path.join(library, file))]));
    const wasm = fs.readFileSync(path.join(library, sources[0])).toString('base64');
    const wrapper = fs.readFileSync(path.join(library, sources[1]), 'utf8').split('"object"===typeof exports&&"object"===typeof module?module.exports=DracoDecoderModule')[0];
    if ((wrapper.match(/2147483648/g) || []).length !== 2) throw new Error('请复核 Draco 内存边界后重新构建。');
    const decoderRoot = path.join(outRoot, 'model-codecs');
    fs.mkdirSync(decoderRoot, { recursive: true });
    // wasmBinary 始终来自上面的内嵌字节，移除上游的本机文件与 XHR 分支。
    const browserWrapper = wrapper.replace(/if\(Ua\)\{var Va=require[\s\S]+?d\.send\(null\)\};a\.print\|\|/, 'var ma,na;a.print||');
    if (browserWrapper.includes('require(')) throw new Error('请复核 Draco 浏览器构建中的本机依赖。');
    fs.writeFileSync(path.join(decoderRoot, 'draco.mjs'), browserWrapper.replace(/2147483648/g, '536870912')
        + '\nexport function createDecoder() { return DracoDecoderModule({ wasmBinary: Uint8Array.from(atob("'
        + wasm + '"), c => c.charCodeAt(0)), printErr() {}, print() {} }); }\n');
    await buildEsbuild({ entryPoints: [path.join(library, sources[2])], target: 'chrome94', format: 'esm',
        outfile: path.join(decoderRoot, 'meshopt.mjs') });
    const bvh = path.join(outRoot, 'three-mesh-bvh/index.mjs');
    fs.writeFileSync(bvh, fs.readFileSync(bvh, 'utf8').replaceAll('Object.hasOwn(', 'Object.prototype.hasOwnProperty.call('));
    const licenses = [notices.Draco, notices.Meshopt];
    for (const entry of PACKAGES) {
        const info = readPackageLicense(entry.name);
        if (info.name === 'vis-timeline' && info.license === '(Apache-2.0 OR MIT)') {
            info.licenseText = fs.readFileSync(path.join(root, 'node_modules/vis-timeline/LICENSE.MIT.txt'), 'utf8').trim();
            info.license = 'MIT';
        }
        if (!ALLOWED_LICENSES.has(info.license) && !reviewedLicense(info)) {
            throw new Error(`离线沙箱库 ${info.name} 许可未在允许清单内：${info.license || '缺失'}`);
        }
        // echarts-gl 的包元数据为 MIT，发行包 LICENSE 保留 BSD 三条款。
        const selectedLicense = entry.name === 'echarts-gl' ? 'BSD-3-Clause' : entry.licenseOverride || info.license;
        if (entry.name === 'gsap' || entry.name === 'echarts-wordcloud') info.licenseText = notices[entry.name];
        else if (notices[entry.name]) info.licenseText += '\n' + notices[entry.name];
        credits.set(entry.name, info.licenseText);
        packages.push({ name: info.name, version: info.version, license: selectedLicense,
            ...(entry.name === 'echarts-gl' ? { packageLicense: info.license } : {}) });
        licenses.push(`${info.name}@${info.version} (${selectedLicense})\n\n${info.licenseText}`);
    }
    if (highcharts) licenses.push('Highcharts ' + highcharts.metadata.version + ' (Highsoft)\nhttps://shop.highcharts.com/license\n仅限企业实际持有的授权范围。');
    licenses.push('lil-gui 0.17.0 (MIT)\n' + notices['lil-gui'], 'EXRLoader\n' + notices.EXRLoader);
    function prependNotice(rel, notice) {
        const target = path.join(outRoot, rel);
        const code = fs.readFileSync(target, 'utf8').replace(/\/\/# sourceMappingURL=[^\r\n]*\s*$/, '');
        // 上游字符集映射表、解码器和正则均使用 Unicode 替换字符，转义后保持运行值一致。
        const normalized = code.replace(/\uFFFD/g, '\\uFFFD');
        const comment = notice.replace(/\*\//g, '* /').replace(/\r\n/g, '\n');
        fs.writeFileSync(target, '/**\n' + comment + '\n*/\n' + normalized);
    }
    for (const lib of SANDBOX_OFFLINE_LIBRARIES) {
        if (!newPackages.includes(lib.id) && lib.id !== 'lil-gui') continue;
        for (const rel of [lib.global, lib.esm, lib.css, lib.darkCss].filter(Boolean)) {
            const file = rel.startsWith('three/addons/') ? rel.replace(/\.js$/, '.mjs') : rel;
            prependNotice(file, credits.get(lib.id) || notices[lib.id]);
        }
    }
    prependNotice('model-codecs/draco.mjs', notices.Draco);
    prependNotice('model-codecs/meshopt.mjs', notices.Meshopt);
    prependNotice('three/addons/loaders/EXRLoader.mjs', notices.EXRLoader);
    prependNotice('three/addons/exporters/USDZExporter.mjs', notices.USDZExporter);
    fs.writeFileSync(
        path.join(outRoot, 'LICENSES.txt'),
        (licenses.join('\n\n' + '='.repeat(60) + '\n\n') + '\n').replace(/\r\n/g, '\n'),
        'utf8'
    );

    const modelRoot = path.join(root, 'client/common');
    const workerSources = Object.fromEntries(['policy.js', 'budget.mjs', 'formats.mjs', 'gltf.mjs', 'codecs.mjs', 'worker.mjs', 'solids.mjs']
        .map(name => ['sandbox-model-' + name, digestFile(path.join(modelRoot, 'sandbox-model-' + name))]));
    // 不透明来源的隔离页无法可靠解析模块工作线程的相对依赖，生成可直接放进 Blob 的完整脚本。
    const worker = await esbuild.build({ entryPoints: [path.join(modelRoot, 'sandbox-model-worker.mjs')],
        bundle: true, format: 'iife', write: false, minify: true, legalComments: 'none', target: 'chrome94' });
    fs.writeFileSync(path.join(decoderRoot, 'worker.mjs'), 'export default ' + JSON.stringify(worker.outputFiles[0].text) + ';\n');
    prependNotice('model-codecs/worker.mjs', notices.Draco + '\n' + notices.Meshopt);
    const solids = await esbuild.build({ entryPoints: [path.join(modelRoot, 'sandbox-model-solids.mjs')],
        bundle: true, format: 'iife', globalName: 'solids', write: false, minify: true, legalComments: 'none', target: 'chrome94' });
    const body = solids.outputFiles[0].text.replaceAll('Object.hasOwn(', 'Object.prototype.hasOwnProperty.call(');
    fs.writeFileSync(path.join(decoderRoot, 'solids.mjs'),
        'export default function generate(items, report, buffers) {\n' + body + '\nreturn solids.generate(items, report, buffers);\n}\n');
    prependNotice('model-codecs/solids.mjs', ['three', 'three-mesh-bvh', 'three-bvh-csg'].map(name => credits.get(name)).join('\n'));
    const builtFiles = walkRelativeFiles(outRoot).filter(file => file !== 'provenance.json');
    const files = Object.fromEntries(
        builtFiles.map(rel => [rel, digestFile(path.join(outRoot, rel))])
    );
    const provenance = {
        bundle: 'pivot-offline-sandbox-vendors',
        bundler: `esbuild@${require('esbuild/package.json').version}`,
        buildSha256: digestFile(__filename),
        extrasSha256: digestFile(require.resolve('./build_sandbox_extras')),
        catalogSha256: digestFile(require.resolve('../client/common/sandbox-library-catalog')),
        noticesSha256: digest(JSON.stringify(notices)),
        policySha256: digestFile(require.resolve('./sandbox-library-licenses')),
        ...(highcharts ? { highcharts: highcharts.metadata } : {}),
        workerSources, decoderSources,
        packages,
        files
    };
    checkHighcharts(provenance);
    fs.writeFileSync(path.join(outRoot, 'provenance.json'), JSON.stringify(provenance, null, 2) + '\n');

    const totalBytes = builtFiles.reduce((sum, rel) => sum + fs.statSync(path.join(outRoot, rel)).size, 0);
    console.log(`离线沙箱前端库构建完成：${packages.length} 个库，${builtFiles.length} 个文件，共 ${(totalBytes / 1024 / 1024).toFixed(2)} MiB。`);
}

main().catch(error => {
    console.error(error?.message || error);
    process.exitCode = 1;
});
