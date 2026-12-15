const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('个人工作台后端 toRecentWork 对演示文稿与各类产物建立正确分类与目标 ID', () => {
    // We can simulate toRecentWork using the exported module or require the service
    const personalWorkbench = require('../server/services/personal-workbench');
    assert.ok(typeof personalWorkbench.getPersonalWorkbench === 'function');

    const serverCode = read('server/services/personal-workbench.js');
    assert.match(serverCode, /const isPresentation = artifactType === 'presentation' \|\| artifactType === 'ppt_master';/);
    assert.match(serverCode, /const isOfficialWriting = artifactType === 'official_writing';/);
    assert.match(serverCode, /kind:\s*linkedPresentationId \|\| artifactType === 'presentation' \? 'presentation' : kind/);
    assert.match(serverCode, /targetId/);
    assert.match(serverCode, /presentationId:\s*linkedPresentationId \|\| \(artifactType === 'presentation' \? targetId : undefined\)/);
    assert.match(serverCode, /title:\s*sanitizeWorkbenchText\(record\.title\) \|\| \(isPresentation \? '未命名演示文稿'/);
    assert.match(serverCode, /formatArtifactTypeLabel\(artifactType\)/);
});

test('个人工作台快捷入口允许展示 presentations（PPT制作）', () => {
    const { normalizeShortcuts } = require('../server/services/personal-workbench');
    const list = normalizeShortcuts(['presentations', 'official-writing', 'data-analysis']);
    assert.deepEqual(list, ['presentations', 'official-writing', 'data-analysis']);

    const clientCode = read('client/chat/personal-workbench.js');
    const catalog = read('server/services/app-availability.js');
    assert.match(catalog, /presentations:\s*\{\s*name:\s*'PPT 制作'/);
    assert.match(clientCode, /shortcutOptions\(\)\.some\(option => option\.id === key\)[^\n]*openAppsWorkbench\?\.\(\{ app: key \}\)/);
});

test('继续工作区域各类条目具备精准分流：未命名演示文稿直达 PPT 编辑器，不进入任务活动抽屉', () => {
    const clientCode = read('client/chat/personal-workbench.js');

    // 验证渲染时挂载属性
    assert.match(clientCode, /const isPpt = kind === 'presentation' \|\| artifactType === 'presentation' \|\| artifactType === 'ppt_master';/);
    assert.match(clientCode, /row\.dataset\.personalRecentKind = kind;/);
    assert.match(clientCode, /row\.dataset\.personalRecentArtifactType = artifactType;/);
    assert.match(clientCode, /row\.dataset\.personalRecentTargetId = item\.targetId;/);
    assert.match(clientCode, /row\.dataset\.personalRecentRunId = item\.runId;/);

    // 验证点击分流逻辑
    assert.match(clientCode, /async function handleRecentWork\(button\)/);

    // 1. 会话：展开侧边栏并切换会话
    assert.match(clientCode, /if \(kind === 'session' && id\) \{[\s\S]*?selectSession\?\.\(id/);

    // 2. 演示文稿：优先匹配，绝不被后面的 runId 捕获进任务面板
    assert.match(clientCode, /if \(kind === 'presentation' \|\| artifactType === 'presentation'\) \{\s*return window\.Pivot\.moduleApi\('workspaces\.navigation'\)\.openAppsWorkbench\?\.\(\{\s*app:\s*'presentations',\s*presentationId:\s*targetId\s*\}\);\s*\}/);

    // 公文使用服务端绑定的稳定文档标识；无绑定的历史产物保留查看入口。
    assert.match(clientCode, /if \(artifactType === 'official_writing'\) \{[\s\S]*?const documentId = button\.dataset\.personalRecentDocumentId;[\s\S]*?docId:\s*documentId/);
    assert.match(clientCode, /if \(!documentId\) return window\.Pivot\.moduleApi\('agent\.artifacts'\)\?\.openVersions\?\.\(id\)/);

    // 思维导图产物进入独立应用并保留同一产物标识。
    assert.match(clientCode, /if \(artifactType === 'mindmap'\)[\s\S]*?openAppsWorkbench\?\.\(\{ app: 'mindmaps', artifactId \}\)/);

    // 5. 带 runId 或 run 类型：进入任务详情
    assert.match(clientCode, /if \(runId \|\| \(kind === 'run' && id\)\) \{/);

    // 6. 普通 artifact：优先通过 openAgentArtifact 唤起产物详情与版本抽屉，无产物 ID 时保底打开已完成任务
    assert.match(clientCode, /if \(kind === 'artifact'\) \{\s*const artifactId = targetId \|\| id;\s*if \(artifactId\) \{/);
});

test('应用中心及 PPT 工作台完整透传并响应 presentationId 唤起', () => {
    const ragCode = read('client/chat/apps-workbench-rag.js');
    const coreCode = read('client/chat/apps-workbench-core.js');
    const pptCode = read('client/chat/apps-workbench-presentations.js');
    const libraryCode = read('client/chat/apps-workbench-presentations-library.js');

    // apps-workbench-rag 透传 options（含 presentationId）与 docId，并等待 PPT 挂载与打开完成
    assert.match(ragCode, /targetApp === 'presentations'/);
    assert.match(ragCode, /await showPresentationsAppFromRegistry\(options(?:,|\))/);
    assert.match(ragCode, /switchOfficialWritingDoc\(options\.docId/);

    // apps-workbench-core 透传 options 到模块
    assert.match(coreCode, /async function showPresentationsAppFromRegistry\(options = \{\}(?:,|\))/);
    assert.match(coreCode, /presentations\.showPresentationsApp\((?:options|\{\s*\.\.\.options)/);

    // PPT 工作台原生接受 options 并直接打开对应文稿
    assert.match(pptCode, /async function showPresentationsApp\(options = \{\}\)/);
    assert.match(pptCode, /openRequestedDocument\(options/);
    assert.match(libraryCode, /if \(options\?\.presentationId\) await openPresentation\(options\.presentationId\);/);
    assert.match(libraryCode, /if \(options\?\.masterTaskId\) \{\s*await window\.Pivot\.moduleApi\('apps\.presentations\.master'\)\.openDraft\(options\.masterTaskId, null, 'editor', \{ preferEditor: true \}\);/);
});

test('继续工作点击 ppt_master 演示文稿直达 PPT 工作台，通用产物弹窗展示结构化交付概览而非原始 JSON', () => {
    const serverCode = read('server/services/personal-workbench.js');
    const clientCode = read('client/chat/personal-workbench.js');
    const masterCode = read('client/chat/apps-workbench-presentation-master.js');
    const previewCode = read('client/chat/apps-workbench-presentation-document-preview.js');
    const artifactCode = read('client/chat/agent-artifacts.js');
    const artifactCss = read('client/chat/styles/workspaces/agent/agent-run-dag-artifacts.css');

    // 后端提取并校验 ppt_master 的 taskId，前端透传 masterTaskId 直达 PPT 工作台
    assert.match(serverCode, /if \(artifactType === 'ppt_master'\) \{[\s\S]*?JSON\.parse\(record\.content \|\| '\{\}'\)\.taskId/);
    assert.match(serverCode, /masterTaskId:\s*artifactType === 'ppt_master' \? masterTaskId \|\| undefined : undefined/);
    assert.match(clientCode, /if \(item\.masterTaskId\) row\.dataset\.personalRecentMasterTaskId = item\.masterTaskId;/);
    assert.match(clientCode, /if \(artifactType === 'ppt_master'\) \{[\s\S]*?openAppsWorkbench\?\.\(\{\s*app:\s*'presentations',\s*masterTaskId\s*\}\)/);
    assert.match(masterCode, /async function openDraft\(id, trigger, view = 'editor', options = \{\}\)/);
    assert.match(masterCode, /const fromLibrary = isLibraryTrigger\(trigger\) \|\| options\?\.preferEditor === true;/);
    assert.match(previewCode, /if \(action === 'details'\) trigger\?\.focus\?\.\(\);/);

    // 通用产物弹窗为 ppt_master / presentation 展示只读结构化交付概览并隐藏原始纯文本编辑表单
    assert.match(artifactCode, /function renderStructuredPresentationArtifact\(modal, artifact, parsed\)/);
    assert.match(artifactCode, /function renderStructuredArtifactView\(modal, artifact, parsed\)/);
    assert.match(artifactCode, /data-artifact-open-ppt-master=/);
    assert.match(artifactCode, /data-artifact-open-ppt-native=/);
    assert.match(artifactCode, /data-artifact-open-official-doc=/);
    assert.match(artifactCode, /data-artifact-switch-tab="renditions"/);
    assert.match(artifactCode, /if \(standardForm\) standardForm\.hidden = isStructuredView;/);
    assert.match(artifactCss, /#agent-artifact-modal\[data-artifact-structured="true"\] \.agent-artifact-standard-form/);
    assert.match(artifactCss, /\.agent-artifact-ir-table-wrap/);
    assert.match(serverCode, /if \(isNativePresentation\) \{[\s\S]*?JSON\.parse\(record\.content \|\| '\{\}'\)\.documentId/);
    assert.match(serverCode, /const isOfficialArtifact = isOfficialWriting \|\| \/\^official_\[a-z0-9_-\]\+\$\/i\.test\(artifactType\);/);
    assert.match(clientCode, /if \(artifactType === 'presentation_native'\) \{[\s\S]*?nativeDocumentId/);
    assert.match(clientCode, /if \(\/\^official_\[a-z0-9_-\]\+\$\/i\.test\(artifactType \|\| ''\)\)/);
});

test('agent-artifacts 弹窗渲染 ppt_master 与普通文本产物的真实运行时行为', async () => {
    const vm = require('node:vm');
    const artifactCode = read('client/chat/agent-artifacts.js');

    const makeEl = (tag = 'div') => {
        const listeners = new Map();
        const classSet = new Set();
        const el = {
            tagName: tag.toUpperCase(),
            id: '',
            className: '',
            dataset: {},
            hidden: false,
            textContent: '',
            innerHTML: '',
            value: '',
            children: [],
            classList: {
                add: (...names) => names.forEach(n => classSet.add(n)),
                remove: (...names) => names.forEach(n => classSet.delete(n)),
                toggle: (name, force) => {
                    const next = force === undefined ? !classSet.has(name) : Boolean(force);
                    if (next) classSet.add(name); else classSet.delete(name);
                    return next;
                },
                contains: name => classSet.has(name)
            },
            addEventListener: (type, fn) => listeners.set(type, [...(listeners.get(type) || []), fn]),
            clearListeners: () => listeners.clear(),
            click: () => (listeners.get('click') || []).forEach(fn => fn({ target: el })),
            appendChild: child => { el.children.push(child); return child; },
            querySelector: selector => el._selectors?.get(selector) || null,
            querySelectorAll: selector => el._allSelectors?.get(selector) || []
        };
        return el;
    };

    const structuredView = makeEl('div');
    const standardForm = makeEl('div');
    const openBtn = makeEl('button');
    const openNativeBtn = makeEl('button');
    const openOfficialBtn = makeEl('button');
    const switchBtn = makeEl('button');
    const renditionsTab = makeEl('button');
    let switchedToRenditions = false;
    renditionsTab.addEventListener('click', () => { switchedToRenditions = true; });
    structuredView.querySelector = selector => {
        if (selector === '[data-artifact-open-ppt-master]') return structuredView.innerHTML.includes('data-artifact-open-ppt-master=') ? openBtn : null;
        if (selector === '[data-artifact-open-ppt-native]') return structuredView.innerHTML.includes('data-artifact-open-ppt-native=') ? openNativeBtn : null;
        if (selector === '[data-artifact-open-official-doc]') return structuredView.innerHTML.includes('data-artifact-open-official-doc=') ? openOfficialBtn : null;
        if (selector === '[data-artifact-switch-tab]') return structuredView.innerHTML.includes('data-artifact-switch-tab=') ? switchBtn : null;
        return null;
    };
    const innerModal = makeEl('div');
    const titleEl = makeEl('h3');
    const badgeEl = makeEl('span');
    const tabStudioLabel = makeEl('span');
    const iconEl = makeEl('div');
    const descEl = makeEl('p');
    const contentEl = makeEl('textarea');
    const versionsCount = makeEl('span');
    const noteEl = makeEl('input');
    const diffEl = makeEl('div');
    const annoTarget = makeEl('input');
    const annoNote = makeEl('textarea');
    const annoAdd = makeEl('button');
    const saveBtn = makeEl('button');
    const versionList = makeEl('div');
    const renditionList = makeEl('div');
    const annoList = makeEl('div');
    const modal = makeEl('div');
    modal.id = 'agent-artifact-modal';
    modal._selectors = new Map([
        ['#agent-artifact-structured-view', structuredView],
        ['.agent-artifact-standard-form', standardForm],
        ['.agent-artifact-modal', innerModal],
        ['#agent-artifact-title', titleEl],
        ['#agent-artifact-type-badge', badgeEl],
        ['#agent-artifact-tab-studio-label', tabStudioLabel],
        ['#agent-artifact-icon', iconEl],
        ['#agent-artifact-desc', descEl],
        ['#agent-artifact-content', contentEl],
        ['#agent-artifact-versions-count', versionsCount],
        ['#agent-artifact-note', noteEl],
        ['#agent-artifact-diff', diffEl],
        ['#agent-artifact-annotation-target', annoTarget],
        ['#agent-artifact-annotation-note', annoNote],
        ['#agent-artifact-annotation-add', annoAdd],
        ['#agent-artifact-save-version', saveBtn],
        ['#agent-artifact-version-list', versionList],
        ['#agent-artifact-rendition-list', renditionList],
        ['#agent-artifact-annotation-list', annoList],
        ['.agent-artifact-tab[data-tab="renditions"]', renditionsTab]
    ]);
    modal._allSelectors = new Map([
        ['.agent-artifact-tab', []],
        ['.agent-artifact-tab-pane', []]
    ]);

    const openedWorkbenches = [];
    let currentPayload = null;
    const exposed = {};
    const sandbox = {
        API_BASE: '/api',
        agentEscape: v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
        formatDateToCN: v => String(v ?? ''),
        showToast: () => {},
        PivotSafeHtml: {
            setHtml: (el, html) => {
                el.innerHTML = String(html || '');
                if (el === structuredView) {
                    [openBtn, openNativeBtn, openOfficialBtn, switchBtn].forEach(btn => btn.clearListeners());
                    const taskMatch = /data-artifact-open-ppt-master="([^"]+)"/.exec(el.innerHTML);
                    if (taskMatch) openBtn.dataset.artifactOpenPptMaster = taskMatch[1];
                    const nativeMatch = /data-artifact-open-ppt-native="([^"]+)"/.exec(el.innerHTML);
                    if (nativeMatch) openNativeBtn.dataset.artifactOpenPptNative = nativeMatch[1];
                    const officialMatch = /data-artifact-open-official-doc="([^"]+)"/.exec(el.innerHTML);
                    if (officialMatch) openOfficialBtn.dataset.artifactOpenOfficialDoc = officialMatch[1];
                    const tabMatch = /data-artifact-switch-tab="([^"]+)"/.exec(el.innerHTML);
                    if (tabMatch) switchBtn.dataset.artifactSwitchTab = tabMatch[1];
                }
            }
        },
        document: {
            getElementById: id => (id === 'agent-artifact-modal' ? modal : null),
            createElement: makeEl,
            body: { appendChild: () => {} },
            addEventListener: () => {}
        },
        window: {
            Pivot: {
                moduleApi: name => name === 'workspaces.navigation'
                    ? { openAppsWorkbench: opts => openedWorkbenches.push(opts) }
                    : {},
                exposeModule: (name, api) => { exposed[name] = api; },
                legacy: {}
            }
        },
        apiFetch: async url => ({
            ok: true,
            json: async () => (url.split('?')[0].endsWith('/versions') ? currentPayload : { data: [], annotations: [] })
        })
    };
    vm.runInNewContext(artifactCode, sandbox);

    // 1. ppt_master 产物：隐藏纯文本编辑表单，展示结构化交付概览并支持直达 PPT 工作台
    currentPayload = {
        artifact: {
            id: 42,
            type: 'ppt_master',
            title: '离线机房 AI 运行环境部署测试',
            current_version: 1,
            content: JSON.stringify({
                engine: 'ppt-master',
                taskId: 'tooltask_ICNJ-FDx33n6hkGw1pAUjiuM7a7B96_K',
                operation: 'generate',
                checks: { status: 'passed', slideCount: 8, checkedValues: 32 },
                productionProfile: { consumptionMode: 'presentation', minimumBodyFontPt: 18 }
            })
        },
        versions: [{ id: 1, version: 1, note: 'PPT Master 完整制作引擎产物', created_at: '2026-12-10 18:00:00' }]
    };
    await exposed['agent.artifacts'].openVersions(42);
    assert.equal(modal.dataset.artifactStructured, 'true');
    assert.equal(standardForm.hidden, true);
    assert.equal(structuredView.hidden, false);
    assert.equal(badgeEl.textContent, 'PPT 演示文稿');
    assert.equal(tabStudioLabel.textContent, '交付概览');
    assert.match(structuredView.innerHTML, /8 页/);
    assert.match(structuredView.innerHTML, /已通过核验/);
    assert.match(structuredView.innerHTML, /在 PPT 工作台打开/);

    switchBtn.click();
    assert.equal(switchedToRenditions, true);
    openBtn.click();
    assert.equal(modal.classList.contains('hidden'), true);
    assert.deepEqual(JSON.parse(JSON.stringify(openedWorkbenches)), [{ app: 'presentations', masterTaskId: 'tooltask_ICNJ-FDx33n6hkGw1pAUjiuM7a7B96_K' }]);

    // 2. Document IR v1（如资金交易分析报告）：渲染为结构化可读文档预览与表格，隐藏原始 JSON 表单并转义 XSS
    currentPayload = {
        artifact: {
            id: 44,
            type: 'document',
            title: '资金交易分析报告',
            current_version: 1,
            content: JSON.stringify({
                ir_version: '1',
                doc_type: 'report',
                meta: { title: '资金交易分析报告', subtitle: '分析编号 job-1001' },
                blocks: [
                    { type: 'heading', level: 1, text: '资金交易分析报告' },
                    { type: 'paragraph', text: '源记录 15 行；纳入 14 行；<script>alert(1)</script>' },
                    { type: 'heading', level: 2, text: '币种收支概览' },
                    { type: 'table', header: ['币种', '收入', '支出'], rows: [['CNY', '87400.75', '144120.50']] },
                    { type: 'list', ordered: true, items: ['口径说明一', '口径说明二'] }
                ]
            })
        },
        versions: [{ id: 3, version: 1, note: '资金分析生成', created_at: '2026-12-10 18:00:00' }]
    };
    await exposed['agent.artifacts'].openVersions(44);
    assert.equal(modal.dataset.artifactStructured, 'true');
    assert.equal(standardForm.hidden, true);
    assert.equal(structuredView.hidden, false);
    assert.equal(badgeEl.textContent, '分析报告');
    assert.equal(tabStudioLabel.textContent, '文档预览');
    assert.match(structuredView.innerHTML, /币种收支概览/);
    assert.match(structuredView.innerHTML, /<table class="data-table agent-artifact-ir-table">/);
    assert.match(structuredView.innerHTML, /87400\.75/);
    assert.doesNotMatch(structuredView.innerHTML, /<script>/);

    // 3. presentation_native 与 official_* 产物：展示概览卡片并可直达对应工作台
    openedWorkbenches.length = 0;
    currentPayload = {
        artifact: {
            id: 45,
            type: 'presentation_native',
            title: '年度汇报原稿',
            current_version: 1,
            content: JSON.stringify({ documentId: 'native_doc_9', version: 2, mode: 'video', report: { slideCount: 10, durationSeconds: 95 } })
        },
        versions: [{ id: 4, version: 1, note: '原稿视频交付', created_at: '2026-12-10 18:00:00' }]
    };
    await exposed['agent.artifacts'].openVersions(45);
    assert.equal(badgeEl.textContent, 'PPT 原稿交付');
    assert.equal(standardForm.hidden, true);
    openNativeBtn.click();
    assert.deepEqual(JSON.parse(JSON.stringify(openedWorkbenches)), [{ app: 'presentations', nativeDocumentId: 'native_doc_9', title: '年度汇报原稿' }]);

    openedWorkbenches.length = 0;
    currentPayload = {
        artifact: {
            id: 46,
            type: 'official_draft01',
            title: '关于推进重点工作的通知',
            current_version: 1,
            content: JSON.stringify({ documentId: 'doc_off_77' })
        },
        versions: [{ id: 5, version: 1, note: '对话公文初稿', created_at: '2026-12-10 18:00:00' }]
    };
    await exposed['agent.artifacts'].openVersions(46);
    assert.equal(badgeEl.textContent, '公文');
    assert.equal(standardForm.hidden, true);
    openOfficialBtn.click();
    assert.deepEqual(JSON.parse(JSON.stringify(openedWorkbenches)), [{ app: 'official-writing', docId: 'doc_off_77' }]);

    // 4. 普通文本产物：保持纯文本编辑表单可见并隐藏结构化概览
    currentPayload = {
        artifact: { id: 43, type: 'summary', title: '会议纪要', current_version: 1, content: '正文内容' },
        versions: [{ id: 2, version: 1, note: '初版', created_at: '2026-12-10 18:00:00' }]
    };
    await exposed['agent.artifacts'].openVersions(43);
    assert.equal(modal.dataset.artifactStructured, 'false');
    assert.equal(standardForm.hidden, false);
    assert.equal(structuredView.hidden, true);
    assert.equal(badgeEl.textContent, '摘要文档');
    assert.equal(tabStudioLabel.textContent, '内容编辑');
    assert.equal(contentEl.value, '正文内容');

    let pagination;
    sandbox.window.Pivot.legacy.renderWorkspacePagination = (id, options) => { pagination = options; };
    currentPayload = { ...currentPayload, total: 21, page: 1, limit: 20 };
    await exposed['agent.artifacts'].openVersions(43);
    assert.equal(pagination.total, 21);
    contentEl.value = '未保存的编辑';
    noteEl.value = '本次修订';
    const requested = [];
    sandbox.apiFetch = async url => {
        requested.push(url);
        return { ok: true, json: async () => ({ versions: [{ id: 8, version: 1, note: '最初版本' }], page: 2, total: 21 }) };
    };
    await pagination.onPageChange(2);
    assert.equal(requested.length, 1);
    assert.match(requested[0], /versions\?view=history&page=2/);
    assert.equal(pagination.page, 2);
    assert.match(versionList.innerHTML, /最初版本/);
    assert.equal(contentEl.value, '未保存的编辑');
    assert.equal(noteEl.value, '本次修订');
});
