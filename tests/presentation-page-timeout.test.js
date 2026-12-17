'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const axios = require('axios');
const { callModelJson } = require('../server/services/agent-model');
const { getModelEndpointRuntimeStatus } = require('../server/services/model-runtime');
const { authorOutlinePage, planOutlineVisualSystem } = require('../server/services/presentations/master/outline-ai-page-author');
const { usageDiagnosticsView } = require('../server/services/presentations/master/observations');

function pageRequest() {
    const page = { id: 's7', page: 7, title: '本期进展', points: ['核对范围'] };
    const design = { visualStyle: 'swiss-minimal', mode: 'pyramid' };
    const model = { id: 771, model_name: 'qwen3.8-flash', url: 'http://127.0.0.1:17771/v1', context_window_tokens: 128000, max_tokens: 8192 };
    return { user: { id: 1 }, model, state: { steps: 22, usedTokens: 0, request: { pageStrategy: 'precision', modelId: '771' } },
        outline: { title: '项目汇报', pages: [page] }, page, design, baseDesign: design, contract: { title: page.title, values: [{ text: page.points[0] }] },
        hooks: { signal: new AbortController().signal, ensureCurrent: async () => {}, modelStep: 22, modelPage: 7 },
        deps: { resolveModel: async () => model, callModel: callModelJson } };
}

test('精排和视觉规划没有请求倒计时，传递用户停止信号，连接重置仍可诊断', async t => {
    const request = pageRequest();
    const send = t.mock.method(axios, 'post', async () => {
        throw Object.assign(new Error('连接重置'), { code: 'ECONNRESET' });
    });
    for (const invoke of [authorOutlinePage, planOutlineVisualSystem]) {
        const controller = new AbortController();
        request.hooks.signal = controller.signal;
        await assert.rejects(invoke(request), { code: 'PPT_MASTER_MODEL_CONNECTION' });
        const [,body,config] = send.mock.calls.at(-1).arguments;
        assert.equal(body.stream, false);
        assert.equal(config.timeout, 0);
        assert.equal(config.signal.aborted, false);
        controller.abort(new Error('测试停止'));
        assert.equal(config.signal.reason, controller.signal.reason);
        const last = usageDiagnosticsView(request.state).at(-1);
        assert.equal(last.modelFailureKind, 'connection_reset');
        assert.equal(last.timeoutMs, undefined);
        assert.equal(last.inputTokens, null);
        assert.equal(getModelEndpointRuntimeStatus([request.model])[0].concurrency.active, 0);
    }
    assert.equal(send.mock.callCount(), 2);
});

test('精排明细保留熔断和排队原因，区分网关、传输与本地超时，不返回原始错误', async () => {
    const request = pageRequest();
    for (const [details, code, kind] of [
        [{ code: 'AI_ENDPOINT_CIRCUIT_OPEN', statusCode: 503 }, 'AI_ENDPOINT_CIRCUIT_OPEN'],
        [{ code: 'AI_QUEUE_TIMEOUT' }, 'AI_QUEUE_TIMEOUT'],
        [{ code: 'AI_QUEUE_FULL' }, 'AI_QUEUE_FULL'],
        [{ code: 'AI_OVERLOADED' }, 'AI_OVERLOADED'],
        [{ response: { status: 504 } }, 'PPT_MASTER_MODEL_TIMEOUT', 'upstream_timeout'],
        [{ code: 'ETIMEDOUT', syscall: 'connect' }, 'PPT_MASTER_MODEL_TIMEOUT', 'transport_timeout'],
        [{ code: 'ECONNRESET' }, 'PPT_MASTER_MODEL_CONNECTION', 'connection_reset']
    ]) {
        request.deps.callModel = async () => { throw Object.assign(new Error('服务端私有错误'), details); };
        await assert.rejects(authorOutlinePage(request), { code });
        const last = usageDiagnosticsView(request.state).at(-1);
        assert.equal(last.errorCode, code);
        assert.equal(last.modelFailureKind, kind);
        assert.equal(last.precisionPage, 7);
        assert.equal(last.providerMs, undefined);
        assert.doesNotMatch(JSON.stringify(last), /服务端私有错误/);
    }
    request.state.usageDiagnostics.at(-1).turnSummary.errorCode = 'AI_PRIVATE_CODE';
    assert.equal(usageDiagnosticsView(request.state).at(-1).errorCode, undefined);
});
