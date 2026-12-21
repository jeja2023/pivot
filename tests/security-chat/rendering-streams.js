// 从 security-chat.test.js 拆出；仍由父级入口统一加载。
const {
    appendStreamedChartsToAssistantContent,
    assert,
    buildAssistantSpeedStats,
    buildChatCompletionsUrl,
    buildFtsQuery,
    buildModelHeaders,
    buildResponsesUrl,
    convertChatMessagesToResponsesInput,
    closeRealtimeEventClients,
    createChartSseCapture,
    createChatRenderSandbox,
    createFakeSseResponse,
    createSseEventParser,
    createStreamAccumulator,
    extractStreamPayload,
    fs,
    getRealtimeStats,
    normalizeModelBaseUrl,
    path,
    publishUserEvent,
    shouldUseResponsesApi,
    splitStreamTextForDisplay,
    subscribeUserEvents,
    test,
    vm
} = require('../security-helpers');

test('DOMPurify 不可用时安全 HTML 兜底会转义输入', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'safe-html.js'), 'utf8');
    const sandbox = { window: { Pivot: { legacy: {} } } };
    vm.runInNewContext(source, sandbox);
    assert.equal(
        sandbox.window.Pivot.legacy.PivotSafeHtml.sanitizeHtml('<img src=x onerror=alert(1)>'),
        '&lt;img src=x onerror=alert(1)&gt;'
    );
});

test('DOMPurify 不可用时 safe-html setHtml 会安全保留 SVG 和模板结构且剔除高危脚本', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'safe-html.js'), 'utf8');

    function createMockElement(tagName = 'div') {
        const el = {
            tagName: tagName.toUpperCase(),
            attributes: [],
            childNodes: [],
            innerHTML: '',
            textContent: '',
            replaceChildren(...nodes) { this.childNodes = [...nodes]; },
            prepend(...nodes) { this.childNodes = [...nodes, ...this.childNodes]; },
            querySelectorAll(selector) {
                const results = [];
                const search = (node) => {
                    for (const child of node.childNodes || []) {
                        if (selector === '*' || (child.tagName && child.tagName.toLowerCase() === selector.toLowerCase())) {
                            results.push(child);
                        }
                        search(child);
                    }
                };
                search(this);
                return results;
            },
            removeAttribute(attrName) {
                this.attributes = this.attributes.filter(a => a.name.toLowerCase() !== attrName.toLowerCase());
            },
            remove() {
                if (this.parent) {
                    this.parent.childNodes = this.parent.childNodes.filter(c => c !== this);
                }
            }
        };
        return el;
    }

    const mockDocument = {
        createElement: (tag) => createMockElement(tag),
        scripts: []
    };

    const sandbox = {
        window: { Pivot: { legacy: {} } },
        document: mockDocument
    };
    vm.runInNewContext(source, sandbox);
    const safeHtml = sandbox.window.Pivot.legacy.PivotSafeHtml;

    // 1. 验证 SVG 图标输入：生成子节点而非退化为 textContent
    const iconContainer = createMockElement('div');
    const svgChild = createMockElement('svg');
    const pathChild = createMockElement('path');
    pathChild.parent = svgChild;
    svgChild.childNodes = [pathChild];
    svgChild.attributes = [{ name: 'viewBox', value: '0 0 24 24' }];

    const origCreateElement = mockDocument.createElement;
    mockDocument.createElement = (tag) => {
        const node = origCreateElement(tag);
        let _html = '';
        Object.defineProperty(node, 'innerHTML', {
            get() { return _html; },
            set(val) {
                _html = val;
                if (val.includes('<svg')) {
                    svgChild.parent = node;
                    node.childNodes = [svgChild];
                } else if (val.includes('<script')) {
                    const scriptNode = createMockElement('script');
                    scriptNode.parent = node;
                    const spanNode = createMockElement('span');
                    spanNode.attributes = [{ name: 'onclick', value: 'alert(1)' }];
                    spanNode.parent = node;
                    node.childNodes = [scriptNode, spanNode];
                }
            }
        });
        return node;
    };

    safeHtml.setHtml(iconContainer, '<svg viewBox="0 0 24 24"><path d="M7 20"/></svg>');
    assert.equal(iconContainer.textContent, '', 'setHtml 不应把原始代码作为 textContent 输出');
    assert.equal(iconContainer.childNodes.length, 1, 'setHtml 应保留 SVG 子节点');
    assert.equal(iconContainer.childNodes[0].tagName, 'SVG');

    // 2. 验证高危标签被剔除，内联事件被剥除
    const hostileContainer = createMockElement('div');
    safeHtml.setHtml(hostileContainer, '<script>alert(1)</script><span onclick="alert(1)">文本</span>');
    assert.equal(hostileContainer.querySelectorAll('script').length, 0, 'script 标签必须被完全移除');
    const span = hostileContainer.childNodes.find(c => c.tagName === 'SPAN');
    assert.ok(span, '安全内容应被保留');
    assert.equal(span.attributes.some(a => a.name === 'onclick'), false, '内联事件属性必须被移除');
});

test('safe-html 默认和 DOM 写入始终剥离 style，仅允许隔离文档 sanitizeHtml 显式保留', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'safe-html.js'), 'utf8');
    const calls = [];
    const mockPurify = {
        sanitize(input, options) {
            calls.push({ input, options });
            return typeof input === 'string' ? input : '';
        }
    };
    const mockDocument = {
        createElement: (tag) => ({
            tagName: tag.toUpperCase(),
            innerHTML: '',
            childNodes: [],
            replaceChildren() {}
        }),
        scripts: []
    };
    const sandbox = {
        window: { Pivot: { legacy: {} }, DOMPurify: mockPurify },
        DOMPurify: mockPurify,
        document: mockDocument
    };
    vm.runInNewContext(source, sandbox);
    const safeHtml = sandbox.window.Pivot.legacy.PivotSafeHtml;

    safeHtml.sanitizeHtml('<style>body{color:red}</style><p>ok</p>');
    assert.ok(calls[0].options.FORBID_TAGS.includes('style'), '默认 sanitizeHtml 必须禁止 style');

    safeHtml.sanitizeHtml('<svg><style>@keyframes drift{}</style></svg>', { allowStyle: true, USE_PROFILES: { svg: true } });
    assert.equal(calls[1].options.FORBID_TAGS, undefined, 'allowStyle 为 true 时不应强制加入 FORBID_TAGS');
    assert.equal('allowStyle' in calls[1].options, false, 'allowStyle 自定义参数不应透传给 DOMPurify');

    safeHtml.sanitizeHtml('<html><head><style>.a{}</style></head><body></body></html>', { WHOLE_DOCUMENT: true });
    assert.equal(calls[2].options.FORBID_TAGS, undefined, 'WHOLE_DOCUMENT 为 true 时应保留 style');

    const target = mockDocument.createElement('div');
    safeHtml.setHtml(target, '<style>body{display:none}</style><p>ok</p>', { allowStyle: true, WHOLE_DOCUMENT: true });
    assert.ok(calls[3].options.FORBID_TAGS.includes('style'), 'setHtml 写入主文档 DOM 时即使传入 allowStyle/WHOLE_DOCUMENT 也必须禁止 style');
});

test('聊天图片附件预览不会暴露浏览器破损图标', () => {
    const renderMessages = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'render-attachment-previews.js'), 'utf8');
    const attachmentsCss = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'styles', 'base', 'attachments.css'), 'utf8');

    assert.match(renderMessages, /data-preview-image/);
    assert.match(renderMessages, /data-preview-fallback/);
    assert.match(renderMessages, /预览不可用，发送时上传/);
    assert.match(renderMessages, /addEventListener\('error', setError/);
    assert.match(renderMessages, /alt="" decoding="async"/);
    assert.match(attachmentsCss, /\.preview-image-frame\.is-ready \.preview-image/);
    assert.match(attachmentsCss, /\.preview-image-frame\.is-error \.preview-image-fallback/);
});

test('聊天文档附件卡片保持边界约束并在超长时省略截断且提供完整标题提示', () => {
    const renderMessages = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'render-messages.js'), 'utf8');
    const render = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'render.js'), 'utf8');
    const attachmentsCss = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'styles', 'base', 'attachments.css'), 'utf8');

    assert.match(attachmentsCss, /\.doc-card-link\s*\{[^}]*max-width:\s*100%/);
    assert.match(attachmentsCss, /\.doc-card\s*\{[^}]*overflow:\s*hidden/);
    assert.match(attachmentsCss, /\.doc-info\s*\{[^}]*min-width:\s*0/);
    assert.match(attachmentsCss, /\.doc-name\s*\{[^}]*text-overflow:\s*ellipsis/);
    assert.match(attachmentsCss, /\.doc-name\s*\{[^}]*min-width:\s*0/);
    assert.match(renderMessages, /class="doc-name"\s+title="\$\{safeAttrName\}"/);
    assert.match(render, /class="doc-name"\s+title="\$\{safeDocTitle\}"/);
});

test('用户附件消息卡片不发生纵向拉伸、图片直接展示预览且不常驻工具按钮', () => {
    const renderMessages = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'render-messages.js'), 'utf8');
    const attachmentPreview = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'attachment-preview.js'), 'utf8');
    const preAppModals = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'pre-app-modals.html'), 'utf8');
    const attachmentsCss = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'styles', 'base', 'attachments.css'), 'utf8');
    const chatShellCss = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'styles', 'base', 'chat-shell.css'), 'utf8');

    // .doc-card-wrap 纵向排列时，内部 .doc-card-link 必须使用 flex: 0 0 auto，避免被 200px flex-basis 拉高出大块留白
    assert.match(attachmentsCss, /\.doc-card-wrap\s+\.doc-card-link[\s\S]*?flex:\s*0\s+0\s+auto/);
    assert.doesNotMatch(attachmentsCss, /\.message-attachments-files\s+\.doc-card-link\s*\{[^}]*flex:\s*0\s+0\s+200px/);
    assert.match(renderMessages, /class="message-user-text"/);
    assert.match(renderMessages, /class="message-image-tile is-loading"/);
    assert.match(renderMessages, /data-doc-thumb-img/);
    assert.match(renderMessages, /bindMessageAttachmentThumbnails/);
    assert.doesNotMatch(renderMessages, /doc-card-handoff-actions/);
    assert.match(preAppModals, /id="attachment-preview-handoff-ocr"/);
    assert.match(preAppModals, /id="attachment-preview-handoff-pdf"/);
    assert.match(attachmentPreview, /btn\.dataset\.handoffUrl/);
    const uiJs = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'ui.js'), 'utf8');
    assert.match(uiJs, /closest\('\[data-mermaid-card\],\s*\[data-attachment-preview\]'\)/);
    assert.match(chatShellCss, /\.message\.user\s+\.message-content:has\(\.message-user-body\)/);
    assert.match(chatShellCss, /\.message\.user\s+\.message-content\s*\{[^}]*border-radius:\s*14px/);
});

test('知识库和工具库工作台入口保持可点击', () => {
    const ragPanels = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'rag-documents-panels.js'), 'utf8');
    const ragDocs = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'rag-documents.js'), 'utf8');
    const ragCore = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'rag.js'), 'utf8');
    const adminCore = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'admin.js'), 'utf8');
    const appCore = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'app', 'main.js'), 'utf8');
    const authCore = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'auth.js'), 'utf8');
    const adminSettings = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'admin-settings.js'), 'utf8');
    const toolPolicy = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'tool-policy.js'), 'utf8');
    const mcpCommon = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'mcp-workbench-common.js'), 'utf8');
    const mcpWorkbench = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'mcp-workbench-main.js'), 'utf8');
    const mcpForm = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'mcp-workbench-form.js'), 'utf8');
    const agentPartial = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'workspaces', 'agent.html'), 'utf8');
    const agentRunLoaders = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'agent-run-loaders.js'), 'utf8');
    const settingsPartial = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'workspaces', 'settings.html'), 'utf8');
    const settingsShellStart = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'settings', 'shell-start.html'), 'utf8');
    const settingsToolPolicy = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'settings', 'tool-policy.html'), 'utf8');
    const scriptsPartial = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'scripts.html'), 'utf8');
    const mcpPartial = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'workspaces', 'mcp.html'), 'utf8');
    const knowledgePartial = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'workspaces', 'knowledge.html'), 'utf8');
    const chatShellPartial = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'workspaces', 'chat-shell.html'), 'utf8');
    const adminExtraModals = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'admin-extra-modals.html'), 'utf8');
    const ragDebugPartial = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'rag-debug-modal.html'), 'utf8');
    const appWorkspaces = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'app-workspaces.js'), 'utf8');
    const chatCss = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'chat.css'), 'utf8');
    const settingsCss = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'chat.workspace.settings.entry.css'), 'utf8');
    const knowledgeCss = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'styles', 'workspaces', 'knowledge.css'), 'utf8');
    const inputCss = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'styles', 'base', 'input.css'), 'utf8');
    const mcpCss = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'styles', 'workspaces', 'mcp', 'mcp-forms.css'), 'utf8');
    const mcpGovernanceCss = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'styles', 'workspaces', 'mcp', 'mcp-governance.css'), 'utf8');

    const retrievalSummary = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'knowledge-retrieval-summary.js'), 'utf8');

    assert.match(ragPanels, /pivot_chat_rag_enabled/);
    assert.match(ragDocs, /bindKnowledgeUploadZone/);
    assert.match(ragDocs, /openKnowledgeUploadModal/);
    assert.match(ragDocs, /event\.dataTransfer\?\.files/);
    assert.match(ragPanels, /updateRagDebugSamples/);
    assert.match(ragPanels, /getRagDocDisplayName/);
    assert.match(ragDocs, /\/chat\/knowledge-retrieval-summary\.js/);
    assert.match(ragDocs, /loadKnowledgeRetrievalModelSummary/);
    assert.match(retrievalSummary, /openRetrievalModelServices/);
    assert.match(retrievalSummary, /knowledge-retrieval-model-settings-btn/);
    assert.match(adminCore, /window\.Pivot\.legacy\.ensureAdminSettingsScript/);
    assert.match(adminCore, /'tool-policy'/);
    assert.match(adminCore, /window\.Pivot\.legacy\.loadToolPolicy/);
    assert.match(authCore, /window\.Pivot\.legacy\.showApp = \(options = \{\}\)/);
    assert.match(authCore, /options\.restoreWorkspace !== false/);
    assert.match(authCore, /showApp\(\{ restoreWorkspace: false \}\)/);
    assert.match(appCore, /'tool-policy'/);
    assert.match(settingsPartial, /partials\/settings\/tool-policy\.html/);
    assert.match(settingsShellStart, /tab-tool-policy/);
    assert.match(settingsToolPolicy, /tool-policy-tool-body/);
    assert.match(scriptsPartial, /\/chat\/app-workspaces\.js/);
    assert.doesNotMatch(scriptsPartial, /\/chat\/tool-policy\.js/);
    assert.match(appWorkspaces, /WORKSPACE_SCRIPT_GROUPS/);
    assert.match(appWorkspaces, /\/chat\/tool-policy\.js/);
    assert.match(appWorkspaces, /ensureWorkspaceScripts/);
    assert.match(toolPolicy, /\/capabilities\/packages/);
    assert.match(toolPolicy, /data-tool-policy-package-enabled/);
    assert.match(toolPolicy, /data-tool-policy-save/);
    assert.match(toolPolicy, /toolPolicyCanEditPackage/);
    assert.match(toolPolicy, /toolPolicyIsGlobalPackage/);
    assert.ok(toolPolicy.includes('${editable ? `<button type="button" class="btn-secondary" data-tool-policy-edit='));
    assert.doesNotMatch(toolPolicy, /data-tool-policy-edit="[^"]+"\s+\$\{editable \? '' : 'disabled'\}/);
    assert.match(settingsCss, /admin-tool-policy\.css/);
    assert.doesNotMatch(agentPartial, /agent-capability-list/);
    assert.doesNotMatch(agentRunLoaders, /loadCapabilityPackages/);
    assert.doesNotMatch(agentRunLoaders, /data-capability-key/);
    assert.doesNotMatch(chatCss, /styles\/admin\.css/);
    assert.match(adminSettings, /boundEmbeddingOpen/);
    assert.doesNotMatch(adminSettings, /cloneNode/);
    assert.match(ragCore, /ragDebugSample/);
    assert.match(ragDocs, /knowledge-upload-zone/);
    assert.match(knowledgePartial, /召回测试/);
    assert.match(knowledgePartial, /检索配置/);
    assert.match(ragDocs, /系统会自动索引文档内容/);
    assert.match(ragDocs, /const errorPayload = data\?\.error/);
    assert.match(ragDocs, /typeof errorPayload === 'string'/);
    assert.match(ragPanels, /if \(!summary\)/);
    assert.match(ragDebugPartial, /data-rag-debug-sample/);
    assert.match(ragDebugPartial, /知识库召回测试/);
    assert.match(ragDebugPartial, /阈值/);
    assert.match(ragDebugPartial, /命中/);
    assert.match(ragDebugPartial, /候选/);
    assert.match(adminExtraModals, /知识库 \(RAG\) 配置/);
    assert.match(adminExtraModals, /Embedding 模型/);
    assert.match(adminExtraModals, /Embedding Base URL/);
    assert.match(adminExtraModals, /分块最大长度/);
    assert.match(adminExtraModals, /重叠字符数/);
    assert.match(ragPanels, /分块/);
    assert.match(ragPanels, /rag-summary-items/);
    assert.match(knowledgePartial, /批量重建/);
    assert.match(ragDocs, /重新索引/);
    assert.match(ragPanels, /rag-debug-verdict/);
    assert.match(ragPanels, /带着资料去聊天/);
    assert.match(ragDocs, /正在上传并向量化文档/);
    assert.match(ragPanels, /正在测试召回效果/);
    assert.match(ragPanels, /暂无知识库文档/);
    assert.match(ragDocs, /Promise\.allSettled/);
    assert.match(ragDocs, /rag-workbench-state/);
    assert.match(ragDocs, /ragActionLocks/);
    assert.match(ragDocs, /data-knowledge-modal-close/);
    assert.match(knowledgePartial, /knowledge-workbench-state/);
    assert.match(knowledgePartial, /aria-labelledby="knowledge-workbench-title"/);
    assert.match(ragDebugPartial, /data-knowledge-modal/);
    assert.match(adminExtraModals, /rag-chunk-overlap-help/);
    assert.match(adminSettings, /validateRagSettings/);
    assert.match(adminSettings, /updateRagChunkOverlapLimit/);
    assert.match(ragCore, /data-rag-debug-chat/);
    assert.doesNotMatch(ragCore, /localStorage\.setItem\('pivot_chat_rag_enabled'/);
    assert.match(ragCore, /queueRagRetrievalForNextMessage/);
    assert.doesNotMatch(chatShellPartial, /chat-tool-status/);
    assert.doesNotMatch(chatShellPartial, /id="chat-agent-execute-btn"/);
    assert.doesNotMatch(chatShellPartial, /id="chat-task-suggestion"/);
    assert.match(chatShellPartial, /id="chat-task-draft-modal"/);
    assert.doesNotMatch(chatShellPartial, /id="chat-mode-trigger"/);
    assert.doesNotMatch(chatShellPartial, /data-chat-mode-option=/);
    assert.match(appWorkspaces, /chat\.taskSuggestion'\)\?\.(?:promoteFromInput|tryPromoteFromComposer)/);
    assert.match(appWorkspaces, /CHAT_TOOL_STATUS_COPY/);
    assert.match(appWorkspaces, /updateChatToolReadiness/);
    assert.match(appWorkspaces, /fetchChatToolReadiness/);
    assert.match(appWorkspaces, /\/rag\/summary/);
    assert.match(appWorkspaces, /\/mcp\/tools/);
    assert.match(appWorkspaces, /打开知识库/);
    assert.match(appWorkspaces, /打开工具库/);
    assert.match(appWorkspaces, /pivot_chat_mcp_enabled/);
    assert.doesNotMatch(chatShellPartial, /data-chat-tool-toggle="mcp"/);
    assert.doesNotMatch(mcpWorkbench, /mcp-next-step-card/);
    assert.doesNotMatch(mcpPartial, /mcp-onboarding-panel/);
    assert.match(mcpPartial, /mcp-edit-helper/);
    assert.match(mcpPartial, /可用工具/);
    assert.match(mcpPartial, /由技术同事提供/);
    assert.match(mcpCommon, /查找文件/);
    assert.match(mcpForm, /MCP_CONFIG_HELPERS/);
    assert.match(mcpForm, /MCP_DATABASE_TYPE_TIPS/);
    assert.match(mcpForm, /MCP_DATABASE_PLACEHOLDERS/);
    assert.match(mcpForm, /updateMcpDatabaseGuidance/);
    assert.match(mcpForm, /SQLite 只需要填写数据库文件路径/);
    assert.match(mcpForm, /普通用户通常先使用系统工具/);
    assert.match(mcpForm, /聊天工具接收地址/);
    assert.match(mcpForm, /applyMcpRecommendedDefaults/);
    assert.doesNotMatch(mcpWorkbench, /data-mcp-tool-prompt/);
    assert.doesNotMatch(mcpWorkbench, /带入聊天/);
    assert.match(mcpPartial, /刷新工具/);
    assert.match(mcpWorkbench, /refreshMcpTools/);
    assert.match(mcpWorkbench, /已刷新 .* 个工具/);
    assert.match(mcpWorkbench, /mcp-workbench-state/);
    assert.match(mcpWorkbench, /mcpActionLocks/);
    assert.doesNotMatch(mcpWorkbench, /title\.textContent\s*=\s*`\$\{mcpEscape/);
    assert.match(mcpForm, /bindMcpModalAccessibility/);
    assert.match(mcpPartial, /aria-labelledby="mcp-tools-title"/);
    assert.match(mcpForm, /\.\.\.mcpBuiltinServices\.map\(item => item\.type\)/);
    assert.match(mcpForm, /reports-max-file-mb', '20'/);
    assert.match(mcpForm, /db-max-rows', '200'/);
    assert.match(knowledgeCss, /\.knowledge-upload-zone/);
    assert.match(knowledgeCss, /\.rag-debug-sample/);
    assert.match(knowledgeCss, /\.rag-debug-verdict/);
    assert.match(inputCss, /\.chat-tool-status/);
    assert.match(inputCss, /\.chat-tool-status-item/);
    assert.doesNotMatch(mcpCss, /\.mcp-next-step-action/);
    assert.match(mcpCss, /\.mcp-config-helper/);
    assert.doesNotMatch(mcpGovernanceCss, /\.mcp-tool-governance-details/);
});

test('应用中心入口支持恢复、存储降级和失败重试', () => {
    const appCore = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'apps-workbench-core.js'), 'utf8');
    const appRag = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'apps-workbench-rag.js'), 'utf8');
    const appsPartial = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'workspaces', 'apps.html'), 'utf8');
    const appsShell = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'styles', 'workspaces', 'apps', 'apps-shell.css'), 'utf8');
    const appWorkspaces = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'app-workspaces.js'), 'utf8');
    assert.match(appCore, /getAppsSessionValue/);
    assert.match(appCore, /setAppsSessionValue/);
    assert.match(appCore, /setAppsWorkbenchState/);
    assert.match(appCore, /retryApp/);
    assert.match(appCore, /exposeModule\?\.\('workspaces\.apps'/);
    assert.match(appRag, /showRegulationsAppFromRegistry\(\)\.catch/);
    assert.match(appRag, /setAppsWorkbenchVisibility/);
    assert.match(appRag, /const targetApp = options\?\.app \|\| getStoredAppsActiveApp\(\)/);
    assert.match(appRag, /targetApp === 'ocr'[\s\S]*?PivotOcr\?\.loadDetail\(options\.jobId\)/);
    assert.match(appsPartial, /role="region"/);
    assert.match(appsPartial, /aria-hidden="true"/);
    assert.match(appsPartial, /apps-workbench-state/);
    assert.match(appsShell, /\.apps-workbench-state/);
    assert.match(appWorkspaces, /key === 'apps'.*aria-hidden/s);
});

test('知识图谱卡片使用单一自定义浮层并补全实体悬停信息', () => {
    const sandbox = { window: { Pivot: { legacy: {} } } };
    const escapeHtml = value => String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    const escapeAttr = value => escapeHtml(value).replace(/"/g, '&quot;');

    vm.runInNewContext(
        fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'rag-graph-layout.js'), 'utf8'),
        sandbox
    );
    vm.runInNewContext(
        fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'rag-graph-render.js'), 'utf8'),
        sandbox
    );

    const graphRender = sandbox.window.Pivot.ragGraphRender;
    const entityHtml = graphRender.buildGraphEntitiesHtml([{
        id: 7,
        name: '代码文件中',
        type: 'concept',
        mention_count: 3,
        relation_count: 2,
        confidence: 0.78,
        description: '代码文件中使用中文注释和中文提示'
    }], {
        buildGraphNodeTooltip: graphRender.buildGraphNodeTooltip,
        escapeAttr,
        escapeHtml,
        graphTypeLabel: graphRender.graphTypeLabel,
        messages: {
            describeEntityMeta: (entity, getTypeLabel, escape) => `${escape(getTypeLabel(entity.type))} · 提及 ${entity.mention_count} · 关系 ${entity.relation_count}`,
            formatConfidence: entity => `可信度 ${Number(entity.confidence || 0).toFixed(2)}`
        }
    });
    assert.match(entityHtml, /class="rag-graph-entity/);
    assert.match(entityHtml, /data-graph-node-tooltip="/);
    assert.match(entityHtml, /描述：代码文件中使用中文注释和中文提示/);
    assert.doesNotMatch(entityHtml, /\stitle="/);

    const relationHtml = graphRender.buildGraphRelationsHtml([{
        id: 827,
        source_name: '代码文件中',
        relation_type: 'depends_on',
        target_name: '中文注释和中文提示',
        status: 'active',
        doc_name: '开发命令.txt',
        confidence: 0.78,
        description: '代码文件中使用中文注释和中文提示',
        chunk_text: '完整来源片段应该进入自定义浮层，不能只显示列表里的截断内容。'
    }], {
        buildGraphRelationTooltip: graphRender.buildGraphRelationTooltip,
        escapeAttr,
        escapeHtml,
        graphRelationLabel: graphRender.graphRelationLabel,
        messages: {
            deleteLabel: '删除',
            editLabel: '编辑',
            formatConfidence: row => `可信度 ${Number(row.confidence || 0).toFixed(2)}`,
            statusLabel: value => value
        }
    });
    assert.match(relationHtml, /data-graph-relation-tooltip="/);
    assert.match(relationHtml, /内容：完整来源片段应该进入自定义浮层/);
    assert.doesNotMatch(relationHtml, /\stitle="/);

    const graphUi = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'rag-graph-ui.js'), 'utf8');
    const ragCore = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'rag.js'), 'utf8');
    const graphCss = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'styles', 'workspaces', 'rag-graph-map.css'), 'utf8');
    assert.match(graphUi, /scheduleGraphNodeTooltipHide/);
    assert.match(graphUi, /tooltip\.addEventListener\('mouseenter', cancelGraphNodeTooltipHide\)/);
    assert.match(ragCore, /scheduleGraphNodeTooltipHideUi\(300\)/);
    assert.match(ragCore, /#rag-graph-node-tooltip/);
    assert.match(graphCss, /pointer-events:\s*auto/);
    assert.match(graphCss, /overflow:\s*auto/);
});

test('知识图谱实体类型、关系类型与状态全面中文化', () => {
    const sandbox = {
        window: {
            Pivot: {}
        }
    };
    vm.runInNewContext(
        fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'rag-graph-layout.js'), 'utf8'),
        sandbox
    );
    vm.runInNewContext(
        fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'rag-graph-render.js'), 'utf8'),
        sandbox
    );
    const graphRender = sandbox.window.Pivot.ragGraphRender;
    assert.strictEqual(graphRender.graphTypeLabel('legal_doc'), '法规');
    assert.strictEqual(graphRender.graphTypeLabel('clause'), '条文');
    assert.strictEqual(graphRender.graphTypeLabel('obligation'), '义务');
    assert.strictEqual(graphRender.graphTypeLabel('penalty'), '罚则');
    assert.strictEqual(graphRender.graphTypeLabel('legal_document'), '法规');

    assert.strictEqual(graphRender.graphRelationLabel('applies_to'), '适用');
    assert.strictEqual(graphRender.graphRelationLabel('references'), '引用');
    assert.strictEqual(graphRender.graphRelationLabel('supersedes'), '替代');
    assert.strictEqual(graphRender.graphRelationLabel('prohibits'), '禁止');
    assert.strictEqual(graphRender.graphRelationLabel('requires'), '要求');
    assert.strictEqual(graphRender.graphRelationLabel('regulates'), '规范');

    assert.strictEqual(graphRender.graphStatusLabel('active'), '已确认');
    assert.strictEqual(graphRender.graphStatusLabel('pending'), '待确认');
    assert.strictEqual(graphRender.graphStatusLabel('deleted'), '已删除');
    assert.strictEqual(graphRender.graphStatusLabel('stale'), '已失效');

    const summaryHtml = graphRender.buildGraphSummaryHtml({
        entities: 904,
        relations: 369,
        topTypes: [
            { type: 'concept', count: 475 },
            { type: 'policy', count: 305 },
            { type: 'legal_doc', count: 9 }
        ]
    }, {
        graphTypeLabel: graphRender.graphTypeLabel,
        labels: { entities: '实体', relations: '关系' }
    });
    assert.match(summaryHtml, /<small>法规<\/small><b>9<\/b>/);
    assert.doesNotMatch(summaryHtml, /legal_doc/);

    const tooltip = graphRender.buildGraphRelationTooltip({
        source_name: '治安管理处罚法',
        relation_type: 'applies_to',
        target_name: '直接责任人员',
        status: 'active'
    });
    assert.match(tooltip, /关系：适用/);
    assert.match(tooltip, /状态：已确认/);
    assert.doesNotMatch(tooltip, /applies_to/);
});

test('系统公告弹窗居中显示且内容完整展示', () => {
    const announcementsJs = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'announcements.js'), 'utf8');
    const announcementsCss = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'styles', 'base', 'announcements-shell.css'), 'utf8');
    const personalHtml = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'workspaces', 'personal.html'), 'utf8');
    const chatHtml = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'workspaces', 'chat-shell.html'), 'utf8');

    assert.match(announcementsJs, /announcement-banner-dialog/);
    assert.match(announcementsJs, /announcement-banner-title/);
    assert.match(announcementsJs, /announcement-banner-content/);
    assert.match(announcementsJs, /我知道了/);
    assert.match(announcementsJs, /不再提示/);
    assert.match(announcementsJs, /openAnnouncementDetail/);
    assert.match(announcementsJs, /announcement-center-tabs/);
    assert.match(announcementsJs, /announcements\/history/);

    assert.match(announcementsCss, /\.announcement-banner\s*\{[^}]*inset:\s*0/);
    assert.match(announcementsCss, /\.announcement-banner\s*\{[^}]*justify-content:\s*center/);
    assert.match(announcementsCss, /\.announcement-banner-content\s*\{[^}]*white-space:\s*pre-wrap/);
    assert.match(announcementsCss, /\.announcement-center-tabs/);

    assert.match(personalHtml, /personal-announcement-btn/);
    assert.doesNotMatch(chatHtml, /chat-sidebar-announcement-btn/);
});

test('聊天回答仅在需要时显示紧凑的知识库和工具库凭据', () => {
    const engine = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'engine.js'), 'utf8');
    const streaming = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'engine-streaming.js'), 'utf8');
    const markdownCss = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'styles', 'base', 'markdown.css'), 'utf8');

    assert.match(engine, /renderAssistantTraceEvent\?\.\(aiMsgEl, data\)/);
    assert.match(streaming, /function renderAssistantTraceEvent/);
    assert.match(streaming, /回答参考与执行记录/);
    assert.match(streaming, /label: '参考资料'/);
    assert.match(streaming, /label: '已使用工具'/);
    assert.doesNotMatch(streaming, /本轮按普通对话处理/);
    assert.match(streaming, /授权后会自动继续，无需重新发送/);
    assert.match(streaming, /chat-answer-evidence/);
    assert.match(streaming, /getAssistantTraceMcpActionName/);
    assert.match(streaming, /type === 'mcp_consent_required'/);
    assert.match(streaming, /检查工具库/);
    assert.match(streaming, /openKnowledgeWorkbench/);
    assert.match(streaming, /openMcpWorkbench/);
    assert.match(markdownCss, /\.chat-answer-trace/);
    assert.match(markdownCss, /\.chat-answer-evidence/);
    assert.match(markdownCss, /\.chat-answer-trace-item\.is-ready/);
    assert.match(markdownCss, /\.chat-answer-trace-item\.is-warning/);
    assert.match(markdownCss, /\.chat-answer-trace-action/);
});

test('聊天渲染器接受宽松的 ECharts 风格图表规格', () => {
    const sandbox = createChatRenderSandbox();
    const looseChartSpec = {
        type: 'bar',
        title: 'table_account 表中 group_id 分布统计',
        xAxis: {
            type: 'category',
            name: 'group_id'
        },
        yAxis: {
            type: 'value',
            name: '数量'
        },
        series: [
            {
                name: '账户数量',
                type: 'bar',
                data: []
            }
        ],
        tooltip: {
            trigger: 'axis'
        },
        dataQuery: {
            database: 'hcdb',
            table: 'table_account'
        }
    };
    const normalized = sandbox.normalizePivotChartSpec(JSON.stringify(looseChartSpec));
    assert.ok(normalized);
    assert.equal(normalized.chartType, 'bar');
    assert.equal(normalized.title, 'table_account 表中 group_id 分布统计');
    assert.equal(normalized.xAxis.label, 'group_id');
    assert.equal(normalized.yAxis.label, '数量');
    assert.equal(normalized.series.length, 1);
    assert.equal(normalized.series[0].name, '账户数量');
    assert.equal(normalized.series[0].data.length, 0);
    assert.equal(normalized.source.format, 'loose_chart');
    assert.equal(normalized.source.dataQuery.database, 'hcdb');
    assert.equal(normalized.source.dataQuery.table, 'table_account');

    const html = sandbox.renderMarkdown(`\`\`\`chart\n${JSON.stringify(looseChartSpec, null, 2)}\n\`\`\``);
    assert.match(html, /pivot-echart-block/);
});

test('公文落款的右对齐缩进不会被渲染为代码块', () => {
    const sandbox = createChatRenderSandbox();
    const html = sandbox.renderMarkdown([
        '以上请示，妥否，请批示。',
        '',
        '                    某某市发展和改革局',
        '                      2026年9月20日'
    ].join('\n'));
    assert.match(html, /official-document-signoff/);
    assert.match(html, /某某市发展和改革局<br>2026年9月20日/);
    assert.doesNotMatch(html, /code-block/);

    const codeHtml = sandbox.renderMarkdown('    const issuedAt = "2026年9月20日";');
    assert.match(codeHtml, /code-block/);
});

test('聊天渲染器在流式输出期间延迟渲染 Pivot 图表块', () => {
    const sandbox = createChatRenderSandbox();
    const chart = {
        type: 'pivot_chart',
        chartType: 'bar',
        title: 'group_id count',
        labels: ['0', '3'],
        series: [{ name: 'count', data: [2, 1] }]
    };
    const markdown = [
        'chart below',
        '```pivot-echart',
        JSON.stringify(chart, null, 2),
        '```'
    ].join('\n');

    const streamingHtml = sandbox.renderAiMessage(markdown, true);
    assert.doesNotMatch(streamingHtml, /pivot-echart-block/);
    assert.doesNotMatch(streamingHtml, /data-pivot-echart/);

    const finalHtml = sandbox.renderAiMessage(markdown, false);
    assert.match(finalHtml, /pivot-echart-block/);
});

test('聊天路由会把流式图表规格写入持久化助手内容', () => {
    const chart = {
        type: 'pivot_chart',
        chartType: 'bar',
        title: 'group_id count',
        labels: ['0', '3'],
        series: [{ name: 'count', data: [2, 1] }]
    };

    const content = appendStreamedChartsToAssistantContent('analysis text', [chart, chart]);
    assert.match(content, /analysis text/);
    assert.match(content, /```pivot-echart/);
    assert.match(content, /"type": "pivot_chart"/);
    assert.equal((content.match(/```pivot-echart/g) || []).length, 1);

    const alreadyHasChart = [
        'analysis text',
        '```pivot-echart',
        '{}',
        '```'
    ].join('\n');
    assert.equal(appendStreamedChartsToAssistantContent(alreadyHasChart, [chart]), alreadyHasChart);
});

test('聊天图表 SSE 捕获会存储图表事件且不向前转发', () => {
    const chart = {
        type: 'pivot_chart',
        chartType: 'bar',
        title: 'group_id count',
        labels: ['0', '3'],
        series: [{ name: 'count', data: [2, 1] }]
    };
    const forwarded = [];
    const { streamedChartSpecs, writeSse } = createChartSseCapture(payload => forwarded.push(payload));

    assert.equal(writeSse(JSON.stringify({ type: 'chart', data: chart })), false);
    assert.equal(writeSse(JSON.stringify({ type: 'chart', data: chart })), false);
    assert.deepEqual(forwarded, []);
    assert.equal(streamedChartSpecs.length, 1);
    assert.deepEqual(streamedChartSpecs[0], chart);

    const notice = JSON.stringify({ type: 'mcp', status: 'done' });
    assert.equal(writeSse(notice), true);
    assert.deepEqual(forwarded, [notice]);
});

function createChatMcpSendHarness() {
    const sandbox = createChatRenderSandbox();
    const { Pivot, document } = sandbox;
    const input = { value: '请使用工具库查询订单状态', addEventListener() {}, dispatchEvent() {} };
    const localValues = new Map([['pivot_chat_mcp_enabled', 'true']]);
    const sessionValues = new Map();
    const requests = [];
    const bridgeSignals = [];
    const elements = { 'user-input': input, 'model-selector': { value: 'test-model' } };
    document.getElementById = id => elements[id] || null;
    document.body.contains = () => true;
    Object.assign(sandbox, {
        AbortController,
        Event: class {},
        API_BASE: '/api',
        currentSessionId: 'test-chat',
        localStorage: { getItem: key => localValues.get(key), setItem: (key, value) => localValues.set(key, value) },
        sessionStorage: { getItem: key => sessionValues.get(key), setItem: (key, value) => sessionValues.set(key, value) },
        appendMessage: () => ({ dataset: {}, querySelector: () => null }),
        clearPendingAttachments() {},
        showToast(message, type) { assert.notEqual(type, 'error', message); },
        async syncChatLocalMcpBridgeBeforeSend(signal) { bridgeSignals.push(signal); },
        async apiFetch(url, { method, body }) {
            assert.equal(url, '/api/chat');
            assert.equal(method, 'POST');
            requests.push(JSON.parse(body));
            return { ok: true, headers: { get: () => 'application/json' }, json: async () => ({ content: '已回复' }) };
        }
    });
    const { legacy } = Pivot;
    Object.assign(legacy, { currentSessionId: sandbox.currentSessionId, pendingAttachments: [] });
    for (const filename of ['chat-generations.js', 'engine-mcp-tools.js', 'chat-auto-route.js', 'engine-send-state.js', 'engine.js', 'engine-streaming.js']) {
        const file = path.resolve(__dirname, '..', '..', 'client', 'chat', filename);
        vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, { filename });
    }
    Pivot.exposeModule('chat.inputMenu', { enableMcpFromRouteTrace: Pivot.moduleApi('chat.autoRoute').enableMcpFromRouteTrace });

    function clickRouteAction(kind, messageId, routeOverrides) {
        const action = {
            dataset: { chatTraceAction: kind, chatTraceUserMessageId: String(messageId), chatTraceRouteOverrides: JSON.stringify(routeOverrides) },
            closest: () => null
        };
        const target = { closest: selector => selector === '[data-chat-trace-action]' ? action : null };
        return sandbox.handleAssistantTraceAction({ target, preventDefault() {} });
    }
    return { legacy, input, requests, bridgeSignals, clickRouteAction };
}

test('chat send waits for explicit MCP authorization and can continue the original message', async t => {
    await t.test('浏览器保存的工具开关不能代替授权，确认后续接原消息', async () => {
        const { legacy, requests, bridgeSignals, clickRouteAction } = createChatMcpSendHarness();
        legacy.showConfirm = () => assert.fail('普通发送不应自动弹出工具授权确认');
        await legacy.sendMessage();
        assert.equal(requests.length, 1);
        assert.equal(requests[0].mcpEnabled, false);
        assert.equal(requests[0].mcpConfirmed, false);

        let respondToPrompt;
        legacy.showConfirm = () => new Promise(resolve => { respondToPrompt = resolve; });
        const routeOverrides = { tools: ['mcp.7.orders.read_status'] };
        const continuing = clickRouteAction('mcp-consent', 77, routeOverrides);
        assert.equal(typeof respondToPrompt, 'function');
        assert.equal(requests.length, 1);
        assert.equal(bridgeSignals.length, 0);
        respondToPrompt(true);
        await continuing;

        assert.equal(requests.length, 2);
        assert.equal(requests[1].sessionId, requests[0].sessionId);
        assert.equal(requests[1].regenerate, true);
        assert.equal(requests[1].regenerateMessageId, 77);
        assert.equal(requests[1].continuationKind, 'mcp_authorized');
        assert.deepEqual(requests[1].routeOverrides, routeOverrides);
        assert.equal(requests[1].mcpEnabled, true);
        assert.equal(requests[1].mcpConfirmed, true);
        assert.equal(bridgeSignals.length, 1);
    });

    await t.test('发送前等待授权复核，拒绝后保留草稿', async () => {
        const { legacy, input, requests, bridgeSignals } = createChatMcpSendHarness();
        legacy.showConfirm = async () => true;
        assert.equal(await legacy.ensureChatMcpConsent(), true);
        let resolveConsent;
        legacy.ensureChatMcpConsent = () => new Promise(resolve => { resolveConsent = resolve; });

        const draft = input.value;
        const sending = legacy.sendMessage();
        assert.equal(typeof resolveConsent, 'function');
        assert.equal(requests.length, 0);
        assert.equal(bridgeSignals.length, 0);
        resolveConsent(false);
        await sending;
        assert.equal(requests.length, 0);
        assert.equal(bridgeSignals.length, 0);
        assert.equal(input.value, draft);
    });

    await t.test('直接回答续接原消息并排除工具', async () => {
        const { legacy, requests, bridgeSignals, clickRouteAction } = createChatMcpSendHarness();
        legacy.showConfirm = () => assert.fail('直接回答无需弹出授权确认');
        await clickRouteAction('mcp-skip', 77, { excludeRag: true });

        assert.equal(requests.length, 1);
        assert.equal(requests[0].regenerate, true);
        assert.equal(requests[0].regenerateMessageId, 77);
        assert.equal(requests[0].continuationKind, 'mcp_skipped');
        assert.deepEqual(requests[0].routeOverrides, { excludeRag: true, excludeTools: true });
        assert.equal(requests[0].mcpEnabled, false);
        assert.equal(requests[0].mcpConfirmed, false);
        assert.equal(bridgeSignals.length, 0);
    });
});

test('viewing a session record scrolls to bottom', () => {
    const render = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'render.js'), 'utf8');
    const sessions = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'engine-sessions.js'), 'utf8');
    const users = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'users.js'), 'utf8');

    assert.match(render, /scrollMessagesToBottom = function\(options = \{\}\)/);
    assert.match(render, /scrollMessagesToBottomUntil = Math\.max/);
    assert.match(render, /new ResizeObserver/);
    assert.match(render, /requestAnimationFrame\(\(\) => requestAnimationFrame\(apply\)\)/);
    assert.match(sessions, /scrollMessagesToBottom\?\.\(\{ duration: 2400 \}\)/);
    assert.match(sessions, /setTimeout\(\(\) => window\.Pivot\.legacy\.scrollMessagesToBottom\?\.\(\{ duration: 900 \}\), 320\)/);
    assert.match(users, /const displayData = sessionId \? data\.slice\(\)\.reverse\(\) : data;/);
    assert.match(users, /if \(sessionId\) scrollUserRecordsToBottom\([^)]*\);/);
});

test('usage audit page merges stats, details and admin report views', () => {
    const adminCore = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'admin.js'), 'utf8');
    const appMain = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'app', 'main.js'), 'utf8');
    const stats = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'stats.js'), 'utf8');
    const statsMonitor = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'stats-monitor.js'), 'utf8');
    const adminSettings = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'admin-settings.js'), 'utf8');
    const shellPartial = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'settings', 'shell-start.html'), 'utf8');
    const usagePartial = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'settings', 'usage.html'), 'utf8');
    const usageStatsPartial = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'settings', 'usage-stats.html'), 'utf8');
    const usageDetailsPartial = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'settings', 'usage-details.html'), 'utf8');
    const usageReportPartial = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'settings', 'usage-report.html'), 'utf8');
    const adminStatsRoute = fs.readFileSync(path.resolve(__dirname, '..', '..', 'server', 'routes', 'admin-stats.js'), 'utf8');

    assert.match(adminCore, /stats: 1/);
    assert.match(adminCore, /const LEGACY_SETTINGS_TAB_ALIASES = new Set\(\['stats', 'details', 'report'\]\)/);
    assert.match(adminCore, /if \(tab === 'usage'\) \{[\s\S]*getActiveUsageSubtab\(\)/);
    assert.match(appMain, /\['ops',[\s\S]*'usage',[\s\S]*'account'\]\.forEach/);
    assert.match(appMain, /document\.querySelectorAll\('\[data-usage-subtab\]'\)/);
    assert.match(shellPartial, /id="tab-usage"[^>]*>用量审计<\/button>/);
    assert.doesNotMatch(shellPartial, /id="tab-(?:stats|details|report)"/);
    assert.match(usagePartial, /id="usage-title">用量(?:统计|审计)<\/h3>/);
    assert.match(usagePartial, /data-usage-subtab="stats"/);
    assert.match(usagePartial, /data-usage-subtab="details"/);
    assert.match(usagePartial, /data-usage-subtab="report"[^>]*admin-only|admin-only[^>]*data-usage-subtab="report"/);
    assert.match(usageStatsPartial, /id="pagination-stats" class="pagination"/);
    assert.match(usageDetailsPartial, /id="pagination-details" class="pagination"/);
    assert.match(usageReportPartial, /id="report-trend-chart"/);
    assert.match(stats, /window\.Pivot\.legacy\.loadStats = async function\(page = pageState\.stats \|\| 1\)/);
    assert.match(stats, /stats\/usage\?\$\{params\.toString\(\)\}/);
    assert.match(stats, /renderPagination\('stats', total, requestedPage\)/);
    assert.match(stats, /window\.Pivot\.legacy\.exportStats = \(\) => \{[\s\S]*downloadFileByFetch\(`\$\{API_BASE\}\/stats\/usage\/export\$\{qs \? `\?\$\{qs\}` : ''\}`, 'usage_stats\.csv'\);/);
    assert.match(adminStatsRoute, /router\.get\('\/usage'[\s\S]*LIMIT (?:\?|@limit) OFFSET (?:\?|@offset)/);
    assert.match(adminStatsRoute, /router\.get\('\/usage\/export'[\s\S]*filename=usage_stats\.csv/);
    assert.match(adminStatsRoute, /res\.json\(\{ data: stats, total, page, limit \}\)/);
    assert.match(adminStatsRoute, /const forceRefresh = req\.query\?\.refresh === '1'/);
    assert.match(statsMonitor, /const loadMonitorSummary = async function\(options = \{\}\)/);
    assert.match(statsMonitor, /\?refresh=1/);
    assert.match(statsMonitor, /const refreshMonitorSummary = function\(options = \{\}\)/);
    assert.match(statsMonitor, /exposeModule\?\.\('settings\.monitor', \{/);
    assert.match(adminSettings, /window\.Pivot\.legacy\.refreshMonitorSummary\(\{ force: true \}\)/);
});

test('long-term memory table and modals use shared controls', () => {
    const adminCore = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'admin.js'), 'utf8');
    const adminSettings = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'admin-settings.js'), 'utf8');
    const memorySettings = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'admin-settings-memory.js'), 'utf8');
    const memoryPartial = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'settings', 'memories.html'), 'utf8');
    const preAppModals = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'pre-app-modals.html'), 'utf8');
    const globalParamsPartial = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'partials', 'settings', 'global-params.html'), 'utf8');
    const adminLayoutCss = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'styles', 'admin', 'admin-layout.css'), 'utf8');

    assert.match(memoryPartial, /<table class="data-table compact-table memories-table">/);
    assert.match(memoryPartial, /id="pagination-memories" class="pagination"/);
    assert.match(memoryPartial, /id="memory-evaluation-run-btn"/);
    assert.match(memoryPartial, /id="memory-evaluation-case-form"/);
    assert.match(memoryPartial, /class="modal model-modal memory-modal memory-edit-modal"/);
    assert.match(memoryPartial, /class="modal model-modal memory-modal memory-source-modal"/);
    assert.match(memoryPartial, /class="model-modal-header memory-modal-header"/);
    assert.match(memoryPartial, /id="memory-edit-form" class="model-form memory-edit-form"/);
    assert.match(memoryPartial, /class="model-form-row memory-edit-grid"/);
    assert.match(memoryPartial, /class="model-form memory-source-form"/);
    assert.match(memoryPartial, /class="model-modal-actions memory-modal-actions"/);
    assert.match(memoryPartial, /<div class="model-modal-header memory-modal-header">\s*<h3 id="memory-source-title">来源<\/h3>\s*<button id="memory-source-close" type="button" class="btn-secondary settings-close-btn memory-source-close">关闭<\/button>\s*<\/div>/);
    assert.match(memoryPartial, /id="memory-source-close" type="button" class="btn-secondary settings-close-btn memory-source-close"/);
    assert.match(memoryPartial, /id="memory-merge-modal"[\s\S]*?id="memory-merge-body"/);
    assert.doesNotMatch(memoryPartial, /id="memory-merge-panel"/);
    assert.match(memoryPartial, /memory-eval-form-head-actions[\s\S]*?id="memory-evaluation-reset-btn"[^>]*>取消编辑/);
    assert.doesNotMatch(memoryPartial, /<div class="model-form memory-source-form">[\s\S]*?model-modal-actions memory-modal-actions/);
    assert.match(adminCore, /window\.Pivot\.legacy\.loadMemories\(page\)/);
    assert.match(memorySettings, /function memoryQueryParams\(page = pageState\.memories \|\| 1\)/);
    assert.match(adminSettings, /function collectRuntimeSettingsPayload\(source = null\)/);
    assert.match(adminSettings, /sourceEl\?\.closest\?\.\('#tab-content-global-params'\)/);
    assert.doesNotMatch(adminSettings, /openRuntimeSettingsModal/);
    assert.doesNotMatch(adminSettings, /closeRuntimeSettingsModal/);
    assert.match(adminSettings, /const payload = collectRuntimeSettingsPayload\(source\);/);
    assert.doesNotMatch(adminSettings, /runtime-settings-save/);
    assert.doesNotMatch(preAppModals, /runtime-settings-modal/);
    assert.doesNotMatch(preAppModals, /data-runtime-key=/);
    assert.match(globalParamsPartial, /id="runtime-settings-page-save"/);
    assert.match(globalParamsPartial, /data-runtime-key="model_endpoint_default_concurrency"/);
    assert.doesNotMatch(adminSettings, /document\.querySelectorAll\('\[data-runtime-key\]'\)\)[\s\S]*visibleRuntimeInputs/);
    assert.match(memorySettings, /params\.set\('limit', String\(limit\)\)/);
    assert.match(memorySettings, /params\.set\('offset', String\(\(currentPage - 1\) \* limit\)\)/);
    assert.match(memorySettings, /renderMemoryPagination\('memories', total, requestedPage\)/);
    assert.match(memorySettings, /const MEMORY_STATUS_LABELS = \{\s*active: '活跃',\s*pending: '待确认',\s*review_required: '来源待复核',\s*disabled: '禁用',\s*deleted: '已删除'\s*\}/s);
    assert.match(memorySettings, /fetchMemoryEvaluationRuns/);
    assert.match(memorySettings, /runMemoryEvaluation/);
    assert.match(memorySettings, /formatMemoryStatusLabel\(memory\.status\)/);
    assert.doesNotMatch(memorySettings, /escapeHtml\(memory\.status \|\| 'active'\)/);
    assert.match(adminSettings, /const selectedMemory = callSettingsMemoryAction\('getCurrentMemory', memoryId\);/);
    assert.match(adminSettings, /callSettingsMemoryAction\('openMemoryMergeSuggestionsModal'\)/);
    assert.match(memorySettings, /catch \(e\) \{\s*if \(body\) PivotSafeHtml\.setHtml\(body, `<p class="muted">\$\{escapeHtml\(e\.message/s);
    assert.match(adminLayoutCss, /\.settings-workspace-view \.memory-content-cell \{\s*max-width: 500px;\s*white-space: nowrap;\s*overflow: hidden;\s*text-overflow: ellipsis;/s);
    assert.match(adminLayoutCss, /\.settings-workspace-view \.memory-edit-modal \{\s*width: min\(680px,/s);
    assert.match(adminLayoutCss, /\.settings-workspace-view \.memory-edit-content textarea\.form-input \{\s*height: 180px;/s);
    assert.match(adminLayoutCss, /\.settings-workspace-view \.memory-modal-header \{\s*display: flex;\s*align-items: center;\s*justify-content: space-between;/s);
    assert.match(adminLayoutCss, /\.settings-workspace-view \.memory-source-close \{\s*margin-left: auto;/s);
    assert.match(adminLayoutCss, /#memory-merge-modal \.memory-merge-modal \{\s*width: min\(900px,/s);
    assert.match(adminLayoutCss, /#memory-evaluations-modal #memory-evaluation-reset-btn\[hidden\] \{\s*display: none !important;/s);
    assert.doesNotMatch(adminLayoutCss, /runtime-settings-modal/);
    assert.doesNotMatch(adminLayoutCss, /runtime-settings-grid/);
    assert.doesNotMatch(adminLayoutCss, /\.settings-workspace-view \.memory-edit-form,\s*\.settings-workspace-view \.memory-source-body \{/);
    assert.doesNotMatch(adminLayoutCss, /\.settings-workspace-view \.memory-action-cell \{\s*display: flex;/);
});
test('buildFtsQuery 会把用户输入转义为短语项', () => {
    assert.equal(buildFtsQuery('hello world'), '"hello" AND "world"');
    assert.equal(buildFtsQuery('a"b NEAR c'), '"a""b" AND "NEAR" AND "c"');
    assert.equal(buildFtsQuery('   '), '');
});

test('createSseEventParser 可解析分块 SSE 载荷', () => {
    const payloads = [];
    const parser = createSseEventParser({
        onData: payload => payloads.push(payload)
    });
    parser.write(Buffer.from('data: {"choices":[{"delta":{"content":"he'));
    parser.write(Buffer.from('llo"}}]}\n\ndata: [DONE]\n\n'));
    parser.end();
    assert.equal(payloads.length, 1);
    const extracted = extractStreamPayload(JSON.parse(payloads[0]));
    assert.deepEqual(extracted, { delta: 'hello', isThought: false, usage: null });
});

test('流式载荷提取支持完整消息载荷并拆分大增量', () => {
    const extracted = extractStreamPayload({
        choices: [{ message: { content: 'complete answer' } }],
        usage: { completion_tokens: 3 }
    });
    assert.deepEqual(extracted, {
        delta: 'complete answer',
        isThought: false,
        usage: { completion_tokens: 3 }
    });

    const chunks = splitStreamTextForDisplay('a'.repeat(420), { targetLength: 80, maxLength: 120 });
    assert.ok(chunks.length > 1);
    assert.equal(chunks.join(''), 'a'.repeat(420));
});

test('实时 SSE 事件按订阅用户隔离', () => {
    const first = createFakeSseResponse();
    const second = createFakeSseResponse();
    const unsubscribeFirst = subscribeUserEvents({ id: 101 }, first, { heartbeatMs: 0 });
    const unsubscribeSecond = subscribeUserEvents({ id: 202 }, second, { heartbeatMs: 0 });

    const delivered = publishUserEvent(101, 'agent.run', { run: { id: 'run-test', status: 'queued' } });

    assert.equal(delivered, 1);
    assert.match(first.headers['content-type'], /text\/event-stream/);
    assert.match(first.chunks.join(''), /event: agent\.run/);
    assert.match(first.chunks.join(''), /run-test/);
    assert.doesNotMatch(second.chunks.join(''), /run-test/);
    assert.equal(getRealtimeStats().clients >= 2, true);

    unsubscribeFirst();
    unsubscribeSecond();
});

test('服务有序关闭会通知并释放所有实时 SSE 客户端', () => {
    const first = createFakeSseResponse();
    const second = createFakeSseResponse();
    subscribeUserEvents({ id: 301 }, first, { heartbeatMs: 0 });
    subscribeUserEvents({ id: 302 }, second, { heartbeatMs: 0 });

    assert.equal(closeRealtimeEventClients({ reason: 'sigterm' }), 2);
    assert.match(first.chunks.join(''), /event: server\.shutdown/);
    assert.match(second.chunks.join(''), /"reason":"sigterm"/);
    assert.equal(getRealtimeStats().clients, 0);
});

test('达到每用户 SSE 上限的请求不会先登记再返回 429', () => {
    const clients = Array.from({ length: 8 }, () => createFakeSseResponse());
    const unsubscribes = clients.map(client => subscribeUserEvents({ id: 401 }, client, { heartbeatMs: 0 }));
    const rejected = createFakeSseResponse();
    subscribeUserEvents({ id: 401 }, rejected, { heartbeatMs: 0 });

    assert.equal(getRealtimeStats().clients, 8);
    assert.equal(rejected.statusCode, 429);
    assert.equal(rejected.jsonBody.code, 'REALTIME_CONNECTION_LIMIT');
    unsubscribes.forEach(unsubscribe => unsubscribe());
    assert.equal(getRealtimeStats().clients, 0);
});

test('createStreamAccumulator 包装推理增量并捕获用量', () => {
    const emitted = [];
    const accumulator = createStreamAccumulator({
        includeThoughtTags: true,
        onContent: (chunk, meta) => emitted.push({ chunk, meta })
    });
    accumulator.pushJson({ choices: [{ delta: { reasoning_content: 'reasoning' } }] });
    accumulator.pushJson({ choices: [{ delta: { content: 'answer' } }], usage: { completion_tokens: 2 } });
    accumulator.finish();

    assert.equal(accumulator.getContent(), '<thought>reasoning</thought>answer');
    assert.deepEqual(emitted, [
        { chunk: '<thought>reasoning', meta: { delta: 'reasoning', isThought: true, usage: null } },
        { chunk: '</thought>answer', meta: { delta: 'answer', isThought: false, usage: { completion_tokens: 2 } } }
    ]);
    assert.deepEqual(accumulator.getUsage(), { completion_tokens: 2 });
});

test('聊天回答速度按完整输出 token 与总耗时计算', () => {
    const stats = buildAssistantSpeedStats({
        assistantContent: '<thought>思考 1000 token</thought>最终答案',
        apiUsage: { completion_tokens: 140 },
        requestStartedAt: 1_000,
        endedAt: 71_000,
        firstVisibleAnswerAt: 61_000
    });

    assert.equal(stats.assistantTokens, 140);
    assert.equal(stats.answerTokens > 0, true);
    assert.equal(stats.costTime, 70);
    assert.equal(stats.tokensPerSec, 2);
});

test('聊天回答速度优先采用提供方输出 token，图表展示不会改写用量', () => {
    const stats = buildAssistantSpeedStats({
        assistantContent: '最终答案',
        streamedChartSpecs: [{ type: 'bar', data: [1, 2, 3], title: '示例图表' }],
        apiUsage: { completion_tokens: 1 },
        requestStartedAt: 1_000,
        endedAt: 11_000
    });

    assert.equal(stats.assistantTokens, 1);
    assert.equal(stats.answerTokens > 0, true);
    assert.equal(stats.costTime, 10);
    assert.equal(stats.tokensPerSec, stats.assistantTokens / 10);
});

test('前端实时速度统计按总 token 和总耗时计算', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'engine-streaming.js'), 'utf8');

    assert.match(source, /const elapsed = Math\.max\(\(Date\.now\(\) - startTime\) \/ 1000, 0\.001\);/);
    assert.match(source, /safeTokenCount \/ elapsed/);
    assert.doesNotMatch(source, /answerElapsed/);
    assert.doesNotMatch(source, /firstStreamTime/);
});

test('前端流式速度统计会排除思考块 token', () => {
    const sandbox = createChatRenderSandbox();
    vm.runInNewContext(
        fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'engine-streaming.js'), 'utf8'),
        sandbox
    );

    const answerOnly = sandbox.estimateStreamingTokenCount('最终答案');
    const withThought = sandbox.estimateStreamingAnswerTokenCount('<thought>思考 1000 token</thought>最终答案');
    const openThought = sandbox.estimateStreamingAnswerTokenCount('<thought>仍在思考');

    assert.equal(withThought, answerOnly);
    assert.equal(openThought, 0);
});

test('流式 token 估算逐段累加与完整文本一致', () => {
    const sandbox = createChatRenderSandbox();
    vm.runInNewContext(
        fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'engine-streaming.js'), 'utf8'),
        sandbox
    );
    for (const chunks of [['a', 'b', '中'], ['你', '好', ' ', '🌟'], ['\ud83c', '\udf1f', 'a'], ['a', 'b', 'c']]) {
        const units = chunks.reduce((total, chunk) => total + sandbox.estimateStreamingTokenUnits(chunk), 0);
        assert.equal(Math.ceil(units / 2), sandbox.estimateStreamingTokenCount(chunks.join('')));
    }
});

test('createStreamAccumulator 可收集不含思考标签的转发流文本', () => {
    const accumulator = createStreamAccumulator();
    accumulator.pushPayload(JSON.stringify({ choices: [{ delta: { reasoning_content: 'hidden' } }] }));
    accumulator.pushPayload(JSON.stringify({ choices: [{ delta: { content: ' shown' } }] }));
    accumulator.pushPayload('{bad json');
    accumulator.finish();
    assert.equal(accumulator.getContent(), 'hidden shown');
});

test('模型适配器规范化兼容端点 URL 且不改变本地聊天行为', () => {
    assert.equal(
        normalizeModelBaseUrl('https://api.example.com', { appendV1ForLocal: false }),
        'https://api.example.com/v1'
    );
    assert.equal(
        normalizeModelBaseUrl('http://localhost:8000', { appendV1ForLocal: false }),
        'http://localhost:8000'
    );
    assert.equal(
        buildChatCompletionsUrl('https://api.example.com/v1/chat/completions'),
        'https://api.example.com/v1/chat/completions'
    );
    assert.equal(
        buildChatCompletionsUrl('http://127.0.0.1:8000', { appendV1ForLocal: true }),
        'http://127.0.0.1:8000/v1/chat/completions'
    );
    assert.equal(
        buildResponsesUrl('https://api.example.com'),
        'https://api.example.com/v1/responses'
    );
    assert.equal(shouldUseResponsesApi('gpt-5.1'), true);
    assert.equal(shouldUseResponsesApi('o1'), true);
    assert.equal(shouldUseResponsesApi('o1-mini'), true);
    assert.equal(shouldUseResponsesApi('openai/o3-mini'), true);
    assert.equal(shouldUseResponsesApi('qwen2.5'), false);
    assert.equal(shouldUseResponsesApi('failing-chat-1o1'), false);
    assert.equal(shouldUseResponsesApi('auto1'), false);
    assert.equal(shouldUseResponsesApi('repo4'), false);
});

test('模型适配器将聊天消息转换为 Responses API 输入', () => {
    const converted = convertChatMessagesToResponsesInput([
        { role: 'system', content: 'security policy' },
        {
            role: 'user',
            content: [
                { type: 'text', text: 'look at image' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } }
            ]
        }
    ]);
    assert.equal(converted[0].role, 'system');
    assert.equal(converted[1].content[0].type, 'input_text');
    assert.match(converted[0].content, /security policy/);
    assert.deepEqual(converted[1].content[1], {
        type: 'input_image',
        image_url: 'data:image/png;base64,abc'
    });

    const headers = buildModelHeaders({ api_key: 'secret' }, { acceptJson: true });
    assert.equal(headers.Authorization, 'Bearer secret');
    assert.equal(headers['x-api-key'], 'secret');
    assert.equal(headers.Accept, 'application/json');
});

test('任务模板通知中心会将运行结果统一显示为中文', () => {
    const agentUtils = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'agent-run-utils.js'), 'utf8');
    const agentSchedules = fs.readFileSync(path.resolve(__dirname, '..', '..', 'client', 'chat', 'agent-schedules.js'), 'utf8');

    assert.match(agentUtils, /translateAgentNotificationText/);
    assert.match(agentUtils, /DAG\\s\+run\\s\+completed/);
    assert.match(agentUtils, /工作流运行完成/);
    assert.match(agentUtils, /工作流运行失败/);
    assert.match(agentUtils, /agentNotificationBody/);
    assert.match(agentSchedules, /agentNotificationTitle\(item\)/);
    assert.match(agentSchedules, /agentNotificationBody\(item\)/);
});
