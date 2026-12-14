'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function element(id) {
    return { id, value: '', checked: false, innerText: '', innerHTML: '', classList: { add() {}, remove() {}, toggle() {} }, addEventListener() {}, replaceChildren() {} };
}

function createSandbox(sessionsByUser, respond) {
    const elements = new Map(['user-record-session-select', 'user-record-include-deleted', 'user-record-refresh-btn', 'user-records-title',
        'user-records-modal', 'user-records-body', 'pagination-userRecords',
        'user-modal-container', 'u-id', 'u-username', 'u-password', 'u-nickname', 'u-unit', 'u-role', 'u-status', 'modal-user-save'].map(id => [id, element(id)]));
    const requests = [];
    const select = elements.get('user-record-session-select');
    const sandbox = {
        console,
        URLSearchParams,
        document: { getElementById: id => elements.get(id) || null, querySelector: () => null, addEventListener() {} },
        window: { Pivot: { legacy: {} } },
        PivotSafeHtml: { setHtml(target, html) { target.innerHTML = html; target.options = [...html.matchAll(/value="([^"]*)"/g)].map(match => match[1]); } },
        pageState: { limit: 15 },
        API_BASE: '/api',
        authHeaders: () => ({}),
        escapeHtml: value => String(value ?? ''),
        showToast() {},
        renderTableMessage() {},
        renderPagination() {},
        formatDateToCN: value => String(value),
        formatTokenCount: value => String(value),
        isSuperAdminUser: () => true,
        requestAnimationFrame: callback => callback(),
        setTimeout: () => 0,
        apiFetch: async url => {
            requests.push(url);
            const pending = respond?.(url);
            if (pending) return await pending;
            const sessionMatch = /admin\/users\/(\d+)\/sessions/.exec(url);
            if (sessionMatch) return { ok: true, json: async () => ({ data: sessionsByUser[sessionMatch[1]] || [] }) };
            return { ok: true, json: async () => ({ data: [], total: 0 }) };
        }
    };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../client/chat/users.js'), 'utf8'), sandbox);
    return { legacy: sandbox.window.Pivot.legacy, sandbox, requests, select, body: elements.get('user-records-body'), elements };
}

test('管理员重新打开用户记录弹窗时默认显示全部会话，不沿用上次选择的会话', async () => {
    const { legacy, requests, select } = createSandbox({ 1: [{ id: 's1', title: 'Python五子棋代码', msg_count: 4 }, { id: 's2', title: '新对话', msg_count: 5 }] });

    await legacy.openUserRecords({ id: 1, username: 'test', nickname: '测试用户' });
    // 模拟管理员在上一次查看中选中了某个具体会话。
    select.value = 's1';
    legacy.closeUserRecordsModal();
    assert.equal(select.value, '');

    requests.length = 0;
    await legacy.openUserRecords({ id: 1, username: 'test', nickname: '测试用户' });
    assert.equal(select.value, '');
    const messageRequest = requests.find(url => url.includes('/messages'));
    assert.ok(messageRequest, '应请求消息列表');
    assert.ok(!messageRequest.includes('sessionId='), '默认请求不应携带会话筛选');
});

test('切换用户时立即请求新用户的全部会话，迟到响应不能回填旧记录', async () => {
    const old = {};
    const response = data => ({ ok: true, json: async () => ({ data, total: data.length }) });
    const { legacy, requests, select, body } = createSandbox({ 2: [{ id: 'new', title: '新用户会话' }] }, url => {
        const stale = /\/users\/1\/(sessions|messages)\?/.exec(url);
        if (stale) return new Promise(resolve => { old[stale[1]] = resolve; });
        if (url.includes('/users/2/messages')) return response([{ user_content: '新用户的记录' }]);
    });
    const first = legacy.openUserRecords({ id: 1, username: 'first' });
    select.value = 'old';
    await legacy.openUserRecords({ id: 2, username: 'second' });
    assert.equal(select.value, '');
    assert.match(requests.find(url => url.includes('/users/2/messages')), /\?includeDeleted=true&page=1&limit=15$/);

    old.sessions(response([{ id: 'old', title: '旧用户会话' }]));
    old.messages(response([{ user_content: '旧用户的记录' }]));
    await first;
    assert.doesNotMatch(select.innerHTML, /旧用户会话/);
    assert.match(select.innerHTML, /新用户会话/);
    assert.doesNotMatch(body.innerHTML, /旧用户的记录/);
    assert.match(body.innerHTML, /新用户的记录/);
});

test('弹窗内刷新会话选项保留明确选中的会话', async () => {
    const { legacy, select, requests } = createSandbox({ 1: [{ id: 's1', title: '会话一' }] });
    await legacy.openUserRecords({ id: 1, username: 'test' });
    select.value = 's1';
    await legacy.loadUserRecordSessions();
    await legacy.loadUserRecordMessages(2);
    assert.equal(select.value, 's1');
    assert.match(requests.at(-1), /page=2&limit=15&sessionId=s1$/);
});

test('非超级管理员打开用户记录时不发出查询', async () => {
    const { legacy, requests, sandbox } = createSandbox({});
    sandbox.isSuperAdminUser = () => false;
    await legacy.openUserRecords({ id: 1, username: 'test' });
    assert.deepEqual(requests, []);
});

test('用户编辑弹窗按钮声明 type="button" 且聊天模板不含被 CSP 拦截的内联 onsubmit', () => {
    const chatDir = path.join(__dirname, '../client/chat');
    const htmlFiles = [];
    const walk = dir => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.isFile() && entry.name.endsWith('.html')) htmlFiles.push(full);
        }
    };
    walk(chatDir);
    assert.ok(htmlFiles.length > 0);
    for (const file of htmlFiles) {
        const html = fs.readFileSync(file, 'utf8');
        assert.doesNotMatch(html, /\bonsubmit\s*=/i, `${path.relative(chatDir, file)} 不得使用会被 CSP script-src-attr 拦截的内联 onsubmit`);
    }

    const modals = fs.readFileSync(path.join(chatDir, 'partials/pre-app-modals.html'), 'utf8');
    assert.match(modals, /<button[^>]*id="modal-user-cancel"[^>]*type="button"/);
    assert.match(modals, /<button[^>]*id="modal-user-save"[^>]*type="button"/);

    const mainJs = fs.readFileSync(path.join(chatDir, 'app/main.js'), 'utf8');
    assert.match(mainJs, /preventNativeSubmit === 'true'/);
    assert.match(mainJs, /boundControlEvents/);
});

test('saveUser 在保存请求未完成前禁用按钮并阻止并发重入', async () => {
    let resolvePut;
    const { legacy, requests, elements } = createSandbox({}, url => {
        if (url === '/api/admin/users/1') {
            return new Promise(resolve => { resolvePut = resolve; });
        }
    });
    elements.get('u-id').value = '1';
    elements.get('u-username').value = 'admin';
    elements.get('u-nickname').value = '系统管理员';
    elements.get('u-unit').value = '智枢系统管理员';
    elements.get('u-role').value = 'admin';
    elements.get('u-status').value = 'active';
    const saveBtn = elements.get('modal-user-save');

    const first = legacy.saveUser();
    const second = legacy.saveUser();
    assert.equal(saveBtn.disabled, true, '提交进行中应禁用保存按钮');
    assert.equal(requests.filter(url => url === '/api/admin/users/1').length, 1, '并发重入不得重复发出 PUT /api/admin/users/1');

    resolvePut({ ok: true, json: async () => ({ success: true }) });
    await Promise.all([first, second]);
    assert.equal(saveBtn.disabled, false, '保存结束后应恢复按钮可用状态');
});
