'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const Sqlite = require('better-sqlite3');
const db = require('../server/db/client');
const { createMcpRouter } = require('../server/routes/mcp');
const { createToolLibraryRouter } = require('../server/routes/tool-library');
const mcp = require('../server/services/mcp-client');
const catalogs = require('../server/services/tool-catalog-releases');
const accounts = require('../server/services/connection-accounts');
const { createConnectionOAuthService } = require('../server/services/connection-oauth');
const { executeCatalogTool } = require('../server/services/tool-executor');
const { importOpenApiOperations } = require('../server/services/workflow-api-operations');
const { executeReportConfigTool } = require('../server/services/builtin-mcp-reports');
const { findJsonCandidate } = require('../server/services/builtin-mcp-format');
const { processLibraryToolJob } = require('../server/services/tool-library-jobs');
const tasks = require('../server/services/tool-tasks');
const evaluation = require('../server/services/tool-evaluations');
const kit = require('../server/services/toolkit-supply-chain');
const { executeDatabaseConnectionTool, mongoReadPipeline } = require('../server/services/database-mcp');
const { canonicalJson } = require('../server/services/canonical-json');

const pg = { skip: !process.env.DATABASE_URL };
const routerOptions = { authMiddleware: (_req, _res, next) => next(), adminMiddleware: (_req, _res, next) => next(), logAction() {} };
const root = { username: process.env.SUPER_ADMIN_USERNAME || 'admin', role: 'admin' };
const cleanups = new WeakMap();

function cleanUp(t, fn) {
    if (!cleanups.has(t)) {
        const items = [];
        cleanups.set(t, items);
        t.after(async () => { for (const cleanup of items.reverse()) await cleanup(); });
    }
    cleanups.get(t).push(fn);
}

async function makeUser(t) {
    const user = await db.queryOne(`INSERT INTO users (username, password_hash, unit, role, status)
        VALUES (?, 'hash', 'QA', 'user', 'active') RETURNING id, username, role, unit`, [`tool_integrity_${crypto.randomUUID()}`]);
    cleanUp(t, () => db.execute('DELETE FROM users WHERE id = ?', [user.id]));
    return user;
}

async function makeServer(t, user, suffix, options = {}) {
    const row = await db.queryOne(`INSERT INTO mcp_servers (user_id, name, base_url, status, scope, allowed_user_ids)
        VALUES (?, ?, ?, 'active', ?, ?) RETURNING *`, [user?.id ?? null, `Tool ${suffix}`,
        options.baseUrl || `https://${suffix}.example.test/mcp`, options.scope || 'personal', String(options.allowedUserId || '')]);
    cleanUp(t, async () => {
        await db.execute('DELETE FROM mcp_call_logs WHERE server_id = ?', [row.id]);
        await db.execute('DELETE FROM mcp_servers WHERE id = ?', [row.id]);
    });
    return row;
}

async function call(router, path, method, user, input = {}) {
    const handler = router.stack.find(layer => layer.route?.path === path && layer.route.methods[method]).route.stack.at(-1).handle;
    return new Promise((resolve, reject) => {
        const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { resolve({ status: this.statusCode, body }); } };
        Promise.resolve(handler({ user, query: method === 'get' ? input : {}, body: input, params: {} }, response, reject)).catch(reject);
    });
}

function remoteTool(extra = {}) {
    return { name: 'orders.lookup', title: '查询订单', description: '读取订单摘要', inputSchema: { type: 'object' },
        annotations: { readOnlyHint: true, idempotentHint: true }, ...extra };
}

test('共享目录按指定个人过滤，普通账户仅可见本人的全局工具调用详情', pg, async t => {
    const owner = await makeUser(t);
    const recipient = await makeUser(t);
    const outsider = await makeUser(t);
    const dbServer = await makeServer(t, owner, 'share', { baseUrl: 'pivot-db://connection/scope-test', scope: 'shared', allowedUserId: recipient.id });
    await catalogs.capture({ server: dbServer, user: owner, tools: [remoteTool({ name: 'db.list_tables' })] });
    assert.equal((await mcp.listCachedMcpTools(dbServer.id, recipient)).length, 1);
    assert.equal((await mcp.listCachedMcpTools(dbServer.id, outsider)).length, 0);
    assert.ok(!(await mcp.listCachedMcpTools(null, outsider)).some(tool => String(tool.serverId) === String(dbServer.id)));

    const global = await makeServer(t, null, 'global');
    for (const actor of [owner, outsider]) await db.execute(`INSERT INTO mcp_call_logs (user_id, server_id, tool_name, input_preview)
        VALUES (?, ?, 'catalog.test', ?)`, [actor.id, global.id, actor.username]);
    const router = createMcpRouter(routerOptions);
    const { body } = await call(router, '/mcp/call-logs', 'get', outsider);
    assert.ok(body.data.some(log => log.input_preview === outsider.username));
    assert.ok(body.data.every(log => String(log.user_id) === String(outsider.id)));
});

test('OAuth 仅所有者或系统管理员维护，停用后迟到的刷新保持失效', pg, async t => {
    const user = await makeUser(t);
    const server = await makeServer(t, user, 'oauth-fixture');
    assert.equal(accounts.canManageConnectionAccount({ ownership_scope: 'service', owner_user_id: null }, user), false);
    const connector = await createConnectionOAuthService().saveConnectorDefinition(root, {
        slug: `fixture.${crypto.randomUUID()}`, displayName: '连接测试', authType: 'oauth2',
        config: { authorizationUrl: 'https://issuer.example.test/auth', tokenUrl: 'https://issuer.example.test/token', clientId: 'fixture', redirectUris: ['https://pivot.example.test/callback'] }
    });
    const account = await accounts.createAccount(user, { connectorId: connector.id, serverId: server.id });
    cleanUp(t, async () => {
        await db.execute('DELETE FROM connection_accounts WHERE id = ?', [account.id]);
        await db.execute('DELETE FROM connector_definitions WHERE id = ?', [connector.id]);
    });
    let releaseRefresh;
    let signalReached;
    const refreshStarted = new Promise(resolve => { signalReached = resolve; });
    const oauth = createConnectionOAuthService({ assertSafeMcpOutboundUrl: async () => {}, safeJsonRequest: async ({ data }) => {
        if (data.includes('refresh_token=')) await new Promise(resolve => { releaseRefresh = resolve; signalReached(); });
        return { data: { access_token: 'fixture-token', refresh_token: 'fixture-refresh', scope: 'read' } };
    } });
    const authorization = await oauth.startAuthorization(account.id, user);
    const state = new URL(authorization.authorizationUrl).searchParams.get('state');
    assert.equal((await oauth.completeAuthorization({ state, code: 'fixture-code', user })).auth_state, 'active');
    assert.equal((await accounts.getConnectionAuthorization(account.id, user, server)).type, 'bearer');
    assert.throws(() => accounts.assertConnectionTarget(account, Number(server.id) + 1), { code: 'CONNECTION_ACCOUNT_TARGET_MISMATCH' });
    const refresh = oauth.refreshAccount(account.id, user);
    const rejected = assert.rejects(refresh, { code: 'CONNECTION_OAUTH_STATE_CONFLICT' });
    await refreshStarted;
    await accounts.transition(account.id, user, { authState: 'disabled' });
    releaseRefresh();
    await rejected;
    assert.equal((await accounts.getForUser(account.id, user)).auth_state, 'disabled');
});

test('OpenAPI 同名长标题可导入，重新导入按方法与服务路径保留独立 ID', pg, async t => {
    const user = await makeUser(t);
    const summary = '测试操作'.repeat(40);
    const spec = (url, paths) => ({ openapi: '3.0.3', servers: [{ url }], paths: Object.fromEntries(paths.map(route => [route, { get: { summary } }])) });
    const first = await importOpenApiOperations(user, { document: spec('https://one.example.test', ['/first', '/second']) });
    const second = await importOpenApiOperations(user, { document: spec('https://two.example.test', ['/first']) });
    const repeated = await importOpenApiOperations(user, { document: spec('https://one.example.test', ['/first']) });
    assert.equal(first.count, 2);
    assert.equal(new Set(first.imported.map(tool => tool.title)).size, 2);
    assert.notEqual(first.imported[0].name, second.imported[0].name);
    assert.equal(first.imported[0].name, repeated.imported[0].name);
});

test('MCP 风险变更进入待审核且不替换已生效的旧契约', pg, async t => {
    const user = await makeUser(t);
    const server = await makeServer(t, user, 'release');
    const first = await catalogs.capture({ server, user, tools: [remoteTool()] });
    const second = await catalogs.capture({ server, user, tools: [remoteTool({ annotations: { readOnlyHint: false, destructiveHint: true } })] });
    assert.equal(second.release.status, 'pending_review');
    assert.ok(second.comparison.changes.some(change => change.kind === 'policy_breaking'));
    const [visible] = await mcp.listCachedMcpTools(server.id, user);
    assert.equal(visible.catalogReleaseId, first.release.id);
    assert.equal(visible.idempotent, true);
    assert.equal(visible.side_effect, false);
});

test('目录发布只接受当前版本的评测，审核时重新校验发布依据', pg, async t => {
    const user = await makeUser(t);
    const server = await makeServer(t, user, 'assessment');
    const first = await catalogs.capture({ server, user, tools: [remoteTool()] });
    const suite = await evaluation.createToolEvalSuite(user, { name: '订单目录评测' });
    cleanUp(t, () => db.execute('DELETE FROM tool_eval_suites WHERE id = ?', [suite.id]));
    await evaluation.saveToolEvalCase(suite.id, user, { name: '订单', prompt: '查询订单', expectedToolNames: ['orders.lookup'] });
    const exact = await evaluation.runToolEvaluation(suite.id, user, { releaseId: first.release.id });
    const general = await evaluation.runToolEvaluation(suite.id, user);
    assert.equal(exact.run.summary.catalogDigest, first.release.source_digest);
    assert.deepEqual(exact.run.summary.coveredTools, [`mcp.${server.id}.orders.lookup`]);

    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const keyId = `kit-${crypto.randomUUID()}`;
    const publisher = 'Library Fixture';
    await kit.registerToolkitSigningKey(root, { keyId, publisher, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) });
    const raw = { schemaVersion: '1.0', slug: keyId, version: '1.0.0', displayName: '评测测试包', publisher,
        protocol: { type: 'mcp', versions: ['2025-11-25'] }, tools: ['orders.lookup'] };
    const { manifest } = kit.validateToolkitManifest(raw);
    delete manifest.keyId;
    delete manifest.signature;
    const signature = crypto.sign('RSA-SHA256', Buffer.from(canonicalJson(manifest)), privateKey).toString('base64');
    const release = await kit.createToolkitRelease(user, { serverId: server.id, manifest: { ...raw, keyId, signature } });
    cleanUp(t, async () => {
        await db.execute('DELETE FROM toolkit_releases WHERE id = ?', [release.id]);
        await db.execute('DELETE FROM toolkit_signing_keys WHERE key_id = ?', [keyId]);
    });
    assert.equal((await kit.validateToolkitRelease(release.id, user, { evaluationRunId: general.run.id, minTop3Rate: 1 })).status, 'blocked');
    assert.equal((await kit.validateToolkitRelease(release.id, user, { evaluationRunId: exact.run.id })).status, 'pending_review');
    await catalogs.capture({ server, user, tools: [remoteTool({ description: '读取订单和客户摘要' })] });
    await assert.rejects(kit.reviewToolkitRelease(release.id, root, { status: 'published' }), { code: 'TOOLKIT_RELEASE_GATE_FAILED' });
});

test('关系库使用连接配置上限，受治理的 MongoDB 在用户阶段之前裁剪字段', async t => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-tool-limits-'));
    const file = path.join(rootDir, 'sample.sqlite');
    const local = new Sqlite(file);
    local.exec('CREATE TABLE invoices(id INTEGER); INSERT INTO invoices VALUES (1), (2), (3)');
    local.close();
    t.after(async () => { await fs.unlink(file); await fs.rmdir(rootDir); });
    const output = await executeDatabaseConnectionTool({ database_type: 'sqlite', database_name: file, trusted_local_authorization: true, max_rows: 2 },
        'db.run_readonly_query', { sql: 'SELECT id FROM invoices', limit: 3 });
    assert.equal(output.rows.length, 2);
    assert.equal(output.truncated, true);
    assert.deepEqual(mongoReadPipeline({ field_allowlist: { invoices: ['id'] } }, 'invoices', [{ $sort: { id: 1 } }]),
        [{ $project: { _id: 0, id: 1 } }, { $sort: { id: 1 } }]);
});

test('手动执行共用 API 与数据库分发，数据库连接参数只用于选路', async () => {
    const user = { id: 1 };
    const tool = { databaseTool: true, databaseConnections: [{ serverId: 7, fullName: 'mcp.7.db.list_tables' }] };
    const dispatched = await executeCatalogTool('db.list_tables', { connectionId: '7', schema: 'public' }, user, { tool }, {}, {
        executeMcpTool: (name, input) => ({ name, input })
    });
    assert.deepEqual(dispatched, { name: 'mcp.7.db.list_tables', input: { schema: 'public' } });
    const operation = await executeCatalogTool('api.operation.test', {}, user, { tool: {} }, {}, { executeWorkflowApiOperation: id => id });
    assert.equal(operation, 'test');
});

test('后台队列认领过期运行租约，并保留原始数组结果', pg, async t => {
    const user = await makeUser(t);
    const router = createToolLibraryRouter(routerOptions);
    const response = await call(router, '/tools/invoke', 'post', user, { tool: 'models.list', input: {}, background: true });
    assert.equal(response.status, 202);
    const { id } = response.body.task;
    await db.execute(`UPDATE tool_tasks SET result_json = '{"_lease":"old-worker","_leaseUntil":1}'::jsonb WHERE id = ?`, [id]);
    await Promise.all([processLibraryToolJob(), processLibraryToolJob()]);
    const task = await tasks.getForUser(id, user);
    assert.equal(task.status, 'completed', task.error?.message);
    assert.ok(Array.isArray(task.result));
    const recorded = await db.queryOne('SELECT COUNT(*)::int AS count FROM tool_invocation_events WHERE actor_id = ? AND tool_name = ?', [user.id, 'models.list']);
    assert.equal(recorded.count, 1);
});

test('任务补交输入不能覆盖并发取消，目录 API 返回独立的分页和总数', pg, async t => {
    const user = await makeUser(t);
    const task = await tasks.create({ user, toolName: 'models.list' });
    await tasks.requestInput(task.id, user, { question: '确认' });
    const store = tasks.createToolTaskStore({ execute: async (sql, params) => {
        await tasks.requestCancel(task.id, user);
        return await db.execute(sql, params);
    } });
    assert.equal((await store.submitInput(task.id, user, { confirmed: true })).status, 'cancelled');

    const router = createToolLibraryRouter(routerOptions);
    const first = await call(router, '/tools/catalog', 'get', user, { limit: 1 });
    const second = await call(router, '/tools/catalog', 'get', user, { limit: 1, offset: 1 });
    assert.equal(first.body.data.length, 1);
    assert.equal(first.body.meta.total, second.body.meta.total);
    assert.ok(first.body.meta.total > 1);
    assert.notEqual(first.body.data[0].name, second.body.data[0].name);
});

test('报表区分扫描和匹配上限，JSON 提取继续扫描合法候选', async t => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-tool-table-'));
    const file = path.join(rootDir, 'sample.csv');
    await fs.writeFile(file, 'kind,amount\nother,1\nother,2\nmatch,3\n');
    t.after(async () => { await fs.unlink(file); await fs.rmdir(rootDir); });
    const config = { roots: [rootDir], extensions: ['csv'], maxRows: 2, maxFileMb: 1 };
    const hidden = await executeReportConfigTool(config, 'reports.query_table', { path: 'sample.csv', filters: { kind: 'match' } });
    assert.equal(hidden.rowCount, 0);
    assert.deepEqual([hidden.scanTruncated, hidden.resultTruncated, hidden.truncated], [true, false, true]);
    const limited = await executeReportConfigTool({ ...config, maxRows: 3 }, 'reports.query_table', { path: 'sample.csv', limit: 1 });
    assert.deepEqual([limited.scanTruncated, limited.resultTruncated, limited.truncated], [false, true, true]);
    assert.deepEqual(findJsonCandidate('说明 {占位} 结果 {"items":["a\\\\",{"ok":true}]}')?.value, { items: ['a\\', { ok: true }] });
});

test('工具目录按最新搜索响应渲染并显示服务端总数', async () => {
    const pending = [];
    const elements = Object.fromEntries(['mcp-product-catalog', 'mcp-catalog-total-badge', 'mcp-catalog-modal-count'].map(id => [id, {}]));
    let api;
    vm.runInNewContext(await fs.readFile(path.join(__dirname, '../client/chat/mcp-workbench-product.js'), 'utf8'), {
        window: { Pivot: { exposeModule: (_name, value) => { api = value; } } },
        document: { getElementById: id => elements[id] }, escapeHtml: String,
        PivotSafeHtml: { setHtml: (node, html) => { node.html = html; } }, API_BASE: '/api',
        apiFetch: () => new Promise(resolve => pending.push(data => resolve({ ok: true, json: async () => data })))
    });
    const older = api.loadCatalog('旧词');
    const newer = api.loadCatalog('新词');
    pending[1]({ data: [{ name: 'report', title: '报表工具', riskLevel: 4, approvalRequired: true },
        { name: 'diagram', title: '绘图', riskLevel: 3 }], meta: { total: 35, totalAuthorizedTools: 134 } });
    await newer;
    pending[0]({ data: [{ name: 'chart', title: '图表工具' }], meta: { total: 1, totalAuthorizedTools: 134 } });
    await older;
    assert.match(elements['mcp-product-catalog'].html, /报表工具/);
    assert.match(elements['mcp-product-catalog'].html, /risk-high">高风险/);
    assert.match(elements['mcp-product-catalog'].html, /risk-medium">中风险/);
    assert.match(elements['mcp-product-catalog'].html, /需审批/);
    assert.match(elements['mcp-catalog-modal-count'].textContent, /35/);
    assert.match(elements['mcp-catalog-total-badge'].textContent, /134/);
});
