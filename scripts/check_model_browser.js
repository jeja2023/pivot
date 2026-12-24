'use strict';
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const acorn = require('acorn');

function checkBrowserSource(source, name) {
    const options = { loader: 'js', legalComments: 'none', sourcefile: name };
    const compile = target => esbuild.transformSync(source, { ...options, target }).code;
    if (compile('chrome94') !== compile('esnext')) throw new Error('含有 Chrome 94 需要转译的语法：' + name);
    const tree = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
    const blocked = new Set(['toSorted', 'toReversed', 'toSpliced', 'findLast', 'findLastIndex', 'withResolvers',
        'groupBy', 'fromAsync', 'hasOwn', 'isWellFormed', 'toWellFormed', 'arrayBufferToBase64']);
    function visit(node) {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'CallExpression') {
            const call = node.callee;
            const key = call.property?.name;
            // Three.js 的 Ray.at 和 Line3.at 还需要目标向量，不属于数组索引调用。
            if (call.name === 'structuredClone' || blocked.has(key) || (key === 'at' && node.arguments.length <= 1)) {
                throw new Error('存在未覆盖的旧浏览器 API：' + name + '，' + (key || call.name));
            }
        }
        for (const child of Object.values(node)) visit(child);
    }
    visit(tree);
}
function scan() {
    const root = path.resolve(__dirname, '../client');
    const files = fs.readdirSync(path.join(root, 'common')).filter(file => /^sandbox-.*\.m?js$/.test(file))
        .map(file => 'common/' + file);
    files.push('chat/apps-workbench-modeling-3d.js', 'chat/modeling-3d-projects.js', 'chat/modeling-3d-bridge.js',
        'chat/modeling-3d-create.js', 'chat/modeling-3d-panels.js', 'common/modeling-tour-mp4.mjs');
    const vendor = 'common/vendor/sandbox/';
    files.push(...['three/three.module.min.mjs', 'three-mesh-bvh/index.mjs', 'three-bvh-csg/index.mjs',
        'model-codecs/draco.mjs', 'model-codecs/meshopt.mjs', 'model-codecs/solids.mjs'].map(name => vendor + name));
    const { THREE_ADDONS } = require('../client/common/sandbox-library-catalog');
    for (const name of THREE_ADDONS) {
        if (/^(?:loaders\/(?:GLTF|PLY|STL|OBJ)Loader|controls\/OrbitControls|environments\/RoomEnvironment|exporters\/\w+Exporter)\.js$/.test(name)) {
            files.push(vendor + 'three/addons/' + name.replace(/\.js$/, '.mjs'));
        }
    }
    for (const name of files) checkBrowserSource(fs.readFileSync(path.join(root, name), 'utf8'), name);
    console.log('三维沙箱 Chrome 94 语法与 API 扫描通过，共 ' + files.length + ' 个文件。');
}
if (require.main === module) scan();
module.exports = { checkBrowserSource };
