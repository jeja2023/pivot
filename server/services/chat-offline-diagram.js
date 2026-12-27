'use strict';

const { currentUserText, currentRequestText } = require('./chat-request-constraints');
const DIAGRAM_SUBJECT = '(?:Mermaid\\s*)?(?:流程图|流程示意图)';
const DRAW_COMMAND = '(?:画|绘制|生成|制作|渲染|转换成|转成)';
const FLOW_SUFFIX = new RegExp(`^(?:把|将)([\\s\\S]{1,2400}?)(?:画成|绘制成|做成|生成|转成|转换成)\\s*(?:一张|一个|一幅)?\\s*${DIAGRAM_SUBJECT}[。！!\\s]*$`, 'iu');
const FLOW_PREFIX = new RegExp(`^${DRAW_COMMAND}\\s*(?:一张|一个|一幅)?\\s*${DIAGRAM_SUBJECT}(?=$|[。！!，,：:\\s])(?:[。！!，,：:\\s]+([\\s\\S]{0,2400}))?$`, 'iu');
const PREVIOUS_SOURCE = /^(?:这|那|上述|前面|上面|刚才|上一条)(?:里|的)?(?:[两二三四五六七八九十\d]+(?:步|个?步骤)|几个步骤|些步骤|流程|内容|步骤)$/u;
const STEP_MARKER = /^\s*\d{1,2}[.、)）]\s*/u;
const MAX_DIAGRAM_COMMAND_CHARS = 2600;

// 线性剥离常见礼貌与副词前缀，避免 (?:...|\s)* 在大段空白输入上触发正则回溯（ReDoS）。
function stripLeadingTokens(input, tokens) {
    let text = String(input || '').trimStart();
    let progressed = true;
    while (progressed && text.length > 0) {
        progressed = false;
        for (const token of tokens) {
            if (text.startsWith(token)) {
                text = text.slice(token.length).trimStart();
                progressed = true;
                break;
            }
        }
    }
    return text;
}

function linearFlow(source) {
    const cleaned = String(source || '').trim()
        .replace(/^(?:流程|步骤)(?:是|为|如下)?[：:\s]*/u, '')
        .replace(/^(?:[「“"])([\s\S]*)[」”"]$/u, '$1')
        .replace(/[。！!\s]+$/u, '');
    const lines = cleaned.split(/\r?\n/u).filter(line => line.trim());
    const numbered = lines.length > 1 && lines.every(line => STEP_MARKER.test(line));
    const steps = (numbered ? lines.map(line => line.replace(STEP_MARKER, ''))
        : cleaned.split(/\s*(?:→|➜|--?>|、|，|,|，?然后)\s*/u)).map(step => step.trim());
    // 只把明确给出的顺序转换为节点，分支和解释性文字要求提供绘图源码。
    if (steps.length < 2 || steps.length > 24 || steps.some(step => !step || step.length > 80
        || /[\r\n；;。！？?]|`|https?:\/\/|(?:如果|否则|若未|分支|并行)/iu.test(step))) return null;
    const nodes = steps.map((step, index) => {
        const label = step.replace(/[&#"<>]/gu, character => `#${character.codePointAt(0)};`);
        return `n${index}["${label}"]`;
    });
    return { diagram_type: 'mermaid', source: `flowchart LR\n  ${nodes.join(' --> ')}` };
}

function readDiagramRequest(prompt) {
    const raw = currentUserText(prompt);
    const trimmedRaw = stripLeadingTokens(raw, ['请', '帮我', '直接', '现在']);
    const toolDirective = trimmedRaw.match(/^(?:调用|使用|用)\s*(?:本系统中的?)?\s*(?:绘图工具|画图工具|render_diagram(?:\s*工具)?)\s*/iu);
    const text = toolDirective ? trimmedRaw.slice(toolDirective[0].length) : raw;
    if (toolDirective && /^(?:绘制|画图|画出来|渲染)[。！!\s]*$/u.test(text)) {
        return { followUp: true, allowPlanning: true };
    }
    if (text.length > 70000 || !/(?:流程(?:示意)?图|Mermaid|PlantUML|Graphviz|SVG)/iu.test(text)) return null;
    const request = currentRequestText(text);
    if (!request || /[?？]|(?:不要|不用|无需|先别|禁止|别)(?:实际|真的|直接|再|给我|自动)?(?:画|生成|渲染|调用|用工具)|(?:只|仅)(?:要|给|输出|提供|生成|写)?(?:\s*Mermaid\s*)?(?:源码|代码|示例)/iu.test(request)) return null;
    const code = text.match(/^[ \t]*(`{3,}|~{3,})(mermaid|plantuml|graphviz|dot)[ \t]*\r?\n([\s\S]+?)\r?\n[ \t]*\1[ \t]*$/imu);
    const commandText = code ? (text.slice(0, code.index) + text.slice(code.index + code[0].length)).trim() : text.trim();
    if (code) {
        const codeCommand = commandText.length <= 512 ? stripLeadingTokens(commandText, ['请', '帮我', '用工具']) : '';
        if (commandText.length <= 512 && /^(?:把|将)?(?:下面的?|以下的?)?\s*(?:(?:Mermaid|PlantUML|Graphviz|流程图)(?:源码)?\s*)?(?:画|绘制|渲染|转成)\s*(?:为|成)?(?:[一这][张幅])?\s*(?:下图|流程图|图形|SVG|图片)?[：:。！!\s]*$/iu.test(codeCommand)) {
            const language = code[2].toLowerCase();
            return Buffer.byteLength(code[3]) <= 65536
                ? { input: { diagram_type: language === 'dot' ? 'graphviz' : language, source: code[3] } }
                : { input: null, tooLarge: true };
        }
        return null;
    }
    if (/(?:源码|代码|示例|语法|怎么|如何|顺便|同时|另外|并且|发送到|查询|查找|分析报告)/u.test(request)) return null;
    const flowCommand = stripLeadingTokens(commandText, ['请', '帮我', '给我', '替我', '麻烦', '现在']);
    if (!flowCommand || flowCommand.length > MAX_DIAGRAM_COMMAND_CHARS) return null;
    const match = flowCommand.match(FLOW_SUFFIX) || flowCommand.match(FLOW_PREFIX);
    if (!match) return null;
    const source = String(match[1] || '').trim();
    const followUp = PREVIOUS_SOURCE.test(source);
    return { input: followUp ? null : linearFlow(source), followUp };
}

async function prepareDiagramInput(request, { state, user, userMessageId }, deps) {
    if (!request.followUp || !userMessageId) return request.input;
    const readPrevious = deps.getRegenerationSource || require('../repositories/sessions').getRegenerationSource;
    const previous = await readPrevious(state.sessionId, user.id, null, { beforeMessageId: userMessageId });
    const source = currentUserText(previous?.content);
    if (request.allowPlanning) {
        // 泛指的重绘请求只能直接复用明确的图形输入，普通段落交给规划器理解。
        return readDiagramRequest(source)?.input || readDiagramRequest('渲染\n' + source)?.input;
    }
    return readDiagramRequest(source)?.input || linearFlow(source);
}

async function buildDiagramAnswer(result, { stepId, user, input }, deps = {}) {
    if (result?.structuredContent?.pivotArtifact?.kind !== 'diagram') throw new Error('绘图工具未返回 SVG 产物。');
    const title = /^\s*mindmap\b/iu.test(input?.source) ? '思维导图' : '流程图';
    const materialize = deps.materialize || require('./tool-result-artifacts').materializeToolArtifact;
    const output = await materialize({ ...result, structuredContent: { pivotArtifact: {
        kind: 'diagram', svg: result.structuredContent.pivotArtifact.svg, title
    } } }, user, { stepId });
    const renditionId = String(output.renditionId || '');
    if (output.format !== 'svg' || !/^[1-9]\d{0,18}$/u.test(renditionId)) throw new Error('SVG 文件未登记。');
    const url = `/api/agents/renditions/${renditionId}`;
    return `已生成${title}。\n\n![${title}](${url}/image-preview)\n\n[下载 SVG](${url}/download)`;
}

module.exports = { readDiagramRequest, prepareDiagramInput, buildDiagramAnswer };

