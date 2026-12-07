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

    // 专用应用显式选择在 autoExecutionEnabled=false 时仍正常启动
    for (const [chatMode, expectedApp] of [
        ['presentation', 'presentations'],
        ['mindmaps', 'mindmaps'],
        ['official-writing', 'official-writing'],
        ['ocr', 'ocr'],
        ['pdf-tools', 'pdf-tools']
    ]) {
        const appDecision = await decideAutomaticChatExecution({
            user,
            userId: user.id,
            sessionId: 'direct-chat-session',
            userMessageId: 102,
            chatMode,
            agentExecutionAllowed: true,
            autoExecutionEnabled: false,
            modelContent: '按这份材料执行专用应用任务',
            modelCfg: { id: 7 },
            sessionsRepository: { listMessages: async () => [] }
        }, {
            resolveChatIntent: async () => { throw new Error('显式应用不应走任务意图模型'); }
        });
        assert.equal(appDecision.action, 'agent_run', chatMode);
        assert.equal(appDecision.application, expectedApp, chatMode);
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

test('服务端收口聊天通用任务入口：能力接口、chatMode=agent 与任务草案创建/启动均受约束', async () => {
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
        agentExecutionEnabled: () => true,
        autoExecutionEnabled: () => false
    }));
    const draftRouter = express.Router();
    registerAgentTaskDraftRoutes(draftRouter, {
        authMiddleware,
        automationGuard,
        logAction: () => {},
        createAgentRun: async () => { throw new Error('不应创建通用任务'); },
        isChatGenericTaskEnabled: () => false
    });
    app.use('/api', draftRouter);

    const server = await listen(app);
    try {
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
    assert.match(engineSource, /const ignorePendingAttachments = continuationKind === 'task_fallback_direct';/);
    assert.match(engineSource, /if \(!ignorePendingAttachments && window\.Pivot\.legacy\.pendingAttachments\.length > 0\)/);
    assert.match(engineSource, /if \(continuationKind !== 'task_fallback_direct'\)/);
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
    assert.match(personalJs, /personal-quick-task-form[\s\S]*?openQuickTask\('chat'\)/);
    assert.match(personalJs, /action === 'open-automation'[\s\S]*?openAgentDagWorkbench\?\.\(\{\s*tab:\s*'workflows'\s*\}\)/);
    assert.match(mainJs, /bind\('automation-workbench-btn',[\s\S]*?openAgentDagWorkbench\?\.\(\{\s*tab:\s*'workflows'\s*\}\)/);

    const tabOrder = /data-automation-section="workflows"[\s\S]*?data-automation-section="schedules"[\s\S]*?data-automation-section="tasks"[\s\S]*?data-automation-section="workbench"/;
    assert.match(dagHtml, tabOrder);
    assert.match(agentHtml, tabOrder);
});
