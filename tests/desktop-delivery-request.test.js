const assert = require('node:assert/strict');
const test = require('node:test');

const { createDesktopSessionClient } = require('../desktop/session-client');

test('本机连接器在登录前及会话失效时暂停联网，恢复后重新登记', async () => {
    const { createLocalMcpController } = require('../desktop/local-mcp-controller');
    const cookies = [];
    const { canPoll } = createDesktopSessionClient({
        getTargetUrl: () => 'https://pivot.example.internal',
        getSession: () => ({ cookies: { get: async () => cookies } })
    });
    const identity = {
        getDeviceId: () => 'test-device', getPublicKeyPem: () => 'test-key', signPayload: () => 'test-signature'
    };
    const calls = [];
    const connector = createLocalMcpController({
        canPoll, identity, executeLocalTool: async () => {}, getLocalAuthorizationStatus: () => ({ grants: {} }),
        request: async ({ path }) => { calls.push(path); return { status: 200, data: { nonce: 'test' } }; }
    });
    await connector.runOnce();
    cookies.push({ name: 'pivot_access_token', value: 'test' });
    await connector.runOnce();
    assert.deepEqual(calls, []);
    cookies.push({ name: 'pivot_csrf_token', value: 'test' });
    await connector.runOnce();
    assert.ok(calls.includes('/api/agents/local-devices') && calls.includes('/api/mcp/local-device/connector/heartbeat'));
    calls.length = 0;
    cookies.shift();
    await connector.runOnce();
    assert.deepEqual(calls, []);
    cookies.push({ name: 'pivot_access_token', value: 'new' });
    await connector.runOnce();
    assert.ok(calls.includes('/api/agents/local-devices') && calls.includes('/api/mcp/local-device/connector/heartbeat'));
});

test('桌面轮询仅暂停被拒绝的会话，权限不足和临时故障不触发停用', async t => {
    let cookies = [{ name: 'pivot_access_token', value: 'first' }, { name: 'pivot_csrf_token', value: 'test' }];
    const client = createDesktopSessionClient({
        getTargetUrl: () => 'https://pivot.example.internal',
        getSession: () => ({ cookies: { get: async () => cookies } })
    });
    const request = { method: 'POST', path: '/api/agents/local-devices/challenge' };
    let response;
    t.mock.method(global, 'fetch', async () => response);
    for (const [status, code, ready] of [
        [403, 'PERMISSION_DENIED', true], [503, 'AUTH_SERVICE_UNAVAILABLE', true],
        [401, 'AUTH_IP_MISMATCH', false], [403, 'CSRF_INVALID', false], [401, 'TOKEN_INVALID', false]
    ]) {
        response = new global.Response(JSON.stringify({ code }), { status });
        assert.equal(await client.canPoll(), true);
        assert.equal((await client.request(request)).status, status);
        assert.equal(await client.canPoll(), ready);
        cookies = [{ name: 'pivot_access_token', value: code }, cookies[1]];
    }
    assert.equal(await client.canPoll(), true);
});

test('桌面端受控请求将 CSRF Cookie 同步到写请求头', async () => {
    const originalFetch = global.fetch;
    const calls = [];
    global.fetch = async (url, options) => {
        calls.push({ url: String(url), options });
        return {
            status: 200,
            headers: { entries: () => [['content-type', 'application/json']] },
            json: async () => ({ success: true }),
            text: async () => ''
        };
    };

    try {
        const client = createDesktopSessionClient({
            getTargetUrl: () => 'https://pivot.example.internal/workbench',
            getSession: () => ({
                cookies: {
                    get: async () => [
                        { name: 'pivot_access_token', value: 'access-token' },
                        { name: 'pivot_csrf_token', value: 'csrf-token' }
                    ]
                }
            })
        });

        const response = await client.request({
            method: 'POST',
            path: '/api/mcp/local-device/connector/heartbeat',
            body: { deviceId: 'device-1' }
        });

        assert.equal(response.status, 200);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].options.headers.Cookie, 'pivot_access_token=access-token; pivot_csrf_token=csrf-token');
        assert.equal(calls[0].options.headers['X-CSRF-Token'], 'csrf-token');
    } finally {
        global.fetch = originalFetch;
    }
});

test('桌面端只在存在 CSRF Cookie 时发送 CSRF 请求头', async () => {
    const originalFetch = global.fetch;
    let requestHeaders = null;
    global.fetch = async (_url, options) => {
        requestHeaders = options.headers;
        return {
            status: 200,
            headers: { entries: () => [['content-type', 'application/json']] },
            json: async () => ({ success: true }),
            text: async () => ''
        };
    };

    try {
        const client = createDesktopSessionClient({
            getTargetUrl: () => 'https://pivot.example.internal',
            getSession: () => ({ cookies: { get: async () => [{ name: 'pivot_access_token', value: 'access-token' }] } })
        });

        await client.request({ method: 'GET', path: '/api/health' });

        assert.equal(requestHeaders.Cookie, 'pivot_access_token=access-token');
        assert.equal(requestHeaders['X-CSRF-Token'], undefined);
    } finally {
        global.fetch = originalFetch;
    }
});

test('桌面主进程请求携带 Electron UA，并在 401 TOKEN_EXPIRED 时通过 refreshAuth 续期后自动重试', async () => {
    const originalFetch = global.fetch;
    let token = 'expired-token';
    let refreshCalls = 0;
    const seenHeaders = [];
    global.fetch = async (_url, options) => {
        seenHeaders.push(options.headers);
        if (options.headers.Cookie.includes('expired-token')) {
            return {
                status: 401,
                headers: { entries: () => [['content-type', 'application/json']] },
                json: async () => ({ error: 'Token 已过期', code: 'TOKEN_EXPIRED' }),
                text: async () => ''
            };
        }
        return {
            status: 200,
            headers: { entries: () => [['content-type', 'application/json']] },
            json: async () => ({ nonce: 'fresh-nonce' }),
            text: async () => ''
        };
    };

    try {
        const client = createDesktopSessionClient({
            getTargetUrl: () => 'https://pivot.example.internal',
            getSession: () => ({
                cookies: {
                    get: async () => [
                        { name: 'pivot_access_token', value: token },
                        { name: 'pivot_csrf_token', value: 'csrf-1' }
                    ]
                }
            }),
            refreshAuth: async () => {
                refreshCalls += 1;
                token = 'fresh-token';
                return true;
            }
        });

        const response = await client.request({
            method: 'POST',
            path: '/api/agents/local-devices/challenge',
            body: { purpose: 'connector', deviceId: 'dev-1' }
        });

        assert.equal(response.status, 200);
        assert.equal(response.data.nonce, 'fresh-nonce');
        assert.equal(refreshCalls, 1);
        assert.equal(seenHeaders.length, 2);
        assert.match(seenHeaders[0]['User-Agent'], /Electron\//);
        assert.equal(seenHeaders[1].Cookie, 'pivot_access_token=fresh-token; pivot_csrf_token=csrf-1');
    } finally {
        global.fetch = originalFetch;
    }
});

test('无渲染层回调时桌面主进程单飞刷新 /api/auth/refresh 并回写轮换 Cookie', async () => {
    const originalFetch = global.fetch;
    const cookieJar = new Map([
        ['pivot_access_token', { name: 'pivot_access_token', value: 'old-access', path: '/' }],
        ['pivot_refresh_token', { name: 'pivot_refresh_token', value: 'old-refresh', path: '/api/auth' }],
        ['pivot_csrf_token', { name: 'pivot_csrf_token', value: 'old-csrf', path: '/' }]
    ]);
    let refreshRequests = 0;
    global.fetch = async (url, options) => {
        const href = String(url);
        if (href.endsWith('/api/auth/refresh')) {
            refreshRequests += 1;
            assert.match(options.headers.Cookie, /pivot_refresh_token=old-refresh/);
            return {
                status: 200,
                headers: {
                    entries: () => [['content-type', 'application/json']],
                    getSetCookie: () => [
                        'pivot_access_token=new-access; Path=/; HttpOnly; SameSite=Lax',
                        'pivot_refresh_token=new-refresh; Path=/api/auth; HttpOnly; SameSite=Lax',
                        'pivot_csrf_token=new-csrf; Path=/; HttpOnly; SameSite=Lax'
                    ]
                },
                json: async () => ({ success: true }),
                text: async () => ''
            };
        }
        if (options.headers.Cookie.includes('old-access')) {
            return {
                status: 401,
                headers: { entries: () => [['content-type', 'application/json']] },
                json: async () => ({ error: 'Token 已过期', code: 'TOKEN_EXPIRED' }),
                text: async () => ''
            };
        }
        return {
            status: 200,
            headers: { entries: () => [['content-type', 'application/json']] },
            json: async () => ({ status: 'idle' }),
            text: async () => ''
        };
    };

    try {
        const client = createDesktopSessionClient({
            getTargetUrl: () => 'https://pivot.example.internal',
            getSession: () => ({
                cookies: {
                    get: async ({ url }) => {
                        const pathname = new URL(url).pathname;
                        return [...cookieJar.values()].filter(cookie => pathname.startsWith(cookie.path) || cookie.path === '/');
                    },
                    set: async cookie => {
                        cookieJar.set(cookie.name, { name: cookie.name, value: cookie.value, path: cookie.path || '/' });
                    }
                }
            })
        });

        const [first, second] = await Promise.all([
            client.request({ method: 'POST', path: '/api/mcp/local-device/connector/tasks/claim', body: { deviceId: 'd1' } }),
            client.request({ method: 'POST', path: '/api/agents/local-devices/challenge', body: { deviceId: 'd1' } })
        ]);

        assert.equal(first.status, 200);
        assert.equal(second.status, 200);
        assert.equal(refreshRequests, 1, '并发 401 时必须单飞刷新，不能触发刷新令牌重放');
        assert.equal(cookieJar.get('pivot_access_token')?.value, 'new-access');
        assert.equal(cookieJar.get('pivot_refresh_token')?.value, 'new-refresh');
        assert.equal(cookieJar.get('pivot_csrf_token')?.value, 'new-csrf');
    } finally {
        global.fetch = originalFetch;
    }
});
