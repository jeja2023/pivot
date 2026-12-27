/* global document, window, Event, requestAnimationFrame -- 浏览器回调在页面上下文运行。 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const {
    buildAgentWorkflowDependencyManifest,
    inspectAgentWorkflowDependencies
} = require('../server/services/agent-workflow-dependencies');
const { ConcurrencySemaphore } = require('../server/services/concurrency');

const root = path.resolve(__dirname, '..');

test('F7: 硬编码凭据扫描覆盖非 HTTP 节点与 URL Basic Auth，且不误报受控凭据与 max_tokens', () => {
    const clean = buildAgentWorkflowDependencyManifest({
        nodes: [
            {
                id: 'n1',
                title: '受控调用',
                tool: 'agent.http',
                input: {
                    url: 'https://api.internal/v1/data?token={{secret}}',
                    credentialSecret: 'CORP_API',
                    max_tokens: 4096,
                    headers: { Authorization: 'PIVOT_WORKFLOW_SECRET_CORP_API' }
                }
            }
        ]
    });
    assert.equal(clean.sensitiveLiterals.length, 0);

    const leaked = buildAgentWorkflowDependencyManifest({
        nodes: [
            {
                id: 'n_http',
                title: '带基础认证的请求',
                tool: 'agent.http',
                input: { url: 'https://alice:hunter2@api.internal/v1/report' }
            },
            {
                id: 'n_mcp',
                title: '外部工具节点',
                tool: 'mcp.notify.send',
                input: {
                    apiKey: 'sk-hardcoded-leak-999',
                    webhookUrl: 'https://bob:secretpass@hook.internal/push'
                }
            }
        ]
    });
    assert.ok(leaked.sensitiveLiterals.some(item => item.nodeId === 'n_http' && item.key === 'url'));
    assert.ok(leaked.sensitiveLiterals.some(item => item.nodeId === 'n_mcp' && item.key === 'apiKey'));
    assert.ok(leaked.sensitiveLiterals.some(item => item.nodeId === 'n_mcp' && item.key === 'webhookUrl'));
});

test('F7: 模型门禁关闭时仍会预检子工作流的非模型阻塞项', { skip: !process.env.DATABASE_URL }, async () => {
    const prevGate = process.env.PIVOT_WORKFLOW_MODEL_GATE_ENABLED;
    process.env.PIVOT_WORKFLOW_MODEL_GATE_ENABLED = 'false';
    try {
        const report = await inspectAgentWorkflowDependencies({
            nodes: [
                {
                    id: 'sub1',
                    title: '调用子流程',
                    tool: 'workflow.subworkflow',
                    input: { workflowId: '999999999', version: 'published' }
                }
            ]
        }, { id: 1, role: 'user' }, { toolList: [] });
        assert.equal(report.status, 'blocked');
        assert.ok(report.blockers.some(msg => msg.includes('子工作流')));
    } finally {
        if (prevGate === undefined) delete process.env.PIVOT_WORKFLOW_MODEL_GATE_ENABLED;
        else process.env.PIVOT_WORKFLOW_MODEL_GATE_ENABLED = prevGate;
    }
});

test('F7: 删除共享工作流时联动暂停作者与接收者的全部关联计划', { skip: !process.env.DATABASE_URL }, async () => {
    const { queryOne, execute } = require('../server/db/client');
    const { deleteAgentWorkflow } = require('../server/services/agent-workflows');
    const suffix = crypto.randomBytes(4).toString('hex');
    const owner = await queryOne(`
        INSERT INTO users (username, password_hash, nickname, unit, role, status, created_at)
        VALUES (?, 'hash', '作者', '测试部', 'user', 'active', NOW()) RETURNING id, username, role, unit
    `, [`wf_del_owner_${suffix}`]);
    const recipient = await queryOne(`
        INSERT INTO users (username, password_hash, nickname, unit, role, status, created_at)
        VALUES (?, 'hash', '接收者', '测试部', 'user', 'active', NOW()) RETURNING id, username, role, unit
    `, [`wf_del_recv_${suffix}`]);
    const wf = await queryOne(`
        INSERT INTO agent_workflows (user_id, name, description, scope, allowed_units, created_at, updated_at)
        VALUES (?, ?, '', 'personal', '', NOW(), NOW()) RETURNING id
    `, [owner.id, `共享待删流程_${suffix}`]);
    const runConfig = JSON.stringify({ workflowId: String(wf.id) });
    const ownerSchedule = await queryOne(`
        INSERT INTO agent_schedules (user_id, name, goal, cron_expression, status, run_config, created_at, updated_at)
        VALUES (?, '作者计划', '执行流程', '0 9 * * *', 'active', ?, NOW(), NOW()) RETURNING id
    `, [owner.id, runConfig]);
    const recvSchedule = await queryOne(`
        INSERT INTO agent_schedules (user_id, name, goal, cron_expression, status, run_config, created_at, updated_at)
        VALUES (?, '接收者计划', '执行共享流程', '0 10 * * *', 'active', ?, NOW(), NOW()) RETURNING id
    `, [recipient.id, runConfig]);
    try {
        const deleted = await deleteAgentWorkflow(wf.id, owner);
        assert.ok(deleted);
        const ownerAfter = await queryOne('SELECT status, last_error FROM agent_schedules WHERE id = ?', [ownerSchedule.id]);
        const recvAfter = await queryOne('SELECT status, last_error FROM agent_schedules WHERE id = ?', [recvSchedule.id]);
        assert.equal(ownerAfter.status, 'paused');
        assert.equal(ownerAfter.last_error, '引用的工作流已删除');
        assert.equal(recvAfter.status, 'paused');
        assert.equal(recvAfter.last_error, '引用的工作流已删除');
    } finally {
        await execute('DELETE FROM agent_schedules WHERE id IN (?, ?)', [ownerSchedule.id, recvSchedule.id]);
        await execute('DELETE FROM agent_workflows WHERE id = ?', [wf.id]);
        await execute('DELETE FROM users WHERE id IN (?, ?)', [owner.id, recipient.id]);
    }
});

test('P5: 后台队列上限始终为交互对话预留排队名额，避免批量后台任务挤爆前台', async () => {
    const gate = new ConcurrencySemaphore({ maxConcurrent: 1, maxQueueSize: 4, queueTimeoutMs: 5000 });
    assert.equal(gate.getStatus().maxBackgroundQueue, 2);
    await gate.acquire({ queueClass: 'interactive' });

    const bg1 = gate.acquire({ queueClass: 'background' });
    const bg2 = gate.acquire({ queueClass: 'auxiliary' });
    // 第 3 个后台请求应因触达后台配额上限被拒绝，而不是占满整个 4 槽队列。
    await assert.rejects(
        gate.acquire({ queueClass: 'background' }),
        err => err.code === 'AI_QUEUE_FULL' && /后台模型排队已满/.test(err.message)
    );

    // 预留的 2 个交互队列名额仍可供前台对话进入，且优先于后台释放。
    const order = [];
    const fg1 = gate.acquire({ queueClass: 'interactive' }).then(() => { order.push('fg1'); gate.release(); });
    const fg2 = gate.acquire({ queueClass: 'interactive' }).then(() => { order.push('fg2'); gate.release(); });
    const bg1Done = bg1.then(() => { order.push('bg1'); gate.release(); });
    const bg2Done = bg2.then(() => { order.push('bg2'); gate.release(); });

    gate.release();
    await Promise.all([fg1, fg2, bg1Done, bg2Done]);
    assert.deepEqual(order, ['fg1', 'fg2', 'bg1', 'bg2']);
});

test('P7: 虚拟滚动 prepareForLiveAppend 保持激活，保留实时末尾节点且支持上滑回看更早历史', { timeout: 60000 }, async () => {
    const browser = await chromium.launch({ headless: true });
    try {
        const page = await browser.newPage({ viewport: { width: 1024, height: 600 }, reducedMotion: 'reduce' });
        await page.setContent(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
            #message-container { height: 500px; overflow-y: auto; }
            .message { min-height: 90px; }
        </style></head><body><div id="message-container"></div></body></html>`);
        await page.addScriptTag({ path: path.join(root, 'client/common/vendor/purify.min.js') });
        await page.addScriptTag({ path: path.join(root, 'client/chat/pivot-core.js') });
        await page.addScriptTag({ path: path.join(root, 'client/chat/safe-html.js') });
        await page.addScriptTag({ content: `
            window.appendMessage = function(role, content, id, _stats, opts = {}) {
                const msg = document.createElement('div');
                msg.className = 'message ' + role;
                if (id != null) msg.dataset.messageId = String(id);
                const body = document.createElement('div');
                body.className = 'message-content';
                body.textContent = String(content || '');
                msg.appendChild(body);
                (opts && opts.target ? opts.target : document.getElementById('message-container')).appendChild(msg);
                return body;
            };
        ` });
        await page.addScriptTag({ path: path.join(root, 'client/chat/message-virtualizer.js') });

        const outcome = await page.evaluate(async () => {
            const v = window.Pivot.moduleApi('chat.messageVirtualizer');
            const container = document.getElementById('message-container');
            const records = Array.from({ length: 80 }, (_, idx) => ({
                id: idx + 1,
                role: idx % 2 === 0 ? 'user' : 'assistant',
                content: '历史消息 #' + (idx + 1)
            }));
            v.start({ sessionId: 's-live', records, page: { hasMore: false, beforeId: null } });
            v.prepareForLiveAppend();
            const activeAfterPrepare = v.isActive();

            // 模拟 engine.js 在末尾追加实时用户消息与流式助手气泡
            const liveUser = document.createElement('div');
            liveUser.className = 'message user';
            liveUser.dataset.liveMarker = 'live-user';
            liveUser.textContent = '新提问';
            const liveAssistant = document.createElement('div');
            liveAssistant.className = 'message assistant';
            liveAssistant.dataset.liveMarker = 'live-assistant';
            liveAssistant.textContent = '流式生成中...';
            container.appendChild(liveUser);
            container.appendChild(liveAssistant);

            // 上滑至顶部查看第 1 条历史消息
            container.scrollTop = 0;
            container.dispatchEvent(new Event('scroll'));
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

            const firstHistoryVisible = Boolean(container.querySelector('.message[data-message-id="1"]'));
            const livePreserved = liveUser.isConnected && liveAssistant.isConnected;
            const mountedCountAtTop = container.querySelectorAll('.message[data-virtual-message-key]').length;
            v.stop();
            return { activeAfterPrepare, firstHistoryVisible, livePreserved, mountedCountAtTop };
        });

        assert.equal(outcome.activeAfterPrepare, true, 'prepareForLiveAppend 后虚拟滚动必须保持激活');
        assert.equal(outcome.firstHistoryVisible, true, '实时尾追加模式下上滑仍可渲染首条历史消息');
        assert.equal(outcome.livePreserved, true, '上滑重排历史窗口不得销毁末尾实时流式节点');
        assert.ok(outcome.mountedCountAtTop < 40, `历史窗口应保持虚拟裁剪，实际挂载 ${outcome.mountedCountAtTop} 条`);
    } finally {
        await browser.close();
    }
});

test('P2 & P13: 会话消息计数支持批量单次聚合且排除软删消息，工作台具备有界并发限流', { skip: !process.env.DATABASE_URL }, async () => {
    const { queryOne, execute } = require('../server/db/client');
    const { countMessagesBySessionIds } = require('../server/repositories/sessions');
    const suffix = crypto.randomBytes(4).toString('hex');
    const user = await queryOne(`
        INSERT INTO users (username, password_hash, nickname, unit, role, status, created_at)
        VALUES (?, 'hash', '会话计数用户', '研发部', 'user', 'active', NOW()) RETURNING id
    `, [`sess_cnt_${suffix}`]);
    const s1 = `s1_${suffix}`;
    const s2 = `s2_${suffix}`;
    try {
        await execute("INSERT INTO sessions (id, user_id, title, created_at, updated_at) VALUES (?, ?, '一', NOW(), NOW()), (?, ?, '二', NOW(), NOW())", [s1, user.id, s2, user.id]);
        await execute(`
            INSERT INTO messages (session_id, user_id, role, content, created_at, deleted_at)
            VALUES (?, ?, 'user', '有效1', NOW(), NULL),
                   (?, ?, 'assistant', '有效2', NOW(), NULL),
                   (?, ?, 'assistant', '已软删', NOW(), NOW())
        `, [s1, user.id, s1, user.id, s1, user.id]);
        const counts = await countMessagesBySessionIds([s1, s2]);
        assert.equal(counts.get(s1), 2);
        assert.equal(counts.get(s2) || 0, 0);
    } finally {
        await execute('DELETE FROM messages WHERE session_id IN (?, ?)', [s1, s2]);
        await execute('DELETE FROM sessions WHERE id IN (?, ?)', [s1, s2]);
        await execute('DELETE FROM users WHERE id = ?', [user.id]);
    }

    const sessionsRouteSrc = fs.readFileSync(path.join(root, 'server/routes/sessions.js'), 'utf8');
    assert.match(sessionsRouteSrc, /countMessagesBySessionIds/);
    assert.doesNotMatch(sessionsRouteSrc, /\(SELECT COUNT\(\*\) FROM messages m WHERE m\.session_id = s\.id AND m\.deleted_at IS NULL\) as msg_count/);

    const workbenchSrc = fs.readFileSync(path.join(root, 'server/services/personal-workbench.js'), 'utf8');
    assert.match(workbenchSrc, /async function runBoundedTasks\(/);
});
