const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('设置页具备加载失败恢复、请求竞态和键盘导航契约', () => {
    const admin = read('client/chat/admin.js');
    const settings = read('client/chat/admin-settings.js');
    const shell = read('client/chat/partials/settings/shell-start.html');
    const styles = read('client/chat/styles/admin/admin-layout.css');
    const pivotCore = read('client/chat/pivot-core.js');

    assert.match(admin, /let settingsTabLoadSequence = 0/);
    assert.match(admin, /const SETTINGS_OPERATION_TIMEOUT_MS = 35000/);
    assert.match(admin, /function withSettingsTimeout/);
    assert.match(pivotCore, /const SCRIPT_LOAD_TIMEOUT_MS = 15000/);
    assert.match(pivotCore, /加载脚本超时/);
    assert.match(admin, /await loadTabData\(tab\)/);
    assert.match(admin, /settingsTabLoadSequence/);
    assert.match(admin, /ArrowDown.*ArrowRight/);
    assert.match(settings, /async function loadSettings\(\)/);
    assert.match(settings, /globalName: 'loadSettings'/);
    assert.match(settings, /const requestId = \+\+settingsLoadSequence/);
    assert.match(settings, /settingsLoadController\?\.abort\(\)/);
    assert.match(settings, /globalName: 'cancelSettingsLoad'/);
    assert.match(settings, /timeoutMs: 30000/);
    assert.match(settings, /settings-state-retry/);
    assert.match(settings, /chat_auto_agent_enabled/);
    assert.match(settings, /控制聊天内专用应用/);
    assert.match(settings, /chat_auto_execution_enabled/);
    assert.match(settings, /开放聊天内显式通用任务入口/);
    assert.match(settings, /普通对话直接回答/);
    assert.match(settings, /input.type === 'checkbox'/);
    assert.match(shell, /tab-content-global-params/);
    assert.match(shell, /role="tablist"/);
    assert.match(shell, /role="tab" aria-controls="tab-content-models"/);
    assert.match(shell, /id="settings-load-state"[^>]*role="status"/);
    assert.match(styles, /overflow-x: auto/);
    assert.match(styles, /\.admin-content\s*\{[^}]*position:\s*relative/);
    assert.match(styles, /\.settings-state\s*\{[^}]*position:\s*absolute/);
    assert.match(styles, /\.settings-page-head\s*\{[^}]*margin-bottom:\s*14px/);
    assert.match(styles, /\.settings-workspace-view\s+\.memories-table\s+td\s*\{[^}]*height:\s*28px/);
    assert.match(admin, /limit:\s*15/);
    assert.match(read('client/chat/config.js'), /CLIENT_REQUEST_TIMEOUT/);
    assert.match(read('server/services/host-classifier.js'), /PIVOT_DNS_LOOKUP_TIMEOUT_MS/);
    const monitor = read('client/chat/stats-monitor.js');
    const statsRoute = read('server/routes/admin-stats.js');
    assert.match(monitor, /opsSummaryLoadPromise/);
    assert.match(monitor, /monitorSummaryLoadPromise/);
    assert.doesNotMatch(monitor, /const \[summaryRes, trendRes, monitorRes\]/);
    assert.match(statsRoute, /monitorSummaryInFlight/);
    assert.match(statsRoute, /opsSummaryInFlight/);
    assert.match(statsRoute, /trendInFlight/);
    assert.match(statsRoute, /tokenUsageAggregateSubquery/);
    assert.match(statsRoute, /modelEndpoints/);
    assert.match(statsRoute, /getCachedDatabaseSize\(\)/);
    assert.match(read('server/services/admin-stats-cache.js'), /DATABASE_SIZE_TTL_MS/);
});
test('系统监控分区使用自然高度，全部健康检查可见', () => {
    const monitorCss = read('client/chat/styles/stats-monitor/stats-system-monitor.css');
    const scale = read('client/chat/workspace-settings-scale.js');
    const monitor = read('client/chat/stats-monitor.js');
    const html = read('client/chat/partials/settings/monitor.html');
    assert.match(html, /id="monitor-services-panel"/);
    assert.match(html, /id="monitor-routing-quality"/);
    assert.match(html, /id="monitor-routes-panel-card"/);
    assert.match(html, /id="monitor-routes-list-body"/);
    assert.match(monitor, /monitor-routes-list-body/);
    assert.match(monitorCss, /\.monitor-panel-routes/);
    assert.match(monitorCss, /height: auto/);
    assert.doesNotMatch(monitorCss, /grid-template-areas|grid-template-rows|contain: layout paint/);
    assert.doesNotMatch(scale, /MONITOR_MIN_CANVAS_HEIGHT/);
    assert.match(monitor, /const healthChecks = allHealthChecks;/);
    assert.doesNotMatch(monitor, /decisionDeployment/);
    assert.doesNotMatch(monitor, /allHealthChecks\.slice/);
});

test('热点接口详情始终显示中文接口名称，原始路由仅用于排障定位', () => {
    const monitorUtils = read('client/chat/stats-monitor-utils.js');
    assert.match(monitorUtils, /'\/api\/agents\/local-devices\/challenge': '本机设备身份挑战'/);
    assert.match(monitorUtils, /'\/api\/mcp\/local-device\/connector\/tasks\/claim': '本机连接器任务领取'/);
    assert.match(monitorUtils, /'\/api\/agents\/deliveries\/claim': '本机交付任务领取'/);
    assert.match(monitorUtils, /'unmatched': '未匹配请求'/);
    assert.match(monitorUtils, /if \(key\.startsWith\('\/api\/'\)\) return '未登记的业务接口'/);
    assert.match(monitorUtils, /if \(key\.startsWith\('\/'\)\) return '未登记的静态资源'/);
});

test('后台调度轮询具备防重入保护', () => {
    const schedules = read('server/services/agent-schedules.js');
    assert.match(schedules, /createPeriodicRunner/);
    assert.match(schedules, /Promise\.allSettled/);
    // 实际的并发与停机行为由 periodic-runner.test.js 验证。
});

test('设置 API 不把 app_settings 原始值直接交给浏览器', () => {
    const route = read('server/routes/settings.js');
    assert.match(route, /SENSITIVE_SETTING_KEY_RE/);
    assert.match(route, /private\|signing\|keyring/);
    assert.match(route, /settings: getPublicSettings\(\{ includeInternalUrls: isSuperAdmin\(req\.user\) \}\)/);
    assert.match(route, /redacted: true/);
    assert.match(route, /\/settings\/skill-signing/);
    assert.match(route, /isSuperAdmin\(req\.user\)/);
    const signingConfig = read('server/services/agent-skill-signing-configuration.js');
    assert.match(signingConfig, /encryptSecret\(serializeKeyring/);
    assert.match(signingConfig, /getOrganizationSigningPublicKey/);
    assert.doesNotMatch(signingConfig, /res\.json\([^\n]*privateKey/);
});

test('检索模型服务统一从模型配置页进入，知识库仅展示状态与跳转入口', () => {
    const modelsHtml = read('client/chat/partials/settings/models.html');
    const knowledgeHtml = read('client/chat/partials/workspaces/knowledge.html');
    const extraModalsHtml = read('client/chat/partials/admin-extra-modals.html');
    const modelsJs = read('client/chat/models.js');
    const settingsJs = read('client/chat/admin-settings.js');
    const settingsRoute = read('server/routes/settings.js');

    assert.match(modelsHtml, /id="retrieval-model-services"/);
    assert.doesNotMatch(modelsJs, /settings\.speech|settings\.pptMaster|data-retrieval-model-test="ocr"/);
    const applicationServices = read('client/chat/application-services-settings.js');
    assert.match(applicationServices, /data-retrieval-model-test="ocr"/);
    assert.match(applicationServices, /settings\.speech/);
    assert.doesNotMatch(applicationServices, /settings\.pptMaster/);
    assert.match(read('client/chat/partials/settings/application-services.html'), /id="tab-content-app-services"/);
    assert.match(read('client/chat/partials/settings/shell-start.html'), /id="tab-app-services"/);
    assert.equal((read('client/chat/app/main.js').match(/\['ops', 'models', 'app-services'/g) || []).length, 2);
    assert.match(read('client/chat/admin.js'), /ADMIN_ONLY_SETTINGS_TABS = new Set\(\['ops', 'app-services'/);
    assert.match(modelsJs, /data-retrieval-model-config-open/);
    assert.match(knowledgeHtml, /id="knowledge-retrieval-model-summary"/);
    assert.match(knowledgeHtml, /id="knowledge-retrieval-model-settings-btn"/);
    assert.doesNotMatch(knowledgeHtml, /id="rag-embedding-modal-open-btn"/);
    assert.match(modelsJs, /function renderRetrievalModelServices/);
    assert.match(modelsJs, /updateEmbeddingSettingsForm\?\.\(settings\.retrievalModelConfig/);
    assert.match(settingsJs, /window\.Pivot\.registerModule\('settings\.retrievalForm', \{ updateEmbeddingSettingsForm \}\)/);
    assert.match(settingsJs, /function openRetrievalModelConfigSection\(section\)/);
    assert.match(settingsJs, /window\.Pivot\.legacy\.openRetrievalModelConfigSection = openRetrievalModelConfigSection/);
    assert.match(settingsJs, /serviceCards\.addEventListener\('click', event => \{/);
    assert.match(settingsJs, /event\.target\?\.closest\?\.\('\[data-retrieval-model-config-open\]'\)/);
    assert.match(settingsJs, /modalId: 'rag-embedding-modal'/);
    assert.match(settingsJs, /modalId: 'rag-rerank-modal'/);
    assert.match(settingsJs, /modalId: 'rag-retrieval-policy-modal'/);
    assert.match(settingsJs, /data-retrieval-config-save/);
    assert.doesNotMatch(settingsJs, /data-retrieval-config-tab/);
    assert.match(extraModalsHtml, /id="rag-embedding-modal"[\s\S]*?data-retrieval-config-save="embedding"/);
    assert.match(extraModalsHtml, /id="rag-rerank-modal"[\s\S]*?data-retrieval-config-save="rerank"/);
    assert.match(extraModalsHtml, /id="rag-retrieval-policy-modal"[\s\S]*?data-retrieval-config-save="policy"/);
    assert.doesNotMatch(extraModalsHtml, /retrieval-config-tabs/);
    assert.match(settingsRoute, /retrievalModelConfig: getPublicEmbeddingConfig\(\)/);
    assert.match(read('server/routes/rag.js'), /\/settings\/test-rerank/);
    assert.match(settingsJs, /testRerankConnection/);
});

test('审计日志读取不会等待整个异步写入队列', () => {
    const route = read('server/routes/admin-users.js');
    assert.doesNotMatch(route, /const \{ flushAllWrites \} = require\('\.\.\/services\/db-write-queue'\)/);
    assert.doesNotMatch(route, /await flushAllWrites\(\)/);
});

test('工具策略卡片具备工具名称与简介全量中文化映射', () => {
    const toolPolicy = read('client/chat/tool-policy.js');
    assert.match(toolPolicy, /'data\.group_summary':\s*'表格分组汇总'/);
    assert.match(toolPolicy, /'db\.group_count':\s*'数据库分组计数'/);
    assert.match(toolPolicy, /'format\.extract_json':\s*'提取 JSON'/);
    assert.match(toolPolicy, /'data\.filter_rows':\s*'筛选表格行'/);
    assert.match(toolPolicy, /function toolPolicyToolTitle/);
    assert.match(toolPolicy, /function toolPolicyToolDescription/);
});

test('长期记忆表格移除独立来源列并将来源按钮移入操作列，来源弹窗关闭按钮靠右', () => {
    const html = read('client/chat/partials/settings/memories.html');
    const settings = read('client/chat/admin-settings.js');
    const js = read('client/chat/admin-settings-memory.js');
    const css = read('client/chat/styles/admin/admin-layout.css');

    assert.doesNotMatch(html, /<th[^>]*>来源<\/th>/);
    assert.doesNotMatch(html, /<col class="memory-col-source">/);
    assert.match(html, /<th[^>]*>序号<\/th>/);
    assert.match(html, /<col class="memory-col-index">/);
    assert.match(js, /const colspan = 9/);
    assert.match(js, /<div class="memory-action-buttons">[\s\S]*?data-memory-action="source"[\s\S]*?data-memory-action="edit"/);
    assert.match(html, /id="memory-evaluation-run-btn"/);
    assert.match(html, /id="memory-evaluation-case-form"/);
    assert.match(html, /id="memory-merge-modal"/);
    assert.doesNotMatch(html, /id="memory-merge-panel"/);
    const evaluationForm = html.match(/<form id="memory-evaluation-case-form"[\s\S]*?<\/form>/)?.[0] || '';
    assert.match(evaluationForm, /memory-eval-form-head-actions[\s\S]*?id="memory-evaluation-reset-btn"[^>]*>取消编辑/);
    assert.doesNotMatch(evaluationForm, /field-actions[\s\S]*?memory-evaluation-reset-btn/);
    assert.match(js, /fetchMemoryEvaluationRuns/);
    assert.match(js, /runMemoryEvaluation/);
    assert.match(js, /openMemoryUsageModal/);
    assert.match(js, /id="memory-jobs-retry-btn" class="btn-secondary" type="button">重试失败<\/button>/);
    assert.doesNotMatch(js, /memory-jobs-retry-btn[^`]*failed \? '' : 'disabled'/);
    assert.match(settings, /function callSettingsMemoryAction\(name, \.\.\.args\)/);
    assert.match(settings, /const legacyAction = window\.Pivot\.legacy\?\.\[name\];/);
    assert.match(settings, /async function reloadSettingsMemories\(page = 1\)/);
    assert.match(settings, /window\.Pivot\.getModule\?\.\('settings\.memory'\)/);
    assert.match(settings, /callSettingsMemoryAction\('openMemoryUsageModal', memoryId\)/);
    assert.match(settings, /callSettingsMemoryAction\('openMemoryMergeSuggestionsModal'\)/);
    assert.match(settings, /const queued = Number\(result\.queued \|\| 0\)/);
    assert.match(settings, /已将 \$\{queued\} 个失败任务重新入队/);
    assert.match(settings, /id === 'memory-merge-modal'/);
    assert.doesNotMatch(settings, /const memory = window\.Pivot\.moduleApi\('settings\.memory'/);
    assert.doesNotMatch(settings, /window\.Pivot\.legacy\.loadMemories\?\.\(1\)/);
    assert.match(html, /id="memory-edit-scope"/);
    assert.match(html, /id="memory-edit-valid-from"/);
    assert.match(html, /id="memory-edit-expires-at"/);
    assert.match(js, /function toDateTimeLocal/);
    assert.match(css, /\.memory-modal-header[\s\S]*?display:\s*flex;/);
    assert.match(css, /\.memory-source-close[\s\S]*?margin-left:\s*auto;/);
    assert.match(css, /#memory-source-modal \.memory-source-modal[\s\S]*?width:\s*min\(960px,\s*calc\(100vw - 32px\)\)/);
    assert.match(css, /#memory-merge-modal \.memory-merge-modal[\s\S]*?width:\s*min\(900px,\s*calc\(100vw - 32px\)\)/);
    assert.match(css, /#memory-evaluations-modal #memory-evaluation-reset-btn\[hidden\][\s\S]*?display:\s*none !important/);
});

test('分页控件统一使用直接绑定的工作区组件，避免依赖全局点击委托', () => {
    const ui = read('client/chat/ui.js');
    const settings = read('client/chat/admin-settings-memory.js');
    const toolPolicy = read('client/chat/tool-policy.js');

    assert.match(ui, /function renderWorkspacePagination/);
    assert.match(ui, /button\.addEventListener\('click'/);
    assert.match(ui, /dataset\.workspacePaginationPage/);
    assert.match(ui, /Math\.min\(Math\.max/);
    assert.match(settings, /renderWorkspacePagination\?\.\(container/);
    assert.match(toolPolicy, /renderWorkspacePagination\?\.\(container/);
    assert.doesNotMatch(settings, /data-pagination-tab|data-pagination-page/);
    assert.doesNotMatch(toolPolicy, /data-pagination-tab|data-pagination-page/);
});

test('工具策略设置项与面板对齐为仅系统管理员专享契约', () => {
    const shell = read('client/chat/partials/settings/shell-start.html');
    const toolPolicyHtml = read('client/chat/partials/settings/tool-policy.html');
    const admin = read('client/chat/admin.js');
    const toolPolicyJs = read('client/chat/tool-policy.js');
    const mcpWorkbench = read('client/chat/mcp-workbench-main.js');

    const tabMatch = shell.match(/<button id="tab-tool-policy"[^>]*class="([^"]+)"/);
    assert.ok(tabMatch);
    const tabClasses = tabMatch[1].split(/\s+/);
    assert.ok(tabClasses.includes('super-admin-only'));
    assert.ok(!tabClasses.includes('admin-only'));

    const contentMatch = toolPolicyHtml.match(/<section id="tab-content-tool-policy"[^>]*class="([^"]+)"/);
    assert.ok(contentMatch);
    const contentClasses = contentMatch[1].split(/\s+/);
    assert.ok(contentClasses.includes('super-admin-only'));
    assert.ok(!contentClasses.includes('admin-only'));

    assert.match(admin, /const SUPER_ADMIN_ONLY_SETTINGS_TABS = new Set\(\['tool-policy'\]\)/);
    assert.match(admin, /SUPER_ADMIN_ONLY_SETTINGS_TABS\.has\(target\) && !isSuperAdminUser\(\)/);
    assert.match(toolPolicyJs, /if \(!isSuperAdminUser\(\)\) return;/);
    assert.match(mcpWorkbench, /isSuperAdminUser\(\) \? '<button[^>]*data-mcp-open-tool-policy/);
});

test('API 接入与全局权限选择器严格隔离，杜绝跨面板解冻非活跃 Tab', () => {
    const authJs = read('client/chat/auth.js');
    const adminJs = read('client/chat/admin.js');

    // loadApiKeys 必须作用于 #tab-content-keys 容器内，不能全局选择 .super-admin-only
    assert.match(authJs, /const\s+keysTab\s*=\s*document\.getElementById\(['"]tab-content-keys['"]\)/);
    assert.match(authJs, /keysTab\?\.querySelectorAll\(['"]\.super-admin-only['"]\)/);
    assert.doesNotMatch(authJs, /document\.querySelectorAll\s*\(\s*['"]\.super-admin-only['"]\s*\)/);

    // openAdmin 的 admin-only 与 super-admin-only 必须排除 .admin-tab-content 面板
    assert.match(adminJs, /\.admin-only:not\(\.admin-tab-content\)/);
    assert.match(adminJs, /\.super-admin-only:not\(\.admin-tab-content\)/);
});

test('长期记忆默认按每页 20 条、审计日志默认按每页 15 条分页', () => {
    const adminJs = read('client/chat/admin.js');
    const memoryJs = read('client/chat/admin-settings-memory.js');
    const statsJs = read('client/chat/stats.js');
    const settingsJs = read('client/chat/admin-settings.js');

    assert.match(adminJs, /memoriesLimit:\s*20/);
    assert.match(adminJs, /logsLimit:\s*15/);
    assert.match(memoryJs, /pageState\.memoriesLimit\s*\|\|\s*20/);
    assert.match(statsJs, /pageState\.logsLimit\s*\|\|\s*15/);
    assert.match(settingsJs, /tab === 'logs'/);
});

test('非管理员与非个人配置模型查看模型配置时向量生成与OCR等服务URL脱敏', () => {
    const settingsRoute = read('server/routes/settings.js');
    const modelsJs = read('client/chat/models.js');
    const knowledgeSummaryJs = read('client/chat/knowledge-retrieval-summary.js');
    const adminSettingsJs = read('client/chat/admin-settings.js');

    // 服务端路由对非超管返回脱敏后的 URL
    assert.match(settingsRoute, /if \(!isSuperAdmin\(req\.user\)\) \{/);
    assert.match(settingsRoute, /payload\.retrievalModelConfig = \{[\s\S]*?apiUrl: '\*\*\*\*\*\*\*\*'/);
    assert.match(settingsRoute, /payload\.ocrConfig = \{[\s\S]*?serviceUrl: payload\.ocrConfig\.serviceUrl \? '\*\*\*\*\*\*\*\*' : ''/);
    assert.match(settingsRoute, /payload\.rerankConfig = \{[\s\S]*?apiUrl: '\*\*\*\*\*\*\*\*'/);

    // 前端模型管理卡片对非个人配置脱敏显示
    assert.match(modelsJs, /canViewEmbeddingUrl = isSuperAdmin \|\| \(Boolean\(embedding\.isPersonal\) && embedding\.source\?\.url === 'user'\)/);
    const applicationServices = read('client/chat/application-services-settings.js');
    assert.match(applicationServices, /manager = isSuperAdminUser\(\)/);
    assert.match(applicationServices, /manager \? ocr\.serviceUrl/);
    assert.match(applicationServices, /'\*\*\*\*\*\*\*\*' : '未配置服务地址'/);

    // 知识库摘要提示脱敏
    assert.match(knowledgeSummaryJs, /canView = isSuperAdminUser\(\) \|\| \(Boolean\(embeddingConfig\?\.isPersonal\) && embeddingConfig\?\.source\?\.url === 'user'\)/);

    // 配置弹窗受控拦截
    assert.match(adminSettingsJs, /function openRetrievalModelConfigSection\(section\) \{\s*if \(!isSuperAdminUser\(\)\)/);
});

test('设置页侧栏导航分组标题左对齐、具备图标与键盘焦点样式，且窄屏横向展平不抖动', () => {
    const styles = read('client/chat/styles/admin/admin-layout.css');
    const adminJs = read('client/chat/admin.js');
    const shellStart = read('client/chat/partials/settings/shell-start.html');

    assert.match(styles, /\.admin-nav-group-label\s*\{[^}]*text-align:\s*left;/);
    assert.match(styles, /\.admin-nav-group:not\(\.hidden\)\s*~\s*\.admin-nav-group:not\(\.hidden\)/);
    assert.match(styles, /\.admin-nav-group:not\(\.admin-only\)\s*\+\s*\.admin-nav-group\.admin-only/);
    assert.match(styles, /\.admin-tab::before\s*\{[^}]*mask-image:/);
    assert.match(styles, /\.admin-tab:focus-visible\s*\{[^}]*outline:/);
    assert.doesNotMatch(styles, /\.admin-tab:hover\s*\{[^}]*padding-left:\s*15px/);
    assert.match(styles, /@media\s*\(max-width:\s*760px\)[\s\S]*?\.settings-workspace-view\s+\.admin-nav-group\s*\{[^}]*flex-direction:\s*row;/);
    assert.match(adminJs, /activeTabBtn\?\.scrollIntoView\?\./);

    // 管理员默认页「数据概览」位于侧栏最顶部，普通用户默认页「模型配置」位于首个非 admin-only 分组首项
    const tabIds = [...shellStart.matchAll(/<button id="tab-([^"]+)"/g)].map(m => m[1]);
    assert.equal(tabIds[0], 'ops', '管理员默认展示的数据概览应位于侧栏首项');
    assert.equal(tabIds[1], 'models', '普通用户默认展示的模型配置应位于首个普通用户可见分组首项');
    assert.equal(tabIds[tabIds.length - 1], 'logs', '审计日志保持在监控与审计分组末项');
});

test('长期记忆合并建议按待并入记忆去重且单组合并后原地更新不整页闪刷', () => {
    const { dedupeMemoryMergeSuggestions } = require('../server/services/long-term-memory/memory-quality');
    const deduped = dedupeMemoryMergeSuggestions([
        { score: 0.9, primary: { id: 1 }, duplicate: { id: 2 } },
        { score: 0.82, primary: { id: 2 }, duplicate: { id: 3 } },
        { score: 0.75, primary: { id: 1 }, duplicate: { id: 3 } },
        { score: 0.7, primary: { id: 4 }, duplicate: { id: 5 } }
    ], 10);
    assert.deepEqual(deduped.map(item => [item.primary.id, item.duplicate.id]), [[1, 2], [1, 3], [4, 5]]);

    const memoryUi = read('client/chat/admin-memory-ui.js');
    const memorySettings = read('client/chat/admin-settings-memory.js');
    const html = read('client/chat/partials/settings/memories.html');
    assert.match(html, /id="memory-merge-refresh"/);
    assert.match(memorySettings, /保留 #\$\{escapeHtml/);
    assert.match(memorySettings, /并入 #\$\{escapeHtml/);
    assert.match(memorySettings, />合并此组<\/button>/);
    assert.match(memoryUi, /已将记忆 #\$\{sourceId\} 并入 #\$\{targetId\}/);
    assert.doesNotMatch(memoryUi, /mergeMemoryPair[\s\S]*?openMemoryMergeSuggestionsModal/);
});


