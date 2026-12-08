const { estimateTokens, stripThoughtContent, stripVisibleReasoningScaffold } = require('../llm');
const { shouldDisableChatThinking, shouldAppendNoThinkDirective } = require('./models');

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
    '5. 当用户要求编写可直接运行/预览的 HTML 页面、交互演示或 3D/Canvas 可视化时：默认按内网纯离线环境编写，优先使用零依赖原生 HTML/CSS/JS/Canvas/SVG/WebGL；如需第三方前端库，仅使用 Pivot 已内置离线库（Three.js 含 OrbitControls/EffectComposer/UnrealBloomPass 等常用扩展、Cannon-es、Simplex Noise、Matter.js、ECharts、Chart.js、D3、Mermaid、Cytoscape、Leaflet、TopoJSON、Rough.js、Tailwind CSS、Vue 3、Alpine.js、Lucide、Anime.js、SortableJS、Canvas Confetti、KaTeX、Marked、DOMPurify、Highlight.js、PapaParse、Day.js、Lodash、JSZip、js-yaml、QRCode），不要引用冷门公网 CDN、远程字体或外网图片；并告知用户可点击代码块预览区的“离线沙箱运行”查看动态效果，或点“下载离线版”离线独立打开。'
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
    if (!scope || typeof scope !== 'object') return false;
    const hasCollection = Array.isArray(scope.collectionIds)
        ? scope.collectionIds.some(Boolean)
        : Boolean(scope.collectionId);
    const hasTag = Array.isArray(scope.tagNames)
        ? scope.tagNames.some(Boolean)
        : Boolean(scope.tagName || scope.tag);
    return hasCollection || hasTag;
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
