'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const express = require('express');

test('登录和设备轮询在响应前断开时按服务端结果审计，空轮询、实际领取和失败分别处理', async t => {
    const writes = [];
    t.mock.method(require('../server/services/db-write-queue'), 'enqueueAuditLog', async record => { writes.push(record); });
    const { auditRequests, logAction } = require('../server/services/operation-audit');
    const user = { id: 7, username: '测试账号' };
    let loginError, claimed = false, changed = false;
    const auth = require('../server/auth');
    t.mock.method(auth, 'login', async () => {
        if (loginError) throw loginError;
        return { user };
    });
    const connector = require('../server/services/agent-local-connector');
    t.mock.method(require('../server/services/agent-local-devices'), 'assertDeviceSignature', async () => {});
    t.mock.method(connector, 'heartbeatConnector', async () => ({ grantsChanged: changed }));
    t.mock.method(connector, 'claimConnectorTask', async () => claimed
        ? { status: 'claimed', task: { id: 1 } } : { status: 'idle', task: null });
    t.mock.method(require('../server/services/agent-artifact-delivery'), 'claimDeliveryIntent', async () => claimed
        ? { status: 'claimed', intent: { id: 73 } } : { status: 'idle', intent: null });
    const pass = (_req, _res, next) => next();
    const dependencies = { authMiddleware: pass, loginLimiter: pass, isPublicRegistrationEnabled: () => false, logAction };
    const authRoutes = require('../server/routes/auth').createAuthRouter(dependencies);
    const delivery = require('../server/routes/agent-delivery').createAgentDeliveryRouter(dependencies);
    const local = express.Router();
    require('../server/routes/mcp/local-connector').mountLocalConnectorRoutes(local, pass);
    const login = '/auth/login', heartbeat = '/mcp/local-device/connector/heartbeat';
    const claim = '/mcp/local-device/connector/tasks/claim', file = '/agents/deliveries/claim';

    function request(path) {
        const req = { headers: {}, method: 'POST', route: { path }, baseUrl: '/api',
            originalUrl: '/api' + path, socket: { remoteAddress: '127.0.0.1' }, body: {} };
        if (path !== login) req.user = user;
        const res = Object.assign(new EventEmitter(), {
            statusCode: 200, getHeader() {}, status(code) { this.statusCode = code; return this; },
            json(body) { this.body = body; this.end(); }, end() {}
        });
        auditRequests(req, res, () => {});
        return { req, res };
    }
    async function run(router, path, disconnect = true) {
        writes.length = 0;
        const { req, res } = request(path);
        const handler = router.stack.find(layer => layer.route?.path === path).route.stack.at(-1).handle;
        let failure;
        handler(req, res, error => { failure = error; });
        if (disconnect) {
            res.destroyed = true;
            res.emit('close');
        }
        await new Promise(resolve => setImmediate(resolve));
        assert.ifError(failure);
        assert.ok(req.operationAudit.closed);
        await Promise.all(req.criticalWrites || []);
        return res;
    }
    await run(authRoutes, login);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].userId, user.id);
    assert.match(writes[0].details, /验证已通过.*连接中断/);
    assert.equal(writes[0].auditMeta.result, 'interrupted');
    assert.equal(writes[0].auditMeta.httpStatus, 499);

    const pgTimeoutMsg = 'Connection terminated due to connection timeout';
    loginError = new Error(pgTimeoutMsg);
    const down = await run(authRoutes, login, false);
    assert.equal(down.statusCode, 503);
    assert.equal(down.body.code, 'AUTH_SERVICE_UNAVAILABLE');
    assert.equal(writes[0].auditMeta.result, 'failed');
    assert.doesNotMatch(JSON.stringify([down.body, writes]), /connection timeout/);
    loginError = new Error('用户名或密码错误');
    await run(authRoutes, login);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].auditMeta.result, 'denied');
    assert.equal(writes[0].auditMeta.httpStatus, 401);

    for (const [router, path] of [[local, heartbeat], [local, claim], [delivery, file]]) {
        await run(router, path);
        assert.equal(writes.length, 0);
    }
    changed = claimed = true;
    await run(local, heartbeat);
    assert.equal(writes[0].auditMeta.code, 'device.grants.changed');
    await run(local, claim);
    assert.equal(writes[0].action, '领取本机连接器任务');
    assert.equal(writes[0].auditMeta.result, 'interrupted');
    await run(delivery, file);
    assert.equal(writes[0].auditMeta.objectId, '73');
    assert.equal(writes[0].auditMeta.result, 'interrupted');

    writes.length = 0;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { req, res } = request(claim);
    res.emit('close');
    t.mock.timers.tick(5000);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].auditMeta.reason, 'CLIENT_CLOSED');
    assert.equal(writes[0].auditMeta.httpStatus, 499);
    req.operationAudit.idlePoll = true;
    res.json({ success: true });
    assert.equal(writes.length, 1);

    const late = request(heartbeat);
    late.res.emit('close');
    t.mock.timers.tick(5000);
    late.req.operationAudit.grantsChanged = true;
    late.res.json({ success: true });
    assert.equal(writes.length, 3);
    assert.equal(writes[1].auditMeta.result, 'interrupted');
    assert.equal(writes[2].auditMeta.code, 'device.grants.changed');
    assert.equal(writes[2].auditMeta.result, 'success');
    assert.equal(writes[1].auditMeta.operationId, writes[2].auditMeta.operationId);
});
