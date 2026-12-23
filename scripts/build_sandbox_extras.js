'use strict';

const path = require('node:path');
const fs = require('node:fs');

const { GSAP_PLUGINS } = require('../client/common/sandbox-library-catalog');
const newPackages = [
    'gsap', 'p5', 'three-mesh-bvh', 'three-bvh-csg',
    'konva', 'chartjs-plugin-datalabels', 'chartjs-plugin-annotation', 'mathjs',
    'react', 'react-dom', '@babel/standalone', 'world-atlas', 'pixi.js',
    'echarts-gl', 'echarts-wordcloud', 'html-to-image', 'jspdf', 'tone', 'fullcalendar',
    'fabric', 'prismjs', '@tabler/icons', 'html2canvas', 'vis-timeline',
    'plotly.js-dist-min', 'htm', 'exceljs', 'read-excel-file', 'write-excel-file',
    '@e965/xlsx', 'docx', 'pptxgenjs', 'file-saver'
];

const extraFiles = [
    ['gsap/dist/gsap.min.js', 'gsap/gsap.min.js'],
    ...GSAP_PLUGINS.map(name => ['gsap/dist/' + name + '.min.js', 'gsap/' + name + '.min.js']),
    ['konva/konva.min.js', 'konva/konva.min.js'],
    ['chartjs-plugin-datalabels/dist/chartjs-plugin-datalabels.min.js', 'chartjs-plugin-datalabels/plugin.min.js'],
    ['chartjs-plugin-annotation/dist/chartjs-plugin-annotation.min.js', 'chartjs-plugin-annotation/plugin.min.js'],
    ['mathjs/lib/browser/math.js', 'mathjs/math.min.js'],
    ['@babel/standalone/babel.min.js', 'babel/babel.min.js'],
    ['pixi.js/dist/pixi.min.js', 'pixi.js/pixi.min.js'],
    ['pixi.js/dist/pixi.min.mjs', 'pixi.js/pixi.min.mjs'],
    ['echarts-gl/dist/echarts-gl.min.js', 'echarts-gl/echarts-gl.min.js'],
    ['echarts-wordcloud/dist/echarts-wordcloud.min.js', 'echarts-wordcloud/echarts-wordcloud.min.js'],
    ['html-to-image/dist/html-to-image.js', 'html-to-image/html-to-image.min.js'],
    ['jspdf/dist/jspdf.umd.min.js', 'jspdf/jspdf.umd.min.js'],
    ['tone/build/Tone.js', 'tone/Tone.js'],
    ['fullcalendar/index.global.min.js', 'fullcalendar/index.global.min.js'],
    ['fabric/dist/index.min.js', 'fabric/fabric.min.js'],
    ['fabric/dist/index.min.mjs', 'fabric/fabric.min.mjs'],
    ['prismjs/themes/prism.min.css', 'prismjs/prism.min.css'],
    ['prismjs/themes/prism-tomorrow.min.css', 'prismjs/prism-tomorrow.min.css'],
    ['vis-timeline/standalone/umd/vis-timeline-graph2d.min.js', 'vis-timeline/vis.min.js'],
    ['vis-timeline/standalone/esm/vis-timeline-graph2d.min.mjs', 'vis-timeline/vis.min.mjs'],
    ['vis-timeline/styles/vis-timeline-graph2d.min.css', 'vis-timeline/vis.min.css'],
    ['plotly.js-dist-min/plotly.min.js', 'plotly/plotly.min.js'],
    ['htm/dist/htm.umd.js', 'htm/htm.umd.js'],
    ['htm/dist/htm.mjs', 'htm/htm.mjs'],
    ['exceljs/dist/exceljs.min.js', 'exceljs/exceljs.min.js'],
    ['docx/dist/index.iife.js', 'docx/docx.min.js'],
    ['docx/dist/index.mjs', 'docx/docx.min.mjs'],
    ['pptxgenjs/dist/pptxgen.bundle.js', 'pptxgenjs/pptxgen.bundle.js'],
    ['@e965/xlsx/dist/xlsx.full.min.js', 'xlsx/xlsx.full.min.js'],
    ['@e965/xlsx/xlsx.mjs', 'xlsx/xlsx.min.mjs'],
    ['file-saver/dist/FileSaver.min.js', 'file-saver/FileSaver.min.js']
];

async function buildExtras(root, outRoot, build) {
    const bundle = (file, contents, options = {}) => build({
        stdin: { contents, resolveDir: root, loader: 'js' },
        format: file.endsWith('.mjs') ? 'esm' : 'iife',
        outfile: path.join(outRoot, file),
        ...options
    });
    await bundle('lil-gui/lil-gui.global.min.js',
        "import * as lil from 'three/addons/libs/lil-gui.module.min.js'; globalThis.lil = lil;");
    await bundle('konva/konva.min.mjs', "export { default } from 'konva'; export * from 'konva';");
    await bundle('html-to-image/html-to-image.min.mjs', "export * from 'html-to-image';");
    await bundle('mathjs/math.min.mjs', "export * from 'mathjs';");
    await bundle('tone/tone.min.mjs', "export * from 'tone';");

    const read = file => fs.readFileSync(path.join(root, 'node_modules', file), 'utf8').replace(/\r\n/g, '\n');
    const emit = (file, source) => {
        fs.mkdirSync(path.dirname(path.join(outRoot, file)), { recursive: true });
        fs.writeFileSync(path.join(outRoot, file), source);
    };
    for (const name of ['three-mesh-bvh', 'three-bvh-csg']) {
        await bundle(name + '/index.mjs', 'export * from "' + name + '";', { external: name === 'three-bvh-csg'
            ? ['three', 'three-mesh-bvh'] : ['three'] });
        // 沿用官方全局入口并兼容常见的 ThreeBvhCsg 拼写。
        const alias = name === 'three-bvh-csg' ? '\nglobalThis.ThreeBvhCsg = globalThis.ThreBvhCsg;\n' : '';
        emit(name + '/index.js', read(name + '/build/index.umd.cjs') + alias);
    }
    // 单文件也保留可读源码和独立脚本边界，使用者可直接替换 p5。
    const languages = Object.fromEntries(['es', 'ko', 'zh', 'hi', 'ja'].map(lang => [
        lang, { translation: JSON.parse(read('p5/translations/' + lang + '/translation.json')) }
    ]));
    const sketch = read('p5/lib/p5.js')
        .replace('.use(FetchResources).init({', '.init({')
        .replace(/backend: \{\s+fallback: 'en',[\s\S]*?partialBundledLanguages: true,\s+resources: fallbackResources/,
            () => 'partialBundledLanguages: false,\n            resources: Object.assign(fallbackResources, ' + JSON.stringify(languages) + ')');
    if (!sketch.includes('resources: Object.assign(fallbackResources,') || sketch.includes('.use(FetchResources)')
        || sketch.includes('/translations/{{lng}}/')) throw new Error('请检查 p5 离线翻译与上游版本。');
    emit('p5/p5.js', sketch);
    emit('p5/p5.mjs', sketch + '\nconst sketchLibrary = globalThis.p5; export { sketchLibrary as default, sketchLibrary as p5 };\n');
    // 插件子路径与核心复用同一实例，保留上游版权及许可注释。
    const exports = GSAP_PLUGINS.map(name => "export { default as " + name + " } from 'gsap/" + name + "';");
    await bundle('gsap/gsap.min.mjs', "export {default} from 'gsap'; export * from 'gsap';\n" + exports.join('\n'),
        { legalComments: 'inline' });
    for (const name of GSAP_PLUGINS) {
        emit('gsap/' + name + '.mjs', 'export { ' + name + ', ' + name + ' as default } from "gsap";\n');
    }

    const components = ['core', 'markup', 'css', 'clike', 'javascript', 'json', 'typescript', 'jsx', 'tsx',
        'python', 'bash', 'java', 'c', 'cpp', 'csharp', 'go', 'rust', 'sql', 'yaml', 'markdown', 'diff'];
    const prism = components.map(name => read('prismjs/components/prism-' + name + '.min.js')).join(';\n');
    emit('prismjs/prism.min.js', prism);
    emit('prismjs/prism.min.mjs', prism + '\nexport default Prism; export { Prism };');
    const plotly = read('plotly.js-dist-min/plotly.min.js');
    emit('plotly/plotly.min.mjs', plotly + '\nconst Plotly = window.Plotly; export default Plotly; export const {newPlot,react,relayout,restyle,purge,toImage,downloadImage}=Plotly;');

    // 使用包内 SVG 路径生成离线遮罩，保留 ti ti-home 写法，无需引入另一份字体或发起请求。
    const iconData = {};
    const masks = ['.ti:before{content:"";display:inline-block;width:1em;height:1em;vertical-align:-.125em;background:currentColor;mask:var(--ti) center/contain no-repeat;-webkit-mask:var(--ti) center/contain no-repeat}'];
    for (const variant of ['outline', 'filled']) {
        const nodes = JSON.parse(read('@tabler/icons/tabler-nodes-' + variant + '.json'));
        iconData[variant] = nodes;
        const fill = variant === 'filled' ? 'fill="black"' : 'fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
        for (const [name, paths] of Object.entries(nodes)) {
            if (!/^[a-z0-9-]+$/.test(name)) throw new Error('图标名称无效：' + name);
            const body = paths.map(([tag, attrs]) => {
                if (tag !== 'path' || !/^[a-z0-9., +\-]+$/i.test(attrs.d)) throw new Error('图标路径无效：' + name);
                return '<path d="' + attrs.d + '"' + (attrs.fill ? ' fill="' + attrs.fill + '"' : '')
                    + (attrs.stroke ? ' stroke="' + attrs.stroke + '"' : '') + (attrs.opacity ? ' opacity="' + attrs.opacity + '"' : '') + '/>';
            }).join('');
            const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" ' + fill + '>' + body + '</svg>';
            const id = name + (variant === 'filled' ? '-filled' : '');
            masks.push('.ti-' + id + '{--ti:url("data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64') + '")}');
        }
    }
    emit('tabler/tabler.min.css', masks.join('\n'));
    const icons = 'const icons=' + JSON.stringify(iconData) + ';';
    emit('tabler/tabler.min.js', '(()=>{' + icons + 'globalThis.TablerIcons=globalThis.tablerIcons=icons;})();');
    emit('tabler/tabler.min.mjs', icons + 'export const { outline, filled } = icons; export default icons;');

    const reader = "import readAll,{readSheet} from 'read-excel-file/universal-single-thread';";
    const writer = "import write from 'write-excel-file/browser';";
    // html2canvas 克隆 DOM 需要访问临时同源 iframe。无同源权限的预览只在当前隔离页绘制。
    const screenshot = `
        import capture from 'html2canvas';
        import { toCanvas } from 'html-to-image';
        function html2canvas(element, options = {}) {
            if (globalThis.origin !== 'null' || window.parent === window) return capture(element, options);
            const { scale, backgroundColor, width, height, style } = options;
            return toCanvas(element, { pixelRatio: scale, backgroundColor, width, height, style });
        }`;
    const entries = [
        ['html2canvas/html2canvas.min.js', screenshot + 'globalThis.html2canvas = html2canvas;'],
        ['html2canvas/html2canvas.min.mjs', screenshot + 'export default html2canvas;'],
        ['pptxgenjs/pptxgen.min.mjs', "export { default, default as PptxGenJS } from 'pptxgenjs';"],
        ['exceljs/exceljs.min.mjs', "import ExcelJS from 'exceljs'; export default ExcelJS; export {ExcelJS}; export const {Workbook, ValueType}=ExcelJS;"],
        ['read-excel-file/read.min.js', reader + 'globalThis.readXlsxFile=readSheet;globalThis.readExcelFile=readAll;globalThis.readSheet=readSheet;'],
        ['read-excel-file/read.min.mjs', "export { default } from 'read-excel-file/universal-single-thread'; export * from 'read-excel-file/universal-single-thread';"],
        ['write-excel-file/write.min.js', writer + 'globalThis.writeXlsxFile=globalThis.writeExcelFile=write;'],
        ['write-excel-file/write.min.mjs', "export { default } from 'write-excel-file/browser'; export * from 'write-excel-file/browser';"],
        ['file-saver/filesaver.min.mjs', "import saveAs from 'file-saver'; export default saveAs; export {saveAs};"]
    ];
    for (const [outfile, contents] of entries) await bundle(outfile, contents);

    // ReactDOM 的 CommonJS 依赖必须与用户代码共用 React 实例，否则 Hooks 无法正常工作。
    const shim = {
        name: 'shared-react',
        setup(ctx) {
            ctx.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'shared' }));
            ctx.onLoad({ filter: /.*/, namespace: 'shared' }, () => ({ contents: 'module.exports = sharedReact;' }));
        }
    };
    const define = { 'process.env.NODE_ENV': '"production"' };
    const dom = `
        import * as client from 'react-dom/client';
        import * as dom from 'react-dom';
        const api = { ...dom, ...client };
        const roots = new WeakMap();
        api.render = (element, container) => {
            if (!roots.has(container)) roots.set(container, client.createRoot(container));
            roots.get(container).render(element);
        };`;
    await bundle('react/react.min.js', "globalThis.React = require('react');", { define });
    // CommonJS 的星号重导出不会生成可静态导入的 ESM 命名导出。
    const publicKeys = object => Object.keys(object).filter(key => !key.startsWith('_') && key !== 'default').join(',');
    await bundle('react/react.min.mjs',
        `import api from 'react';
        export { jsx, jsxs } from 'react/jsx-runtime';
        export default api;
        export const { ${publicKeys(require('react'))} } = api;`, { define });
    await bundle('react-dom/react-dom.min.js', dom + 'globalThis.ReactDOM = api;', {
        define, plugins: [shim], banner: { js: 'var sharedReact = globalThis.React;' }
    });
    await bundle('react-dom/react-dom.min.mjs', dom + `
        export const { ${publicKeys({ ...require('react-dom/client'), ...require('react-dom') })} } = api;
        export const render = api.render; export default api;`, {
        define, plugins: [shim], banner: { js: 'import sharedReact from "react";' }
    });

    const atlas = "import topology from 'world-atlas/countries-110m.json';";
    await bundle('world-atlas/countries-110m.mjs', atlas + 'export default topology; export { topology as countries110m };');
    await bundle('world-atlas/countries-110m.js', atlas + `
        globalThis.worldAtlas = { countries110m: topology };
        const request = globalThis.fetch;
        globalThis.fetch = function(input, init) {
            const url = typeof input === 'string' ? input : input?.url || input?.href;
            const method = init?.method || input?.method || 'GET';
            if (method === 'GET' && /^(?:(?:https?:)?\\/\\/(?:cdn\\.jsdelivr\\.net\\/npm|unpkg\\.com)\\/)?world-atlas(?:@(?:2(?:\\.\\d+){0,2}|latest))?\\/countries-110m\\.json(?:[?#].*)?$/i.test(url)) {
                return Promise.resolve(new Response(JSON.stringify(topology), { headers: { 'Content-Type': 'application/json' } }));
            }
            return request.call(globalThis, input, init);
        };`);
}

function collectNotices(root) {
    const read = name => fs.readFileSync(path.resolve(root, name), 'utf8').replace(/\r\n/g, '\n').trim();
    const npm = name => read('node_modules/' + name);
    // 上游浏览器包可能已删除版权注释，将随包声明合并到离线单文件。
    function include(...names) {
        return names.map(name => {
            const dir = path.join(root, 'node_modules', name);
            const license = fs.readdirSync(dir).find(file => /^license[.-]mit/i.test(file)) || fs.readdirSync(dir).find(file => /^licen[sc]e(?:[-.].*)?$/i.test(file));
            const info = JSON.parse(read(path.join(dir, 'package.json')));
            if (name === 'saxes') return '\nsaxes ' + info.version + '\n' + read('docs/licenses/saxes-ISC.txt');
            if (name === 'hash.js') return '\nhash.js ' + info.version + '\n' + npm('hash.js/README.md').split('#### LICENSE').pop();
            if (!license) throw new Error('请补齐构建依赖许可：' + name);
            return '\n' + info.name + '@' + info.version + '\n' + read(path.join(dir, license));
        }).join('\n');
    }
    const exr = npm('three/examples/jsm/loaders/EXRLoader.js');
    const credits = exr.match(/\/\/ Referred to the original[\s\S]*?End of OpenEXR license[^\n]*/);
    if (!credits) throw new Error('请复核 EXRLoader 上游版权声明。');
    return {
        'gsap': npm('gsap/dist/gsap.min.js').split('*/')[0].replace(/^\/\*!/, '').replace(/[ \t]+$/gm, '').trim()
            + '\nhttps://gsap.com/standard-license/\n' + npm('gsap/README.md').split('### License').pop().trim(),
        'p5': 'p5.js 1.11.13 — https://p5js.org/copyright/\n'
            + 'Upstream source and build scripts: https://github.com/processing/p5.js/tree/d38a1e3b0f91bae070a0ad26258315198960ca0d\n'
            + 'Pivot modified p5.js on 2026-12-18 to bundle translations, disable remote translation loading and add ES exports to the module entry. The readable library can be replaced independently.',
        'three-bvh-csg': read('docs/licenses/three-bvh-csg-cdt2d-MIT.txt'),
        Draco: 'Draco glTF (Google, Apache-2.0) — https://github.com/google/draco\n'
            + 'Pivot 将 WebAssembly 内嵌于 ES 模块，限制内存增长。\n' + read('docs/licenses/APACHE-2.0.txt'),
        Meshopt: 'meshoptimizer 1.1 — https://github.com/zeux/meshoptimizer\n' + read('docs/licenses/meshoptimizer-MIT.txt'),
        'USDZExporter': read('docs/licenses/fflate-MIT.txt'),
        'lil-gui': read('docs/licenses/lil-gui-MIT.txt'),
        'EXRLoader': credits[0] + '\n\nfflate 0.8.3\n' + read('docs/licenses/fflate-MIT.txt'),
        'mathjs': npm('mathjs/NOTICE') + '\n' + npm('mathjs/lib/browser/math.js.LICENSE.txt')
            + include('@babel/runtime', 'complex.js', 'decimal.js', 'escape-latex', 'fraction.js', 'tiny-emitter', 'typed-function')
            + '\n' + npm('javascript-natural-sort/naturalSort.js').split('*/')[0] + '*/\n'
            + npm('seedrandom/seedrandom.js').split('*/')[0] + '*/',
        'pixi.js': include('@xmldom/xmldom', 'colord', 'earcut', 'eventemitter3', 'gifuct-js', 'js-binary-schema-parser',
            'ismobilejs', 'parse-svg-path', 'tiny-lru'),
        'tone': include('standardized-audio-context', 'automation-events'),
        'jspdf': include('@babel/runtime', 'fflate', 'fast-png', 'iobuffer', 'fast-png/node_modules/pako'),
        'echarts-gl': npm('echarts-gl/dist/echarts-gl.min.js.LICENSE.txt') + '\nclaygl\n' + npm('claygl/LICENSE'),
        'echarts-wordcloud': read('docs/licenses/echarts-wordcloud-ISC.txt') + '\nwordcloud2.js\n'
            + npm('echarts-wordcloud/src/layout.js').split('*/')[0] + '*/\n' + read('docs/licenses/wordcloud2.js-MIT.txt'),
        'react-dom': 'scheduler\n' + npm('scheduler/LICENSE'),
        'fullcalendar': include('preact', '@fullcalendar/core', '@fullcalendar/daygrid', '@fullcalendar/interaction',
            '@fullcalendar/list', '@fullcalendar/multimonth', '@fullcalendar/timegrid'),
        'html2canvas': include('css-line-break', 'text-segmentation', 'utrie', 'html-to-image'),
        'vis-timeline': include('vis-data', 'vis-util', 'uuid', 'moment', 'keycharm', '@egjs/hammerjs',
            'component-emitter', 'propagating-hammerjs', 'xss', 'cssfilter'),
        'exceljs': include('jszip', 'saxes', 'xmlchars', 'dayjs', 'uuid', 'readable-stream'),
        'read-excel-file': include('saxen', 'fflate', 'worker-f'),
        'write-excel-file': include('fflate'),
        'docx': include('hash.js', 'nanoid', 'xml', 'xml-js', 'jszip', 'sax'),
        'pptxgenjs': include('jszip')
    };
}

module.exports = { buildExtras, collectNotices, extraFiles, newPackages };
