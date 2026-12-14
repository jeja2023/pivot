const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const {
    lazyWorkspaceTemplates,
    loadChatHtmlTemplate,
    loadChatWorkspaceTemplate
} = require('../server/chat-template');
const fs = require('node:fs');
const path = require('node:path');

test('聊天首屏不再内嵌大型隐藏工作区 DOM', () => {
    const html = loadChatHtmlTemplate();
    const lazyPanels = {
        apps: 'apps-workbench-modal',
        agent: 'agent-workbench-modal',
        'agent-dag': 'agent-dag-workbench-modal',
        knowledge: 'knowledge-workbench-modal',
        mcp: 'mcp-workbench-modal',
        settings: 'admin-container'
    };
    Object.entries(lazyPanels).forEach(([name, panelId]) => {
        assert.match(html, new RegExp(`id="workspace-lazy-slot-${name}"`));
        assert.doesNotMatch(html, new RegExp(`id="${panelId}"`));
    });
});

test('输入框模型选择器左侧保留单一圆形上下文窗口用量按钮', () => {
    const root = path.resolve(__dirname, '..');
    const shell = fs.readFileSync(path.join(root, 'client', 'chat', 'partials', 'workspaces', 'chat-shell.html'), 'utf8');
    const ui = fs.readFileSync(path.join(root, 'client', 'chat', 'ui.js'), 'utf8');
    const styles = fs.readFileSync(path.join(root, 'client', 'chat', 'styles', 'base', 'chat-shell.css'), 'utf8');
    assert.match(shell, /id="context-usage-pill"[\s\S]*id="context-usage-ring"[\s\S]*id="model-selector-container"/);
    assert.doesNotMatch(shell, /context-usage-value/);
    assert.doesNotMatch(ui, /context-usage-value/);
    assert.match(styles, /\.context-usage-btn\s*\{[\s\S]*width:\s*30px/);
    assert.match(styles, /\.context-mini-ring\s*\{[\s\S]*width:\s*18px/);
});

test('按需工作区模板只能从固定白名单读取并递归展开片段', () => {
    assert.deepEqual(Object.keys(lazyWorkspaceTemplates), ['apps', 'agent', 'agent-dag', 'knowledge', 'mcp', 'settings']);
    assert.match(loadChatWorkspaceTemplate('apps'), /id="apps-workbench-modal"/);
    assert.match(loadChatWorkspaceTemplate('agent'), /id="agent-workbench-modal"/);
    assert.match(loadChatWorkspaceTemplate('agent-dag'), /id="agent-dag-workbench-modal"/);
    assert.match(loadChatWorkspaceTemplate('knowledge'), /id="knowledge-workbench-modal"/);
    assert.match(loadChatWorkspaceTemplate('mcp'), /id="mcp-workbench-modal"/);
    assert.match(loadChatWorkspaceTemplate('settings'), /id="admin-container"/);
    assert.throws(() => loadChatWorkspaceTemplate('../settings'), /未知的聊天工作区模板/);
});

test('模板加载职责独立于工作区导航脚本，并在导航脚本之前加载', () => {
    const root = path.resolve(__dirname, '..');
    const scripts = fs.readFileSync(path.join(root, 'client', 'chat', 'partials', 'scripts.html'), 'utf8');
    const loader = fs.readFileSync(path.join(root, 'client', 'chat', 'workspace-template-loader.js'), 'utf8');
    const settingsScale = fs.readFileSync(path.join(root, 'client', 'chat', 'workspace-settings-scale.js'), 'utf8');
    assert.ok(scripts.indexOf('/chat/workspace-template-loader.js') < scripts.indexOf('/chat/app-workspaces.js'));
    assert.ok(scripts.indexOf('/chat/workspace-style-loader.js') < scripts.indexOf('/chat/app-workspaces.js'));
    assert.ok(scripts.indexOf('/chat/workspace-accessibility.js') < scripts.indexOf('/chat/app-workspaces.js'));
    assert.ok(scripts.indexOf('/chat/workspace-settings-scale.js') < scripts.indexOf('/chat/app-workspaces.js'));
    assert.match(loader, /ensureWorkspaceMarkup/);
    assert.match(loader, /\/chat\/workspaces\/settings/);
    assert.match(settingsScale, /scheduleSettingsWorkspaceScale/);
});

test('聊天首屏只加载壳样式，懒加载工作区各自加载样式包', () => {
    const root = path.resolve(__dirname, '..');
    const html = fs.readFileSync(path.join(root, 'client', 'chat', 'chat.html'), 'utf8');
    const shellStyles = fs.readFileSync(path.join(root, 'client', 'chat', 'chat.css'), 'utf8');
    const workspaces = fs.readFileSync(path.join(root, 'client', 'chat', 'app-workspaces.js'), 'utf8');
    const styleLoader = fs.readFileSync(path.join(root, 'client', 'chat', 'workspace-style-loader.js'), 'utf8');
    const loader = fs.readFileSync(path.join(root, 'client', 'chat', 'workspace-template-loader.js'), 'utf8');
    assert.match(html, /\/chat\/chat\.shell\.css/);
    assert.doesNotMatch(html, /\/chat\/chat\.workspace\./);
    assert.match(shellStyles, /styles\/workspaces\/table-foundation\.css/);
    assert.match(shellStyles, /styles\/workspaces\/shared\.css/);
    assert.match(shellStyles, /styles\/workspaces\/responsive\.css/);
    ['apps', 'agent', 'knowledge', 'mcp', 'settings'].forEach(name => {
        assert.match(styleLoader, new RegExp(`chat\\.workspace\\.${name}\\.css`));
    });
    assert.doesNotMatch(styleLoader, /chat\.workspace\.shared\.css/);
    assert.match(workspaces, /workspaces\.styleLoader/);
    assert.doesNotMatch(workspaces, /await window\.Pivot\.moduleApi\('workspaces\.styleLoader'\)\.ensureWorkspaceStyles/);
    assert.match(workspaces, /样式资源不可成为功能入口的单点阻塞/);
    assert.match(styleLoader, /function preloadWorkspaceStyles/);
    assert.doesNotMatch(styleLoader, /\.rel\s*=\s*'preload'/);
    assert.match(loader, /function preloadWorkspaceMarkup/);
    assert.match(workspaces, /function showWorkspaceWithStyleGate/);
    assert.match(workspaces, /function prewarmAutomationWorkspaces/);
    assert.match(workspaces, /workspaces\.accessibility/);
    assert.match(workspaces, /panel\.setAttribute\('inert', ''\)/);
    assert.match(fs.readFileSync(path.join(root, 'client', 'chat', 'agents.js'), 'utf8'), /showWorkspaceWithStyleGate/);
    assert.match(fs.readFileSync(path.join(root, 'client', 'chat', 'agent-workflows.js'), 'utf8'), /showWorkspaceWithStyleGate/);
    assert.match(fs.readFileSync(path.join(root, 'client', 'chat', 'auth.js'), 'utf8'), /pivot:app-shown/);
});

test('会话列表保留独立滚动容器并通过滚动自动分页', () => {
    const root = path.resolve(__dirname, '..');
    const sidebarCss = fs.readFileSync(path.join(root, 'client', 'chat', 'styles', 'base', 'sidebar.css'), 'utf8');
    const layoutCss = fs.readFileSync(path.join(root, 'client', 'chat', 'styles', 'layout-refresh.css'), 'utf8');
    const sidebarJs = fs.readFileSync(path.join(root, 'client', 'chat', 'sidebar.js'), 'utf8');
    const chatShell = fs.readFileSync(path.join(root, 'client', 'chat', 'partials', 'workspaces', 'chat-shell.html'), 'utf8');
    assert.match(sidebarCss, /\.session-list[\s\S]*overflow-y:\s*(?:auto|scroll)/);
    assert.match(sidebarCss, /\.sidebar[\s\S]*height:\s*100%[\s\S]*min-height:\s*0/);
    assert.match(sidebarCss, /\.session-list[\s\S]*flex:\s*1\s+1\s+0/);
    assert.match(sidebarCss, /\.session-list::\-webkit-scrollbar[\s\S]*display:\s*block/);
    assert.match(layoutCss, /\.session-list[\s\S]*min-height:\s*0/);
    assert.match(sidebarJs, /pivot-desktop-runtime/);
    assert.match(sidebarJs, /addEventListener\('wheel'/);
    assert.doesNotMatch(sidebarJs, /session-load-more/);
    assert.match(sidebarJs, /loadSessions\(true\)/);
    assert.doesNotMatch(chatShell, /session-list-footer/);
    assert.doesNotMatch(sidebarCss, /session-list-footer|session-load-more/);
});

test('工作流入口同时挂载 Agent 与独立工作流模板，避免切换后目标面板缺失', () => {
    const root = path.resolve(__dirname, '..');
    const workspaces = fs.readFileSync(path.join(root, 'client', 'chat', 'app-workspaces.js'), 'utf8');
    assert.match(workspaces, /'agent-dag': \['agent', 'agent-dag'\]/);
    assert.match(workspaces, /'agent-dag': 'agent'/);
    assert.match(workspaces, /createLazyWorkspaceEntrypoint\('agent-dag', 'openAgentDagWorkbench'\)/);
});

test('所有懒加载工作区缺少目标模板时回到标准入口，脚本加载失败后允许重试', () => {
    const root = path.resolve(__dirname, '..');
    const workspaces = fs.readFileSync(path.join(root, 'client', 'chat', 'app-workspaces.js'), 'utf8');
    const learning = fs.readFileSync(path.join(root, 'client', 'chat', 'agent-learning.js'), 'utf8');
    assert.match(workspaces, /const LAZY_WORKSPACE_OPENERS = Object\.freeze/);
    assert.match(workspaces, /delete workspaceLoadPromises\[scriptGroup\]/);
    assert.match(workspaces, /工作区 \$\{target\} 尚未挂载，已保留当前页面/);
    assert.match(learning, /await window\.Pivot\.moduleApi\('workspaces\.navigation'\)\.openAdminPanel\?\.\(\{ tab: 'memories' \}\)/);
});

test('知识库与工具库关闭按钮只由挂载控件绑定层处理一次', () => {
    const root = path.resolve(__dirname, '..');
    const sources = [
        fs.readFileSync(path.join(root, 'client', 'chat', 'app', 'main.js'), 'utf8'),
        fs.readFileSync(path.join(root, 'client', 'chat', 'app-workspaces.js'), 'utf8'),
        fs.readFileSync(path.join(root, 'client', 'chat', 'rag.js'), 'utf8')
    ].join('\n');
    assert.equal((sources.match(/bind\('knowledge-modal-close'/g) || []).length, 1);
    assert.equal((sources.match(/bind\('mcp-modal-close'/g) || []).length, 1);
    assert.equal((sources.match(/closest\('#knowledge-modal-close'\)/g) || []).length, 0);
    assert.equal((sources.match(/closest\('#mcp-modal-close'\)/g) || []).length, 0);
});

test('工具库动态操作委托独立于主渲染模块并按顺序加载', () => {
    const root = path.resolve(__dirname, '..');
    const workspaces = fs.readFileSync(path.join(root, 'client', 'chat', 'app-workspaces.js'), 'utf8');
    const actions = fs.readFileSync(path.join(root, 'client', 'chat', 'mcp-workbench-actions.js'), 'utf8');
    const main = fs.readFileSync(path.join(root, 'client', 'chat', 'mcp-workbench-main.js'), 'utf8');
    const form = fs.readFileSync(path.join(root, 'client', 'chat', 'mcp-workbench-form.js'), 'utf8');
    assert.ok(workspaces.indexOf('/chat/mcp-workbench-actions.js') < workspaces.indexOf('/chat/mcp-workbench-main.js'));
    assert.match(actions, /boundMcpWorkbenchActions/);
    assert.match(actions, /exposeModule\?\.\('mcp\.actions'/);
    assert.doesNotMatch(main, /function bindMcpWorkbenchActions/);
    assert.doesNotMatch(main, /legacy\.(?:bindMcpWorkbenchActions|refreshMcpWorkbench|runMcpBatchHealthCheck)/);
    assert.match(form, /moduleApi\?\.\('mcp\.actions'\)/);
});

test('设置事件可在模板挂载后通过模块 API 补绑且不新增 legacy 别名', () => {
    const root = path.resolve(__dirname, '..');
    const scripts = fs.readFileSync(path.join(root, 'client', 'chat', 'partials', 'scripts.html'), 'utf8');
    const events = fs.readFileSync(path.join(root, 'client', 'chat', 'admin-settings-events.js'), 'utf8');
    const settings = fs.readFileSync(path.join(root, 'client', 'chat', 'admin-settings.js'), 'utf8');
    const admin = fs.readFileSync(path.join(root, 'client', 'chat', 'admin.js'), 'utf8');
    assert.ok(scripts.indexOf('/chat/admin-settings-events.js') < scripts.indexOf('/chat/admin.js'));
    assert.match(events, /registerAdminSettingsEvents/);
    assert.match(settings, /moduleApi\('settings\.events'\)\.registerAdminSettingsEvents/);
    assert.match(admin, /moduleApi\?\.\('settings\.events'\)\?\.bindAdminSettingsEvents/);
    assert.doesNotMatch(`${settings}\n${admin}`, /legacy\.bindAdminSettingsEvents/);
});

test('工作区隐藏时具备焦点保护机制，杜绝子元素滞留焦点导致的 aria-hidden 报警', () => {
    const root = path.resolve(__dirname, '..');
    const a11y = fs.readFileSync(path.join(root, 'client', 'chat', 'workspace-accessibility.js'), 'utf8');
    const workspaces = fs.readFileSync(path.join(root, 'client', 'chat', 'app-workspaces.js'), 'utf8');
    const admin = fs.readFileSync(path.join(root, 'client', 'chat', 'admin.js'), 'utf8');

    // 焦点移出保护必须包含可见性检测与失焦兜底
    assert.match(a11y, /function isElementVisible/);
    assert.match(a11y, /document\.activeElement\?\.blur\?\.\(\)/);
    // 面板隐藏时必须先置入 inert，并在焦点未残留时才设置 aria-hidden
    assert.match(workspaces, /panel\.setAttribute\('inert',\s*''\)/);
    assert.match(workspaces, /if\s*\(!panel\.contains\(document\.activeElement\)\)\s*\{\s*panel\.setAttribute\('aria-hidden',\s*'true'\);/);
    // 设置模态关闭时主动清理焦点
    assert.match(admin, /adminContainer\?\.contains\(document\.activeElement\)/);
});

test('应用中心按需挂载后，“使用已发布工作流”按钮可绑定且重复挂载不重复触发', () => {
    const root = path.resolve(__dirname, '..');
    const mainSource = fs.readFileSync(path.join(root, 'client', 'chat', 'app', 'main.js'), 'utf8');
    const elements = new Map();
    const documentListeners = new Map();
    const openCalls = [];

    const createButton = () => {
        const listeners = new Map();
        return {
            dataset: {},
            addEventListener(type, fn) {
                if (!listeners.has(type)) listeners.set(type, []);
                listeners.get(type).push(fn);
            },
            click() {
                (listeners.get('click') || []).forEach(fn => fn({ target: this, currentTarget: this }));
            }
        };
    };

    const document = {
        getElementById: id => elements.get(id) || null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener(type, fn) {
            if (!documentListeners.has(type)) documentListeners.set(type, []);
            documentListeners.get(type).push(fn);
        },
        dispatchEvent(event) {
            (documentListeners.get(event.type) || []).forEach(fn => fn(event));
        }
    };

    const window = {
        matchMedia: () => ({ matches: false, addEventListener() {} }),
        Pivot: {
            legacy: {
                resizeUserInput() {}
            },
            modules: {},
            exposeModule() {},
            moduleApi(name) {
                if (name === 'agent.workflowLauncher') {
                    return { open: options => openCalls.push({ ...options }) };
                }
                return {};
            }
        }
    };

    // 首屏加载时应用中心尚未挂载，#apps-published-workflows 不存在于 DOM
    vm.runInNewContext(mainSource, {
        window,
        document,
        localStorage: { getItem: () => null },
        setTimeout,
        clearTimeout,
        console
    });

    // 模拟延迟挂载 apps 工作区并触发 pivot:workspace-mounted（连续触发两次验证幂等）
    const button = createButton();
    elements.set('apps-published-workflows', button);
    document.dispatchEvent({ type: 'pivot:workspace-mounted', detail: { name: 'apps' } });
    document.dispatchEvent({ type: 'pivot:workspace-mounted', detail: { name: 'apps' } });

    button.click();
    assert.deepEqual(openCalls, [{ from: 'apps' }]);
});

