'use strict';
/* global window, document */
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const { fork } = require('node:child_process');
const path = require('node:path');

test('写入积压、日志新增丢弃和磁盘异常触发监控，重复巡检不刷屏', async t => {
    const queue = require('../server/services/db-write-queue');
    const monitor = require('../server/services/observability');
    const logging = require('../server/logger');
    let backlog = true;
    const seen = [];
    t.mock.method(queue, 'getQueueDiagnostics', () => ({
        auditLogs: { pending: backlog ? 5 : 0, oldestMs: backlog ? 3700000 : 0, dropped: 0, durable: true },
        apiCallLogs: { pending: 0, dropped: 3, oldestMs: 0, durable: false }
    }));
    t.mock.method(logging, 'checkLogDisk', async () => ({ status: 'error', usedRatio: 0.98, freeBytes: 100 }));
    t.mock.method(monitor, 'recordObservabilityEvent', async value => { seen.push(value); return { id: 1 }; });
    const health = require('../server/services/audit-health');
    await health.check();
    assert.equal(health.snapshot().queues[0].unhealthy,true);
    assert.equal(health.snapshot().recentDrops,true);
    assert.equal(health.snapshot().disk.freeBytes,100);
    backlog = false;
    await health.check();
    assert.equal(health.snapshot().queues[0].unhealthy,false);
    for (const key of ['audit.queue-auditLogs','audit.drop-apiCallLogs','audit.disk']) {
        assert.equal(seen.filter(event => event.source === key).length,1);
    }
});

test('慢查询诊断保留耗时和计数，排除业务原文', async () => {
    assert.match(process.env.PG_TEST_SCHEMA || '', /^pivot_test_/);
    const { recordSlowSql, recordSlowRagRetrieval } = require('../server/services/observability');
    const { execute } = require('../server/db/client');
    const sql = await recordSlowSql("SELECT 'sample-private-sql'", 600000, [1]);
    const rag = await recordSlowRagRetrieval({ query:'sample-private-query', durationMs:600000, matches:2 });
    try {
        assert.ok(sql && rag);
        assert.doesNotMatch(JSON.stringify([sql,rag]),/sample-private/);
        assert.match(JSON.stringify(sql), /statementHash/);
        assert.match(JSON.stringify(rag), /matchedCount/);
    } finally {
        for (const event of [sql,rag]) if (event) await execute('DELETE FROM observability_events WHERE id=?',[event.id]);
    }
});

test('异步文件日志退出前可冲刷，运行日志不复制请求正文、查询内容或队列样本', async t => {
    const dir = await fs.mkdtemp(path.join(require('node:os').tmpdir(),'pivot-runtime-logs-'));
    t.after(() => fs.rm(dir,{ recursive:true,force:true }));
    const script = `
        const { logger, httpLogger, flushDiagnosticLogs, getLogFileStatus } = require('./server/logger');
        const express = require('express'), app = express();
        app.use(httpLogger);
        app.get('/api/sample/:id', (_req,res)=>res.json({ ok:true }));
        app.post('/api/mcp/helper/touch', (req,res)=>res.sendStatus(req.query.deny ? 403 : 200));
        const server = app.listen(0,'127.0.0.1', async () => {
            await fetch('http://127.0.0.1:' + server.address().port + '/api/sample/428?text=sample-private-query');
            for (const suffix of ['', '?deny=1']) await fetch('http://127.0.0.1:' + server.address().port + '/api/mcp/helper/touch' + suffix, { method: 'POST' });
            logger.info({ requestMessages: 'sample-private-message', batchSample: { item:'sample-private-item' } },'日志冲刷验收');
            server.closeAllConnections(); server.close();
            for(let i=0; i<100 && !getLogFileStatus().ready; i++) await new Promise(r=>setTimeout(r,10));
            flushDiagnosticLogs();
            process.exit(0);
        });`;
    const child = fork('-e',[script],{ cwd:path.resolve(__dirname,'..'), windowsHide:true,
        env:{ ...process.env, LOG_DIR:dir, NODE_ENV:'production', LOG_LEVEL:'info', LOG_HTTP_SAMPLE_PERCENT:'100' },
        stdio:['ignore','ignore','inherit','ipc'] });
    assert.equal((await once(child,'exit'))[0],0);
    const body = await fs.readFile(path.join(dir,'pivot.log'),'utf8');
    assert.match(body,/日志冲刷验收/);
    assert.match(body,/\/api\/sample\/:id/);
    assert.doesNotMatch(body,/sample-private/);
    assert.match(body, /helper\/touch 403/);
    assert.doesNotMatch(body, /helper\/touch 200/);
});

test('审计日志页面左对齐布局、模块来源拆列展示，历史无元数据记录不渲染冗余执行者', { timeout: 60000 }, async () => {
    const express = require('express');
    const http = require('node:http');
    const { chromium } = require('playwright');
    const logsHtml = await fs.readFile(path.resolve(__dirname, '../client/chat/partials/settings/logs.html'), 'utf8');
    const app = express();
    app.use('/chat', express.static(path.resolve(__dirname, '../client/chat')));
    app.use('/common', express.static(path.resolve(__dirname, '../client/common')));
    app.get('/', (_req, res) => res.send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
        <link rel="stylesheet" href="/common/styles/theme.css">
        <link rel="stylesheet" href="/chat/chat.workspace.settings.css">
        <div class="modal settings-workspace-view" style="text-align:center">${logsHtml}</div>
        <script>
            window.API_BASE = '/api';
            window.Pivot = {
                legacy: { currentUser: { id: 1, username: 'admin', role: 'admin' }, loadLogs: () => {} },
                modules: {},
                moduleApi(name) { return this.modules[name]; },
                exposeModule(name, api) {
                    this.modules[name] = api;
                    if (name === 'settings.audit') window.auditApi = api;
                }
            };
            window.isSuperAdminUser = () => true;
            window.formatDateToCN = value => String(value || '');
            window.renderPagination = () => {};
            window.renderTableMessage = (tbody, cols, msg) => { tbody.innerHTML = '<tr><td colspan="' + cols + '">' + msg + '</td></tr>'; };
            window.showToast = () => {};
            window.downloadFileByFetch = () => {};
            window.apiFetch = async (url) => {
                if (url.includes('/admin/compliance/jobs')) return { ok: true, json: async () => ({ job: null }) };
                return {
                    ok: true,
                    json: async () => ({
                        total: 2,
                        asOf: '2026-12-14 14:20:00',
                        boundary: '20',
                        health: {
                            auditDays: 365, apiDays: 180, mcpDays: 30, paused: false, cleanupFailed: false, recentDrops: false,
                            queues: [{ name: 'auditLogs', pending: 0, oldestMs: 0, dropped: 0, unhealthy: false }],
                            file: { ready: true, dropped: 0, maxArchives: 5, archiveDays: 30 },
                            disk: { status: 'ok', freeBytes: 65 * 1024 ** 3 }
                        },
                        data: [
                            { id: 7044, dataset: 'audit', timestamp: '2026-12-14 09:50:55', username: 'admin', nickname: '管理员', unit: '信息中心', action: '读取业务请求', details: '/api/events', ip_address: '127.0.0.1', audit_meta: { code: 'GET /api/events', module: 'other', source: 'desktop', result: 'interrupted', actorType: 'user', unit: '运维保障部', objectType: 'other', reason: 'CLIENT_CLOSED', requestId: 'req-1', operationId: 'op-1' } },
                            { id: 7043, dataset: 'audit', timestamp: '2026-12-13 22:47:30', username: 'admin', nickname: '管理员', unit: '办公室', action: '重新生成回答', details: '重新生成会话: abc', ip_address: '127.0.0.1', user_id: 1, audit_meta: null },
                            { id: 7045, dataset: 'audit', timestamp: '2026-12-14 14:20:00', username: 'admin', nickname: '管理员', action: '查看审计日志', details: '本页 15 条', ip_address: '127.0.0.1', audit_meta: { code: 'audit.read', module: 'audit', source: 'web', result: 'success', actorType: 'user', requestId: 'req-read', operationId: 'op-read' } },
                            { id: 7046, dataset: 'audit', timestamp: '2026-12-14 14:21:00', username: 'admin', nickname: '管理员', action: '提交业务请求', details: '/api/agents/local-devices/:deviceId/attest', ip_address: '127.0.0.1', audit_meta: { code: 'POST /api/agents/local-devices/:deviceId/attest', module: 'delivery', source: 'web', result: 'accepted', actorType: 'user', objectType: 'local-devices', requestId: 'req-job', operationId: 'job-99', objectId: 'job-99' } },
                            { id: 7047, dataset: 'audit', timestamp: '2026-12-14 14:22:00', username: 'admin', nickname: '管理员', action: '提交业务请求', details: '/api/apps/official-writing/generate', ip_address: null, audit_meta: { code: 'POST /api/apps/official-writing/generate', module: 'document', source: 'desktop', result: 'success', actorType: 'user', objectType: 'document', requestId: 'req-doc', operationId: 'op-doc' } }
                        ]
                    })
                };
            };
        </script>
        <script src="/chat/stats-monitor-utils.js"></script>
        <script src="/chat/audit-requests.js"></script>
        <script src="/chat/audit-center.js"></script>`));
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    let browser;
    try {
        browser = await chromium.launch({ headless: true, executablePath: require('../server/services/agent-browser').resolveChromiumExecutable(chromium) });
        const page = await browser.newPage({ viewport: { width: 1366, height: 860 } });
        await page.goto(`http://127.0.0.1:${server.address().port}/`);
        await page.evaluate(async () => {
            document.getElementById('tab-content-logs').classList.remove('hidden');
            document.querySelectorAll('.super-admin-only').forEach(el => el.classList.remove('hidden'));
            await window.auditApi.load(1, 20);
        });
        const headers = await page.locator('#tab-content-logs thead th').allInnerTexts();
        assert.deepEqual(headers, ['序号', '时间', '用户', '显示名', '部门', 'IP', '模块', '功能', '来源', '操作', '结果', '详情']);
        assert.equal(await page.locator('#tab-content-logs').evaluate(el => window.getComputedStyle(el).textAlign), 'left');
        assert.equal(await page.locator('#audit-health').evaluate(el => window.getComputedStyle(el).textAlign), 'left');
        const headLayout = await page.evaluate(() => {
            const head = document.querySelector('#tab-content-logs .audit-page-head');
            const health = document.getElementById('audit-health');
            const pkgBtn = document.getElementById('audit-package-btn');
            const hRect = health.getBoundingClientRect();
            const bRect = pkgBtn.getBoundingClientRect();
            return {
                insideHead: Boolean(head && head.contains(health)),
                sameRow: Math.abs(hRect.top - bRect.top) < 8,
                leftOfPackageBtn: hRect.right <= bRect.left + 1
            };
        });
        assert.deepEqual(headLayout, { insideHead: true, sameRow: true, leftOfPackageBtn: true });
        const firstCells = await page.locator('#log-list-body tr').first().locator('td').allInnerTexts();
        assert.equal(firstCells[2], 'admin');
        assert.equal(firstCells[3], '管理员');
        assert.equal(firstCells[4], '运维保障部');
        assert.equal(firstCells[5], '127.0.0.1');
        assert.equal(firstCells[6], '其他');
        assert.equal(firstCells[7], '实时事件推送');
        assert.equal(firstCells[8], '桌面');
        assert.equal(firstCells[10], '中断');
        assert.equal(firstCells[11], '实时事件推送流');
        const secondCells = await page.locator('#log-list-body tr').nth(1).locator('td').allInnerTexts();
        assert.equal(secondCells[4], '办公室');
        assert.equal(secondCells[5], '127.0.0.1');
        assert.equal(secondCells[7], '智能对话');
        const fifthCells = await page.locator('#log-list-body tr').nth(4).locator('td').allInnerTexts();
        assert.equal(fifthCells[4], '—');
        assert.equal(fifthCells[5], '—');
        assert.equal(fifthCells[6], '文档');
        assert.equal(fifthCells[7], '公文写作');
        assert.equal(fifthCells[9], '提交业务请求');
        assert.equal(fifthCells[11], '公文写作接口');
        assert.equal(await page.locator('.audit-detail-hint').count(), 0);
        const rowBox = await page.locator('#log-list-body tr').first().boundingBox();
        assert.ok(rowBox.height <= 37, '数据行高应遵循全局 36px 标准');
        const tableWrapScroll = await page.locator('.logs-table-wrap').evaluate(el => ({ sh: el.scrollHeight, ch: el.clientHeight }));
        assert.ok(tableWrapScroll.sh <= tableWrapScroll.ch + 1, '表格容器不应出现垂直滚动条');

        // 1. 点击第 1 行（GET /api/events）文字打开详情弹窗，中文化展示且仅显示「追踪请求」
        await page.locator('#log-list-body tr').first().locator('.audit-detail-trigger').click();
        assert.equal(await page.locator('#audit-detail-modal').isVisible(), true);
        const firstModalText = await page.locator('#audit-detail-content').innerText();
        assert.match(firstModalText, /实时事件推送流/);
        assert.match(firstModalText, /客户端主动断开连接/);
        assert.match(firstModalText, /读取 · 实时事件推送流/);
        assert.deepEqual(await page.locator('#audit-detail-footer button').allInnerTexts(), ['追踪请求']);
        await page.locator('#audit-detail-close').click();
        assert.equal(await page.locator('#audit-detail-modal').isVisible(), false);

        // 2. 点击历史旧记录（无 audit_meta），弹窗不输出冗余「执行者」，且无追踪按钮
        await page.locator('#log-list-body tr').nth(1).locator('.audit-detail-trigger').click();
        const legacyDetailText = await page.locator('#audit-detail-content').innerText();
        assert.match(legacyDetailText, /审计 #7043/);
        assert.doesNotMatch(legacyDetailText, /执行者/);
        assert.equal(await page.locator('#audit-detail-footer').isVisible(), false);
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#audit-detail-modal').isVisible(), false);

        // 3. 点击 audit.read 记录，不显示追踪按钮
        await page.locator('#log-list-body tr').nth(2).locator('.audit-detail-trigger').click();
        assert.equal(await page.locator('#audit-detail-footer button').count(), 0);
        await page.locator('#audit-detail-close').click();

        // 4. 点击本机设备身份证明记录，列表中文化显示且弹窗完整展示追踪按钮
        assert.equal(await page.locator('#log-list-body tr').nth(3).locator('td').nth(7).innerText(), '本机设备管理');
        assert.equal(await page.locator('#log-list-body tr').nth(3).locator('td').nth(11).innerText(), '本机设备身份证明');
        await page.locator('#log-list-body tr').nth(3).locator('.audit-detail-trigger').click();
        const jobButtons = await page.locator('#audit-detail-footer button').allInnerTexts();
        assert.deepEqual(jobButtons, ['追踪请求', '追踪操作', '追踪对象']);
        const traceBtnBox = await page.locator('#audit-detail-footer button').first().boundingBox();
        assert.ok(traceBtnBox.height <= 30, '追踪按钮应为紧凑尺寸');
        await page.locator('#audit-detail-footer button').first().click();
        assert.equal(await page.locator('#audit-detail-modal').isVisible(), false);

        const moduleBox = await page.locator('#log-filter-module').boundingBox();
        assert.ok(moduleBox.width <= 110, '下拉筛选框应保持紧凑宽度');
        assert.equal(await page.locator('.audit-more').evaluate(el => el.open), true);
        const moreGridBox = await page.locator('.audit-more-grid').boundingBox();
        const actionsBox = await page.locator('#audit-filters .filter-actions').boundingBox();
        assert.ok(actionsBox.y >= moreGridBox.y + moreGridBox.height - 1, '展开更多筛选后，重置与查询按钮应位于更多筛选下方');
        await page.locator('#log-list-body tr').nth(3).locator('.audit-detail-trigger').click();
        await page.getByRole('button', { name: '追踪对象' }).click();
        assert.equal(await page.locator('#log-filter-objectType').inputValue(), 'local-devices');
        assert.equal(await page.locator('#log-filter-objectId').inputValue(), 'job-99');
        const queries = await page.evaluate(async () => {
            const requests = [];
            const api = window.auditApi;
            const previous = window.apiFetch;
            let polls = 0;
            api.reset();
            window.apiFetch = async url => {
                if (url.includes('/compliance/jobs')) {
                    polls++;
                    return { ok: true, json: async () => ({ job: polls === 1 ? { id: 'j1', status: 'queued' } : null }) };
                }
                requests.push(new URL(url, window.location.origin).searchParams.get('boundary'));
                return previous(url);
            };
            window.downloadFileByFetch = url => requests.push(new URL(url, window.location.origin).searchParams.get('boundary'));
            await api.load(1, 15);
            await api.load(2, 15, { paginate: true });
            await api.load(1, 15, { paginate: true });
            api.download();
            const disabled = document.getElementById('audit-package-btn').disabled;
            api.reset();
            window.Pivot.legacy.currentUser = { id: 2, role: 'admin' };
            await api.load(1, 15);
            return { requests, disabled, polls };
        });
        assert.deepEqual(queries, { requests: [null, '20', '20', '20', null], disabled: true, polls: 2 });
        assert.equal(await page.locator('#audit-package-btn').isEnabled(),true);
        assert.equal(await page.locator('#audit-package').isVisible(), false, '无合规包任务时应默认隐藏提示条');

        // 5. 合规包按需显示、下载取消保留、下载成功自动删除服务端包、手动删除直删服务端包、到期自动隐藏
        const pkgScenarios = await page.evaluate(async () => {
            const api = window.auditApi;
            const prevFetch = window.apiFetch;
            const prevDownload = window.downloadFileByFetch;
            const box = document.getElementById('audit-package');
            const dlBtn = document.getElementById('audit-download');
            const deleteBtn = document.getElementById('audit-package-delete');
            const futureIso = () => new Date(Date.now() + 30 * 60 * 1000).toISOString();
            let activeJob = null;
            let downloadOutcome = true;
            const deletedIds = [];
            window.apiFetch = async (url, opts) => {
                if (url.includes('/compliance/jobs/') && opts?.method === 'DELETE') {
                    const id = decodeURIComponent(url.split('/compliance/jobs/')[1].split('?')[0]);
                    deletedIds.push(id);
                    if (activeJob && activeJob.id === id) activeJob = null;
                    return { ok: true, status: 200, json: async () => ({ deleted: true, id }) };
                }
                if (url.includes('/compliance/jobs')) {
                    return { ok: true, status: 200, json: async () => ({ job: activeJob }) };
                }
                return prevFetch(url, opts);
            };
            window.downloadFileByFetch = async () => downloadOutcome;
            const flush = () => new Promise(r => setTimeout(r, 30));

            // 5.1 就绪任务按需显示，下载取消(false)时保留且不删除服务端包，下载成功(true)后自动删除服务端包并收起
            activeJob = { id: 'pkg-download-1', status: 'ready', expires_at: futureIso(), filters: { start: '2026-12-01', end: '2026-12-14' } };
            api.reset();
            await api.load(1, 15);
            await flush();
            const shownReady = !box.hidden && !dlBtn.classList.contains('hidden') && !deleteBtn.classList.contains('hidden');

            downloadOutcome = false;
            dlBtn.click();
            await flush();
            const keptAfterCancel = !box.hidden && deletedIds.length === 0;

            downloadOutcome = true;
            dlBtn.click();
            await flush();
            const autoDeletedAfterDownload = box.hidden && deletedIds.includes('pkg-download-1');

            api.reset();
            await api.load(1, 15);
            await flush();
            const staysHiddenAfterReload = box.hidden;

            // 5.2 新任务支持点击「删除」直接删除服务端合规包并收起
            activeJob = { id: 'pkg-delete-2', status: 'ready', expires_at: futureIso(), filters: {} };
            api.reset();
            await api.load(1, 15);
            await flush();
            const shownSecond = !box.hidden;
            deleteBtn.click();
            await flush();
            const deletedManually = box.hidden && deletedIds.includes('pkg-delete-2');
            api.reset();
            await api.load(1, 15);
            await flush();
            const staysHiddenAfterDeleteReload = box.hidden;

            // 5.3 临近有效期的任务到期后自动隐藏
            activeJob = { id: 'pkg-expire-3', status: 'ready', expires_at: new Date(Date.now() + 180).toISOString(), filters: {} };
            api.reset();
            await api.load(1, 15);
            await flush();
            const shownBeforeExpiry = !box.hidden;
            await new Promise(r => setTimeout(r, 320));
            const hiddenAfterExpiry = box.hidden;

            window.apiFetch = prevFetch;
            window.downloadFileByFetch = prevDownload;
            return {
                shownReady, keptAfterCancel, autoDeletedAfterDownload, staysHiddenAfterReload,
                shownSecond, deletedManually, staysHiddenAfterDeleteReload,
                shownBeforeExpiry, hiddenAfterExpiry
            };
        });
        assert.deepEqual(pkgScenarios, {
            shownReady: true,
            keptAfterCancel: true,
            autoDeletedAfterDownload: true,
            staysHiddenAfterReload: true,
            shownSecond: true,
            deletedManually: true,
            staysHiddenAfterDeleteReload: true,
            shownBeforeExpiry: true,
            hiddenAfterExpiry: true
        });
        const sent = await page.evaluate(async () => {
            window.auditApi.reset();
            const params = [];
            const event = (id, path, ip, time, reason = 'AUTH_MISSING') => ({
                id, dataset: 'audit', category: 'background', timestamp: '2026-12-15 06:' + time,
                details: path, action: '读取业务请求', ip_address: ip,
                audit_meta: { result: 'denied', reason, source: 'desktop', code: 'GET ' + path,
                    httpStatus: 401, actorType: 'anonymous', requestId: 'poll-' + id }
            });
            const active = '/api/announcements/active', history = '/api/announcements/history';
            const data = [
                event(6, active, '10.0.0.1', '10:02'), event(5, history, '10.0.0.1', '10:01'),
                event(4, active, '10.0.0.2', '10:00'), event(3, active, '10.0.0.2', '04:00'),
                event(2, active, '10.0.0.2', '03:00', 'TOKEN_INVALID'),
                ...[1, 0].map(id => ({
                    ...event(id, '/api', '10.0.0.2', '02:00'), category: 'security', action: '提交业务请求',
                    timestamp: id ? '2026-12-15 00:00:01' : '2026-12-14 23:59:59',
                    audit_meta: { code: 'POST /api', source: 'web', httpStatus: 403, result: 'denied', reason: 'CSRF_INVALID', requestId: 'post-' + id }
                }))
            ];
            window.apiFetch = async url => {
                if (url.includes('/compliance/jobs')) return { ok: true, json: async () => ({ job: null }) };
                params.push(url);
                return { ok: true, json: async () => ({ data, total: data.length, boundary: '6' }) };
            };
            window.downloadFileByFetch = url => params.push(url);
            document.getElementById('log-filter-category').value = 'background';
            await window.auditApi.load(1, 15);
            window.auditApi.download();
            return params;
        });
        assert.equal(sent.length, 2);
        assert.ok(sent.every(url => url.includes('category=background')));
        assert.match(sent[1], /boundary=6/);
        const toggle = page.locator('.audit-group-toggle').first();
        assert.equal(await page.locator('.audit-group-toggle').count(), 2);
        assert.match(await page.locator('#audit-summary').innerText(), /2 组重复请求.*最新一条.*导出保留逐条记录/);
        const visibleRows = page.locator('#log-list-body tr:visible');
        const checkColumns = async () => {
            const aligned = await visibleRows.evaluateAll(rows => {
                const heads = Array.from(document.querySelectorAll('.audit-log-table thead th'));
                return rows.every(row => row.cells.length === heads.length && row.offsetHeight === 36
                    && Array.from(row.cells).every((cell, i) => cell.colSpan === 1
                        && cell.offsetLeft === heads[i].offsetLeft && cell.offsetWidth === heads[i].offsetWidth));
            });
            assert.ok(aligned, '页首、页尾的折叠行和普通行应与表头逐列对齐，并保持相同行高');
        };
        await checkColumns();
        assert.equal(await visibleRows.count(), 5);
        assert.equal(await toggle.innerText(), '2 条');
        assert.match(await toggle.getAttribute('aria-label'), /展开 2 条拒绝.*首次 .*10:01.*末次 .*10:02/);
        const group = visibleRows.first();
        assert.equal(await group.locator('.audit-col-index .audit-group-toggle').count(), 1);
        assert.equal(await group.locator('.audit-col-time').innerText(), '2026-12-15 06:10:01–06:10:02');
        assert.deepEqual((await group.locator('td').allInnerTexts()).slice(2, 11),
            ['未登录', '—', '—', '10.0.0.1', '未知', '系统公告', '桌面', '读取业务请求', '拒绝']);
        assert.equal(await group.locator('.audit-result-badge.is-failed').count(), 1);
        await group.locator('.audit-detail-trigger').click();
        assert.match(await page.locator('#audit-detail-content').innerText(), /poll-6/);
        await page.keyboard.press('Escape');
        await toggle.press('Enter');
        assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
        assert.equal(await visibleRows.count(), 6);
        assert.equal(await group.locator('.audit-col-time').innerText(), '2026-12-15 06:10:02');
        assert.equal(await visibleRows.nth(1).locator('.audit-col-index').innerText(), '2');
        await page.getByRole('button', { name: /获取历史公告/ }).click();
        const pollDetail = await page.locator('#audit-detail-content').innerText();
        assert.match(pollDetail, /未携带登录凭证/);
        assert.match(pollDetail, /AUTH_MISSING/);
        assert.match(pollDetail, /poll-5/);
        await page.keyboard.press('Escape');
        await toggle.click();
        await page.setViewportSize({ width: 390, height: 840 });
        await checkColumns();
        await toggle.click();
        assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
        const legacyGroup = page.locator('.audit-group-toggle').last();
        assert.match(await legacyGroup.getAttribute('aria-label'), /2 条拒绝.*安全事件.*未记录具体接口/);
        const midnight = visibleRows.last().locator('.audit-col-time');
        assert.equal(await midnight.innerText(), '2026-12-14 23:59:59–次日 00:00:01');
        assert.ok(await midnight.evaluate(cell => cell.scrollWidth <= cell.clientWidth), '跨日时间范围应完整可见');
        await legacyGroup.click();
        assert.equal(await visibleRows.count(), 7);
        await checkColumns();
        await page.getByRole('button', { name: /^未记录具体接口/ }).first().click();
        assert.match(await page.locator('#audit-detail-content').innerText(), /防跨站请求校验失败/);
        await page.keyboard.press('Escape');
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    } finally {
        await browser?.close();
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
    }
});
