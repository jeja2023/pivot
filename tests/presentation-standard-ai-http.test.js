'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const service = require('../server/services/presentations/presentation-service');
const { queryOne } = require('../server/db/client');

async function startApi(t, call, resolveModel = async () => ({ id: 1, model_name: 'fixture', name: '测试模型', context_window_tokens: 256000 })) {
    const user = await queryOne('SELECT * FROM users ORDER BY id LIMIT 1');
    t.mock.method(require('../server/routes/apps/helpers'), 'resolveAppsModel', resolveModel);
    t.mock.method(require('../server/services/model-text-call'), 'callModelTextWithBudget', async options => ({
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, ...await call(options)
    }));
    const routerPath = require.resolve('../server/routes/apps/presentations');
    delete require.cache[routerPath];
    const app = express(), passthrough = (_req, _res, next) => next();
    app.use(express.json(), require(routerPath).createPresentationsRouter({
        authMiddleware: (req, _res, next) => { req.user = user; next(); },
        uploadLimiter: passthrough, upload: { single: () => passthrough }
    }));
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ code: error.code,
        error: error.expose || error.status < 500 ? error.message : '服务器内部错误，请联系管理员' }));
    const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    t.after(() => delete require.cache[routerPath]);
    const request = async (path, body, headers = {}, method = body === undefined ? 'GET' : 'POST') => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/apps/presentations${path}`, {
            method, headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
            ...(body === undefined ? {} : { body: JSON.stringify(body) })
        });
        return { status: response.status, data: await response.json() };
    };
    return { user, request };
}

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

test('大纲在后台执行，断开请求后可查询，重复提交复用任务且取消阻止迟到结果', { skip: !process.env.DATABASE_URL }, async t => {
    let reply = createDeferred(), entered = createDeferred();
    let calls = 0;
    const { request, user } = await startApi(t, () => { calls++; entered.resolve(); return reply.promise; });
    const path = '/ai/outline/jobs', headers = { 'Idempotency-Key': 'outline-job-' + crypto.randomUUID() };
    const body = { topic: '后台恢复验收', pageCount: 1, model: '1', guidedOutline: true };
    const started = await request(path, body, headers);
    assert.equal(started.status, 202);
    const { id } = started.data.task;
    await entered.promise;
    const duplicate = await request(path, body, headers);
    assert.equal(duplicate.data.task.id, id);
    assert.equal((await request(path, { ...body, topic: '竞争任务' })).status, 409);
    const latest = (await request(path + '/latest')).data.task;
    assert.equal(latest.id, id);
    assert.equal(latest.request, undefined);
    assert.equal(latest.progress.phase, 'generating');
    const outlineRepository = require('../server/repositories/presentation-outline-jobs');
    const { tenantId } = await require('../server/services/agent-tenant-context').assertTenantContext(user);
    assert.ok(await outlineRepository.read(user, tenantId, id));
    assert.equal(await outlineRepository.read({ id: Number(user.id) + 10000 }, tenantId, id), null);
    assert.equal(await outlineRepository.read(user, Number(tenantId) + 10000, id), null);
    assert.equal(await require('../server/services/tool-tasks').getForUser(id, user), null);
    assert.equal(await require('../server/services/tool-tasks').requestCancel(id, user), null);
    const finish = () => reply.resolve({ content: '{"outline":[{"section":"概况","slides":[{"title":"工作范围","keyPoints":["介绍项目范围"]}]}]}' });
    finish();
    let completed;
    for (let attempt = 0; attempt < 40; attempt++) {
        completed = (await request(path + '/' + id)).data.task;
        if (completed.status !== 'working') break;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(completed.status, 'completed');
    assert.equal(completed.request.topic, body.topic);
    assert.equal(completed.outline.outline[0].slides[0].title, '工作范围');
    assert.equal(calls, 1);
    reply = createDeferred();
    entered = createDeferred();
    const second = await request(path, { ...body, topic: '取消验收' });
    const taskUrl = path + '/' + second.data.task.id;
    await entered.promise;
    assert.equal((await request(taskUrl, undefined, {}, 'DELETE')).data.task.status, 'cancelled');
    finish();
    assert.equal((await request(taskUrl)).data.task.status, 'cancelled');
    assert.equal((await request(path + '/unknown')).status, 404);
});

test('大纲接口保留上游网关状态并返回脱敏提示，恢复后可用同一请求标识重试', { skip: !process.env.DATABASE_URL }, async t => {
    const diagnostics = [];
    t.mock.method(require('../server/logger').logger, 'warn', (fields, message) => {
        if (message === 'PPT 上游模型请求失败') diagnostics.push(fields);
    });
    let upstreamStatus = 502, calls = 0;
    const { request } = await startApi(t, () => {
        calls++;
        if (upstreamStatus) throw Object.assign(new Error('测试原始上游错误正文'), {
            status: upstreamStatus, response: { status: upstreamStatus, data: { error: { message: '测试上游内部信息' } } }
        });
        return { content: JSON.stringify({ outline: [{ section: '概况', slides: [{ title: '项目概况', keyPoints: ['介绍项目目标'] }] }] }) };
    });
    const body = { title: '项目汇报', topic: '项目汇报', pageCount: 1, model: '1', idempotencyKey: 'ppt-outline-gateway-' + crypto.randomUUID() };
    for (const status of [502, 503, 504]) {
        upstreamStatus = status;
        const result = await request('/ai/outline', body);
        assert.equal(result.status, status);
        assert.equal(result.data.code, status === 504 ? 'PRESENTATION_MODEL_GATEWAY_TIMEOUT' : 'PRESENTATION_MODEL_GATEWAY_UNAVAILABLE');
        assert.match(result.data.error, new RegExp(`HTTP ${status}.*切换可用模型`));
        assert.doesNotMatch(JSON.stringify(result.data), /内部信息|原始上游错误正文/);
    }
    upstreamStatus = 0;
    const recovered = await request('/ai/outline', body);
    assert.equal(recovered.status, 200, JSON.stringify(recovered.data));
    assert.equal(calls, 4);
    assert.deepEqual(diagnostics.map(event => [event.modelId, event.source, event.upstreamStatus]), [502, 503, 504].map(status => [1, 'presentation_outline', status]));
    assert.doesNotMatch(JSON.stringify(diagnostics), /内部信息|原始上游错误正文/);
});

test('大纲模型超时返回可重试的 504，按实际页数设置预算并缓存成功结果', { skip: !process.env.DATABASE_URL }, async t => {
    const diagnostics = [];
    t.mock.method(require('../server/logger').logger, 'warn', (fields, message) => {
        if (message === 'PPT 模型请求超时') diagnostics.push(fields);
    });
    const calls = [];
    const { user, request } = await startApi(t, ({ timeout, source, maxTokens, messages }) => {
        calls.push({ timeout, source, maxTokens });
        if (calls.length === 1) throw Object.assign(new Error('timeout of 300000ms exceeded'), { code: 'ECONNABORTED' });
        if (calls.length === 2) {
            assert.match(messages[1].content, /目标页数：20/);
            return { content: '{"outline":[', truncated: true };
        }
        return {
            content: JSON.stringify({ outline: [{ section: '概况', slides: Array.from({ length: 20 }, (_, index) =>
                ({ title: '项目内容 ' + (index + 1), keyPoints: ['介绍项目目标'] })) }] })
        };
    });
    const body = { topic: '项目汇报', pageCount: '20', model: '1', idempotencyKey: 'ppt-outline-timeout-' + crypto.randomUUID() };
    const timedOut = await request('/ai/outline', body);
    assert.equal(timedOut.status, 504);
    assert.equal(timedOut.data.code, 'PRESENTATION_MODEL_TIMEOUT');
    assert.match(timedOut.data.error, /300 秒.*重试.*切换可用模型/);
    assert.doesNotMatch(timedOut.data.error, /ECONNABORTED|timeout of/);
    assert.deepEqual(await queryOne('SELECT status, error_code, response_json FROM presentation_ai_requests WHERE user_id = ? AND idempotency_key = ?',
        [user.id, body.idempotencyKey]), { status: 'failed', error_code: 'PRESENTATION_MODEL_TIMEOUT', response_json: '' });
    assert.deepEqual(diagnostics, [{ modelId: 1, source: 'presentation_outline', code: 'PRESENTATION_MODEL_TIMEOUT', timeoutMs: 300_000, timeoutKind: 'local' }]);
    const recovered = await request('/ai/outline', body);
    assert.equal(recovered.status, 200, JSON.stringify(recovered.data));
    assert.equal(recovered.data.outline.outline[0].slides.length, 20);
    assert.deepEqual(await request('/ai/outline', body), recovered);
    assert.deepEqual(calls, [
        { timeout: 300_000, source: 'presentation_outline', maxTokens: 6000 },
        { timeout: 300_000, source: 'presentation_outline', maxTokens: 6000 },
        { timeout: 300_000, source: 'presentation_outline_truncate_retry', maxTokens: 7500 }
    ]);
});

test('真实改写路由按文稿保存的设计模板生成语义页，并拒绝批准页', { skip: !process.env.DATABASE_URL }, async t => {
    let calls = 0;
    const { user, request } = await startApi(t, ({ messages, jsonObject }) => {
        calls++;
        assert.equal(jsonObject, true);
        assert.match(messages[1].content, /不输出 elements/);
        return { content: JSON.stringify({ title: '设计文稿', slides: [{ title: '改写页', layout: 'content', points: ['保留真实要点'] }] }) };
    });
    const document = await service.createPresentation(user, { title: '设计文稿', templateId: 'executive-clean' });
    const slide = document.content.slides[0], body = {
        presentationId: document.id, templateId: 'business-blue', templateVersion: 9999, model: '1',
        slide: { id: slide.id }, instruction: '整理成要点'
    };
    const result = await request('/ai/rewrite', body);
    assert.equal(result.status, 200, JSON.stringify(result.data));
    const proposal = result.data.proposal.presentation;
    assert.equal(proposal.template.id, document.template.id);
    assert.equal(proposal.template.version, document.template.version);
    assert.equal(proposal.slides.length, 1);
    assert.ok(proposal.slides[0].elements.some(element => element.content?.text.includes('保留真实要点')));
    await service.reviewPresentationSlide(user, document.id, slide.id, true);
    const denied = await request('/ai/rewrite', body);
    assert.equal(denied.status, 409);
    assert.equal(denied.data.code, 'PRESENTATION_SLIDE_APPROVED');
    assert.equal(calls, 1);
});

test('自由排版真实路由沿用模型授权，只针对保存的页面返回候选，并拒绝旧版本及已批准页', { skip: !process.env.DATABASE_URL }, async t => {
    let calls = 0;
    const { user, request } = await startApi(t, ({ messages, modelCfg }) => {
        calls++;
        assert.equal(modelCfg.model_name, 'qwen-test');
        assert.match(messages[0].content, /只填写变化/);
        return { content: JSON.stringify({ variants: [{ slide: { elements: [{ id: 'headline', x: 125, y: 100, width: 850, height: 125 }] } }] }) };
    }, async requested => {
        assert.equal(requested, 'qwen-test');
        return { id: 1, model_name: 'qwen-test', name: '测试 Qwen', context_window_tokens: 256000 };
    });
    const document = await service.createPresentation(user, { title: '自由排版接口验收', content: { slides: [{ id: 'page', layoutId: 'custom',
        elements: [{ id: 'headline', type: 'text', x: 55, y: 70, width: 800, height: 100, content: { text: '保留业务标题' }, style: { fontSize: 32 } }] }] } });
    const slide = document.content.slides[0];
    const payload = { freeLayout: true, presentationId: document.id, presentationVersion: document.version, slide, model: 'qwen-test' };
    const stale = await request('/layout-variants', { ...payload, slide: { ...slide, speakerNotes: '本地未保存' } });
    assert.equal(stale.status, 409);
    const response = await request('/layout-variants', payload);
    assert.equal(response.status, 200, JSON.stringify(response.data));
    assert.equal(response.data.variants[0]?.slide.elements.find(item => item.id === 'headline')?.x, 125, response.data.reason);
    assert.deepEqual((await service.getPresentation(user, document.id)).content.slides[0], slide);
    await service.reviewPresentationSlide(user, document.id, slide.id, true);
    const denied = await request('/layout-variants', payload);
    assert.equal(denied.data.code, 'PRESENTATION_SLIDE_APPROVED');
    assert.equal(calls, 1);
});

test('分批路由保存成功页，失败页可补齐，改动后的大纲由原草稿拒绝', { skip: !process.env.DATABASE_URL }, async t => {
    const batches = [];
    let fillMissing = false;
    const { request } = await startApi(t, ({ messages }) => {
        const outline = JSON.parse(messages[1].content.split('\n').find(line => line.startsWith('大纲：')).slice(3));
        const ids = outline.slides.map(page => page.outlinePageId);
        batches.push(ids);
        return { content: JSON.stringify({ slides: outline.slides.map(page => ({
            outlinePageId: page.outlinePageId, title: page.title,
            ...(page.layoutHint === 'chart'
                ? { layout: 'chart', ...(fillMissing ? { chart: { type: 'bar', columns: ['指标', '值'], rows: [['营收', 120]] } } : {}) }
                : { layout: 'content', points: ['已确认要点'] })
        })) }) };
    });
    const draftId = 'pptgen_' + crypto.randomBytes(16).toString('hex');
    const outline = { title: '经营分析', slides: [{ title: '概况' }, { title: '营收', layoutHint: 'chart' }, { title: '行动' }] };
    const body = { draftId, title: outline.title, outline, templateId: 'executive-clean', model: '1' };
    const partial = await request('/ai/slides', body);
    assert.equal(partial.status, 422, JSON.stringify(partial.data));
    assert.equal(partial.data.code, 'PRESENTATION_SLIDE_COVERAGE_INCOMPLETE');
    const saved = await request('/' + draftId);
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.deepEqual(saved.data.presentation.content.slides.map(slide => slide.id), ['outline_page_1', 'outline_page_3']);
    assert.deepEqual(saved.data.presentation.generation.pending.map(page => page.id), ['outline_page_2']);
    const blocked = await request('/' + draftId + '/export', { format: 'pdf' });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.code, 'PRESENTATION_GENERATION_INCOMPLETE');
    const changed = await request('/ai/slides', { ...body, outline: { ...outline, slides: [{ title: '其他大纲' }] } });
    assert.equal(changed.status, 409);
    assert.equal(changed.data.code, 'PRESENTATION_GENERATION_PLAN_CHANGED');
    fillMissing = true;
    const filled = await request('/' + draftId + '/ai/fill-missing', { model: '1' });
    assert.equal(filled.status, 200, JSON.stringify(filled.data));
    const complete = await request('/' + draftId);
    assert.deepEqual(complete.data.presentation.content.slides.map(slide => slide.id), ['outline_page_1', 'outline_page_2', 'outline_page_3']);
    assert.deepEqual(complete.data.presentation.generation.pending, []);
    assert.deepEqual(batches, [['outline_page_1', 'outline_page_2', 'outline_page_3'], ['outline_page_2'], ['outline_page_2']]);
    const { draftId: _draftId, ...proposalRequest } = body;
    const proposal = await request('/ai/slides', proposalRequest);
    assert.equal(proposal.status, 200, JSON.stringify(proposal.data));
    assert.equal(proposal.data.proposal.generatedPages, 3);
    assert.ok(proposal.data.proposal.presentation.slides[1].elements.some(element => element.type === 'chart'));
});

test('补页路由仅在显式确认后允许缺图页用正文，并保留已保存页面', { skip: !process.env.DATABASE_URL }, async t => {
    const { request } = await startApi(t, ({ messages }) => {
        const outline = JSON.parse(messages[1].content.split('\n').find(line => line.startsWith('大纲：')).slice(3));
        return { content: JSON.stringify({ slides: outline.slides.map(page => ({
            outlinePageId: page.outlinePageId, title: page.title, layout: 'content', points: ['已确认要点']
        })) }) };
    });
    const draftId = 'pptgen_' + crypto.randomBytes(16).toString('hex');
    const outline = { title: '规划', slides: [{ title: '概况' }, { title: '图片资料', layoutHint: 'image-focus' }] };
    const path = '/' + draftId;
    const partial = await request('/ai/slides', { draftId, outline, templateId: 'executive-clean', model: '1' });
    assert.equal(partial.status, 422, JSON.stringify(partial.data));
    const before = (await request(path)).data.presentation;
    assert.deepEqual(before.generation.pending.map(page => page.id), ['outline_page_2']);
    const strict = await request(path + '/ai/fill-missing', { model: '1' });
    assert.equal(strict.data.code, 'PRESENTATION_SLIDE_COVERAGE_INCOMPLETE');
    const approved = await request(path + '/ai/fill-missing', { model: '1', allowTextFallback: true });
    assert.equal(approved.status, 200, JSON.stringify(approved.data));
    assert.match(approved.data.warnings.join('\n'), /已按确认改用正文/);
    const after = (await request(path)).data.presentation;
    assert.deepEqual(after.generation.pending, []);
    assert.deepEqual(after.content.slides[0], before.content.slides[0]);
});

test('标准导出路由登记包含可见表格的 PDF', { skip: !process.env.DATABASE_URL }, async t => {
    const { user, request } = await startApi(t, () => assert.fail('导出不调用模型'));
    const document = await service.createPresentation(user, { title: '数据表', templateId: 'business-blue' });
    const content = document.content;
    content.slides[0].elements.push({
        id: 'table', type: 'table', x: 88, y: 410, width: 900, height: 220,
        columns: ['指标', '数值'], rows: [['收入', '120 万元']]
    });
    await service.savePresentationContent(user, document.id, { baseVersion: document.version, content });
    const result = await request('/' + document.id + '/export', { format: 'pdf' });
    assert.equal(result.status, 201, JSON.stringify(result.data));
    const { rendition } = result.data;
    assert.equal(rendition.format, 'pdf');
    assert.equal(rendition.mime_type, 'application/pdf');
    const { buffer } = await require('../server/services/agent-artifact-cas').readBuffer({
        ref: rendition.storage_ref, tenantId: Number(rendition.tenant_id), tenantScoped: true
    });
    assert.equal((await require('pdf-lib').PDFDocument.load(buffer)).getPageCount(), 1);
});
