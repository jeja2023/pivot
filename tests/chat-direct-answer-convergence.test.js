'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const express = require('express');

const { readTypedEnv } = require('../server/config/env-registry');
const { RUNTIME_SETTING_DEFINITION_BY_KEY, RUNTIME_SETTING_KEYS } = require('../server/services/runtime-settings-defs');
const { decideAutomaticChatExecution } = require('../server/services/chat-auto-execution-handler');
const { requiresKnowledgeRetrieval } = require('../server/services/semantic-router');
const { buildChatRequestState } = require('../server/services/chat-preflight');
const { registerAgentTaskDraftRoutes } = require('../server/routes/agent-task-drafts-routes');
const { createChatRouter } = require('../server/routes/chat');
const { getChatTaskFeed } = require('../server/services/chat-task-feed');

const readClient = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function listen(app) {
    return new Promise(resolve => {
        const server = http.createServer(app);
        server.listen(0, '127.0.0.1', () => resolve({
            port: server.address().port,
            close: () => new Promise(done => server.close(done))
        }));
    });
}

function requestJson(port, method, urlPath, body = null) {
    return new Promise((resolve, reject) => {
        const payload = body === null ? null : JSON.stringify(body);
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path: urlPath,
            method,
            headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}
        }, res => {
            let raw = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { raw += chunk; });
            res.on('end', () => {
                let parsed = null;
                try { parsed = JSON.parse(raw); } catch (_) {}
                resolve({ status: res.statusCode, body: parsed, raw });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

test('默认配置收敛：普通对话自动转任务默认关闭，专用应用总开关保持开启', () => {
    assert.equal(readTypedEnv('PIVOT_CHAT_AUTO_EXECUTION_ENABLED', {}), false);
    assert.equal(RUNTIME_SETTING_DEFINITION_BY_KEY[RUNTIME_SETTING_KEYS.chatAutoExecutionEnabled].defaultValue, 0);
    assert.equal(RUNTIME_SETTING_DEFINITION_BY_KEY[RUNTIME_SETTING_KEYS.chatAgentExecutionEnabled].defaultValue, 1);
});

test('硬指标验收：普通发送不创建通用任务且零意图模型调用，专用应用与任务控制继续可用', async () => {
    const user = { id: 42 };
    let intentModelCalls = 0;
    let historyReads = 0;
    const sseEvents = [];

    const prompts = [
        '帮我分析上周销售数据并整理成管理报告',
        '我们公司婚假有几天？',
        '帮我核对项目进度并列出一份本周推进清单'
    ];
    for (const prompt of prompts) {
        const decision = await decideAutomaticChatExecution({
            user,
            userId: user.id,
            sessionId: 'direct-chat-session',
            userMessageId: 101,
            chatMode: 'normal',
            agentExecutionAllowed: true,
            autoExecutionEnabled: false,
            modelContent: prompt,
            modelCfg: { id: 7 },
            writeSse: payload => sseEvents.push(payload),
            sessionsRepository: { listMessages: async () => { historyReads += 1; return []; } }
        }, {
            getConversationTasks: async () => { throw new Error('普通直答不应查询历史任务'); },
            retrieveLongTermMemories: async () => { throw new Error('普通直答不应在前置意图阶段查询记忆'); },
            getChatCapabilityAvailability: async () => { throw new Error('普通直答不应加载工具目录'); },
            resolveChatIntent: async () => { intentModelCalls += 1; throw new Error('普通直答不应调用任务意图模型'); }
        });
        assert.equal(decision.action, 'direct_answer', prompt);
        assert.equal(decision.reasonCode, 'direct_chat_only', prompt);
        assert.equal(decision.modelCalls, 0, prompt);
    }
    assert.equal(intentModelCalls, 0, '普通发送调用任务意图模型数必须为 0');
    assert.equal(historyReads, 0, '普通发送不应在意图前置阶段重复读取历史');
    assert.equal(sseEvents.some(item => String(item).includes('正在理解任务并安排处理')), false);
    const chatEngine = fs.readFileSync(path.join(__dirname, '..', 'client', 'chat', 'engine.js'), 'utf8');
    assert.doesNotMatch(chatEngine, /正在准备回答/);

    // 已退役的聊天内应用模式（presentation/mindmaps/official-writing/ocr/pdf-tools）均收敛为普通直答且零意图调用
    for (const legacyMode of ['presentation', 'mindmaps', 'official-writing', 'ocr', 'pdf-tools']) {
        const reqState = buildChatRequestState({
            body: { content: '按这份材料执行专用应用任务', chatMode: legacyMode, sessionId: 'direct-chat-session' },
            user
        });
        assert.equal(reqState.chatMode, 'normal', legacyMode);
        const appDecision = await decideAutomaticChatExecution({
            user,
            userId: user.id,
            sessionId: 'direct-chat-session',
            userMessageId: 102,
            chatMode: legacyMode,
            agentExecutionAllowed: true,
            autoExecutionEnabled: false,
            modelContent: '按这份材料执行专用应用任务',
            modelCfg: { id: 7 },
            sessionsRepository: { listMessages: async () => [] }
        }, {
            resolveChatIntent: async () => { throw new Error('已退役应用模式不应走任务意图模型'); }
        });
        assert.equal(appDecision.action, 'direct_answer', legacyMode);
        assert.equal(appDecision.modelCalls, 0, legacyMode);
    }

    // 停止任务与长期记忆控制指令仍保持生效
    const stopDecision = await decideAutomaticChatExecution({
        user,
        userId: user.id,
        sessionId: 'direct-chat-session',
        userMessageId: 103,
        chatMode: 'normal',
        agentExecutionAllowed: true,
        autoExecutionEnabled: false,
        modelContent: '停止当前任务',
        modelCfg: { id: 7 },
        sessionsRepository: { listMessages: async () => [] }
    });
    assert.equal(stopDecision.action, 'control');
});

test('跳过意图模型后，常见企业制度与假期报销问法仍命中知识库检索规则与必要证据校验', () => {
    const { buildStructuredTaskState } = require('../server/services/structured-task-state');
    for (const prompt of [
        '我们公司婚假有几天？',
        '出差住宿怎么报销',
        '公司团建预算是多少',
        '年假怎么休，适用什么标准？',
        '请根据知识库说明采购审批流程'
    ]) {
        assert.equal(requiresKnowledgeRetrieval(prompt), true, prompt);
        assert.equal(buildStructuredTaskState({ prompt }).evidenceNeeds.includes('knowledge_base'), true, prompt);
    }
    for (const prompt of [
        '你好',
        '帮我润色下面这段发言稿',
        '请介绍机器学习的基本概念',
        '起草一份内部报销制度模板'
    ]) {
        assert.equal(requiresKnowledgeRetrieval(prompt), false, prompt);
    }
    assert.equal(buildStructuredTaskState({ prompt: '请介绍机器学习的基本概念' }).evidenceNeeds.includes('knowledge_base'), false);
    assert.equal(buildStructuredTaskState({ prompt: '公司团建预算是多少，不检索知识库' }).evidenceNeeds.includes('knowledge_base'), false);
});

test('关闭路由或开启观察模式时，聊天能力、显式任务与旧草案接口使用同一准入策略', async t => {
    const { setAppSettingAsync, getAppSettingRowAsync, deleteAppSettingAsync } = require('../server/services/app-settings');
    const { getChatAgentRuntimeConfig } = require('../server/services/runtime-settings');
    const keys = [RUNTIME_SETTING_KEYS.chatAgentExecutionEnabled, RUNTIME_SETTING_KEYS.chatAutoExecutionEnabled];
    const original = await Promise.all(keys.map(key => getAppSettingRowAsync(key)));
    for (const key of keys) await setAppSettingAsync(key, '1');
    t.after(async () => {
        for (const [index, key] of keys.entries()) {
            const row = original[index];
            if (row) await setAppSettingAsync(key, row.value, { updatedAt: row.updated_at, updatedBy: row.updated_by });
            else await deleteAppSettingAsync(key);
        }
    });
    const app = express();
    app.use(express.json());
    const authMiddleware = (req, _res, next) => {
        req.user = { id: 7, role: 'user' };
        req.log = { info() {}, warn() {}, error() {} };
        next();
    };
    const automationGuard = (_req, _res, next) => next();

    app.use('/api', createChatRouter({
        authMiddleware,
        chatLimiter: (_req, _res, next) => next(),
        logAction: () => {},
        agentExecutionEnabled: () => getChatAgentRuntimeConfig().agentExecutionEnabled,
        autoExecutionEnabled: () => getChatAgentRuntimeConfig().autoExecutionEnabled
    }));
    const draftRouter = express.Router();
    registerAgentTaskDraftRoutes(draftRouter, {
        authMiddleware,
        automationGuard,
        logAction: () => {},
        createAgentRun: async () => { throw new Error('不应创建通用任务'); }
    });
    app.use('/api', draftRouter);

    const server = await listen(app);
    const envKeys = ['PIVOT_CHAT_AUTO_ROUTE_ENABLED', 'PIVOT_CHAT_ROUTE_SHADOW_MODE'];
    const originalEnv = envKeys.map(key => process.env[key]);
    try {
        assert.equal(getChatAgentRuntimeConfig().autoExecutionEnabled, true);
        for (const [routeEnabled, shadow] of [['false', 'false'], ['true', 'true']]) {
            process.env[envKeys[0]] = routeEnabled;
            process.env[envKeys[1]] = shadow;
            const cap = await requestJson(server.port, 'GET', '/api/chat/capabilities');
            assert.equal(cap.status, 200);
            assert.equal(cap.body.agentExecutionEnabled, true);
            assert.equal(cap.body.chatGenericAgentEnabled, false);
            assert.deepEqual(cap.body.modes, ['normal']);

            const agentChat = await requestJson(server.port, 'POST', '/api/chat', {
                sessionId: 's1',
                modelId: 1,
                content: '帮我自动执行一个多步骤任务',
                chatMode: 'agent'
            });
            assert.equal(agentChat.status, 200);
            assert.match(agentChat.raw, /AGENT_EXECUTION_DISABLED/);
            assert.match(agentChat.raw, /聊天内通用任务入口已收口/);

            for (const [method, endpoint] of [
                ['POST', '/api/agents/task-drafts'],
                ['PATCH', '/api/agents/task-drafts/draft-1'],
                ['POST', '/api/agents/task-drafts/draft-1/approve'],
                ['POST', '/api/agents/task-drafts/draft-1/start']
            ]) {
                const resp = await requestJson(server.port, method, endpoint, { sessionId: 's1', goal: '整理材料并发送' });
                assert.equal(resp.status, 403, `${method} ${endpoint}`);
                assert.equal(resp.body?.code, 'CHAT_GENERIC_AGENT_DISABLED', `${method} ${endpoint}`);
            }
        }
    } finally {
        envKeys.forEach((key, index) => {
            if (originalEnv[index] === undefined) delete process.env[key];
            else process.env[key] = originalEnv[index];
        });
        await server.close();
    }
});

test('对话指标返回接口实际采用的统计范围和天数', async () => {
    const { registerChatAuxiliaryRoutes } = require('../server/routes/chat/auxiliary');
    const router = express.Router();
    const app = express();
    registerChatAuxiliaryRoutes(router, {
        authMiddleware: (req, _res, next) => {
            req.user = { id: 7, role: 'admin', username: req.query.testSuper === 'yes' ? 'admin' : 'manager' };
            next();
        }
    });
    app.use('/api', router);
    const server = await listen(app);
    try {
        const manager = await requestJson(server.port, 'GET', '/api/chat/execution-metrics?scope=organization');
        assert.equal(manager.status, 200);
        assert.equal(manager.body.scope, 'self');
        assert.equal(manager.body.days, 30);
        const admin = await requestJson(server.port, 'GET', '/api/chat/execution-metrics?scope=organization&testSuper=yes&days=200');
        assert.equal(admin.status, 200);
        assert.equal(admin.body.scope, 'organization');
        assert.equal(admin.body.days, 90);
    } finally {
        await server.close();
    }
});

test('失败任务转普通问答重试：快照透出原用户消息 ID、预检保留来源且前端正确触发重答', async () => {
    const feed = await getChatTaskFeed('run-failed-1', { id: 7 }, {}, {
        repository: {
            getTaskSnapshot: async () => ({
                id: 'run-failed-1',
                user_id: 7,
                session_id: 'sess-9',
                title: '整理季度汇总',
                status: 'failed',
                final_answer: '',
                error_message: '工具校验未通过',
                run_mode: 'standard',
                created_at: '2026-12-07 20:00:00',
                updated_at: '2026-12-07 20:01:00',
                event_seq: 0,
                message_id: '88',
                user_message_id: '77',
                has_events: false,
                has_tool_events: false
            }),
            listTaskEvents: async () => [],
            listLegacySteps: async () => [],
            listTaskArtifacts: async () => [],
            listActiveTaskOperations: async () => []
        },
        inspectRunKnowledgeAccess: async () => ({ current: true }),
        resolveTenantContext: async () => ({ resolvable: false, tenantId: null })
    });
    assert.equal(feed.run.messageId, 88);
    assert.equal(feed.run.userMessageId, 77);

    const reqState = buildChatRequestState({
        user: { id: 7 },
        body: {
            sessionId: 'sess-9',
            modelId: 1,
            regenerate: true,
            regenerateMessageId: 77,
            continuationKind: 'task_fallback_direct',
            chatMode: 'normal'
        }
    });
    assert.equal(reqState.continuationKind, 'task_fallback_direct');
    assert.equal(reqState.regenerate, true);
    assert.equal(reqState.regenerateMessageId, 77);

    // 验证前端任务建议卡在通用任务收口时彻底不显示，且失败任务卡提供「改用普通问答重试」并走 regenerate
    const modules = {};
    const legacy = {
        sendMessage: async options => {
            legacy.lastSendOptions = options;
        }
    };
    const fakeDocument = {
        activeElement: null,
        body: { classList: { add() {}, remove() {} }, appendChild() {} },
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {},
        getElementById: () => ({ value: '/task 整理上周汇报材料' })
    };
    const sandbox = {
        window: {
            Pivot: {
                exposeModule: (name, api) => { modules[name] = api; },
                moduleApi: name => modules[name] || {},
                legacy
            },
            addEventListener() {}
        },
        document: fakeDocument,
        currentSessionId: 'sess-9',
        escapeCodeHtml: s => String(s),
        escapeAttrValue: s => String(s),
        PivotSafeHtml: { setHtml(el, html) { el.innerHTML = html; } },
        showToast() {},
        apiFetch: async () => ({ ok: true, json: async () => ({}) }),
        API_BASE: '/api',
        Date, Math, Number, String, Array, Object, Set, Map, RegExp, JSON, Error, Promise, setTimeout, clearTimeout
    };
    modules['chat.inputMenu'] = {
        isAgentExecutionEnabled: () => true,
        isChatGenericAgentEnabled: () => false
    };
    modules['chat.generations'] = { busy: () => false };
    modules['chat.tasks'] = { renderEntry() {} };

    vm.runInNewContext(readClient('client/chat/chat-task-state.js'), sandbox);
    vm.runInNewContext(readClient('client/chat/chat-task-render.js'), sandbox);
    vm.runInNewContext(readClient('client/chat/chat-task-actions.js'), sandbox);
    vm.runInNewContext(readClient('client/chat/chat-task-suggestion.js'), sandbox);

    // 任务建议卡与 /task 快捷入口应处于关闭状态
    const mockMsgEl = { isConnected: true, querySelector: () => null, insertBefore() { throw new Error('不应插入任务建议卡'); } };
    assert.equal(modules['chat.taskSuggestion'].showForResponse({
        messageContent: mockMsgEl,
        goal: '请帮我汇总上周数据并生成一份完整的汇报报告',
        sessionId: 'sess-9'
    }), null);
    assert.equal(await modules['chat.taskSuggestion'].promoteFromInput(), false);

    // 失败任务卡应渲染「改用普通问答重试」，点击后精准复用原用户消息 ID 以普通问答重答
    const panel = {
        dataset: {},
        innerHTML: '',
        querySelector: () => null,
        querySelectorAll: () => [],
        contains: () => false
    };
    const entry = {
        runId: 'run-failed-1',
        disposed: false,
        element: {
            querySelector: sel => (sel === '.chat-task-panel' ? panel : null),
            insertBefore() {}
        },
        state: {
            ...modules['chat.taskState'].create('run-failed-1', 'sess-9'),
            highWater: 1,
            connection: 'connected',
            run: feed.run
        }
    };
    modules['chat.taskRender'].render(entry);
    assert.match(panel.innerHTML, /data-task-action="retry-direct"/);
    assert.match(panel.innerHTML, /改用普通问答重试/);

    await modules['chat.taskActions'].perform(entry, 'retry-direct', null);
    assert.deepEqual({ ...legacy.lastSendOptions }, {
        regenerate: true,
        regenerateMessageId: 77,
        chatMode: 'normal',
        continuationKind: 'task_fallback_direct'
    });

    // 已完成任务不渲染「改用普通问答重试」
    entry.state.run = { ...feed.run, status: 'completed', error_message: '' };
    modules['chat.taskRender'].render(entry);
    assert.doesNotMatch(panel.innerHTML, /data-task-action="retry-direct"/);

    // 任务失败转普通问答重试不触碰输入框暂存附件，也不清空未发草稿
    const engineSource = readClient('client/chat/engine.js');
    assert.match(engineSource, /const ignorePendingAttachments = Boolean\(replaceReplyId\) \|\| continuationKind === 'task_fallback_direct';/);
    assert.match(engineSource, /if \(!ignorePendingAttachments && window\.Pivot\.legacy\.pendingAttachments\.length > 0\)/);
    assert.match(engineSource, /if \(!replaceReplyId && continuationKind !== 'task_fallback_direct'\)/);
});

test('存量库一次性迁移正确注册且仅收敛 chat_auto_execution_enabled', async () => {
    const migrations = require('../server/db/migrations');
    const migration = migrations.find(item => item.id === '202612070002_chat_auto_execution_default_off');
    assert.ok(migration, '应注册 202612070002_chat_auto_execution_default_off 迁移');
    const statements = [];
    await migration.upPg({ query: async sql => { statements.push(String(sql)); } });
    assert.equal(statements.length, 1);
    assert.match(statements[0], /UPDATE app_settings/i);
    assert.match(statements[0], /SET value = '0'/i);
    assert.match(statements[0], /WHERE key = 'chat_auto_execution_enabled'/i);
    assert.match(statements[0], /AND value = '1'/i);
});

test('环境模板唯一声明且 dotenv 解析为 false，首页主输入进对话、自动化默认优先展示工作流与计划任务', () => {
    const dotenv = require('dotenv');
    const envExample = readClient('.env.example');
    const occurrences = envExample.match(/^PIVOT_CHAT_AUTO_EXECUTION_ENABLED=/gm) || [];
    assert.equal(occurrences.length, 1, '.env.example 不应重复声明 PIVOT_CHAT_AUTO_EXECUTION_ENABLED');
    assert.equal(dotenv.parse(envExample).PIVOT_CHAT_AUTO_EXECUTION_ENABLED, 'false');

    const personalHtml = readClient('client/chat/partials/workspaces/personal.html');
    const personalJs = readClient('client/chat/personal-workbench.js');
    const mainJs = readClient('client/chat/app/main.js');
    const dagHtml = readClient('client/chat/partials/workspaces/agent-dag.html');
    const agentHtml = readClient('client/chat/partials/workspaces/agent.html');

    assert.match(personalHtml, /type="submit">开始对话/);
    assert.match(personalJs, /personal-quick-task-form[\s\S]*?startConversation\(\)/);
    assert.match(personalJs, /action === 'open-automation'[\s\S]*?openAgentDagWorkbench\?\.\(\{\s*tab:\s*'workflows'\s*\}\)/);
    assert.match(mainJs, /bind\('automation-workbench-btn',[\s\S]*?openAgentDagWorkbench\?\.\(\{\s*tab:\s*'workflows'\s*\}\)/);

    const tabOrder = /data-automation-section="workflows"[\s\S]*?data-automation-section="schedules"[\s\S]*?data-automation-section="tasks"/;
    assert.match(dagHtml, tabOrder);
    assert.match(agentHtml, tabOrder);
    assert.doesNotMatch(dagHtml + agentHtml, /data-automation-section="workbench"/);
});

test('第一步与清理收口：对话「＋」仅保留文件、文件夹与打开应用，清理斜杠指令与历史聊天任务卡', () => {
    const shell = readClient('client/chat/partials/workspaces/chat-shell.html');
    const mainJs = readClient('client/chat/app/main.js');
    const engineJs = readClient('client/chat/engine.js');
    const taskControllerJs = readClient('client/chat/chat-task-controller.js');
    const panelMatch = shell.match(/id="chat-tools-menu-panel"[\s\S]*?<div id="chat-route-override-state"/);
    assert.ok(panelMatch, '应存在 #chat-tools-menu-panel');
    const panelHtml = panelMatch[0];
    assert.match(panelHtml, /id="upload-file-choice"/);
    assert.match(panelHtml, /id="upload-folder-choice"/);
    assert.match(panelHtml, /id="open-apps-choice"/);
    assert.doesNotMatch(panelHtml, /data-chat-app-command=/);
    assert.doesNotMatch(shell, /id="chat-selected-app-pill"/);
    assert.doesNotMatch(mainJs, /CHAT_APP_SLASH_PREFIX/);
    assert.doesNotMatch(mainJs, /chat\.inputApp/);
    assert.doesNotMatch(engineJs, /chat\.inputApp/);
    const renderMessagesJs = readClient('client/chat/render-messages.js');
    assert.doesNotMatch(renderMessagesJs, /attachHistorical/);
    assert.doesNotMatch(taskControllerJs, /attachHistorical/);
    assert.match(renderMessagesJs, /if \(file\?\.ocrOnly\) return '仅文字识别';/);
    assert.match(renderMessagesJs, /data-handoff-app="ocr"/);
    assert.match(renderMessagesJs, /data-handoff-app="pdf-tools"/);
    assert.match(mainJs, /bind\('open-apps-choice',[\s\S]*?openAppsWorkbench\?\.\(\{\s*home:\s*true\s*\}\)/);
});

test('第二步核心：纯文本模型下图片暂存为仅文字识别并支持一键带入 OCR / PDF 工具应用', async () => {
    const modules = {};
    const openedWorkbenches = [];
    const toasts = [];
    let standaloneOcrEnabled = true;
    const mockWindow = {
        Pivot: {
            legacy: {
                _cachedModels: [{ id: 'text-1', name: '纯文本模型', supports_vision: 0 }],
                pendingAttachments: [],
                openAppsWorkbench: async options => { openedWorkbenches.push(options); }
            },
            exposeModule(name, api) { modules[name] = api; },
            moduleApi(name) {
                if (name === 'chat.inputMenu') {
                    return {
                        isChatApplicationEnabled: () => false,
                        isStandaloneApplicationEnabled: appId => (appId === 'ocr' ? standaloneOcrEnabled : true)
                    };
                }
                if (name === 'workspaces.navigation') {
                    return { openAppsWorkbench: async options => { openedWorkbenches.push(options); } };
                }
                if (name === 'chat.inputApp') return { getCommand: () => '' };
                return modules[name] || {};
            }
        },
        URL: { createObjectURL: () => 'blob:mock-preview', revokeObjectURL() {} }
    };
    const elements = {
        'model-selector': { value: 'text-1', addEventListener() {} },
        'user-input': { value: '请把这张发票里的金额识别出来', addEventListener() {} },
        'attachment-preview': { innerHTML: '', classList: { add() {}, remove() {} }, querySelectorAll: () => [] }
    };
    const sandbox = {
        window: mockWindow,
        document: {
            getElementById: id => elements[id] || null,
            querySelector: () => null,
            addEventListener() {}
        },
        URL: mockWindow.URL,
        Blob: globalThis.Blob,
        File: class MockFile {
            constructor(parts, name, opts = {}) {
                this.parts = parts;
                this.name = name;
                this.type = opts.type || '';
                this.size = 128;
            }
        },
        currentSessionId: 'sess-handoff-1',
        API_BASE: '/api',
        showToast: (msg, level) => toasts.push({ msg, level }),
        renderAttachmentPreviews() {},
        apiFetch: async () => ({ ok: true, blob: async () => new globalThis.Blob(['pdf']) })
    };

    vm.runInNewContext(readClient('client/chat/engine-attachments.js'), sandbox);

    const png = new sandbox.File(['png'], 'invoice.png', { type: 'image/png' });
    const pdf = new sandbox.File(['pdf'], 'contract.pdf', { type: 'application/pdf' });

    // 1. 纯文本模型 + 独立 OCR 可用（即使聊天内执行关闭）：允许暂存 PNG 且标记 ocrOnly
    const res1 = await modules['chat.attachments'].queueChatAttachmentFiles([png, pdf]);
    assert.equal(res1.acceptedCount, 2);
    assert.equal(res1.ocrOnlyImageCount, 1);
    assert.equal(mockWindow.Pivot.legacy.pendingAttachments[0].ocrOnly, true);
    assert.equal(Boolean(mockWindow.Pivot.legacy.pendingAttachments[1].ocrOnly), false);
    assert.ok(toasts.some(item => item.msg.includes('文字识别')));

    // 2. 点击「文字识别」带入 OCR 应用，点击「PDF 工具」带入 PDF 应用
    assert.equal(await modules['chat.attachments'].handoffPendingAttachmentToApp(0, 'ocr'), true);
    assert.equal(await modules['chat.attachments'].handoffPendingAttachmentToApp(1, 'pdf-tools'), true);
    assert.equal(openedWorkbenches.length, 2);
    assert.equal(openedWorkbenches[0].app, 'ocr');
    assert.equal(openedWorkbenches[0].handoff.files[0].name, 'invoice.png');
    assert.equal(openedWorkbenches[0].handoff.prompt, '请把这张发票里的金额识别出来');
    assert.equal(openedWorkbenches[0].handoff.sourceSessionId, 'sess-handoff-1');
    assert.equal(openedWorkbenches[1].app, 'pdf-tools');
    assert.equal(openedWorkbenches[1].handoff.files[0].name, 'contract.pdf');

    // 3. 当 OCR 应用被管理员禁用时，纯文本模型仍拒绝图片附件
    standaloneOcrEnabled = false;
    modules['chat.attachments'].clearPendingAttachments();
    const res2 = await modules['chat.attachments'].queueChatAttachmentFiles([png]);
    assert.equal(res2.acceptedCount, 0);
    assert.equal(res2.rejected, true);
});

test('第二步应用承接：OCR 与 PDF 工具 applyHandoff 预填文件并展示确认横幅，不自动提交', () => {
    // 验证 OCR applyHandoff / clearHandoff
    const ocrState = { handoffFiles: [] };
    const ocrBanner = { id: 'ocr-handoff-banner', textContent: '', hidden: false, classList: { add(c) { if (c === 'hidden') ocrBanner.hidden = true; }, remove(c) { if (c === 'hidden') ocrBanner.hidden = false; } }, setAttribute() {} };
    let ocrFocused = false;
    const ocrInput = { required: true, files: [] };
    const ocrNodes = {
        'ocr-file-input': ocrInput,
        'ocr-upload-form': { prepend() {} },
        'ocr-handoff-banner': ocrBanner,
        'ocr-submit-btn': { focus() { ocrFocused = true; } }
    };
    const ocrSandbox = {
        window: { Pivot: { legacy: {} } },
        document: { getElementById: id => ocrNodes[id] || null, createElement: () => ocrBanner },
        Array
    };
    vm.runInNewContext(readClient('client/chat/apps-workbench-ocr-actions.js'), ocrSandbox);
    const ocrActions = ocrSandbox.window.Pivot.legacy.PivotOcrActions.create({
        api: '/api/apps/ocr',
        state: ocrState,
        requestJson: async () => { throw new Error('applyHandoff 不应自动提交任务'); },
        toast() {},
        esc: s => String(s),
        loadJobs: async () => {},
        loadDetail: async () => {},
        renderDetail() {}
    });
    assert.equal(ocrActions.applyHandoff({ files: [{ name: 'receipt.png', type: 'image/png' }], prompt: '提取发票号' }), true);
    assert.equal(ocrState.handoffFiles.length, 1);
    assert.equal(ocrInput.required, false);
    assert.equal(ocrBanner.hidden, false);
    assert.match(ocrBanner.textContent, /receipt\.png/);
    assert.match(ocrBanner.textContent, /提取发票号/);
    assert.equal(ocrFocused, true);
    ocrActions.clearHandoff();
    assert.equal(ocrState.handoffFiles.length, 0);
    assert.equal(ocrInput.required, true);
    assert.equal(ocrBanner.hidden, true);

    // 验证 PDF 工具 applyHandoff 智能匹配操作类型（单 PDF / 多 PDF / 图片转 PDF）
    const pdfBanner = { id: 'pdf-handoff-banner', textContent: '', hidden: false, classList: { add(c) { if (c === 'hidden') pdfBanner.hidden = true; }, remove(c) { if (c === 'hidden') pdfBanner.hidden = false; } }, setAttribute() {} };
    const pdfOpSelect = { value: 'merge' };
    let pdfFocused = false;
    const pdfNodes = {
        'pdf-files-input': { files: [] },
        'pdf-operation-select': pdfOpSelect,
        'pdf-tools-form': { prepend() {} },
        'pdf-handoff-banner': pdfBanner,
        'pdf-submit-btn': { focus() { pdfFocused = true; } }
    };
    const pdfSandbox = {
        window: { Pivot: { legacy: {} } },
        document: {
            getElementById: id => pdfNodes[id] || null,
            createElement: () => pdfBanner,
            querySelectorAll: () => []
        },
        PivotSafeHtml: { setHtml() {} },
        API_BASE: '/api',
        apiFetch: async () => { throw new Error('applyHandoff 不应自动请求接口'); },
        showToast() {}
    };
    vm.runInNewContext(readClient('client/chat/apps-workbench-pdf-handoff.js'), pdfSandbox);
    vm.runInNewContext(readClient('client/chat/apps-workbench-pdf-tools.js'), pdfSandbox);
    const pdfApi = pdfSandbox.window.Pivot.legacy.PivotPdfTools;

    assert.equal(pdfApi.applyHandoff({ files: [{ name: '单份扫描件.pdf', type: 'application/pdf' }], prompt: '做成可搜索版' }), true);
    assert.equal(pdfOpSelect.value, 'searchable_pdf');
    assert.equal(pdfApi.state.handoffFiles.length, 1);
    assert.match(pdfBanner.textContent, /单份扫描件\.pdf/);
    assert.equal(pdfFocused, true);

    assert.equal(pdfApi.applyHandoff({ files: [{ name: 'a.pdf', type: 'application/pdf' }, { name: 'b.pdf', type: 'application/pdf' }] }), true);
    assert.equal(pdfOpSelect.value, 'merge');

    assert.equal(pdfApi.applyHandoff({ files: [{ name: 'page1.png', type: 'image/png' }] }), true);
    assert.equal(pdfOpSelect.value, 'images_to_pdf');
});

test('第二步闭环补全：批量交接、历史附件安全校验与带回原对话全链路', async () => {
    const modules = {};
    const openedWorkbenches = [];
    const returnedSessions = [];
    const queuedBackFiles = [];
    const toasts = [];
    const elements = {
        'model-selector': { value: 'text-1', addEventListener() {} },
        'user-input': { value: '请合并并整理要点', addEventListener() {}, dispatchEvent() {}, focus() {} },
        'attachment-preview': { innerHTML: '', classList: { add() {}, remove() {} }, querySelectorAll: () => [] }
    };
    const mockWindow = {
        Pivot: {
            legacy: {
                _cachedModels: [{ id: 'text-1', name: '纯文本模型', supports_vision: 0 }],
                pendingAttachments: []
            },
            exposeModule(name, api) { modules[name] = api; },
            moduleApi(name) {
                if (name === 'chat.inputMenu') {
                    return { isStandaloneApplicationEnabled: () => true, isChatApplicationEnabled: () => true };
                }
                if (name === 'workspaces.navigation') {
                    return { openAppsWorkbench: async options => { openedWorkbenches.push(options); } };
                }
                if (name === 'apps.handoff') {
                    return { returnToChatSession: async sid => { returnedSessions.push(sid); return true; } };
                }
                if (name === 'chat.inputApp') return { getCommand: () => '' };
                if (name === 'chat.attachments') {
                    return {
                        ...modules['chat.attachments'],
                        queueChatAttachmentFiles: async files => {
                            queuedBackFiles.push(...files);
                            return { acceptedCount: files.length };
                        }
                    };
                }
                return modules[name] || {};
            }
        },
        URL: { createObjectURL: () => 'blob:mock', revokeObjectURL() {} }
    };
    class MockFile {
        constructor(parts, name, opts = {}) {
            this.parts = parts;
            this.name = name;
            this.type = opts.type || '';
            this.size = 64;
        }
    }
    const sandbox = {
        window: mockWindow,
        document: { getElementById: id => elements[id] || null, querySelector: () => null, addEventListener() {} },
        URL: mockWindow.URL,
        Blob: globalThis.Blob,
        File: MockFile,
        Event: globalThis.Event,
        currentSessionId: 'sess-closure-1',
        API_BASE: '/api',
        showToast: (msg, level) => toasts.push({ msg, level }),
        renderAttachmentPreviews() {},
        apiFetch: async url => {
            if (String(url).includes('/outputs/99/download')) {
                return {
                    ok: true,
                    headers: { get: () => 'text/plain; charset=utf-8' },
                    text: async () => '第一页提取正文'
                };
            }
            if (String(url).includes('/outputs/100/download')) {
                return {
                    ok: true,
                    headers: { get: () => 'application/pdf' },
                    blob: async () => new globalThis.Blob(['%PDF-1.7'])
                };
            }
            return { ok: true, blob: async () => new globalThis.Blob(['%PDF-1.7']) };
        }
    };

    vm.runInNewContext(readClient('client/chat/engine-attachments.js'), sandbox);
    const pdf1 = new MockFile(['p1'], 'a.pdf', { type: 'application/pdf' });
    const pdf2 = new MockFile(['p2'], 'b.pdf', { type: 'application/pdf' });
    await modules['chat.attachments'].queueChatAttachmentFiles([pdf1, pdf2]);

    // 1. 批量带入全部匹配附件到 PDF 工具
    assert.equal(await modules['chat.attachments'].handoffAllPendingAttachmentsToApp('pdf-tools'), true);
    assert.equal(openedWorkbenches.length, 1);
    assert.equal(openedWorkbenches[0].app, 'pdf-tools');
    assert.deepEqual(Array.from(openedWorkbenches[0].handoff.files, f => f.name), ['a.pdf', 'b.pdf']);

    // 2. 历史消息附件带入：仅允许 /uploads/ 路径，拒绝外部 URL
    assert.equal(await modules['chat.attachments'].handoffUrlAttachmentToApp({ url: 'https://evil.example/a.pdf', name: 'a.pdf', appId: 'ocr' }), false);
    assert.equal(await modules['chat.attachments'].handoffUrlAttachmentToApp({ url: '/uploads/u1/history.pdf', name: 'history.pdf', appId: 'ocr' }), true);
    assert.equal(openedWorkbenches[1].app, 'ocr');
    assert.equal(openedWorkbenches[1].handoff.files[0].name, 'history.pdf');

    // 3. 助手消息带入 PPT / 思维导图 / 公文写作（PPT 同时附带待发区文档材料）
    assert.equal(await modules['chat.attachments'].handoffChatContentToApp('presentations', { text: '# 季度总结\n主要成果与下步计划' }), true);
    assert.equal(openedWorkbenches[2].app, 'presentations');
    assert.equal(openedWorkbenches[2].handoff.files.length, 2);
    assert.match(openedWorkbenches[2].handoff.text, /季度总结/);

    // 4. PDF 结果带回原对话：文本结果写入输入框，PDF 文件结果入待发区，并切回原会话
    const pdfHandoffSandbox = {
        window: mockWindow,
        document: sandbox.document,
        apiFetch: sandbox.apiFetch,
        Event: globalThis.Event,
        File: MockFile
    };
    vm.runInNewContext(readClient('client/chat/apps-workbench-pdf-handoff.js'), pdfHandoffSandbox);
    const pdfHandoff = mockWindow.Pivot.legacy.PivotPdfHandoff;
    const pdfState = { handoffSessionId: 'sess-closure-1' };
    assert.equal(await pdfHandoff.sendOutputToChat('99', 'extract.txt', pdfState, '/api/apps/pdf-tools', (m, l) => toasts.push({ msg: m, level: l })), true);
    assert.match(elements['user-input'].value, /第一页提取正文/);
    assert.equal(returnedSessions[0], 'sess-closure-1');

    assert.equal(await pdfHandoff.sendOutputToChat('100', 'merged.pdf', pdfState, '/api/apps/pdf-tools', (m, l) => toasts.push({ msg: m, level: l })), true);
    assert.equal(queuedBackFiles.length, 1);
    assert.equal(queuedBackFiles[0].name, 'merged.pdf');
    assert.equal(returnedSessions[1], 'sess-closure-1');

    // 5. 验证 PPT / 思维导图 / 公文写作预填承接与不自动提交
    const renderMessagesJs = readClient('client/chat/render-messages.js');
    const attachmentPreviewJs = readClient('client/chat/attachment-preview.js');
    assert.match(renderMessagesJs, /data-handoff-batch-app="ocr"/);
    assert.match(renderMessagesJs, /data-handoff-batch-app="pdf-tools"/);
    assert.match(renderMessagesJs, /\[data-handoff-url\]\[data-handoff-app\]/);
    assert.match(attachmentPreviewJs, /btn\.dataset\.handoffUrl/);
    assert.match(renderMessagesJs, /data-message-action="handoff-apps"/);

    const pptCreationJs = readClient('client/chat/apps-workbench-presentation-creation.js');
    assert.match(pptCreationJs, /function applyHandoff\(handoff = \{\}\)/);
    assert.match(pptCreationJs, /presentation-handoff-return-btn/);

    const mindmapDialogsJs = readClient('client/chat/mindmaps/dialogs.js');
    assert.match(mindmapDialogsJs, /function showAiDialog\(onAction, handoff = null\)/);
    assert.match(mindmapDialogsJs, /mindmap-handoff-return-btn/);

    const ragJs = readClient('client/chat/apps-workbench-rag.js');
    assert.match(ragJs, /function applyOfficialWritingHandoff\(handoff = \{\}\)/);
    assert.match(ragJs, /official-writing-handoff-return-btn/);
    assert.match(ragJs, /function returnToChatSession\(sourceSessionId = ''\)/);
});
