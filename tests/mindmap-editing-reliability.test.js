'use strict';
/* global document, window */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright');
const schema = require('../client/common/mindmap-document');

test('内网工作台保留多窗口草稿、属性修改、自动保存偏好和异步另存期间的编辑', { timeout: 150000 }, async t => {
    const app = express();
    app.use('/chat', express.static(path.resolve('client/chat')));
    app.use('/common', express.static(path.resolve('client/common')));
    const markup = fs.readFileSync('client/chat/partials/workspaces/apps-mindmaps.html', 'utf8');
    app.get('/', (_req, res) => res.send(`<!doctype html><meta charset="utf-8">
        <link rel="stylesheet" href="/common/styles/theme.css"><link rel="stylesheet" href="/chat/chat.workspace.apps.css">
        <button id="apps-back-btn"></button><span id="apps-workspace-title"></span><span id="apps-workspace-desc"></span>
        <div style="height:95vh"><div id="apps-home-view"></div>${markup}</div>
        <script src="/chat/pivot-core.js"></script><script src="/common/vendor/purify.min.js"></script>
        <script src="/chat/safe-html.js"></script><script src="/common/mindmap-document.js"></script>
        <script src="/chat/apps-workbench-mindmaps.js"></script><script>
        window.Pivot.legacy.currentUser={id:'1'};
        window.Pivot.legacy.apiFetch=(url,options)=>fetch(url,options);
        window.Pivot.exposeModule('workspaces.apps',{setStoredAppsActiveApp:()=>{}});
        window.Pivot.moduleApi('apps.mindmaps').show({artifactId:'1'});
        </script>`));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const browser = await chromium.launch({ headless: true, executablePath: require('../server/services/agent-browser').resolveChromiumExecutable(chromium) });
    t.after(async () => { await browser.close(); server.closeAllConnections(); server.close(); });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const original = schema.normalize({ id: 'root', text: '两行\n标题', children: [{ id: 'a', text: '甲' }, { id: 'b', text: '乙' }] });
    original.source = { datasetId: 'data', viewId: 'dataset-mapping', viewVersion: 1, datasetRevision: '1', generatedAt: new Date().toISOString(),
        description: '数据分组', mapping: { dimensions: ['d1'], aggregation: 'count', metric: '', limit: 10 }, refreshMode: 'auto' };
    const meta = { id: '1', role: 'owner', canEdit: true, canExport: true, title: '测试', tags: [], version: 1, versionId: '1', document: original };
    const updates = []; const errors = [];
    let conflict = false; let copy; let release; let refreshPreview = false; let releaseRefresh;
    const gate = new Promise(resolve => { release = resolve; });
    const refreshGate = new Promise(resolve => { releaseRefresh = resolve; });
    const origin = 'http://office.invalid';
    await context.route(origin + '/**', async route => {
        const req = route.request(); const url = new URL(req.url());
        if (!url.pathname.startsWith('/api/')) {
            const response = await context.request.get('http://127.0.0.1:' + server.address().port + url.pathname);
            return route.fulfill({ response });
        }
        const endpoint = url.pathname.slice('/api/apps/mindmaps'.length);
        if (endpoint === '/personal-templates') return route.fulfill({ json: { rows: [] } });
        if (endpoint === '/1' && req.method() === 'PUT') {
            const body = req.postDataJSON(); updates.push(body);
            if (conflict) return route.fulfill({ status: 409, json: { error: '版本冲突' } });
            meta.versionId = String(++meta.version); meta.document = schema.normalize(body.document);
        }
        if (!endpoint && req.method() === 'POST') {
            copy = req.postDataJSON(); await gate;
            return route.fulfill({ json: { ...meta, id: '2', document: copy.document } });
        }
        if (endpoint === '/1/refresh-source') {
            if (!refreshPreview) return route.fulfill({ json: { ...meta, unchanged: true } });
            if (!req.postDataJSON().confirmDigest) return route.fulfill({ json: { requiresConfirmation: true, generatedDigest: '1'.repeat(64), preview: '来源更新' } });
            await refreshGate;
            return route.fulfill({ json: { ...meta, version: meta.version + 1, document: original } });
        }
        if (endpoint === '/1/thumbnail') return route.fulfill({ contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') });
        if (!endpoint) return route.fulfill({ json: { rows: [meta], total: 1 } });
        if (endpoint === '/data-sources') return route.fulfill({ json: { rows: [{ id: 'data', name: '样例', columns: [{ key: 'd1', name: '类别' }] }] } });
        if (['/from-dataset', '/ai'].includes(endpoint)) return route.fulfill({ json: { document: original } });
        return route.fulfill({ json: meta });
    });
    async function page() {
        const p = await context.newPage();
        p.on('pageerror', error => errors.push(error.message));
        await p.goto(origin);
        await p.locator('#mindmap-canvas .smm-node').first().waitFor();
        assert.equal(await p.evaluate(() => window.isSecureContext), false);
        return p;
    }
    const action = (p, name) => p.locator('[data-mm-action="' + name + '"]:visible').first().click();
    const select = (p, id) => p.locator('[data-mm-node="' + id + '"]').click();
    const save = async p => {
        const response = p.waitForResponse(r => r.request().method() === 'PUT');
        await action(p, 'save'); await response;
        await p.waitForFunction(() => document.querySelector('#mindmap-save-status').textContent.includes('已保存'));
    };
    const toggle = async (p, enabled) => {
        await p.locator('#xmind-prop-tab-canvas').click();
        await p.locator('#mindmap-auto-save').setChecked(enabled);
    };
    const drafts = p => p.evaluate(async () => (await window.Pivot.moduleApi('mindmaps.drafts').candidates('1', '1')).map(item => item.document.tree.children.map(node => node.text)));
    const a = await page();
    await select(a, 'root'); await a.locator('#xmind-btn-bold').click();
    await save(a);
    assert.equal(meta.document.tree.text, '两行\n标题');
    assert.deepEqual(Object.keys(meta.document.presentation.nodes.root), ['fontWeight']);
    await a.locator('#mindmap-node-fill').evaluate(el => { el.value = '#abcdef'; el.dispatchEvent(new window.Event('change', { bubbles: true })); });
    await save(a); assert.equal(meta.document.presentation.nodes.root.fillColor, '#abcdef');
    await a.locator('#mindmap-fill-check').uncheck();
    await save(a); assert.equal(meta.document.presentation.nodes.root.fillColor, undefined);
    await a.locator('#mindmap-node-text').fill('直接保存');
    await save(a); assert.equal(meta.document.tree.text, '直接保存');
    const before = updates.length;
    await select(a, 'a'); await a.locator('#mindmap-node-text').fill('甲改'); await action(a, 'apply-node');
    await toggle(a, false); await a.waitForTimeout(3250); assert.equal(updates.length, before);
    const auto = a.waitForResponse(r => r.request().method() === 'PUT');
    await toggle(a, true); await auto; await a.waitForFunction(() => document.querySelector('#mindmap-save-status').textContent.includes('已保存'));
    assert.equal(meta.document.tree.children[0].text, '甲改');
    assert.equal(new Set(updates.map(update => update.requestKey)).size, updates.length);
    const b = await page();
    await toggle(a, false); await toggle(b, false);
    await select(a, 'a'); await a.locator('#mindmap-node-text').fill('甲草稿'); await action(a, 'apply-node');
    await select(b, 'b'); await b.locator('#mindmap-node-text').fill('乙草稿'); await action(b, 'apply-node');
    await drafts(b);
    assert.equal((await drafts(a)).length, 2);
    await save(b);
    assert.deepEqual(await drafts(a), [['甲草稿', '乙']]);
    await b.close();
    conflict = true;
    await action(a, 'save'); await a.locator('#mindmap-conflict').waitFor();
    await a.evaluate(() => { window.Pivot.moduleApi('apps.mindmaps').suspend(); });
    await a.evaluate(() => window.Pivot.moduleApi('apps.mindmaps').show());
    await a.locator('#mindmap-canvas .smm-node').first().waitFor();
    await a.locator('#mindmap-conflict').waitFor();
    assert.match(await a.locator('#mindmap-outline').textContent(), /甲草稿/);
    const submitted = a.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/mindmaps'));
    await action(a, 'copy'); await submitted;
    await select(a, 'b'); await a.locator('#mindmap-node-text').fill('另存中编辑'); await action(a, 'apply-node');
    release();
    await a.waitForFunction(() => document.querySelector('#mindmap-save-status').textContent.includes('后续修改'));
    assert.equal(copy.document.source.refreshMode, 'manual');
    assert.deepEqual(await drafts(a), [['甲草稿', '另存中编辑']]);
    await action(a, 'reload'); await action(a, 'dialog-confirm');
    await a.waitForFunction(() => document.querySelector('#mindmap-outline').textContent.includes('乙草稿'));
    conflict = false;
    refreshPreview = true;
    await action(a, 'refresh-source'); await action(a, 'dialog-confirm');
    await a.locator('#mindmap-dialog-body pre').waitFor();
    const refreshRequest = a.waitForRequest(req => req.url().endsWith('/refresh-source') && Boolean(req.postDataJSON().confirmDigest));
    await action(a, 'dialog-confirm'); await refreshRequest;
    await select(a, 'b'); await a.locator('#mindmap-node-text').fill('刷新期间的输入');
    releaseRefresh();
    await a.locator('#mindmap-conflict').waitFor();
    assert.match(await a.locator('#mindmap-outline').textContent(), /刷新期间的输入/);
    await action(a, 'reload'); await action(a, 'dialog-confirm');
    await a.waitForFunction(() => document.querySelector('#mindmap-outline').textContent.includes('乙草稿'));
    await select(a, 'a'); await a.locator('#mindmap-node-text').fill('等待恢复的输入'); await action(a, 'apply-node');
    assert.equal((await drafts(a)).length, 1);
    await a.reload();
    await action(a, 'draft-restore');
    await a.waitForFunction(() => document.querySelector('#mindmap-outline').textContent.includes('等待恢复的输入'));
    await save(a);
    assert.equal(meta.document.tree.children[0].text, '等待恢复的输入');
    await select(a, 'root'); await action(a, 'ai-expand');
    await a.locator('#mindmap-branch-prompt').fill('请补充两个分支');
    await action(a, 'ai-branch-generate'); await action(a, 'ai-branch-retry');
    assert.equal(await a.locator('#mindmap-branch-prompt').inputValue(), '请补充两个分支');
    await a.keyboard.press('Escape');
    const thumbnail = a.waitForResponse(r => r.url().endsWith('/thumbnail'));
    await action(a, 'library'); await thumbnail;
    await a.waitForFunction(() => document.querySelector('.mindmap-thumbnail')?.naturalWidth > 0);
    await action(a, 'ai');
    await a.locator('#mindmap-ai-prompt').fill('保留我的输入');
    await action(a, 'ai-generate'); await action(a, 'ai-retry');
    assert.equal(await a.locator('#mindmap-ai-prompt').inputValue(), '保留我的输入');
    await a.keyboard.press('Escape');
    await a.locator('#mindmap-more-btn').click(); await action(a, 'dataset-mapping'); await action(a, 'dataset-configure');
    await a.locator('#mindmap-source-level-1').selectOption('d1');
    await a.locator('#mindmap-source-limit').fill('42'); await a.locator('#mindmap-source-auto').check();
    await action(a, 'dataset-preview'); await a.locator('[data-mm-action="dataset-save"]').waitFor();
    await action(a, 'dataset-configure');
    assert.equal(await a.locator('#mindmap-source-level-1').inputValue(), 'd1');
    assert.equal(await a.locator('#mindmap-source-limit').inputValue(), '42');
    assert.ok(await a.locator('#mindmap-source-auto').isChecked());
    await a.keyboard.press('Escape');
    await a.evaluate(() => window.Pivot.moduleApi('apps.mindmaps').show({ handoff: { text: '长'.repeat(12001), sourceSessionId: 'session' } }));
    assert.equal((await a.locator('#mindmap-ai-prompt').inputValue()).length, 12001);
    assert.match(await a.locator('#mindmap-ai-status').textContent(), /12000/);
    assert.deepEqual(errors, []);
});
