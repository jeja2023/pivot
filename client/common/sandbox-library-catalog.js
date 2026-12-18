/* 构建、模型提示和预览共享的离线库清单。 */
/* global require -- 同构模块在 Node 端按需读取本地清单。 */
(function (scope) {
    'use strict';

    const THREE_ADDONS = Object.freeze([
        'controls/OrbitControls.js',
        'controls/MapControls.js',
        'controls/TrackballControls.js',
        'controls/FlyControls.js',
        'controls/DragControls.js',
        'controls/PointerLockControls.js',
        'controls/TransformControls.js',
        'postprocessing/EffectComposer.js',
        'postprocessing/RenderPass.js',
        'postprocessing/UnrealBloomPass.js',
        'postprocessing/ShaderPass.js',
        'postprocessing/OutputPass.js',
        'postprocessing/OutlinePass.js',
        'postprocessing/FXAAPass.js',
        'postprocessing/SMAAPass.js',
        'postprocessing/FilmPass.js',
        'postprocessing/BokehPass.js',
        'loaders/GLTFLoader.js',
        'loaders/FontLoader.js',
        'loaders/OBJLoader.js',
        'loaders/STLLoader.js',
        'loaders/PLYLoader.js',
        'exporters/GLTFExporter.js',
        'exporters/OBJExporter.js',
        'exporters/STLExporter.js',
        'exporters/PLYExporter.js',
        'exporters/USDZExporter.js',
        'loaders/SVGLoader.js',
        'loaders/RGBELoader.js',
        'loaders/HDRLoader.js',
        'geometries/RoundedBoxGeometry.js',
        'geometries/TextGeometry.js',
        'environments/RoomEnvironment.js',
        'renderers/CSS2DRenderer.js',
        'renderers/CSS3DRenderer.js',
        'lines/Line2.js',
        'lines/LineGeometry.js',
        'lines/LineMaterial.js',
        'utils/BufferGeometryUtils.js',
        'objects/Sky.js',
        'objects/Water.js',
        'objects/Reflector.js',
        'libs/lil-gui.module.min.js',
        'controls/ArcballControls.js',
        'loaders/MTLLoader.js',
        'loaders/EXRLoader.js',
        'misc/GPUComputationRenderer.js',
        'utils/SkeletonUtils.js'
    ]);

    const GSAP_PLUGINS = Object.freeze([
        'ScrollTrigger', 'ScrollToPlugin', 'MotionPathPlugin', 'DrawSVGPlugin', 'MorphSVGPlugin',
        'Flip', 'Draggable', 'SplitText', 'TextPlugin', 'Observer', 'CustomEase', 'ScrambleTextPlugin',
        'InertiaPlugin', 'Physics2DPlugin', 'PhysicsPropsPlugin', 'PixiPlugin'
    ]);

    const BASE_LIBRARIES = Object.freeze([
        {
            id: 'gsap', name: 'GSAP', category: '动画',
            global: 'gsap/gsap.min.js', esm: 'gsap/gsap.min.mjs', moduleAliases: ['gsap/all']
        },
        {
            id: 'p5', name: 'p5.js', category: '创意编程', aliases: ['p5.js', 'p5js'],
            global: 'p5/p5.js', esm: 'p5/p5.mjs'
        },
        {
            id: 'three-mesh-bvh', name: 'MeshBVH', category: '三维空间查询',
            global: 'three-mesh-bvh/index.js', esm: 'three-mesh-bvh/index.mjs', requires: 'three'
        },
        {
            id: 'three-bvh-csg', name: 'Three BVH CSG', category: '三维布尔运算',
            global: 'three-bvh-csg/index.js', esm: 'three-bvh-csg/index.mjs', requires: 'three-mesh-bvh'
        },
        {
            id: 'three', name: 'Three.js', category: '3D / WebGL',
            aliases: ['three', 'three.js', 'threejs'],
            global: 'three/three.global.min.js',
            esm: 'three/three.module.min.mjs',
            addonsPrefix: 'three/addons/'
        },
        {
            id: 'cannon-es', name: 'Cannon-es', category: '3D 物理',
            aliases: ['cannon-es', 'cannon'],
            global: 'cannon-es/cannon-es.global.min.js',
            esm: 'cannon-es/cannon-es.esm.min.mjs'
        },
        {
            id: 'simplex-noise', name: 'Simplex Noise', category: '程序化噪声',
            aliases: ['simplex-noise'],
            global: 'simplex-noise/simplex-noise.global.min.js',
            esm: 'simplex-noise/simplex-noise.esm.min.mjs'
        },
        {
            id: 'matter-js', name: 'Matter.js', category: '2D 物理',
            aliases: ['matter-js', 'matter'],
            global: 'matter-js/matter.min.js'
        },
        {
            id: 'echarts', name: 'ECharts', category: '图表',
            aliases: ['echarts'],
            global: 'echarts/echarts.min.js'
        },
        {
            id: 'chart.js', name: 'Chart.js', category: '图表',
            aliases: ['chart.js', 'chartjs', 'chart'],
            global: 'chart.js/chart.umd.min.js'
        },
        {
            id: 'd3', name: 'D3.js', category: '数据可视化',
            aliases: ['d3', 'd3.js'],
            global: 'd3/d3.min.js',
            esm: 'd3/d3.min.mjs'
        },
        {
            id: 'mermaid', name: 'Mermaid', category: '流程图',
            aliases: ['mermaid'],
            global: 'mermaid/mermaid.min.js'
        },
        {
            id: 'cytoscape', name: 'Cytoscape', category: '图网络',
            aliases: ['cytoscape'],
            global: 'cytoscape/cytoscape.min.js',
            esm: 'cytoscape/cytoscape.esm.min.mjs'
        },
        {
            id: 'leaflet', name: 'Leaflet', category: '交互地图',
            aliases: ['leaflet'],
            global: 'leaflet/leaflet.js',
            css: 'leaflet/leaflet.css'
        },
        {
            id: 'topojson-client', name: 'TopoJSON', category: '地理数据',
            aliases: ['topojson-client', 'topojson'],
            global: 'topojson-client/topojson-client.min.js'
        },
        {
            id: 'roughjs', name: 'Rough.js', category: '手绘图形',
            aliases: ['roughjs', 'rough'],
            global: 'roughjs/rough.min.js',
            esm: 'roughjs/rough.esm.min.mjs'
        },
        {
            id: 'tailwindcss', name: 'Tailwind CSS', category: '样式框架',
            aliases: ['tailwindcss', '@tailwindcss/browser', 'tailwind'],
            global: 'tailwindcss/browser.min.js'
        },
        {
            id: 'vue', name: 'Vue 3', category: 'UI 框架',
            aliases: ['vue', 'vue3'],
            global: 'vue/vue.global.prod.js',
            esm: 'vue/vue.esm-browser.prod.mjs'
        },
        {
            id: 'alpinejs', name: 'Alpine.js', category: '交互框架',
            aliases: ['alpinejs', 'alpine'],
            global: 'alpinejs/alpine.min.js'
        },
        {
            id: 'lucide', name: 'Lucide Icons', category: '图标',
            aliases: ['lucide', 'lucide-icons'],
            global: 'lucide/lucide.min.js'
        },
        {
            id: 'animejs', name: 'Anime.js', category: '动效',
            aliases: ['animejs', 'anime'],
            global: 'animejs/anime.umd.min.js',
            esm: 'animejs/anime.esm.min.mjs'
        },
        {
            id: 'sortablejs', name: 'SortableJS', category: '拖拽排序',
            aliases: ['sortablejs', 'sortable'],
            global: 'sortablejs/sortable.min.js'
        },
        {
            id: 'canvas-confetti', name: 'Canvas Confetti', category: '粒子特效',
            aliases: ['canvas-confetti', 'confetti'],
            global: 'canvas-confetti/confetti.browser.min.js',
            esm: 'canvas-confetti/confetti.module.min.mjs'
        },
        {
            id: 'katex', name: 'KaTeX', category: '数学公式',
            aliases: ['katex'],
            global: 'katex/katex.min.js',
            css: 'katex/katex.min.css'
        },
        {
            id: 'marked', name: 'Marked', category: 'Markdown',
            aliases: ['marked'],
            global: 'marked/marked.min.js'
        },
        {
            id: 'dompurify', name: 'DOMPurify', category: '安全净化',
            aliases: ['dompurify', 'purify'],
            global: 'dompurify/purify.min.js'
        },
        {
            id: 'highlight.js', name: 'Highlight.js', category: '代码高亮',
            aliases: ['highlight.js', 'highlightjs', 'hljs'],
            global: 'highlight.js/highlight.min.js',
            css: 'highlight.js/github-dark.min.css'
        },
        {
            id: 'papaparse', name: 'PapaParse', category: 'CSV 解析',
            aliases: ['papaparse', 'papa'],
            global: 'papaparse/papaparse.min.js'
        },
        {
            id: 'dayjs', name: 'Day.js', category: '日期处理',
            aliases: ['dayjs'],
            global: 'dayjs/dayjs.min.js'
        },
        {
            id: 'lodash', name: 'Lodash', category: '工具库',
            aliases: ['lodash', 'lodash-es', 'lodash.js'],
            global: 'lodash/lodash.min.js'
        },
        {
            id: 'jszip', name: 'JSZip', category: '压缩包',
            aliases: ['jszip'],
            global: 'jszip/jszip.min.js'
        },
        {
            id: 'js-yaml', name: 'js-yaml', category: 'YAML 解析',
            aliases: ['js-yaml', 'jsyaml'],
            global: 'js-yaml/js-yaml.umd.min.js',
            esm: 'js-yaml/js-yaml.esm.min.mjs'
        },
        {
            id: 'qrcode-generator', name: 'QRCode', category: '二维码',
            aliases: ['qrcode-generator', 'qrcode'],
            global: 'qrcode-generator/qrcode.min.js'
        },
        {
            id: 'lil-gui', name: 'lil-gui', category: '参数面板',
            global: 'lil-gui/lil-gui.global.min.js', esm: 'three/addons/libs/lil-gui.module.min.js'
        },
        {
            id: 'konva', name: 'Konva', category: '二维画板',
            global: 'konva/konva.min.js', esm: 'konva/konva.min.mjs'
        },
        {
            id: 'chartjs-plugin-datalabels', name: 'ChartDataLabels', category: '图表标签',
            global: 'chartjs-plugin-datalabels/plugin.min.js', requires: 'chart.js'
        },
        {
            id: 'chartjs-plugin-annotation', name: 'Chart.js Annotation', category: '图表标注',
            global: 'chartjs-plugin-annotation/plugin.min.js', requires: 'chart.js'
        },
        {
            id: 'mathjs', name: 'Math.js', aliases: ['math.js'], category: '数学计算',
            global: 'mathjs/math.min.js', esm: 'mathjs/math.min.mjs'
        },
        {
            id: 'react', name: 'React', category: 'UI 框架',
            global: 'react/react.min.js', esm: 'react/react.min.mjs', moduleAliases: ['react/jsx-runtime']
        },
        {
            id: 'react-dom', name: 'ReactDOM', category: 'UI 框架',
            global: 'react-dom/react-dom.min.js', esm: 'react-dom/react-dom.min.mjs',
            requires: 'react', moduleAliases: ['react-dom/client']
        },
        {
            id: '@babel/standalone', name: 'Babel Standalone', aliases: ['babel-standalone', 'babel'],
            category: 'JSX 转译', global: 'babel/babel.min.js'
        },
        {
            id: 'world-atlas', name: 'World Atlas', category: '世界地理数据',
            global: 'world-atlas/countries-110m.js', esm: 'world-atlas/countries-110m.mjs',
            moduleAliases: ['world-atlas/countries-110m.json']
        },
        {
            id: 'pixi.js', name: 'PixiJS', aliases: ['pixi', 'pixijs'], category: '二维动画',
            global: 'pixi.js/pixi.min.js', esm: 'pixi.js/pixi.min.mjs'
        },
        {
            id: 'echarts-gl', name: 'ECharts GL', category: '三维图表',
            global: 'echarts-gl/echarts-gl.min.js', requires: 'echarts'
        },
        {
            id: 'echarts-wordcloud', name: 'ECharts WordCloud', category: '词云',
            global: 'echarts-wordcloud/echarts-wordcloud.min.js', requires: 'echarts'
        },
        {
            id: 'html-to-image', name: 'html-to-image', category: '图片导出',
            global: 'html-to-image/html-to-image.min.js', esm: 'html-to-image/html-to-image.min.mjs'
        },
        {
            id: 'jspdf', name: 'jsPDF', category: 'PDF 导出',
            global: 'jspdf/jspdf.umd.min.js'
        },
        {
            id: 'tone', name: 'Tone.js', aliases: ['tone.js'], category: '音乐交互',
            global: 'tone/Tone.js', esm: 'tone/tone.min.mjs'
        },
        {
            id: 'fullcalendar', name: 'FullCalendar', category: '交互日历',
            global: 'fullcalendar/index.global.min.js'
        },
        {
            id: 'fabric', name: 'Fabric.js', aliases: ['fabric.js', 'fabricjs'], category: '二维画板',
            global: 'fabric/fabric.min.js', esm: 'fabric/fabric.min.mjs'
        },
        {
            id: 'prismjs', name: 'Prism.js', aliases: ['prism', 'prism.js'], category: '代码高亮',
            global: 'prismjs/prism.min.js', esm: 'prismjs/prism.min.mjs', css: 'prismjs/prism.min.css',
            darkCss: 'prismjs/prism-tomorrow.min.css'
        },
        {
            id: '@tabler/icons', name: 'Tabler Icons', category: '图标',
            aliases: ['@tabler/icons-webfont', 'tabler-icons', 'tabler-icons-webfont'],
            global: 'tabler/tabler.min.js', esm: 'tabler/tabler.min.mjs', css: 'tabler/tabler.min.css'
        },
        {
            id: 'html2canvas', name: 'html2canvas', category: '截图',
            global: 'html2canvas/html2canvas.min.js', esm: 'html2canvas/html2canvas.min.mjs'
        },
        {
            id: 'vis-timeline', name: 'vis-timeline', aliases: ['vis', 'vis-data'], category: '时间轴',
            global: 'vis-timeline/vis.min.js', esm: 'vis-timeline/vis.min.mjs', css: 'vis-timeline/vis.min.css'
        },
        {
            id: 'plotly.js-dist-min', name: 'Plotly.js', category: '交互图表',
            aliases: ['plotly', 'plotly.js', 'plotly.js-dist', 'plotly.js-basic-dist-min', 'plotly.js-gl3d-dist-min'],
            global: 'plotly/plotly.min.js', esm: 'plotly/plotly.min.mjs'
        },
        {
            id: 'htm', name: 'htm', category: '模板语法',
            global: 'htm/htm.umd.js', esm: 'htm/htm.mjs'
        },
        {
            id: 'exceljs', name: 'ExcelJS', category: '工作簿',
            global: 'exceljs/exceljs.min.js', esm: 'exceljs/exceljs.min.mjs'
        },
        {
            id: 'read-excel-file', name: 'read-excel-file', category: '读取表格',
            global: 'read-excel-file/read.min.js', esm: 'read-excel-file/read.min.mjs',
            moduleAliases: ['read-excel-file/browser']
        },
        {
            id: 'write-excel-file', name: 'write-excel-file', category: '写入表格',
            global: 'write-excel-file/write.min.js', esm: 'write-excel-file/write.min.mjs',
            moduleAliases: ['write-excel-file/browser']
        },
        {
            id: '@e965/xlsx', name: 'SheetJS', aliases: ['xlsx', 'sheetjs'], category: '表格读写',
            global: 'xlsx/xlsx.full.min.js', esm: 'xlsx/xlsx.min.mjs'
        },
        {
            id: 'docx', name: 'docx', category: 'Word 文档',
            global: 'docx/docx.min.js', esm: 'docx/docx.min.mjs'
        },
        {
            id: 'pptxgenjs', name: 'PptxGenJS', category: '演示文稿',
            global: 'pptxgenjs/pptxgen.bundle.js', esm: 'pptxgenjs/pptxgen.min.mjs'
        },
        {
            id: 'file-saver', name: 'FileSaver.js', aliases: ['filesaver', 'filesaver.js'], category: '文件保存',
            global: 'file-saver/FileSaver.min.js', esm: 'file-saver/filesaver.min.mjs'
        }
    ]);

    function librariesFor(highcharts) {
        if (!['preview', 'internal'].includes(highcharts?.mode)) return BASE_LIBRARIES;
        return Object.freeze([...BASE_LIBRARIES, {
            id: 'highcharts', name: 'Highcharts', category: '企业图表',
            global: 'highcharts/highcharts.js', previewOnly: highcharts.mode === 'preview'
        }]);
    }

    const api = {
        THREE_ADDONS, GSAP_PLUGINS, BASE_LIBRARIES, librariesFor,
        // 构建仅使用基础清单，运行时再读取本次部署选择的可选库。
        get SANDBOX_OFFLINE_LIBRARIES() {
            const edition = typeof module === 'object' && module.exports
                ? require('./vendor/sandbox/provenance.json')
                : scope.Pivot.moduleApi('chat.sandboxEdition');
            return librariesFor(edition?.highcharts);
        }
    };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else scope.Pivot.exposeModule('chat.sandboxCatalog', api);
})(globalThis);
