const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { normalizeAttachmentRelativePath } = require('../server/routes/attachments');
const { filterChatMcpToolsByAllowlist } = require('../server/services/chat-context-assembler');
const { buildChatRequestState } = require('../server/services/chat-preflight');

test('文件夹附件路径保留安全目录层级并移除路径穿越段', () => {
    assert.equal(
        normalizeAttachmentRelativePath('项目资料/合同/正文.pdf', '正文.pdf'),
        '项目资料/合同/正文.pdf'
    );
    assert.equal(
        normalizeAttachmentRelativePath('../../机密/正文.pdf', '正文.pdf'),
        '机密/正文.pdf'
    );
    assert.equal(
        normalizeAttachmentRelativePath('单文件.pdf', '单文件.pdf'),
        '单文件.pdf'
    );
});

test('聊天工具白名单只匹配权限过滤后的完整工具 ID', () => {
    const tools = [
        { fullName: 'mcp.12.db.list_tables', name: 'db.list_tables' },
        { fullName: 'mcp.23.db.list_tables', name: 'db.list_tables' },
        { fullName: 'mcp.12.db.run_readonly_query', name: 'db.run_readonly_query' }
    ];
    assert.deepEqual(
        filterChatMcpToolsByAllowlist(tools, ['mcp.12.db.list_tables']),
        [tools[0]]
    );
    assert.deepEqual(filterChatMcpToolsByAllowlist(tools, ['db.list_tables']), []);
    assert.equal(filterChatMcpToolsByAllowlist(tools, null), tools);
});

test('聊天请求工具白名单会去重、清理空值并限制数量', () => {
    const allowlist = Array.from({ length: 310 }, (_, index) => 'mcp.1.tool_' + index);
    allowlist.unshift('', ' mcp.1.keep ', 'mcp.1.keep');
    const state = buildChatRequestState({
        body: {
            content: '测试工具筛选',
            mcpEnabled: true,
            mcpConfirmed: true,
            mcpToolAllowlist: allowlist
        },
        user: { id: 7 }
    });
    assert.equal(state.mcpEnabled, true);
    assert.equal(state.mcpToolAllowlist[0], 'mcp.1.keep');
    assert.equal(state.mcpToolAllowlist.length, 300);
});

test('工具授权续跑指定原始消息，并继续使用经过清理的路由覆盖', () => {
    const state = buildChatRequestState({
        body: {
            content: '',
            regenerate: true,
            regenerateMessageId: '42',
            continuationKind: 'mcp_authorized',
            routeOverrides: { tools: ['mcp.7.db.run_readonly_query', 'invalid.tool'] }
        },
        user: { id: 7 }
    });
    assert.equal(state.regenerate, true);
    assert.equal(state.regenerateMessageId, 42);
    assert.equal(state.continuationKind, 'mcp_authorized');
    assert.deepEqual(state.routeOverrides.tools, ['mcp.7.db.run_readonly_query']);
});

test('auto RAG 许可遵从客户端状态，不会在自动路由关闭后变成强制检索', () => {
    const disabled = buildChatRequestState({
        body: { content: '你好', autoRouteEnabled: false, ragPreference: 'auto', ragEnabled: false },
        user: { id: 7 }
    });
    const enabled = buildChatRequestState({
        body: { content: '请说明报销流程', autoRouteEnabled: true, ragPreference: 'auto', ragEnabled: true },
        user: { id: 7 }
    });
    assert.equal(disabled.ragEnabled, false);
    assert.equal(enabled.ragEnabled, true);
});

test('聊天输入框默认使用智能自适应，并将资料和工具控制收敛到 @ 与授权流程', () => {
    const shell = fs.readFileSync(path.resolve(__dirname, '../client/chat/partials/workspaces/chat-shell.html'), 'utf8');
    const workspace = fs.readFileSync(path.resolve(__dirname, '../client/chat/app-workspaces.js'), 'utf8');
    const autoRoute = fs.readFileSync(path.resolve(__dirname, '../client/chat/chat-auto-route.js'), 'utf8');
    const main = fs.readFileSync(path.resolve(__dirname, '../client/chat/app/main.js'), 'utf8');

    assert.match(shell, /placeholder="输入消息… 需要指定资料或工具时可输入 @"/);
    assert.match(shell, /id="chat-route-mention-menu"/);
    assert.match(shell, /id="chat-route-override-state" hidden/);
    assert.match(shell, /id="upload-file-choice"/);
    assert.match(shell, /id="upload-folder-choice"/);
    assert.doesNotMatch(shell, /open-model-preview|三维建模|三维模型/);
    assert.match(shell, /id="open-apps-choice"/);
    assert.doesNotMatch(shell, /data-chat-app-command=/);
    assert.doesNotMatch(shell, /id="chat-selected-app-pill"/);
    assert.doesNotMatch(shell, /id="chat-selected-app-pill-clear"/);
    assert.doesNotMatch(main, /exposeModule\?\.\('chat\.inputApp'/);
    assert.doesNotMatch(main, /CHAT_APP_SLASH_PREFIX/);
    assert.doesNotMatch(main, /setSelectedChatAppCommand/);
    assert.doesNotMatch(shell, /id="chat-agent-execute-btn"/);
    assert.doesNotMatch(shell, /id="chat-task-suggestion"/);
    assert.match(shell, /id="chat-task-draft-modal"/);
    assert.doesNotMatch(shell, /id="chat-mode-trigger"/);
    assert.doesNotMatch(shell, /data-chat-mode-option=/);
    assert.doesNotMatch(shell, /id="chat-auto-route-enabled"/);
    assert.doesNotMatch(shell, /id="chat-rag-enabled"/);
    assert.doesNotMatch(shell, /id="chat-mcp-enabled"/);
    assert.doesNotMatch(shell, /id="chat-rag-subpanel"/);
    assert.doesNotMatch(shell, /id="chat-mcp-subpanel"/);
    assert.match(autoRoute, /const getAutoRouteEnabled = \(\) => true/);
    assert.match(autoRoute, /const enableMcpFromRouteTrace = async/);
    assert.match(autoRoute, /\['enabled', 'disabled'\]\.includes\(value\)/);
    assert.doesNotMatch(autoRoute, /applyRagDebugScopeToChat/);
    assert.doesNotMatch(autoRoute, /请重新发送这条消息/);
    assert.match(autoRoute, /chat-route-mention-scope/);
    assert.match(autoRoute, /appendScopeOption\(menu, 'collection', '知识库'/);
    assert.match(autoRoute, /appendScopeOption\(menu, 'wiki', 'Wiki 综合'/);
    assert.match(autoRoute, /appendScopeOption\(menu, 'tool', '工具'/);
    assert.match(autoRoute, /chat-route-mention-result-summary/);
    assert.match(autoRoute, /chat-route-mention-pager/);
    assert.match(autoRoute, /已显示 \$\{start \+ 1\}–\$\{start \+ candidates\.length\} \/ \$\{total\}/);
    assert.match(autoRoute, /mentionScope !== 'tool'/);
    assert.match(autoRoute, /allowlist\.has\(item\.fullName\)/);
    assert.doesNotMatch(autoRoute, /pivot_chat_auto_route_enabled/);
    assert.match(main, /bind\('upload-file-choice'[\s\S]*?getElementById\('file-input'\)\?\.click\(\)/);
    assert.doesNotMatch(main, /chat-agent-execute-btn/);
    assert.equal(workspace.includes("if (getChatMcpToolMode() === 'auto') return null;"), true);
    assert.match(workspace, /window\.Pivot\.exposeModule\('chat\.inputMenu'/);
    const engine = fs.readFileSync(path.resolve(__dirname, '../client/chat/engine.js'), 'utf8');
    const taskDrafts = fs.readFileSync(path.resolve(__dirname, '../client/chat/chat-task-drafts.js'), 'utf8');
    const taskSuggestion = fs.readFileSync(path.resolve(__dirname, '../client/chat/chat-task-suggestion.js'), 'utf8');
    assert.match(workspace, /chat\.taskSuggestion'\)\?\.(?:promoteFromInput|tryPromoteFromComposer)/);
    assert.match(taskDrafts, /async function createChatTaskDraft\(options = \{\}\)/);
    assert.match(engine, /createTaskDraft: options => window\.Pivot\.moduleApi\('chat\.taskDrafts'\)\.createChatTaskDraft/);
    assert.match(taskDrafts, /确认计划并开始执行/);
    assert.match(taskDrafts, /task-drafts\/\$\{encodeURIComponent\(draft\.id\)\}\/approve/);
    assert.match(taskDrafts, /task-drafts\/\$\{encodeURIComponent\(draft\.id\)\}\/start/);
    assert.match(taskSuggestion, /function classifyTaskSuggestion/);
    assert.match(taskSuggestion, /function showForResponse/);
    assert.match(taskSuggestion, /可将此请求转为受控任务/);
    assert.match(taskSuggestion, /先生成计划并审阅，不会立即执行。/);
    assert.match(taskSuggestion, /生成计划/);
    assert.match(taskSuggestion, /暂不需要/);
    assert.doesNotMatch(taskSuggestion, /继续对话/);
    assert.match(taskSuggestion, /promoteFromInput/);
    assert.match(taskSuggestion, /CREATIVE_OR_QA_PATTERN/);
    assert.doesNotMatch(taskSuggestion, /apiFetch\(/);
    assert.match(taskSuggestion, /isChatGenericAgentEnabled/);
    assert.match(workspace, /isChatGenericAgentEnabled:\s*\(\)\s*=>\s*chatGenericAgentEnabled/);
    assert.match(fs.readFileSync(path.resolve(__dirname, '../client/chat/engine-send-state.js'), 'utf8'),
        /continuationKind === 'task_fallback_direct'\s*\?\s*'normal'/);
    assert.doesNotMatch(engine, /chat\.inputApp'\)\?\.getCommand/);
    assert.doesNotMatch(engine, /chat\.inputApp'\)\?\.clear/);
    assert.match(engine, /const chatMode = ephemeralVoice \? 'normal' : requestedChatMode;/);
    assert.match(engine, /data\.type === 'mcp_consent_required'[\s\S]*textBody\.classList\.add\('hidden'\)/);
});

test('聊天输入框支持拖放和粘贴文件并复用附件队列', () => {
    const shell = fs.readFileSync(path.resolve(__dirname, '../client/chat/partials/workspaces/chat-shell.html'), 'utf8');
    const attachments = fs.readFileSync(path.resolve(__dirname, '../client/chat/engine-attachments.js'), 'utf8');

    assert.doesNotMatch(shell, /可将文件拖入输入框或直接粘贴文件/);
    assert.equal(attachments.includes("chatInputWrapper?.addEventListener('drop'"), true);
    assert.equal(attachments.includes("getElementById('user-input')?.addEventListener('paste'"), true);
    assert.equal(attachments.includes('await queueChatAttachmentFiles(files'), true);
    assert.match(attachments, /collectDroppedEntryFiles/);
});

test('发送后通过附件队列清理器移除预览，避免旧队列被同步回来', () => {
    const engine = fs.readFileSync(path.resolve(__dirname, '../client/chat/engine.js'), 'utf8');
    const sendState = fs.readFileSync(path.resolve(__dirname, '../client/chat/engine-send-state.js'), 'utf8');
    assert.match(engine, /data\.role === 'user'[\s\S]*?if \(data\.messageId\) sendState\.acknowledge\(generation\)/);
    assert.match(sendState, /removeSentAttachments\?\.\(usedAttachments\)/);
    assert.doesNotMatch(engine, /window\.Pivot\.legacy\.pendingAttachments\s*=\s*\[\];/);
});

test('聊天 Agent 详情会懒加载任务模块并展示安全的执行判断摘要', () => {
    const engine = fs.readFileSync(path.resolve(__dirname, '../client/chat/engine.js'), 'utf8');
    const loader = fs.readFileSync(path.resolve(__dirname, '../client/chat/agent-run-detail-loader.js'), 'utf8');
    const sessions = fs.readFileSync(path.resolve(__dirname, '../client/chat/engine-sessions.js'), 'utf8');
    const styles = fs.readFileSync(path.resolve(__dirname, '../client/chat/styles/base/chat-shell.css'), 'utf8');
    assert.match(engine, /async function openChatAgentRunDetail\(runId\)/);
    assert.match(engine, /await window\.Pivot\.loadScriptOnce\('\/chat\/agent-run-detail-loader\.js'\)/);
    assert.match(loader, /window\.Pivot\.legacy\.ensureWorkspaceScripts\('agent'\)/);
    assert.match(engine, /addButton\('详情',[\s\S]*openChatAgentRunDetail\(runId\)/);
    assert.match(engine, /当前判断：\$\{thought\.slice\(0, 120\)\}/);
    assert.match(sessions, /window\.Pivot\.legacy\.chatAgentProgressText\?\.\(detail, status\)/);
    assert.match(styles, /\.chat-agent-controls button\s*\{[\s\S]*height:\s*26px;[\s\S]*font-size:\s*0\.7rem;/);
});
