'use strict';
const { assert, test, runExpressHandlers } = require('./security-helpers');
const { queryOne, execute } = require('../server/db/client');
const { createModelsRouter } = require('../server/routes/models');
const { getUserRunnableModelsAsync } = require('../server/services/models');
const { encryptSecret } = require('../server/security');

function makeModelsRouter(user) {
    return createModelsRouter({
        authMiddleware: (req, _res, next) => { req.user = user; next(); },
        logAction: () => {},
        normalizePage: value => Number(value) || 1,
        normalizeLimit: value => Number(value) || 20
    });
}

async function patchModelStatus(user, id, body) {
    const router = makeModelsRouter(user);
    const route = router.stack.find(layer => layer.route?.path === '/models/:id/status' && layer.route?.methods?.patch);
    const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; return this; } };
    await runExpressHandlers(route.route.stack.map(layer => layer.handle), { params: { id: String(id) }, user, body }, response);
    return response;
}

async function getModels(user, queryParams = {}) {
    const router = makeModelsRouter(user);
    const route = router.stack.find(layer => layer.route?.path === '/models' && layer.route?.methods?.get);
    const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; return this; } };
    await runExpressHandlers(route.route.stack.map(layer => layer.handle), { query: queryParams, user }, response);
    return response;
}

async function updateModel(user, id, body) {
    const router = makeModelsRouter(user);
    const route = router.stack.find(layer => layer.route?.path === '/models/:id' && layer.route?.methods?.put);
    const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; return this; } };
    await runExpressHandlers(route.route.stack.map(layer => layer.handle), { params: { id: String(id) }, user, body }, response);
    return response;
}

async function testModel(user, id) {
    const router = makeModelsRouter(user);
    const route = router.stack.find(layer => layer.route?.path === '/models/test' && layer.route?.methods?.post);
    const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; return this; } };
    await runExpressHandlers(route.route.stack.map(layer => layer.handle), { body: { id: String(id), url: '********', api_key: '********' }, user }, response);
    return response;
}

test('模型支持关闭与开启：停用模型不删除配置、自动清除默认引用且不出现在可运行列表', async () => {
    const admin = await queryOne("SELECT id, username, role, unit FROM users WHERE username = 'admin'");
    assert.ok(admin);
    const suffix = `${process.pid}_${Date.now()}`;
    const user = await queryOne('INSERT INTO users (username, password_hash, unit, role, status) VALUES (?, ?, ?, ?, ?) RETURNING id, username, role, unit', [`status_usr_${suffix}`, 'hash', '研发部', 'user', 'active']);
    const subAdmin = await queryOne('INSERT INTO users (username, password_hash, unit, role, status) VALUES (?, ?, ?, ?, ?) RETURNING id, username, role, unit', [`status_subadmin_${suffix}`, 'hash', '研发部', 'admin', 'active']);
    const stranger = await queryOne('INSERT INTO users (username, password_hash, unit, role, status) VALUES (?, ?, ?, ?, ?) RETURNING id, username, role, unit', [`status_str_${suffix}`, 'hash', '财务部', 'user', 'active']);
    const secret = encryptSecret('stored-key', 'models.api_key');
    const globalModel = await queryOne("INSERT INTO models (user_id, name, url, model_name, api_key, allowed_units, is_default, status) VALUES (NULL, ?, ?, ?, ?, '', 1, 'active') RETURNING id", [`status_global_${suffix}`, 'https://models.example.com/v1', 'global-chat', secret]);
    const personalModel = await queryOne("INSERT INTO models (user_id, name, url, model_name, api_key, allowed_units, is_default, status) VALUES (?, ?, ?, ?, ?, '', 1, 'active') RETURNING id", [user.id, `status_personal_${suffix}`, 'https://models.example.com/v1', 'personal-chat', secret]);
    const subAdminPersonalModel = await queryOne("INSERT INTO models (user_id, name, url, model_name, api_key, allowed_units, is_default, status) VALUES (?, ?, ?, ?, ?, '', 0, 'disabled') RETURNING id", [subAdmin.id, `status_subadmin_personal_${suffix}`, 'https://models.example.com/v1', 'subadmin-chat', secret]);

    try {
        await execute('UPDATE users SET default_model_id = ? WHERE id = ?', [globalModel.id, user.id]);
        await execute("INSERT INTO app_settings (key, value) VALUES ('default_model_id', ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [String(globalModel.id)]);

        // 1. 普通用户不能关闭全局模型
        const forbidGlobal = await patchModelStatus(user, globalModel.id, { status: 'disabled' });
        assert.equal(forbidGlobal.statusCode, 403);

        // 2. 陌生用户不能关闭他人的个人模型
        const forbidStranger = await patchModelStatus(stranger, personalModel.id, { status: 'disabled' });
        assert.equal(forbidStranger.statusCode, 403);

        // 3. 非法状态值拒绝
        const invalidStatus = await patchModelStatus(admin, globalModel.id, { status: 'invalid_status' });
        assert.equal(invalidStatus.statusCode, 400);

        // 4. 超管关闭全局模型：状态变更为 disabled，同时清除默认标记与引用
        const closeGlobal = await patchModelStatus(admin, globalModel.id, { status: 'disabled' });
        assert.equal(closeGlobal.statusCode, 200);
        assert.equal(closeGlobal.body.status, 'disabled');

        const updatedGlobalRow = await queryOne('SELECT status, is_default FROM models WHERE id = ?', [globalModel.id]);
        assert.equal(updatedGlobalRow.status, 'disabled');
        assert.equal(Number(updatedGlobalRow.is_default), 0);
        assert.equal((await queryOne("SELECT value FROM app_settings WHERE key = 'default_model_id'")).value, '');
        assert.equal((await queryOne('SELECT default_model_id FROM users WHERE id = ?', [user.id])).default_model_id, null);

        // 5. 个人用户关闭自己的模型
        const closePersonal = await patchModelStatus(user, personalModel.id, { status: 'disabled' });
        assert.equal(closePersonal.statusCode, 200);
        assert.equal(closePersonal.body.status, 'disabled');
        const updatedPersonalRow = await queryOne('SELECT status, is_default FROM models WHERE id = ?', [personalModel.id]);
        assert.equal(updatedPersonalRow.status, 'disabled');

        // 6. 停用的模型不出现在用户的可运行列表
        const runnableList = await getUserRunnableModelsAsync(user);
        assert.equal(runnableList.some(item => Number(item.id) === Number(globalModel.id)), false);
        assert.equal(runnableList.some(item => Number(item.id) === Number(personalModel.id)), false);

        // 7. GET /models 列表默认展示 active 与 disabled 模型（供管理员设置页面查看与管理）
        const allList = await getModels(admin, { limit: '100' });
        assert.equal(allList.statusCode, 200);
        const globalInList = allList.body.data.find(item => Number(item.id) === Number(globalModel.id));
        const personalInList = allList.body.data.find(item => Number(item.id) === Number(personalModel.id));
        assert.ok(globalInList);
        assert.equal(globalInList.status, 'disabled');
        assert.ok(personalInList);
        assert.equal(personalInList.status, 'disabled');

        // 7b. 普通用户与非 admin 的普通管理员查看 GET /models：能看到自己停用的个人模型，但绝看不到已被关闭的全局模型
        const userList = await getModels(user, { limit: '100' });
        assert.equal(userList.statusCode, 200);
        assert.equal(userList.body.data.some(item => Number(item.id) === Number(globalModel.id)), false, '普通用户不应在模型列表中看到已关闭的全局模型');
        assert.equal(userList.body.data.some(item => Number(item.id) === Number(personalModel.id)), true, '普通用户应能看到自己已停用的个人模型');

        const subAdminList = await getModels(subAdmin, { limit: '100' });
        assert.equal(subAdminList.statusCode, 200);
        assert.equal(subAdminList.body.data.some(item => Number(item.id) === Number(globalModel.id)), false, '普通管理员不应在模型配置列表中看到 admin 已关闭的全局模型');
        assert.equal(subAdminList.body.data.some(item => Number(item.id) === Number(subAdminPersonalModel.id)), true, '普通管理员应能看到自己已停用的个人模型');
        const subAdminDisabledList = await getModels(subAdmin, { status: 'disabled', limit: '100' });
        assert.equal(subAdminDisabledList.body.data.some(item => Number(item.id) === Number(globalModel.id)), false, '普通管理员筛选 disabled 时也不应看到已关闭的全局模型');

        // 7c. 普通用户与普通管理员不能对已关闭的全局模型发起测试
        const userTestDisabledGlobal = await testModel(user, globalModel.id);
        assert.equal(userTestDisabledGlobal.statusCode, 403, '普通用户测试已关闭的全局模型必须返回 403');
        const subAdminTestDisabledGlobal = await testModel(subAdmin, globalModel.id);
        assert.equal(subAdminTestDisabledGlobal.statusCode, 403, '普通管理员测试已关闭的全局模型必须返回 403');

        // 7d. 管理员测试已关闭的全局模型、个人测试自己已关闭的私有模型，均应拦截返回 400
        const adminTestDisabledGlobal = await testModel(admin, globalModel.id);
        assert.equal(adminTestDisabledGlobal.statusCode, 400, '管理员测试未开启的全局模型必须返回 400');
        assert.equal(adminTestDisabledGlobal.body.success, false);
        assert.match(adminTestDisabledGlobal.body.error, /尚未开启/);

        const userTestDisabledPersonal = await testModel(user, personalModel.id);
        assert.equal(userTestDisabledPersonal.statusCode, 400, '用户测试自己未开启的个人模型必须返回 400');
        assert.equal(userTestDisabledPersonal.body.success, false);
        assert.match(userTestDisabledPersonal.body.error, /尚未开启/);

        // 8. 传递 status=active 时过滤掉已关闭模型
        const activeOnlyList = await getModels(admin, { status: 'active', limit: '100' });
        assert.equal(activeOnlyList.body.data.some(item => Number(item.id) === Number(globalModel.id)), false);

        // 9. 重新开启模型
        const reopenGlobal = await patchModelStatus(admin, globalModel.id, { status: 'active' });
        assert.equal(reopenGlobal.statusCode, 200);
        assert.equal(reopenGlobal.body.status, 'active');
        assert.equal((await queryOne('SELECT status FROM models WHERE id = ?', [globalModel.id])).status, 'active');
        await execute('UPDATE models SET user_agent = ? WHERE id = ?', ['Global/1.0', globalModel.id]);
        const shared = (await getModels(user)).body.data.find(item => item.id === globalModel.id);
        assert.ok(shared);
        assert.equal(shared.user_agent, undefined);
        const sharedForSubAdmin = (await getModels(subAdmin)).body.data.find(item => item.id === globalModel.id);
        assert.ok(sharedForSubAdmin, '全局模型重新开启后普通管理员应恢复可见');
        const managed = (await getModels(admin)).body.data.find(item => item.id === globalModel.id);
        assert.equal(managed.user_agent, 'Global/1.0');

        // 10. PUT /models/:id 支持编辑时开启/关闭模型
        const editDisable = await updateModel(user, personalModel.id, {
            name: `status_personal_${suffix}`,
            url: 'https://models.example.com/v1',
            model_name: 'personal-chat',
            api_key: '********',
            status: 'active'
        });
        assert.equal(editDisable.statusCode, 200);
        assert.equal((await queryOne('SELECT status FROM models WHERE id = ?', [personalModel.id])).status, 'active');
    } finally {
        await execute('DELETE FROM models WHERE id IN (?, ?, ?)', [globalModel.id, personalModel.id, subAdminPersonalModel.id]);
        await execute('DELETE FROM users WHERE id IN (?, ?, ?)', [user.id, subAdmin.id, stranger.id]);
        const { closePgPool } = require('../server/db/pg-connection');
        await closePgPool();
    }
});

test('模型配置前端隐藏未开启模型的测试按钮并阻止测试请求', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');
    const code = fs.readFileSync(path.join(__dirname, '..', 'client/chat/models.js'), 'utf8');

    const makeEl = (id = '') => {
        const classSet = new Set();
        const listeners = new Map();
        const el = {
            id,
            value: '',
            checked: false,
            disabled: false,
            hidden: false,
            innerText: '',
            textContent: '',
            innerHTML: '',
            dataset: {},
            classList: {
                add: (...names) => names.forEach(n => classSet.add(n)),
                remove: (...names) => names.forEach(n => classSet.delete(n)),
                toggle: (name, force) => {
                    const next = force === undefined ? !classSet.has(name) : Boolean(force);
                    if (next) classSet.add(name); else classSet.delete(name);
                    return next;
                },
                contains: name => classSet.has(name)
            },
            addEventListener: (type, fn) => listeners.set(type, [...(listeners.get(type) || []), fn]),
            dispatch: type => (listeners.get(type) || []).forEach(fn => fn({ currentTarget: el, target: el })),
            closest: () => null
        };
        return el;
    };

    const elementIds = [
        'model-list-body', 'retrieval-model-services-body', 'm-id', 'm-scope', 'm-name', 'm-url', 'm-model', 'm-key', 'm-user-agent',
        'm-daily-limit', 'm-units', 'm-temp', 'm-max-tokens', 'm-max-input-tokens', 'm-context-window-tokens',
        'm-max-concurrent', 'm-monitor-url', 'm-tool-call-mode', 'm-tool-call-probe-status', 'm-supports-vision',
        'modal-model-video', 'modal-model-video-status', 'm-supports-reasoning', 'm-chat-thinking-enabled',
        'm-thinking-control-mode', 'm-thinking-effort', 'm-input-price', 'm-output-price', 'm-price-currency',
        'm-status-enabled', 'modal-model-test', 'model-modal-title', 'model-modal-container'
    ];
    const elements = new Map(elementIds.map(id => [id, makeEl(id)]));
    const toasts = [];
    const testRequests = [];
    const modelsData = [
        { id: 101, user_id: null, name: '已启用全局模型', url: 'https://a.example/v1', model_name: 'a', status: 'active' },
        { id: 102, user_id: null, name: '已停用全局模型', url: 'https://b.example/v1', model_name: 'b', status: 'disabled' },
        { id: 103, user_id: 1, name: '已停用个人模型', url: 'https://c.example/v1', model_name: 'c', status: 'disabled' }
    ];

    const sandbox = {
        API_BASE: '/api',
        pageState: { models: 1, limit: 20 },
        currentUser: { id: 1, role: 'admin', username: 'admin', unit: '研发部' },
        isAdminUser: () => true,
        isSuperAdminUser: () => true,
        authHeaders: extra => ({ ...(extra || {}) }),
        escapeHtml: v => String(v ?? ''),
        encodeActionArg: v => encodeURIComponent(JSON.stringify(v)),
        formatTokenAmount: v => String(v || 0),
        formatTokenInputValue: v => String(v || ''),
        formatDateToCN: v => String(v || ''),
        refreshModelSelector: () => {},
        renderPagination: () => {},
        handleUnauthorized: () => {},
        showToast: (msg, type) => toasts.push({ msg, type }),
        PivotSafeHtml: { setHtml: (el, html) => { if (el) el.innerHTML = String(html || ''); } },
        document: {
            getElementById: id => elements.get(id) || null,
            querySelector: () => null,
            createElement: () => makeEl()
        },
        window: { Pivot: { legacy: {}, exposeModule: () => {}, getModule: () => ({}) } },
        apiFetch: async url => {
            if (url === '/api/models/test') {
                testRequests.push(url);
                return { ok: true, json: async () => ({ success: true }) };
            }
            if (url.startsWith('/api/models?')) {
                return { status: 200, ok: true, json: async () => ({ data: modelsData, total: modelsData.length }) };
            }
            return { status: 200, ok: true, json: async () => ({}) };
        }
    };

    vm.runInNewContext(code, sandbox);
    await sandbox.window.Pivot.legacy.loadModels(1);
    const listHtml = elements.get('model-list-body').innerHTML;
    const rowHtml = id => {
        const start = listHtml.indexOf(`id="model-row-${id}"`);
        const end = listHtml.indexOf('</tr>', start);
        return listHtml.slice(start, end);
    };

    assert.match(rowHtml(101), /data-model-action="test"/, '已启用模型应显示测试按钮');
    assert.doesNotMatch(rowHtml(102), /data-model-action="test"/, '未开启的全局模型不应显示测试按钮');
    assert.doesNotMatch(rowHtml(103), /data-model-action="test"/, '未开启的个人模型不应显示测试按钮');

    await sandbox.window.Pivot.legacy.testExistingModel(modelsData[1]);
    await sandbox.window.Pivot.legacy.testExistingModel(modelsData[2]);
    assert.equal(testRequests.length, 0, '对未开启模型调用测试函数不应发出网络请求');
    assert.ok(toasts.some(t => /尚未开启/.test(t.msg)));

    // 编辑未开启模型时弹窗内不显示测试连接按钮，且无法触发测试
    sandbox.window.Pivot.legacy.prepareEditModel(modelsData[1]);
    assert.equal(elements.get('modal-model-test').hidden, true);
    assert.equal(elements.get('modal-model-test').classList.contains('hidden'), true);
    await sandbox.window.Pivot.legacy.testModelConfig();
    assert.equal(testRequests.length, 0);

    // 编辑已启用模型时显示测试连接按钮，若手动关掉启用开关则立即隐藏测试按钮
    sandbox.window.Pivot.legacy.prepareEditModel(modelsData[0]);
    assert.equal(elements.get('modal-model-test').hidden, false);
    elements.get('m-status-enabled').checked = false;
    elements.get('m-status-enabled').dispatch('change');
    assert.equal(elements.get('modal-model-test').hidden, true);
    await sandbox.window.Pivot.legacy.testModelConfig();
    assert.equal(testRequests.length, 0);
});
