'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('详情只用一个刷新时钟，未变化、终态、切换任务与后台不重复加载全文', async () => {
    const timers = new Set(), calls = [], opens = [];
    const run = { id: 'a', status: 'running', updated_at: '08:00:00', event_seq: 2 };
    const context = {
        currentUser: { id: 1 }, activeAgentRunId: 'a', activeAgentWorkflowPreviewRunId: 'a',
        currentRunDetailRecord: run, currentRunDetailData: { steps: [], dagNodes: [] },
        API_BASE: '/api', agentRealtimeConnected: true, agentRefreshTimer: null,
        isAgentRunActive: status => status === 'running', isAgentRunDetailModalOpen: () => true,
        document: { getElementById: () => null, hidden: false },
        window: { Pivot: { legacy: { openAgentRun: (id, options) => opens.push({ id, options }) }, moduleApi: () => ({}), exposeModule() {} } },
        setInterval(fn) { timers.add(fn); return fn; }, clearInterval(fn) { timers.delete(fn); },
        AbortController, setTimeout, clearTimeout
    };
    let progress = { ...run, step_count: 0, started_nodes: 0, finished_nodes: 0 };
    context.apiFetch = async url => {
        calls.push(url);
        return { ok: true, json: async () => ({ detailLevel: 'progress', run: progress }) };
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../client/chat/agent-run-realtime.js'), 'utf8'), context);
    context.watchDetail();
    context.updateAgentAutoRefresh();
    assert.equal(timers.size, 1);
    const tick = [...timers][0];
    await Promise.all([tick(), tick()]);
    assert.deepEqual(calls, ['/api/agents/runs/a?view=progress']);
    assert.equal(opens.length, 0);
    context.document.hidden = true;
    await tick();
    assert.equal(calls.length, 1);
    context.document.hidden = false;
    progress = { ...progress, status: 'completed' };
    await tick();
    assert.equal(opens.length, 1);
    assert.equal(opens[0].options.workflowPreview, true);
    context.currentRunDetailRecord = progress;
    context.watchDetail();
    await tick();
    assert.equal(calls.length, 2);
    context.currentRunDetailRecord = run;
    context.watchDetail();
    const late = tick();
    context.activeAgentRunId = 'b';
    await late;
    assert.equal(opens.length, 1);
});

test('流式快照客户端只渲染当前任务的最新授权响应', async () => {
    const pending = [];
    const panel = { classList: { add() {}, remove() {} } };
    const container = { firstChild: null, querySelector: () => null, insertBefore() {} };
    const rendered = [];
    const context = {
        activeAgentRunId: 'one', API_BASE: '/api', isAgentRunDetailModalOpen: () => true,
        apiFetch: url => new Promise(resolve => pending.push({ url, resolve })),
        renderAgentStreamingPanel: undefined,
        document: { getElementById: id => id === 'agent-run-detail' ? container : null, createElement: () => panel },
        PivotSafeHtml: { setHtml: (_target, html) => rendered.push(html) }, agentEscape: value => String(value || ''),
        window: { Pivot: { legacy: {}, moduleApi: () => ({}), exposeModule() {} } }, setTimeout: () => 1, clearTimeout() {}, setInterval, clearInterval
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../client/chat/agent-run-realtime.js'), 'utf8'), context);
    const first = context.refreshAgentStreamingSnapshot('one');
    const second = context.refreshAgentStreamingSnapshot('one');
    pending[1].resolve({ ok: true, json: async () => ({ snapshot: { runId: 'one', content: 'new response' } }) });
    await second;
    pending[0].resolve({ ok: true, json: async () => ({ snapshot: { runId: 'one', content: 'stale response' } }) });
    await first;
    assert.equal(rendered.length, 1);
    assert.match(rendered[0], /new response/);
    const oldTask = context.refreshAgentStreamingSnapshot('one');
    context.activeAgentRunId = 'two';
    pending[2].resolve({ ok: true, json: async () => ({ snapshot: { runId: 'one', content: 'wrong task' } }) });
    await oldTask;
    assert.equal(rendered.length, 1);
    const denied = context.refreshAgentStreamingSnapshot('two');
    pending[3].resolve({ ok: false });
    await denied;
    assert.equal(rendered.length, 1);
});
