/* Chat asset structure guard */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const parse5 = require('parse5');
const acorn = require('acorn');
const { loadChatHtmlTemplate, loadChatWorkspaceTemplate, resolveChatHtmlIncludes } = require('../server/chat-template');
const { renderManualHtml, stripVersionUpdateSections } = require('../server/manual-page');
const { describesRemovedTaskWorkspace } = require('./lib/manual-navigation-contract');

const rootDir = path.resolve(__dirname, '..');
const chatDir = path.join(rootDir, 'client', 'chat');
const partialsDir = path.join(chatDir, 'partials');
const stylesDir = path.join(chatDir, 'styles');
const { BUNDLES, buildChatCss, resolveBundle } = require('./build_chat_css');

function fail(message) {
    console.error(`Chat asset check failed: ${message}`);
    process.exit(1);
}

function relative(filePath) {
    return path.relative(rootDir, filePath).replace(/\\/g, '/');
}

const html = loadChatHtmlTemplate();
if (html.includes('@include')) fail('unresolved include directive remains after template assembly');
[
    'id="app"',
    'id="auth-container"',
    'id="manual-workbench-modal"',
    'id="print-workbench-modal"',
    'id="print-frame"',
    'id="rag-debug-modal"',
    'id="manual-link-btn"',
    'data-workspace-view="apps"',
    'data-workspace-view="manual"',
    'data-src="/manual?embed=1"',
    'src="/chat/admin-settings-events.js?v=__APP_VERSION__"',
    'src="/chat/workspace-template-loader.js?v=__APP_VERSION__"',
    'src="/chat/workspace-style-loader.js?v=__APP_VERSION__"',
    'src="/chat/workspace-settings-scale.js?v=__APP_VERSION__"',
    'src="/chat/app-workspaces.js?v=__APP_VERSION__"',
    'src="/chat/automation-navigation.js?v=__APP_VERSION__"',
    'src="/chat/app.js?v=__APP_VERSION__"'
].forEach(needle => {
    if (!html.includes(needle)) fail(`assembled chat template is missing ${needle}`);
});

const echartsVendorPath = path.join(rootDir, 'client', 'common', 'vendor', 'echarts.min.js');
if (!fs.existsSync(echartsVendorPath)) fail('client/common/vendor/echarts.min.js is required for chart rendering');
const renderChartsJs = fs.readFileSync(path.join(chatDir, 'render-charts.js'), 'utf8');
if (!renderChartsJs.includes("loadScriptOnce('/common/vendor/echarts.min.js')")) {
    fail('render-charts.js must lazy-load echarts instead of requiring it on the initial chat page');
}

const manualPath = path.join(rootDir, '使用帮助.md');
if (!fs.existsSync(manualPath)) fail('使用帮助.md is required for the /manual page and Docker deployment');
const manualMarkdown = fs.readFileSync(manualPath, 'utf8');
if (/适用版本：|^##\s+(?:\[?v?\d+\.\d+\.\d+\]?\s*)?(?:更新提示|更新摘要|更新记录|更新日志|版本更新|版本更新记录)\s*$/im.test(manualMarkdown)) {
    fail('使用帮助.md must remain a version-free guide for ordinary users');
}
const renderJs = fs.readFileSync(path.join(chatDir, 'render.js'), 'utf8');
if (!renderJs.includes('AUTO_HIGHLIGHT_LANGUAGES') || !renderJs.includes('highlightCache')) {
    fail('render.js must bound automatic code highlighting and cache repeated streaming blocks');
}
if (!renderJs.includes("'/common/vendor/highlight.min.js'")
    || !renderJs.includes("'/common/vendor/katex.min.js'")
    || !renderJs.includes("'/common/vendor/katex.min.css'")) {
    fail('render.js must lazy-load highlight.js and KaTeX when Markdown actually needs them');
}
if (/common\/vendor\/(?:highlight|katex)\.min\.(?:js|css)/.test(html)) {
    fail('chat template must not eagerly load highlight.js or KaTeX');
}
if (/\.innerHTML\s*=\s*[^;\n]*renderMarkdown\s*\(/.test(renderJs)) {
    fail('renderMarkdown output must only enter the DOM through PivotSafeHtml, never innerHTML directly');
}
const scriptTags = html.match(/<script\b[^>]*\bsrc=[^>]*>/gi) || [];
if (scriptTags.some(tag => !/\bdefer\b/i.test(tag))) {
    fail('all external chat scripts must use defer so they do not block document parsing');
}
const manualTechnicalMarkers = /\b(?:API|HTTP|HTTPS|JWT|SQLite|SSE|MCP|RAG|DAG|JSON|SQL|Token|Embedding)\b|环境变量|服务日志|接口路径|技术实现/i;
if (manualTechnicalMarkers.test(manualMarkdown)) {
    fail('使用帮助.md must not contain implementation or integration details');
}
if (!manualMarkdown.includes('点击左侧“自动化”') || !manualMarkdown.includes('“工作流”标签') || !manualMarkdown.includes('“更多操作 → 计划任务”')) {
    fail('使用帮助.md must describe workflow and schedule access through the automation workspace');
}
if (/点击左侧“任务”/.test(manualMarkdown)) {
    fail('使用帮助.md must not describe the removed task navigation item');
}
if (describesRemovedTaskWorkspace(manualMarkdown)) {
    fail('使用帮助.md must not describe the removed task-run workspace');
}
const manualNavSection = /### 1\.2 认识左侧导航([\s\S]*?)(?=\n### 1\.3)/.exec(manualMarkdown)?.[1] || '';
const expectedSidebarLabels = ['**搜索**', '**应用**', '**自动化**', '**知识库**', '**工具库**', '**设置**'];
if (manualNavSection.includes('**项目**')) {
    fail('使用帮助.md must not list the removed project navigation item');
}
let lastSidebarLabelIndex = -1;
expectedSidebarLabels.forEach(label => {
    const index = manualNavSection.indexOf(label);
    if (index <= lastSidebarLabelIndex) {
        fail('使用帮助.md sidebar navigation order does not match the current homepage');
    }
    lastSidebarLabelIndex = index;
});

[
    ['apps', 'id="workspace-lazy-slot-apps"', 'id="apps-workbench-modal"'],
    ['agent', 'id="workspace-lazy-slot-agent"', 'id="agent-workbench-modal"'],
    ['agent-dag', 'id="workspace-lazy-slot-agent-dag"', 'id="agent-dag-workbench-modal"'],
    ['knowledge', 'id="workspace-lazy-slot-knowledge"', 'id="knowledge-workbench-modal"'],
    ['mcp', 'id="workspace-lazy-slot-mcp"', 'id="mcp-workbench-modal"'],
    ['settings', 'id="workspace-lazy-slot-settings"', 'id="admin-container"']
].forEach(([name, slotNeedle, panelNeedle]) => {
    if (!html.includes(slotNeedle)) fail(`assembled chat template is missing lazy ${name} workspace slot`);
    const workspaceHtml = loadChatWorkspaceTemplate(name);
    if (workspaceHtml.includes('@include')) fail(`lazy ${name} workspace template contains unresolved include directives`);
    if (!workspaceHtml.includes(panelNeedle)) fail(`lazy ${name} workspace template is missing ${panelNeedle}`);
});

const workspacesJs = fs.readFileSync(path.join(chatDir, 'workspace-template-loader.js'), 'utf8');
['apps', 'agent', 'agent-dag', 'knowledge', 'mcp', 'settings'].forEach(name => {
    if (!workspacesJs.includes(`'/chat/workspaces/${name}'`)) {
        fail(`${name} workspace must load HTML through the same-origin lazy workspace endpoint`);
    }
});
const renderedManualHtml = renderManualHtml(manualMarkdown, { embedded: true });
if (/<h2>(?:\[?v?\d+\.\d+\.\d+\]?\s*(?:更新提示|更新摘要|更新记录|更新日志|版本更新|版本更新记录)|(?:版本更新记录|版本更新|更新记录|更新日志))<\/h2>/i.test(renderedManualHtml)) {
    fail('/manual page must not render version update records from 使用帮助.md');
}
const standaloneManualHtml = renderManualHtml(manualMarkdown);
if (/版本\s+v?\d+\.\d+\.\d+/i.test(standaloneManualHtml)) {
    fail('/manual page must not display an application version in the ordinary-user help header');
}
const syntheticManual = '# 标题\n\n适用版本：`v0.0.1`\n\n## 版本更新记录\n\n- 不应显示\n\n## v0.0.2 更新提示\n\n- 也不应显示\n\n## 1. 登录\n\n正文';
const strippedSyntheticManual = stripVersionUpdateSections(syntheticManual);
if (strippedSyntheticManual.includes('更新提示') || strippedSyntheticManual.includes('版本更新记录') || strippedSyntheticManual.includes('不应显示') || !strippedSyntheticManual.includes('适用版本') || !strippedSyntheticManual.includes('## 1. 登录')) {
    fail('manual version update stripping must keep help content and remove release notes');
}
const dockerignorePath = path.join(rootDir, '.dockerignore');
if (fs.existsSync(dockerignorePath)) {
    const ignoredEntries = fs.readFileSync(dockerignorePath, 'utf8')
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line && !line.startsWith('#'));
    if (ignoredEntries.includes('使用帮助.md') || ignoredEntries.includes('*.md')) {
        fail('使用帮助.md must not be excluded by .dockerignore');
    }
}

function collectFiles(dir, extension, files = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            collectFiles(fullPath, extension, files);
        } else if (entry.isFile() && entry.name.endsWith(extension)) {
            files.push(fullPath);
        }
    }
    return files;
}

const HTML_VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const HTML_OPTIONAL_CLOSE = new Set(['li', 'dt', 'dd', 'p', 'rt', 'rp', 'optgroup', 'option', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th']);

function findTagEnd(fragment, start) {
    let quote = '';
    for (let index = start + 1; index < fragment.length; index += 1) {
        const char = fragment[index];
        if (quote) {
            if (char === quote) quote = '';
        } else if (char === '"' || char === "'") {
            quote = char;
        } else if (char === '>') {
            return index;
        }
    }
    return -1;
}

function validateHtmlFragment(fragment, sourceName) {
    const text = String(fragment || '');
    const parsed = parse5.parseFragment(text);
    if (parsed.childNodes.some(node => ['html', 'head', 'body'].includes(node.nodeName))) {
        fail(`${sourceName} must remain an HTML fragment, not a full document`);
    }
    const stack = [];
    for (let index = 0; index < text.length; index += 1) {
        if (text[index] !== '<') continue;
        if (text.startsWith('<!--', index)) {
            const commentEnd = text.indexOf('-->', index + 4);
            if (commentEnd < 0) fail(`${sourceName} contains an unclosed HTML comment`);
            index = commentEnd + 2;
            continue;
        }
        const end = findTagEnd(text, index);
        if (end < 0) fail(`${sourceName} contains an unclosed HTML tag`);
        const token = text.slice(index + 1, end).trim();
        if (!token || token.startsWith('!') || token.startsWith('?')) {
            index = end;
            continue;
        }
        const closing = token.startsWith('/');
        const match = token.match(/^\/?\s*([A-Za-z][\w:-]*)/);
        if (!match) {
            index = end;
            continue;
        }
        const name = match[1].toLowerCase();
        if (closing) {
            const top = stack.at(-1);
            if (top !== name) {
                fail(`${sourceName} has an unmatched closing tag </${name}>${top ? `; expected </${top}>` : ''}`);
            }
            stack.pop();
        } else if (!token.endsWith('/') && !HTML_VOID_ELEMENTS.has(name)) {
            // HTML permits a small set of optional end tags. Close only those
            // elements; all other tags must be explicitly balanced so duplicate
            // closing tags cannot be silently swallowed by the browser parser.
            if (HTML_OPTIONAL_CLOSE.has(name) && stack.at(-1) === name) stack.pop();
            stack.push(name);
        }
        index = end;
    }
    if (stack.length) fail(`${sourceName} has unclosed tag(s): ${stack.join(', ')}`);
}

function validateHtmlTemplateLiterals(filePath) {
    const source = fs.readFileSync(filePath, 'utf8');
    let ast;
    try {
        ast = acorn.parse(source, { ecmaVersion: 'latest', locations: true, sourceType: 'script' });
    } catch (error) {
        fail(`${relative(filePath)} cannot be parsed for HTML template validation: ${error.message}`);
    }
    let count = 0;
    const visit = node => {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'TemplateLiteral') {
            const fragment = node.quasis.map(quasi => quasi.value.raw).join('');
            if (/<\/?[A-Za-z][\s\S]*>/.test(fragment)) {
                count += 1;
                validateHtmlFragment(fragment, `${relative(filePath)} template #${count}`);
            }
        }
        Object.entries(node).forEach(([key, value]) => {
            if (key === 'loc' || key === 'start' || key === 'end') return;
            if (Array.isArray(value)) value.forEach(visit);
            else if (value && typeof value === 'object') visit(value);
        });
    };
    visit(ast);
}

const partialFiles = collectFiles(partialsDir, '.html');
if (partialFiles.length < 10) fail('expected chat partial files are missing');
partialFiles.forEach(filePath => {
    const text = fs.readFileSync(filePath, 'utf8');
    resolveChatHtmlIncludes(text);
    if (text.includes('<html') || text.includes('</body>')) {
        fail(`${relative(filePath)} should be an HTML fragment, not a full document`);
    }
});
validateHtmlFragment(html, 'assembled client/chat template');
validateHtmlTemplateLiterals(path.join(chatDir, 'agent-artifacts.js'));

const cssEntryPaths = Object.keys(BUNDLES).map(name => resolveBundle(name).entryPath);
const cssFiles = [...cssEntryPaths, ...collectFiles(stylesDir, '.css')];
const imports = [];
cssFiles.forEach(cssFile => {
    const cssText = fs.readFileSync(cssFile, 'utf8');
    [...cssText.matchAll(/@import\s+url\("(.+?)"\);/g)].forEach(match => {
        imports.push({ cssFile, importPath: match[1] });
    });
});
if (imports.length < 10) fail('聊天样式入口应拆分为多个模块。');
imports.forEach(({ cssFile, importPath }) => {
    if (!importPath.startsWith('./styles/') || !importPath.endsWith('.css')) {
        const importerDir = path.dirname(cssFile);
        const resolved = path.resolve(importerDir, importPath);
        if (!resolved.startsWith(`${stylesDir}${path.sep}`) || !fs.existsSync(resolved)) {
            fail(`invalid stylesheet import path from ${relative(cssFile)}: ${importPath}`);
        }
        return;
    }
    const resolved = path.resolve(chatDir, importPath);
    if (!resolved.startsWith(`${stylesDir}${path.sep}`)) {
        fail(`stylesheet import escapes styles directory: ${importPath}`);
    }
    if (!fs.existsSync(resolved)) fail(`missing stylesheet module: ${importPath}`);
});

function resolveStylesheetImports(entryPath, visited = new Set()) {
    const absolute = path.resolve(entryPath);
    if (visited.has(absolute)) return visited;
    visited.add(absolute);
    const text = fs.readFileSync(absolute, 'utf8');
    for (const match of text.matchAll(/@import\s+url\("(.+?)"\);/g)) {
        const target = path.resolve(path.dirname(absolute), match[1]);
        if (!fs.existsSync(target)) fail(`stylesheet import is missing from reachable graph: ${relative(absolute)} -> ${match[1]}`);
        resolveStylesheetImports(target, visited);
    }
    return visited;
}

const reachableCss = cssEntryPaths.reduce((reachable, entry) => {
    resolveStylesheetImports(entry, reachable);
    return reachable;
}, new Set());
const orphanCss = collectFiles(stylesDir, '.css').filter(file => !reachableCss.has(path.resolve(file)));
if (orphanCss.length) {
    fail(`unreachable chat stylesheet modules: ${orphanCss.map(relative).join(', ')}`);
}
Object.keys(BUNDLES).forEach(name => {
    const bundle = resolveBundle(name);
    if (!fs.existsSync(bundle.outputPath)) fail(`${relative(bundle.outputPath)} is missing; run npm run build:chat-css`);
    if (fs.readFileSync(bundle.outputPath, 'utf8') !== buildChatCss(name)) {
        fail(`${relative(bundle.outputPath)} is stale; run npm run build:chat-css and commit the generated bundle`);
    }
});
if (!html.includes('href="/chat/chat.shell.css?v=__APP_VERSION__"')) {
    fail('聊天模板必须加载首屏样式包，而不是加载全部工作区样式。');
}
const shellStyles = fs.readFileSync(path.join(chatDir, 'chat.css'), 'utf8');
[
    './styles/workspaces/table-foundation.css',
    './styles/workspaces/shared.css',
    './styles/workspaces/responsive.css'
].forEach(importPath => {
    if (!shellStyles.includes(importPath)) {
        fail(`聊天首屏样式必须常驻工作区基础结构：${importPath}`);
    }
});
const markdownStyles = fs.readFileSync(path.join(stylesDir, 'base', 'markdown.css'), 'utf8');
if (!markdownStyles.includes('.message-stats') || !markdownStyles.includes('.message-stats .stat-model')) {
    fail('对话页模型统计样式必须位于首屏消息样式入口。');
}
const settingsAttachmentStyles = fs.readFileSync(path.join(stylesDir, 'admin', 'admin-chat-attachments.css'), 'utf8');
if (settingsAttachmentStyles.includes('.message-stats')) {
    fail('对话页模型统计样式不能依赖设置工作区附件样式包。');
}
const workspaceStyles = fs.readFileSync(path.join(chatDir, 'workspace-style-loader.js'), 'utf8');
['apps', 'agent', 'knowledge', 'mcp', 'settings'].forEach(name => {
    if (!workspaceStyles.includes(`'/chat/chat.workspace.${name}.css'`)) {
        fail(`${name} 工作区必须按需加载独立样式包。`);
    }
});
if (workspaceStyles.includes('chat.workspace.shared.css')) {
    fail('共享工作区基础样式必须由首屏样式包提供，不能成为按需加载的单点依赖。');
}

const chatShellCss = fs.readFileSync(path.join(stylesDir, 'base', 'chat-shell.css'), 'utf8');
[
    '.chat-container[data-active-workspace="apps"]',
    '.chat-container[data-active-workspace="print"]',
    '.print-workspace-body',
    '.print-frame'
].forEach(needle => {
    if (!chatShellCss.includes(needle)) fail(`print workspace layout style is missing ${needle}`);
});

// apps-workbench 已按工作流拆分为多个全局脚本；逐个确认存在后合并校验关键守卫片段。
const appsWorkbenchSlices = [
    'apps-model-selector.js',
    'apps-workbench-core.js',
    'apps-workbench-availability.js',
    'apps-workbench-editor.js',
    'apps-workbench-library.js', 'apps-workbench-library-ui.js', 'apps-workbench-surface.js', 'apps-workbench-history.js', 'apps-workbench-suggestions.js',
    'apps-workbench-proofread.js',
    'apps-workbench-ai.js',
    'apps-workbench-rewrite.js',
    'apps-workbench-pdf-preview.js', 'apps-workbench-export.js', 'apps-workbench-materials.js', 'apps-workbench-attachments.js', 'apps-workbench-product.js',
    'apps-workbench-rag.js',
    'apps-workbench-data-analysis.js',
    'apps-workbench-regulations.js'
];
const appsWorkbenchJs = appsWorkbenchSlices.map(name => {
    const filePath = path.join(chatDir, name);
    if (!fs.existsSync(filePath)) fail(`apps workbench slice is missing ${name}`);
    return fs.readFileSync(filePath, 'utf8');
}).join('\n');
[
    'function createOfficialWritingState',
    'exportOfficialWritingText',
    'Array.from(base.options).some(option => option.value === currentBaseValue)',
    'setOfficialWritingMaterialSource(officialWritingState.materialSource'
].forEach(needle => {
    if (!appsWorkbenchJs.includes(needle)) fail(`apps workbench official writing guard is missing ${needle}`);
});

function createMarkdownRenderSandbox() {
    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        requestAnimationFrame(callback) {
            if (typeof callback === 'function') callback();
        },
        navigator: { clipboard: null },
        document: {
            addEventListener() {},
            getElementById() { return null; },
            createElement() {
                return {
                    style: {},
                    focus() {},
                    select() {},
                    remove() {}
                };
            },
            body: {
                appendChild() {}
            },
            execCommand() {
                return false;
            }
        }
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    sandbox.Pivot = { legacy: Object.create(null) };
    sandbox.PivotSafeHtml = {
        escapeHtml(value) {
            return String(value ?? '')
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;');
        },
        escapeAttr(value) {
            return this.escapeHtml(value).replace(/"/g, '&quot;');
        },
        sanitizeHtml(html) {
            return html;
        }
    };

    const context = vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(rootDir, 'client', 'common', 'vendor', 'marked.min.js'), 'utf8'), context, {
        filename: 'client/common/vendor/marked.min.js'
    });
    if (!sandbox.marked) fail('marked vendor did not expose a global renderer in the chat asset sandbox');

    vm.runInContext(fs.readFileSync(path.join(chatDir, 'render-markdown-emphasis.js'), 'utf8'), context, {
        filename: 'client/chat/render-markdown-emphasis.js'
    });
    vm.runInContext(fs.readFileSync(path.join(chatDir, 'render.js'), 'utf8'), context, {
        filename: 'client/chat/render.js'
    });
    if (typeof sandbox.renderMarkdown !== 'function') fail('client/chat/render.js did not expose renderMarkdown in the sandbox');
    return sandbox;
}

const markdownSandbox = createMarkdownRenderSandbox();
const closedMarkdownFence = markdownSandbox.renderMarkdown('```markdown\n### Heading\n\n- item\n```');
if (closedMarkdownFence.includes('code-block') || !closedMarkdownFence.includes('<h3>Heading</h3>')) {
    fail('single outer markdown fences should render as Markdown, not as a code block');
}
const openTextFence = markdownSandbox.renderMarkdown('```text/plain\n# Heading\n\nplain text');
if (openTextFence.includes('code-block') || !openTextFence.includes('<h1>Heading</h1>')) {
    fail('open prose fences should be unwrapped while streaming');
}
const realCodeFence = markdownSandbox.renderMarkdown('```js\nconst value = 1;\n```');
if (!realCodeFence.includes('code-block') || !realCodeFence.includes('language-js')) {
    fail('real code fences should remain code blocks');
}
const embeddedMarkdownFence = markdownSandbox.renderMarkdown('Example:\n\n```markdown\n# Kept as code\n```');
if (!embeddedMarkdownFence.includes('code-block-wrap')) {
    fail('embedded markdown examples should remain wrapped prose code blocks');
}
const fencedThenTail = markdownSandbox.renderMarkdown('```markdown\n# Kept as code\n```\n\nTail');
if (!fencedThenTail.includes('code-block-wrap') || !fencedThenTail.includes('Tail')) {
    fail('markdown fences followed by extra text should remain code examples');
}
const tableHtml = markdownSandbox.renderMarkdown('| A | B |\n| - | - |\n| 1 | 2 |');
if (!tableHtml.includes('table-wrapper')) fail('rendered Markdown tables should use the local scroll wrapper');

console.log(`前端静态资源检查通过（${partialFiles.length} 个模板片段，${imports.length} 个样式导入）。`);
