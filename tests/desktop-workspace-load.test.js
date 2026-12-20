'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { loadWorkspace } = require('../desktop/load-workspace');

test('桌面端只有同源主文档已返回才延长资源等待，超时与完成后清理监听', async () => {
    const url = 'http://127.0.0.1:3017/chat';
    const page = new EventEmitter();
    const load = (address, done) => loadWorkspace({
        webContents: page,
        loadURL() {
            page.emit('did-navigate', {}, address);
            return new Promise(resolve => { if (done) setTimeout(resolve, 10); });
        }
    }, url, { connectionMs: 1, resourcesMs: 100 });
    await load(url, true);
    assert.equal(page.listenerCount('did-navigate'), 0);
    await assert.rejects(load('http://example.invalid/chat', false), /连接服务器超时/);
    await assert.rejects(load(url, false), /页面资源加载超时/);
    assert.equal(page.listenerCount('did-navigate'), 0);
});
