'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const { createModelsRouter } = require('../server/routes/models');
const { buildModelHeaders } = require('../server/services/model-adapter');

test('模型请求支持独立的客户端标识，留空或缺省时使用原默认值', () => {
    const custom = 'A'.repeat(512);
    assert.equal(buildModelHeaders({ user_agent: custom })['User-Agent'], custom);
    assert.equal(buildModelHeaders({ user_agent: '  ' })['User-Agent'], 'Pivot-AI-Client/1.0');
    assert.equal(buildModelHeaders({})['User-Agent'], 'Pivot-AI-Client/1.0');
});

test('模型接口拒绝非法客户端标识，连接测试拒绝非文本地址、密钥和模型名称', async () => {
    const app = express();
    app.use(express.json());
    app.use(createModelsRouter({
        authMiddleware: (req, _res, next) => { req.user = { id: 1, role: 'admin', username: 'admin' }; req.log = { debug() {}, info() {}, error() {} }; next(); },
        logAction() {},
        normalizePage: () => 1,
        normalizeLimit: () => 10,
        probeLimiter: (_req, _res, next) => next()
    }));
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
        const post = (path, input) => fetch(`http://127.0.0.1:${server.address().port}/models${path}`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input)
        });
        for (const input of [{ url: 42 }, { url: 'https://example.com', api_key: {} }, { url: 'https://example.com', model_name: [] }]) {
            const response = await post('/test', input);
            assert.equal(response.status, 400);
            assert.match((await response.json()).error, /文本/);
        }
        for (const path of ['', '/test', '/fetch-remote']) {
            for (const user_agent of [null, [], 42, 'A'.repeat(513), 'A\r\nB', 'A\n', 'A\0', '客户端']) {
                const response = await post(path, { name: '模型', url: 'https://example.com', user_agent });
                assert.equal(response.status, 400);
                assert.match((await response.json()).error, /User-Agent/);
            }
        }
    } finally {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});
