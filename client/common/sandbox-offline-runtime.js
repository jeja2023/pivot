/* 内网离线 HTML 沙箱运行时：CDN/ImportMap 本地重定向、离线 CSP 注入与独立离线文件打包。 */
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
        'objects/Reflector.js'
    ]);

    const THREE_ADDON_BY_LOWER = new Map(THREE_ADDONS.map(item => [item.toLowerCase(), item]));
    const THREE_ADDON_BY_BASENAME = new Map(THREE_ADDONS.map(item => [item.split('/').pop().toLowerCase(), item]));

    const SANDBOX_OFFLINE_LIBRARIES = Object.freeze([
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
        }
    ]);

    const LIBRARY_BY_ALIAS = new Map();
    for (const lib of SANDBOX_OFFLINE_LIBRARIES) {
        LIBRARY_BY_ALIAS.set(lib.id.toLowerCase(), lib);
        for (const alias of lib.aliases || []) LIBRARY_BY_ALIAS.set(alias.toLowerCase(), lib);
    }

    const PUBLIC_CDN_HOSTS = new Set([
        'unpkg.com',
        'cdn.jsdelivr.net',
        'fastly.jsdelivr.net',
        'gcore.jsdelivr.net',
        'testingcf.jsdelivr.net',
        'cdnjs.cloudflare.com',
        'esm.sh',
        'cdn.skypack.dev',
        'ga.jspm.io',
        'jspm.dev',
        'cdn.tailwindcss.com',
        'cdn.bootcdn.net',
        'cdn.bootcss.com',
        'cdn.staticfile.org',
        'cdn.staticfile.net',
        'lib.baomitu.com',
        'unpkg.zhimg.com',
        'npm.elemecdn.com',
        'registry.npmmirror.com',
        'cdn.npmmirror.com',
        's4.zstatic.net',
        'cdnjs.loli.net'
    ]);

    function isExternalHttpUrl(raw) {
        const value = String(raw || '').trim();
        return /^(?:https?:)?\/\//i.test(value);
    }

    function normalizeAssetBase(assetBase) {
        return String(assetBase || '/common/sandbox-assets').replace(/\/+$/, '');
    }

    function joinAssetUrl(assetBase, relPath) {
        return `${normalizeAssetBase(assetBase)}/${String(relPath || '').replace(/^\/+/, '')}`;
    }

    function stripVersionSuffix(segment) {
        const text = String(segment || '').trim();
        if (!text) return '';
        if (text.startsWith('@')) {
            const idx = text.indexOf('@', 1);
            return idx > 0 ? text.slice(0, idx) : text;
        }
        const idx = text.indexOf('@');
        return idx > 0 ? text.slice(0, idx) : text;
    }

    function extractPackageAndSubpath(rawUrl) {
        const trimmed = String(rawUrl || '').trim();
        if (!trimmed) return null;

        // 裸模块名（如 "three" / "three/addons/controls/OrbitControls.js" / "d3"）
        if (!isExternalHttpUrl(trimmed) && !trimmed.startsWith('/') && !trimmed.startsWith('.') && !trimmed.startsWith('data:') && !trimmed.startsWith('blob:')) {
            const cleaned = trimmed.replace(/[?#].*$/, '');
            if (cleaned.startsWith('@')) {
                const parts = cleaned.split('/');
                if (parts.length < 2) return null;
                return { pkg: stripVersionSuffix(`${parts[0]}/${parts[1]}`).toLowerCase(), subpath: parts.slice(2).join('/'), isExternal: false };
            }
            const slash = cleaned.indexOf('/');
            if (slash === -1) return { pkg: stripVersionSuffix(cleaned).toLowerCase(), subpath: '', isExternal: false };
            return { pkg: stripVersionSuffix(cleaned.slice(0, slash)).toLowerCase(), subpath: cleaned.slice(slash + 1), isExternal: false };
        }

        if (!isExternalHttpUrl(trimmed)) return null;
        let parsed;
        try {
            parsed = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed);
        } catch (_) {
            return null;
        }
        const host = parsed.hostname.toLowerCase();
        const pathname = parsed.pathname.replace(/^\/+/, '');

        if (host === 'cdn.tailwindcss.com') {
            return { pkg: 'tailwindcss', subpath: pathname, isExternal: true, host };
        }

        const segments = pathname.split('/').filter(Boolean);
        if (!segments.length) return { pkg: '', subpath: '', isExternal: true, host };

        // 兼容常见静态镜像的 /ajax/libs/<包名>/<版本>/<子路径> 路径结构
        if (segments[0] === 'ajax' && segments[1] === 'libs' && segments.length >= 3) {
            return {
                pkg: stripVersionSuffix(segments[2]).toLowerCase(),
                subpath: segments.slice(4).join('/'),
                isExternal: true,
                host
            };
        }

        // jsdelivr: /npm/<pkg>@<ver>/<subpath> 或 /gh/<org>/<repo>@<ver>/<subpath>
        if (segments[0] === 'npm' && segments.length >= 2) {
            if (segments[1].startsWith('@') && segments.length >= 3) {
                return {
                    pkg: stripVersionSuffix(`${segments[1]}/${segments[2]}`).toLowerCase(),
                    subpath: segments.slice(3).join('/'),
                    isExternal: true,
                    host
                };
            }
            return {
                pkg: stripVersionSuffix(segments[1]).toLowerCase(),
                subpath: segments.slice(2).join('/'),
                isExternal: true,
                host
            };
        }
        if (segments[0] === 'gh' && segments.length >= 3) {
            const repo = stripVersionSuffix(segments[2]).toLowerCase();
            return { pkg: repo, subpath: segments.slice(3).join('/'), isExternal: true, host };
        }

        // 兼容主流包镜像 /<包名>@<版本>/<子路径> 路径结构
        let startIdx = 0;
        if (host === 'ga.jspm.io' && segments[0] === 'npm:') startIdx = 1;
        let first = segments[startIdx] || '';
        if (first.startsWith('npm:')) first = first.slice(4);
        // esm.sh 可能带 /v135/ 前缀或 /*pkg
        if (/^v\d+$/.test(first) && segments[startIdx + 1]) {
            startIdx += 1;
            first = segments[startIdx];
        }
        first = first.replace(/^\*/, '');
        if (first.startsWith('@') && segments[startIdx + 1]) {
            return {
                pkg: stripVersionSuffix(`${first}/${segments[startIdx + 1]}`).toLowerCase(),
                subpath: segments.slice(startIdx + 2).join('/'),
                isExternal: true,
                host
            };
        }
        const pkg = stripVersionSuffix(first).toLowerCase();
        // 某些国内镜像为 /<pkg>/<version>/<file>
        let subpathSegments = segments.slice(startIdx + 1);
        if (subpathSegments.length >= 2 && /^(?:v?\d+\.\d+|r\d+)/i.test(subpathSegments[0])) {
            subpathSegments = subpathSegments.slice(1);
        }
        // 对于任意未知域名但文件名明确匹配常见库（仅限已知 CDN 域名或明显库路径）
        if (LIBRARY_BY_ALIAS.has(pkg)) {
            return { pkg, subpath: subpathSegments.join('/'), isExternal: true, host };
        }
        if (PUBLIC_CDN_HOSTS.has(host)) {
            return { pkg, subpath: subpathSegments.join('/'), isExternal: true, host };
        }
        return { pkg: '', subpath: pathname, isExternal: true, host };
    }

    function resolveThreeSubpath(subpath, mode) {
        const clean = String(subpath || '').replace(/^\/+/, '');
        const lower = clean.toLowerCase();

        // 目录前缀映射（importmap 中的 "three/addons/": ".../examples/jsm/"）
        if (!clean) {
            return mode === 'module'
                ? { rel: 'three/three.module.min.mjs', label: 'Three.js' }
                : { rel: 'three/three.global.min.js', label: 'Three.js' };
        }
        if (/^(?:examples\/jsm|addons)\/?$/i.test(clean)) {
            return { rel: 'three/addons/', label: 'Three.js Addons', isPrefix: true };
        }
        const jsmMatch = clean.match(/^(?:examples\/jsm|addons)\/(.+)$/i);
        if (jsmMatch) {
            const addonPath = jsmMatch[1].replace(/\.mjs$/i, '.js');
            const exact = THREE_ADDON_BY_LOWER.get(addonPath.toLowerCase())
                || THREE_ADDON_BY_BASENAME.get(addonPath.split('/').pop().toLowerCase());
            if (exact) {
                return { rel: `three/addons/${exact}`, label: `Three.js (${exact.split('/').pop().replace(/\.js$/, '')})` };
            }
            return null;
        }
        // 经典 <script src=".../examples/js/controls/OrbitControls.js">
        if (/orbitcontrols(?:\.min)?\.js$/i.test(lower)) {
            return mode === 'module'
                ? { rel: 'three/addons/controls/OrbitControls.js', label: 'Three.js (OrbitControls)' }
                : { rel: 'three/orbit-controls.global.min.js', label: 'Three.js (OrbitControls)' };
        }
        if (/three\.module(?:\.min)?\.m?js$/i.test(lower) || mode === 'module') {
            if (!lower || /three(?:\.module|\.core)?(?:\.min)?\.m?js$/i.test(lower)) {
                return { rel: 'three/three.module.min.mjs', label: 'Three.js' };
            }
        }
        if (/three(?:\.min)?\.js$/i.test(lower) || /^build\/three(?:\.min)?\.js$/i.test(lower)) {
            return { rel: 'three/three.global.min.js', label: 'Three.js' };
        }
        return null;
    }

    function resolveOfflineLibraryUrl(rawUrl, options = {}) {
        const mode = options.mode || 'script'; // 'script' | 'module' | 'css' | 'importmap'
        const assetBase = normalizeAssetBase(options.assetBase);
        const extracted = extractPackageAndSubpath(rawUrl);
        if (!extracted || !extracted.pkg) return null;

        const lib = LIBRARY_BY_ALIAS.get(extracted.pkg);
        if (!lib) return null;

        if (lib.id === 'three') {
            const threeMode = mode === 'module' || mode === 'importmap' ? 'module' : 'script';
            const resolved = resolveThreeSubpath(extracted.subpath, threeMode);
            if (!resolved) return null;
            return {
                id: lib.id,
                name: resolved.label,
                rel: resolved.rel,
                url: joinAssetUrl(assetBase, resolved.rel),
                isPrefix: Boolean(resolved.isPrefix)
            };
        }

        const isCss = mode === 'css' || /\.css(?:[?#]|$)/i.test(extracted.subpath);
        if (isCss) {
            if (!lib.css) return null;
            return { id: lib.id, name: `${lib.name} CSS`, rel: lib.css, url: joinAssetUrl(assetBase, lib.css), isPrefix: false };
        }

        const wantsModule = mode === 'module' || mode === 'importmap' || /\.(?:esm|module)[^/]*\.m?js$/i.test(extracted.subpath) || /\.mjs$/i.test(extracted.subpath);
        const rel = wantsModule ? (lib.esm || lib.global) : (lib.global || lib.esm);
        if (!rel) return null;
        return { id: lib.id, name: lib.name, rel, url: joinAssetUrl(assetBase, rel), isPrefix: false };
    }

    function buildDefaultImportMapEntries(assetBase) {
        const base = normalizeAssetBase(assetBase);
        return {
            three: `${base}/three/three.module.min.mjs`,
            'three/addons/': `${base}/three/addons/`,
            'three/examples/jsm/': `${base}/three/addons/`,
            d3: `${base}/d3/d3.min.mjs`,
            vue: `${base}/vue/vue.esm-browser.prod.mjs`,
            animejs: `${base}/animejs/anime.esm.min.mjs`,
            'cannon-es': `${base}/cannon-es/cannon-es.esm.min.mjs`,
            'simplex-noise': `${base}/simplex-noise/simplex-noise.esm.min.mjs`,
            cytoscape: `${base}/cytoscape/cytoscape.esm.min.mjs`,
            roughjs: `${base}/roughjs/rough.esm.min.mjs`,
            'canvas-confetti': `${base}/canvas-confetti/confetti.module.min.mjs`,
            'js-yaml': `${base}/js-yaml/js-yaml.esm.min.mjs`
        };
    }

    function rewriteModuleImportSpecifiers(code, assetBase, mappedMap, unmappedSet) {
        const rewriteSpecifier = (specifier) => {
            const trimmed = String(specifier || '').trim();
            if (!trimmed) return specifier;
            if (isExternalHttpUrl(trimmed)) {
                const resolved = resolveOfflineLibraryUrl(trimmed, { mode: 'module', assetBase });
                if (resolved && !resolved.isPrefix) {
                    mappedMap.set(resolved.name, resolved);
                    return resolved.url;
                }
                unmappedSet.add(trimmed);
                return specifier;
            }
            const bareResolved = resolveOfflineLibraryUrl(trimmed, { mode: 'module', assetBase });
            if (bareResolved && !bareResolved.isPrefix) {
                mappedMap.set(bareResolved.name, bareResolved);
            }
            return specifier;
        };

        let next = String(code || '').replace(
            /(\b(?:import|export)\b[\s\S]*?\bfrom\s*)(['"])([^'"]+)\2/g,
            (full, prefix, quote, spec) => `${prefix}${quote}${rewriteSpecifier(spec)}${quote}`
        );
        next = next.replace(
            /(\bimport\s*\(\s*)(['"])([^'"]+)\2(\s*\))/g,
            (full, prefix, quote, spec, suffix) => `${prefix}${quote}${rewriteSpecifier(spec)}${quote}${suffix}`
        );
        next = next.replace(
            /(\bimport\s+)(['"])([^'"]+)\2(\s*;?)/g,
            (full, prefix, quote, spec, suffix) => `${prefix}${quote}${rewriteSpecifier(spec)}${quote}${suffix}`
        );
        return next;
    }

    function stripIntegrityAndCrossorigin(attrs) {
        return String(attrs || '')
            .replace(/\s+integrity\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
            .replace(/\s+crossorigin(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi, '');
    }

    const RAW_TEXT_ELEMENTS = new Set([
        'script', 'style', 'title', 'textarea', 'iframe', 'xmp', 'noembed', 'noframes', 'noscript', 'plaintext'
    ]);

    // 只匹配文档中的标签，跳过注释、属性值和原始文本，避免改写脚本字符串里的 HTML。
    function* documentElements(source) {
        const opener = /<!--[\s\S]*?(?:-->|$)|<([a-z][\w:.-]*)(?=[\s/>])((?:"[^"]*"|'[^']*'|[^"'<>])*)>/gi;
        let match;
        while ((match = opener.exec(source))) {
            if (!match[1]) continue;
            const tag = match[1].toLowerCase();
            const start = match.index;
            const openEnd = opener.lastIndex;
            let body = '';
            let closing = '';
            if (RAW_TEXT_ELEMENTS.has(tag)) {
                const closer = new RegExp('</' + tag + '(?=[\\s/>])[^>]*>', 'gi');
                closer.lastIndex = openEnd;
                const endTag = tag === 'plaintext' ? null : closer.exec(source);
                body = source.slice(openEnd, endTag?.index ?? source.length);
                closing = endTag?.[0] || '';
                opener.lastIndex = endTag ? closer.lastIndex : source.length;
            }
            const end = opener.lastIndex;
            yield { tag, attrs: match[2], body, closing, start, end, openEnd };
        }
    }

    function rewriteDocumentElements(source, transform) {
        const parts = [];
        let cursor = 0;
        for (const element of documentElements(source)) {
            const replacement = transform(element);
            if (replacement === undefined) continue;
            parts.push(source.slice(cursor, element.start), replacement);
            cursor = element.end;
        }
        return parts.join('') + source.slice(cursor);
    }

    function buildTelemetryBridgeScript(token) {
        const safeToken = JSON.stringify(String(token || ''));
        return `<script>(function(){`
            + `var T=${safeToken};`
            + `function send(kind,payload){try{window.parent.postMessage(Object.assign({type:'pivot-sandbox-event',token:T,kind:kind},payload||{}),'*');}catch(_){}}`
            + `window.addEventListener('error',function(e){var error=e.error;`
            + `send('error',{message:(error&&error.message)||e.message||'脚本运行出错',syntaxError:!!(error&&error.name==='SyntaxError')});});`
            + `window.addEventListener('unhandledrejection',function(e){var r=e&&e.reason;send('error',{message:(r&&r.message)||String(r||'未处理的异步异常')});});`
            + `function reportSize(){
                const root=document.documentElement, body=document.body;
                if(!body)return;
                const rect=body.getBoundingClientRect(), bodyStyle=getComputedStyle(body);
                const canvas=body.querySelector('canvas');
                const box=canvas?.getBoundingClientRect();
                const px=value=>parseFloat(value)||0;
                const x=px(bodyStyle.paddingLeft)+px(bodyStyle.paddingRight)+px(bodyStyle.marginLeft)+px(bodyStyle.marginRight);
                const y=px(bodyStyle.paddingTop)+px(bodyStyle.paddingBottom)+px(bodyStyle.marginTop)+px(bodyStyle.marginBottom);
                // scrollHeight 至少等于视口高度，内容缩小时使用正文实际边界。
                const height=Math.max(rect.bottom+px(bodyStyle.marginBottom), box ? box.height+y : 0,
                    root.scrollHeight>root.clientHeight ? root.scrollHeight : 0);
                const width=Math.max(root.scrollWidth, box ? box.width+x : 0);
                send('resize',{width:Math.ceil(width),height:Math.ceil(height),viewportWidth:innerWidth,viewportHeight:innerHeight});
            }
            window.addEventListener('resize',reportSize);
            window.addEventListener('load',function(){
                reportSize();
                if(typeof ResizeObserver==='function'){
                    const observer=new ResizeObserver(reportSize);
                    observer.observe(document.documentElement);
                    if(document.body)observer.observe(document.body);
                    document.querySelectorAll('canvas').forEach(item=>observer.observe(item));
                }
                setTimeout(reportSize,180);setTimeout(reportSize,600);
            });`
            + `setTimeout(reportSize,80);`
            + `})();</script>`;
    }

    function injectIntoDocumentHead(html, headSnippet) {
        const source = String(html || '');
        let htmlEnd = 0;
        for (const element of documentElements(source)) {
            if (element.tag === 'head') {
                return `${source.slice(0, element.openEnd)}\n${headSnippet}\n${source.slice(element.openEnd)}`;
            }
            if (element.tag === 'html' && !htmlEnd) htmlEnd = element.openEnd;
            if (element.tag === 'body') break;
        }
        if (htmlEnd) return `${source.slice(0, htmlEnd)}\n<head>\n${headSnippet}\n</head>${source.slice(htmlEnd)}`;
        return `<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n${headSnippet}\n</head>\n<body>\n${source}\n</body>\n</html>`;
    }

    function analyzeHtmlForPreview(source) {
        const raw = String(source || '');
        const elements = [];
        for (const element of documentElements(raw)) {
            if (element.tag === 'script' || element.tag === 'link') elements.push(element);
        }
        const hasScriptTag = elements.some(element => element.tag === 'script');
        const hasInlineHandler = /\son[a-z]+\s*=/i.test(raw);
        const hasScript = hasScriptTag || hasInlineHandler;
        const hasCanvasOrWebgl = /<canvas\b/i.test(raw) || /\b(?:WebGLRenderer|THREE\.|getContext\s*\(\s*['"](?:2d|webgl|webgl2)['"]|echarts\.init|new\s+Chart\b|Matter\.Engine|d3\.select)/i.test(raw);

        const bodyMatch = raw.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
        const bodySource = bodyMatch ? bodyMatch[1] : raw;
        const withoutNonVisual = bodySource
            .replace(/<!--[\s\S]*?-->/g, '')
            .replace(/<script\b[\s\S]*?<\/script>/gi, '')
            .replace(/<style\b[\s\S]*?<\/style>/gi, '')
            .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, '');
        const visibleText = withoutNonVisual.replace(/<[^>]+>/g, '').replace(/\s+/g, '').trim();
        const hasSubstantialSvg = /<svg\b[\s\S]{40,}?<\/svg>/i.test(withoutNonVisual);
        const hasDataImg = /<img\b[^>]*\bsrc\s*=\s*['"]data:image\//i.test(withoutNonVisual);
        const isScriptDrivenEmpty = hasScript && visibleText.length < 16 && !hasSubstantialSvg && !hasDataImg;

        // 探测源码中引用的库（外部 CDN 或 importmap 或裸模块）
        const mappedMap = new Map();
        const unmappedSet = new Set();
        const assetBase = '/common/sandbox-assets';

        for (const { tag, attrs, body, closing } of elements) {
            if (tag !== 'script' || !closing) continue;
            const typeMatch = attrs.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
            const scriptType = String(typeMatch?.[1] || typeMatch?.[2] || typeMatch?.[3] || '').trim().toLowerCase();
            const srcMatch = attrs.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
            const src = srcMatch?.[1] || srcMatch?.[2] || srcMatch?.[3] || '';
            if (src && isExternalHttpUrl(src)) {
                const resolved = resolveOfflineLibraryUrl(src, { mode: scriptType === 'module' ? 'module' : 'script', assetBase });
                if (resolved) mappedMap.set(resolved.name, resolved);
                else unmappedSet.add(src);
            }
            if (scriptType === 'importmap') {
                try {
                    const parsed = JSON.parse(body);
                    for (const target of Object.values(parsed?.imports || {})) {
                        if (isExternalHttpUrl(target)) {
                            const resolved = resolveOfflineLibraryUrl(target, { mode: 'importmap', assetBase });
                            if (resolved) mappedMap.set(resolved.name, resolved);
                            else unmappedSet.add(target);
                        }
                    }
                } catch (_) { /* 忽略格式错误 importmap */ }
            } else if (scriptType === 'module' && body) {
                rewriteModuleImportSpecifiers(body, assetBase, mappedMap, unmappedSet);
            }
        }

        for (const { tag, attrs } of elements) {
            if (tag !== 'link') continue;
            const relMatch = attrs.match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
            const rel = String(relMatch?.[1] || relMatch?.[2] || relMatch?.[3] || '').toLowerCase();
            const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
            const href = hrefMatch?.[1] || hrefMatch?.[2] || hrefMatch?.[3] || '';
            if (href && isExternalHttpUrl(href)) {
                if (rel.includes('stylesheet')) {
                    const resolved = resolveOfflineLibraryUrl(href, { mode: 'css', assetBase });
                    if (resolved) mappedMap.set(resolved.name, resolved);
                    else unmappedSet.add(href);
                } else if (rel.includes('preload') || rel.includes('modulepreload')) {
                    const resolved = resolveOfflineLibraryUrl(href, { mode: 'module', assetBase });
                    if (!resolved) unmappedSet.add(href);
                }
            }
        }

        return {
            hasScript,
            hasCanvasOrWebgl,
            isScriptDrivenEmpty,
            detectedLibraries: [...mappedMap.keys()],
            unmappedExternalUrls: [...unmappedSet]
        };
    }

    function buildOfflineSandboxDocument(source, options = {}) {
        const origin = String(options.origin || '').replace(/\/+$/, '');
        const assetBase = normalizeAssetBase(options.assetBase || (origin ? `${origin}/common/sandbox-assets` : '/common/sandbox-assets'));
        const token = String(options.token || '');

        const mappedMap = new Map();
        const unmappedSet = new Set();
        let hasModuleScript = false;
        let hasImportMap = false;

        function rewriteLink({ attrs }) {
            const relMatch = attrs.match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
            const rel = String(relMatch?.[1] || relMatch?.[2] || relMatch?.[3] || '').toLowerCase();
            const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
            const href = hrefMatch?.[1] || hrefMatch?.[2] || hrefMatch?.[3] || '';
            if (!href || !isExternalHttpUrl(href)) return undefined;
            if (rel.includes('stylesheet')) {
                const resolved = resolveOfflineLibraryUrl(href, { mode: 'css', assetBase });
                if (resolved) {
                    mappedMap.set(resolved.name, resolved);
                    const cleanAttrs = stripIntegrityAndCrossorigin(attrs).replace(
                        /\bhref\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i,
                        `href="${resolved.url}"`
                    );
                    return `<link${cleanAttrs}>`;
                }
                unmappedSet.add(href);
                return `<!-- Pivot 离线沙箱已拦截不可达外网样式: ${href.replace(/-->/g, '')} -->`;
            }
            if (rel.includes('preconnect') || rel.includes('dns-prefetch') || rel.includes('icon') || rel.includes('preload') || rel.includes('modulepreload')) {
                return '';
            }
            return undefined;
        }

        function rewriteScript({ attrs, body, closing }) {
            const typeMatch = attrs.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
            const scriptType = String(typeMatch?.[1] || typeMatch?.[2] || typeMatch?.[3] || '').trim().toLowerCase();
            const srcMatch = attrs.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
            const src = srcMatch?.[1] || srcMatch?.[2] || srcMatch?.[3] || '';

            if (scriptType === 'importmap') {
                hasImportMap = true;
                try {
                    const parsed = JSON.parse(body);
                    const nextImports = { ...buildDefaultImportMapEntries(assetBase) };
                    for (const [key, value] of Object.entries(parsed?.imports || {})) {
                        if (isExternalHttpUrl(value)) {
                            const resolved = resolveOfflineLibraryUrl(value, { mode: 'importmap', assetBase });
                            if (resolved) {
                                mappedMap.set(resolved.name, resolved);
                                nextImports[key] = resolved.url;
                            } else {
                                unmappedSet.add(value);
                                // 如果 key 本身是已知裸名（如 "three"），保留默认离线映射，否则剔除不可达外链
                                if (!Object.prototype.hasOwnProperty.call(nextImports, key)) {
                                    nextImports[key] = value;
                                }
                            }
                        } else {
                            nextImports[key] = value;
                        }
                    }
                    const nextMap = { ...parsed, imports: nextImports };
                    return `<script${attrs}>${JSON.stringify(nextMap, null, 2)}${closing}`;
                } catch (_) {
                    return undefined;
                }
            }

            if (scriptType === 'module') hasModuleScript = true;

            if (src && isExternalHttpUrl(src)) {
                const resolved = resolveOfflineLibraryUrl(src, { mode: scriptType === 'module' ? 'module' : 'script', assetBase });
                if (resolved && !resolved.isPrefix) {
                    mappedMap.set(resolved.name, resolved);
                    const cleanAttrs = stripIntegrityAndCrossorigin(attrs).replace(
                        /\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i,
                        `src="${resolved.url}"`
                    );
                    return `<script${cleanAttrs}>${body}${closing}`;
                }
                unmappedSet.add(src);
                return `<!-- Pivot 离线沙箱已拦截不可达外网脚本: ${src.replace(/-->/g, '')} -->`;
            }

            if (scriptType === 'module' && body) {
                const rewrittenBody = rewriteModuleImportSpecifiers(body, assetBase, mappedMap, unmappedSet);
                if (rewrittenBody !== body) return `<script${attrs}>${rewrittenBody}${closing}`;
            }

            return undefined;
        }

        const transformed = rewriteDocumentElements(String(source || ''), element => {
            const { tag, attrs, body, closing } = element;
            // 清理用户自己的 CSP 和 base，保留宿主页的策略和资源基址。
            if (tag === 'base' || (tag === 'meta' && /\shttp-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy(?=\s|$))/i.test(attrs))) return '';
            if (tag === 'link') return rewriteLink(element);
            if (tag === 'script' && closing) return rewriteScript(element);
            if (tag === 'style' && closing) {
                const cleanedCss = body.replace(/@import\s+(?:url\(\s*)?['"]?(?:https?:)?\/\/[^)'";]+['"]?\s*\)?[^;]*;/gi, (match) => {
                    const urlMatch = match.match(/(?:https?:)?\/\/[^)'"\s;]+/i);
                    if (urlMatch) unmappedSet.add(urlMatch[0]);
                    return '/* Pivot 离线沙箱已拦截外网 CSS @import */';
                });
                if (cleanedCss !== body) return `<style${attrs}>${cleanedCss}${closing}`;
            }
            return undefined;
        });

        const cspOrigin = origin || "'self'";
        const csp = [
            "default-src 'none'",
            `script-src 'unsafe-inline' 'unsafe-eval' blob: data: ${cspOrigin}`,
            `style-src 'unsafe-inline' ${cspOrigin}`,
            `img-src data: blob: ${cspOrigin}`,
            `font-src data: blob: ${cspOrigin}`,
            'media-src data: blob:',
            'worker-src blob:',
            "connect-src 'none'",
            "frame-src 'none'",
            "object-src 'none'",
            "form-action 'none'",
            "base-uri 'none'"
        ].join('; ');

        const headParts = [
            `<meta http-equiv="Content-Security-Policy" content="${csp}">`
        ];
        if (hasModuleScript && !hasImportMap) {
            headParts.push(`<script type="importmap">${JSON.stringify({ imports: buildDefaultImportMapEntries(assetBase) })}</script>`);
        }
        if (token) {
            headParts.push('<style>:where(html:has(canvas),body:has(canvas)){box-sizing:border-box}:where(body:has(canvas)){margin:0}:where(canvas){vertical-align:middle}</style>');
            headParts.push(buildTelemetryBridgeScript(token));
        }

        const html = injectIntoDocumentHead(transformed, headParts.join('\n'));
        return {
            html,
            csp,
            mappedLibraries: [...mappedMap.values()].map(item => ({ id: item.id, name: item.name, rel: item.rel, url: item.url })),
            unmappedExternalUrls: [...unmappedSet]
        };
    }

    function toBase64Utf8(text) {
        if (typeof globalThis.Buffer === 'function') return globalThis.Buffer.from(String(text || ''), 'utf8').toString('base64');
        const bytes = new TextEncoder().encode(String(text || ''));
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
        }
        return globalThis.btoa(binary);
    }

    function escapeInlineScriptText(code) {
        return String(code || '').replace(/<\/script/gi, '<\\/script');
    }

    /**
     * 生成可脱离 Pivot 服务端、直接在内网本地浏览器通过 file:/// 双击打开的独立离线 HTML 文件。
     */
    async function buildStandaloneOfflineHtml(source, fetchAssetText) {
        if (typeof fetchAssetText !== 'function') {
            throw new Error('缺少本地离线资源读取器。');
        }
        const assetBase = '/common/sandbox-assets';
        const cache = new Map();
        const loadRel = async (rel) => {
            if (!cache.has(rel)) {
                const text = await fetchAssetText(`${assetBase}/${rel}`);
                cache.set(rel, text);
            }
            return cache.get(rel);
        };

        const raw = String(source || '');
        const inlinedLibraries = new Set();
        const unmappedExternalUrls = new Set();
        const moduleSpecifiers = new Map(); // specifier -> rel

        // 1. 收集所有需要通过 importmap data: URI 提供的 ESM 模块（含 three/addons/... 具体子路径）
        const collectModuleImports = (code) => {
            const patterns = [
                /\b(?:import|export)\b[\s\S]*?\bfrom\s*['"]([^'"]+)['"]/g,
                /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
                /\bimport\s+['"]([^'"]+)['"]/g
            ];
            for (const pattern of patterns) {
                let m;
                while ((m = pattern.exec(code))) {
                    const spec = m[1];
                    const resolved = resolveOfflineLibraryUrl(spec, { mode: 'module', assetBase });
                    if (resolved && !resolved.isPrefix) {
                        moduleSpecifiers.set(spec, resolved);
                        // 若使用了 three 扩展模块，确保裸名 'three' 也在 importmap 中
                        if (resolved.id === 'three' && resolved.rel !== 'three/three.module.min.mjs') {
                            moduleSpecifiers.set('three', { id: 'three', name: 'Three.js', rel: 'three/three.module.min.mjs' });
                        }
                    } else if (isExternalHttpUrl(spec)) {
                        unmappedExternalUrls.add(spec);
                    }
                }
            }
        };

        for (const { tag, attrs, body, closing } of documentElements(raw)) {
            if (tag !== 'script' || !closing) continue;
            const typeMatch = attrs.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
            const scriptType = String(typeMatch?.[1] || typeMatch?.[2] || typeMatch?.[3] || '').trim().toLowerCase();
            if (scriptType === 'module' && body) collectModuleImports(body);
        }

        // 为 importmap 里的每个 ESM 模块生成 data:text/javascript;base64,... URI
        const dataImportMap = {};
        for (const [spec, resolved] of moduleSpecifiers.entries()) {
            const code = await loadRel(resolved.rel);
            dataImportMap[spec] = `data:text/javascript;base64,${toBase64Utf8(code)}`;
            inlinedLibraries.add(resolved.name);
        }

        // 2. 内联原文里的外部样式和脚本，替换 importmap。
        let finalHtml = '';
        let lastIndex = 0;
        let hasImportMapTag = false;
        let hasModuleTag = false;
        for (const { tag, attrs, body, closing, start, end } of documentElements(raw)) {
            if (tag !== 'link' && (tag !== 'script' || !closing)) continue;
            finalHtml += raw.slice(lastIndex, start);
            lastIndex = end;

            if (tag === 'link') {
                const relMatch = attrs.match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
                const rel = String(relMatch?.[1] || relMatch?.[2] || relMatch?.[3] || '').toLowerCase();
                const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
                const href = hrefMatch?.[1] || hrefMatch?.[2] || hrefMatch?.[3] || '';
                if (isExternalHttpUrl(href) && rel.includes('stylesheet')) {
                    const resolved = resolveOfflineLibraryUrl(href, { mode: 'css', assetBase });
                    if (resolved) {
                        const css = await loadRel(resolved.rel);
                        inlinedLibraries.add(resolved.name);
                        finalHtml += `<style>/* Pivot 离线内联样式: ${resolved.name} */\n${css}\n</style>`;
                        continue;
                    }
                    unmappedExternalUrls.add(href);
                }
                finalHtml += raw.slice(start, end);
                continue;
            }

            const typeMatch = attrs.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
            const scriptType = String(typeMatch?.[1] || typeMatch?.[2] || typeMatch?.[3] || '').trim().toLowerCase();
            const srcMatch = attrs.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
            const src = srcMatch?.[1] || srcMatch?.[2] || srcMatch?.[3] || '';

            if (scriptType === 'importmap') {
                hasImportMapTag = true;
                try {
                    const parsed = JSON.parse(body);
                    const nextImports = { ...dataImportMap };
                    for (const [key, value] of Object.entries(parsed?.imports || {})) {
                        if (Object.prototype.hasOwnProperty.call(nextImports, key)) continue;
                        if (isExternalHttpUrl(value)) {
                            const resolved = resolveOfflineLibraryUrl(value, { mode: 'importmap', assetBase });
                            if (resolved && !resolved.isPrefix) {
                                const code = await loadRel(resolved.rel);
                                nextImports[key] = `data:text/javascript;base64,${toBase64Utf8(code)}`;
                                inlinedLibraries.add(resolved.name);
                            } else if (!resolved) {
                                unmappedExternalUrls.add(value);
                            }
                        } else {
                            nextImports[key] = value;
                        }
                    }
                    finalHtml += `<script type="importmap">${JSON.stringify({ ...parsed, imports: nextImports })}</script>`;
                    continue;
                } catch (_) {
                    finalHtml += raw.slice(start, end);
                    continue;
                }
            }

            if (scriptType === 'module') hasModuleTag = true;

            if (src && isExternalHttpUrl(src)) {
                const resolved = resolveOfflineLibraryUrl(src, { mode: scriptType === 'module' ? 'module' : 'script', assetBase });
                if (resolved && !resolved.isPrefix) {
                    const code = await loadRel(resolved.rel);
                    inlinedLibraries.add(resolved.name);
                    const typeAttr = scriptType === 'module' ? ' type="module"' : '';
                    finalHtml += `<script${typeAttr}>/* Pivot 离线内联库: ${resolved.name} */\n${escapeInlineScriptText(code)}\n</script>`;
                    continue;
                }
                unmappedExternalUrls.add(src);
            }

            finalHtml += raw.slice(start, end);
        }
        finalHtml += raw.slice(lastIndex);

        if (hasModuleTag && !hasImportMapTag && Object.keys(dataImportMap).length) {
            finalHtml = injectIntoDocumentHead(
                finalHtml,
                `<script type="importmap">${JSON.stringify({ imports: dataImportMap })}</script>`
            );
        }

        return {
            html: finalHtml,
            inlinedLibraries: [...inlinedLibraries],
            unmappedExternalUrls: [...unmappedExternalUrls]
        };
    }

    const api = {
        THREE_ADDONS,
        SANDBOX_OFFLINE_LIBRARIES,
        isExternalHttpUrl,
        resolveOfflineLibraryUrl,
        analyzeHtmlForPreview,
        buildOfflineSandboxDocument,
        buildStandaloneOfflineHtml
    };

    if (typeof module === 'object' && module.exports) module.exports = api;
    else if (scope.Pivot?.exposeModule) scope.Pivot.exposeModule('chat.sandboxOffline', api);
})(globalThis);
