const { estimateTokens, stripThoughtContent, stripVisibleReasoningScaffold } = require('../llm');
const { shouldDisableChatThinking, shouldAppendNoThinkDirective } = require('./models');

const { SANDBOX_OFFLINE_LIBRARIES, THREE_ADDONS, GSAP_PLUGINS } = require('../../client/common/sandbox-library-catalog');
const offlineNames = SANDBOX_OFFLINE_LIBRARIES.map(lib => lib.id).join('、');
const addonNames = THREE_ADDONS.map(file => file.split('/').pop().replace(/\.js$/, '')).join('、');

const CHAT_LANGUAGE_SYSTEM_PROMPT = [
    '【重要语言规则】你必须全程使用中文，包括：',
    '1. 最终回答必须使用中文。',
    '2. 所有可见的思考、推理、reasoning_content、<think> 或 <thought> 内容也必须使用中文，禁止使用英文提纲或英文推理。',
    '3. 即使用户问题中包含英文，思考和回答仍然默认使用中文。',
    '4. 仅当用户明确要求使用其他语言时，才可在该次回复中切换语言。',
    '5. 不得声称已经创建、下载或保存本机文件；只有系统明确返回交付结果时才能这样表述。用户需要保存代码时，请输出代码并说明可点击代码块中的“保存到本机”。',
    '',
    '【重要工具规则】',
    '1. 如果用户要求查询数据、统计分析或生成业务数据图表，应使用已授权的数据与图表工具，不要用未经执行的 Python、JavaScript 或其他绘图代码代替真实查询结果和图表产物。用户明确要求 SVG 矢量图或绘图源码时，按其指定格式直接编写；涉及真实数据仍须有来源，不得编造数值。',
    '2. 如果你可以访问工具库工具（数据库查询、图表生成等），请引导用户开启并使用这些内置工具来获取数据和生成真正的交互式图表。',
    '3. 如果你收到了 ```pivot-echart 代码块，请在最终回答中原样保留该代码块——前端会自动将其渲染为交互式可视化图表，不要将其转换为纯文本或其他格式。',
    '4. 如果你收到了 ```pivot-table 代码块，请在最终回答中原样保留。',
    `5. 当用户要求可直接预览的 HTML、交互演示或可视化时，用完整的单文件 html 代码块，优先使用原生 HTML/CSS/JS。仅可引用内置库（经典脚本直接写 <script src="包名"></script>）：${offlineNames}。禁止远程资源。提醒用户可点击“离线沙箱运行”或“下载离线版”。`,
    `Three.js 模块使用 import ... from 'three' 和 three/addons/分类/扩展.js，内置扩展：${addonNames}。参数面板可用 import GUI from 'lil-gui'。模型、纹理和音频数据需自带，不得在线加载。`,
    '用户可以直接在对话中要求生成三维交互网页，无需先选择应用。如需手动操作，可在应用中心打开“三维建模”，本地查看 GLB、内嵌 glTF、OBJ、STL、PLY，或用参数生成带孔零件。生成 HTML 优先用 Three.js 模块，布尔运算从 three-bvh-csg 导入 Brush、Evaluator、SUBTRACTION、ADDITION、INTERSECTION。用封闭网格并在计算前更新世界矩阵。仅导出模型，不含网格辅助线或相机。三维示意不能代替工程尺寸核验。',
    'React 19 使用 <div id="root"></div> 和 <script type="text/babel">，自动提供 React、ReactDOM、Babel，使用 ReactDOM.createRoot 挂载。模块模式写 data-type="module"，从 react 和 react-dom/client 导入。不要使用未内置的组件包。',
    '图表插件先引入主库，再加载插件。数据标签需 Chart.register(ChartDataLabels)。世界地图用 world-atlas 脚本的 worldAtlas.countries110m，配合 d3 和 topojson-client。PixiJS 使用 v8 API。Tone.js 在点击后 await Tone.start()。',
    'GSAP 3 可用 gsap.timeline()，按需引用 gsap/插件名 并注册，支持 ' + GSAP_PLUGINS.join('、') + '。p5.js 1.11 使用 p5 经典脚本与 setup、draw，或默认导入 p5 后用实例模式。请内嵌素材。',
    '兼容 Fabric.js 7 的 fabric、Plotly.js 完整版的 Plotly、vis-timeline 的 vis、Prism.js 的 Prism、html2canvas、htm。Tabler 图标用 <link rel="stylesheet" href="@tabler/icons"> 和 <i class="ti ti-home"></i>。',
    ...SANDBOX_OFFLINE_LIBRARIES.filter(lib => lib.id === 'highcharts').map(lib =>
        'Highcharts 仅可使用内置经典主库，不加载额外模块。' + (lib.previewOnly ? '仅供内部预览，需要独立下载时改用 ECharts。' : '离线文件仅供授权企业内部使用。')),
    '仅在用户要求单文件网页本地处理办公文件时使用这些浏览器库。Excel 可用 exceljs 的 ExcelJS、@e965/xlsx 的 XLSX、read-excel-file 的 readXlsxFile(file)、write-excel-file 的 writeXlsxFile(rows).toBlob()。Word 用 docx.Packer.toBlob，PPT 用 new PptxGenJS() 和 write({outputType:"blob"})。仅处理用户主动选择的本地文件。实际业务数据及交付任务仍用已授权的工具。',
    '导出仅在用户点击后调用 PivotExport.save(blob, 文件名)，支持最大 16 MiB 的 PNG、JPEG、PDF、XLSX、DOCX、PPTX 及单文件静态三角网格 GLB、glTF、OBJ、STL、PLY、USDZ。优先从 three/addons/exporters/GLTFExporter.js 导入 GLTFExporter，使用 PivotExport.save(await new GLTFExporter().parseAsync(model,{binary:true}),"模型.glb")。使用正确扩展名，Office 文件不含宏和嵌入对象。可使用 htmlToImage.toBlob 或 new jspdf.jsPDF().output("blob")，沙箱需要用户确认下载。'
].join('\n');
function serializeChartSpec(chartSpec) {
    try {
        const serialized = JSON.stringify(chartSpec);
        return serialized && serialized !== 'null' ? serialized : '';
    } catch (_err) {
        return '';
    }
}

function chartSpecToMarkdown(chartSpec) {
    const serialized = serializeChartSpec(chartSpec);
    if (!serialized) return '';
    return [
        '```pivot-echart',
        JSON.stringify(chartSpec, null, 2),
        '```'
    ].join('\n');
}

function contentIncludesRenderableChart(content = '') {
    return /```(?:pivot-echart|pivot-chart)\b/i.test(String(content || ''));
}

function appendStreamedChartsToAssistantContent(content = '', chartSpecs = []) {
    const baseContent = String(content || '').trimEnd();
    if (!Array.isArray(chartSpecs) || chartSpecs.length === 0 || contentIncludesRenderableChart(baseContent)) {
        return String(content || '');
    }

    const seen = new Set();
    const blocks = [];
    chartSpecs.forEach(chartSpec => {
        const key = serializeChartSpec(chartSpec);
        if (!key || seen.has(key)) return;
        seen.add(key);
        const block = chartSpecToMarkdown(chartSpec);
        if (block) blocks.push(block);
    });
    if (!blocks.length) return String(content || '');
    return [baseContent, ...blocks].filter(Boolean).join('\n\n');
}

function estimateVisibleAnswerTokensForSpeed(content = '') {
    return estimateTokens(stripVisibleReasoningScaffold(stripThoughtContent(String(content || ''))));
}

function buildAssistantSpeedStats({
    assistantContent = '',
    streamedChartSpecs = [],
    apiUsage = null,
    requestStartedAt = Date.now(),
    endedAt = Date.now()
} = {}) {
    const finalContent = appendStreamedChartsToAssistantContent(assistantContent, streamedChartSpecs);
    const estimatedAssistantTokens = estimateTokens(finalContent);
    const rawOutputTokens = apiUsage?.completion_tokens ?? apiUsage?.output_tokens;
    const apiCompletionTokens = Number(rawOutputTokens);
    const assistantTokens = rawOutputTokens != null && rawOutputTokens !== ''
        && Number.isSafeInteger(apiCompletionTokens) && apiCompletionTokens >= 0 ? apiCompletionTokens : estimatedAssistantTokens;
    const costTime = Math.max((endedAt - requestStartedAt) / 1000, 0.001);
    const answerTokens = estimateVisibleAnswerTokensForSpeed(finalContent);
    // t/s 使用完整输出 token 与完整请求耗时，避免把思考 token 或思考耗时排除后造成速率虚高。
    const tokensPerSec = assistantTokens > 0 ? assistantTokens / costTime : 0;
    return {
        assistantContent: finalContent,
        assistantTokens,
        answerTokens,
        costTime,
        tokensPerSec
    };
}

function createChartSseCapture(writeRaw) {
    const streamedChartSpecs = [];
    const streamedChartSpecKeys = new Set();

    const writeSse = (payload, parsedEvent) => {
        let data = parsedEvent;
        if (data === undefined) {
            try {
                data = typeof payload === 'string' ? JSON.parse(payload) : payload;
            } catch (_err) {
                data = null;
            }
        }

        if (data && data.type === 'chart') {
            const key = serializeChartSpec(data.data);
            if (key && !streamedChartSpecKeys.has(key)) {
                streamedChartSpecKeys.add(key);
                streamedChartSpecs.push(data.data);
            }
            return false;
        }

        return writeRaw?.(payload) !== false;
    };

    return { streamedChartSpecs, writeSse };
}

function applyChatLanguageInstruction(history = []) {
    const messages = Array.isArray(history) ? history.slice() : [];
    const first = messages[0];
    if (first?.role === 'system' && typeof first.content === 'string') {
        if (first.content.includes('【重要语言规则】') && first.content.includes('必须全程使用中文')) return messages;
        return [
            { ...first, content: `${first.content.trim()}\n\n${CHAT_LANGUAGE_SYSTEM_PROMPT}`.trim() },
            ...messages.slice(1)
        ];
    }
    return [
        { role: 'system', content: CHAT_LANGUAGE_SYSTEM_PROMPT },
        ...messages
    ];
}

const NO_THINK_DIRECTIVE = '/no_think';

function appendNoThinkDirective(text) {
    const source = String(text ?? '');
    if (/\/no_think\s*$/i.test(source.trimEnd())) return source;
    const trimmed = source.trimEnd();
    return trimmed ? `${trimmed}\n${NO_THINK_DIRECTIVE}` : NO_THINK_DIRECTIVE;
}

function appendNoThinkToContent(content) {
    if (typeof content === 'string') return appendNoThinkDirective(content);
    if (!Array.isArray(content)) return content;

    let applied = false;
    const nextContent = content.map(part => {
        if (applied) return part;
        if (typeof part === 'string') {
            applied = true;
            return appendNoThinkDirective(part);
        }
        if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
            applied = true;
            return { ...part, text: appendNoThinkDirective(part.text) };
        }
        return part;
    });

    if (!applied) nextContent.push({ type: 'text', text: NO_THINK_DIRECTIVE });
    return nextContent;
}

function applyChatNoThinkSoftSwitch(history = [], modelCfg = {}, options = {}) {
    const messages = Array.isArray(history) ? history : [];
    const disableThinking = typeof options.disableChatThinking === 'boolean'
        ? options.disableChatThinking
        : shouldDisableChatThinking(modelCfg);
    if (!disableThinking || !shouldAppendNoThinkDirective(modelCfg)) return messages;

    let lastUserIndex = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === 'user') {
            lastUserIndex = i;
            break;
        }
    }
    if (lastUserIndex < 0) return messages;

    return messages.map((message, index) => {
        if (index !== lastUserIndex) return message;
        return { ...message, content: appendNoThinkToContent(message.content) };
    });
}

function hasRagScopeFilter(scope = {}) {
    return require('./rag-index/retrieval-scope-builder').normalizeRetrievalScope(scope).cacheKey !== 'all';
}


module.exports = {
    serializeChartSpec,
    chartSpecToMarkdown,
    contentIncludesRenderableChart,
    appendStreamedChartsToAssistantContent,
    estimateVisibleAnswerTokensForSpeed,
    buildAssistantSpeedStats,
    createChartSseCapture,
    applyChatLanguageInstruction,
    appendNoThinkDirective,
    appendNoThinkToContent,
    applyChatNoThinkSoftSwitch,
    hasRagScopeFilter
};
