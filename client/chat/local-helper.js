/* global window, document, sessionStorage, apiFetch, API_BASE */
(function () {
    'use strict';
    let pendingTouch;
    const actor = () => window.Pivot?.legacy?.currentUser?.id;
    const storageKey = owner => `pivot_web_helper_${owner}`;
    const stored = owner => {
        try { return owner && sessionStorage.getItem(storageKey(owner)); }
        catch (_) { return null; }
    };
    const current = (owner, saved) => actor() === owner && stored(owner) === saved;

    async function request(path, body, { signal, timeoutMs } = {}) {
        const response = await apiFetch(API_BASE + '/mcp/helper/' + path, {
            backgroundPoll: path === 'touch',
            method: body ? 'POST' : 'GET',
            headers: body ? { 'Content-Type': 'application/json' } : {},
            body: body ? JSON.stringify(body) : undefined,
            signal,
            ...(timeoutMs ? { timeoutMs } : {})
        });
        if (response.ok) return response.json();
        const data = await response.json().catch(() => null);
        throw Object.assign(new Error(data?.error || '助手连接失败。'), { code: data?.code });
    }

    async function create() {
        const owner = actor();
        if (!owner) throw new Error('请先登录。');
        const value = await request('pairings', {});
        if (actor() !== owner) throw new Error('当前账号已切换，请重新生成助手配对码。');
        sessionStorage.setItem(storageKey(owner), JSON.stringify({ id: value.id, binding: value.binding }));
        return value;
    }

    async function touch() {
        const owner = actor();
        const saved = stored(owner);
        if (!saved) return false;
        if (pendingTouch?.owner === owner && pendingTouch.saved === saved) return pendingTouch.result;

        const renewal = { owner, saved };
        renewal.result = (async () => {
            try {
                await request('touch', JSON.parse(saved), { timeoutMs: 8000 });
                return current(owner, saved);
            } catch (error) {
                // 网络、限流和会话刷新异常仍可重试，只有服务端确认绑定失效才清理当前记录。
                if (error?.code === 'LOCAL_HELPER_PAIR_INVALID' && current(owner, saved)) {
                    sessionStorage.removeItem(storageKey(owner));
                }
                return false;
            }
        })();
        pendingTouch = renewal;
        try { return await renewal.result; }
        finally { if (pendingTouch === renewal) pendingTouch = null; }
    }

    function helperStatus(active, device, message) {
        return {
            available: Boolean(device),
            provider: 'helper',
            mode: 'web',
            deviceName: active?.device_name || '本机助手',
            deviceId: active?.device_id || '',
            supportedTypes: ['local_desktop_control'],
            grants: device?.grants || {},
            message
        };
    }

    async function status({ signal } = {}) {
        const owner = actor();
        const saved = stored(owner);
        if (!saved) return null;
        signal?.throwIfAborted();
        const renewed = await touch();
        signal?.throwIfAborted();
        if (!current(owner, saved)) return null;
        const unavailable = '暂时无法读取助手连接，请保持此页面打开并重试。';
        if (!renewed) return helperStatus(null, null, unavailable);
        try {
            const pair = JSON.parse(saved);
            const { pairs } = await request('pairings', undefined, { signal, timeoutMs: 8000 });
            if (!current(owner, saved)) return null;
            const active = pairs.find(item => item.id === pair.id && item.state === 'active');
            if (!active) return helperStatus(null, null, '请在 Windows 独立助手中完成配对。');
            const response = await apiFetch(API_BASE + '/mcp/local-device/connector/status', { signal, timeoutMs: 8000 });
            if (!response.ok) return current(owner, saved) ? helperStatus(active, null, unavailable) : null;
            const data = await response.json();
            if (!current(owner, saved)) return null;
            const device = data.devices.find(item => item.deviceId === active.device_id);
            return helperStatus(active, device, device ? '独立助手已配对并在线，每次操作需本机确认。' : '独立助手已配对，请启动助手并在本机授权目标应用。');
        } catch (error) {
            if (signal?.aborted) throw error;
            return current(owner, saved) ? helperStatus(null, null, unavailable) : null;
        }
    }

    async function revoke() {
        const owner = actor();
        const saved = stored(owner);
        if (!saved) return;
        try { await request('revoke', { id: JSON.parse(saved).id }); }
        catch (error) { if (error.code !== 'LOCAL_HELPER_PAIR_INVALID') throw error; }
        if (current(owner, saved)) sessionStorage.removeItem(storageKey(owner));
    }

    function renewBrowserPair() {
        if (!window.pivotDesktop && !document.hidden) void touch();
    }

    window.Pivot.exposeModule('local.helper', { create, status, revoke, touch });
    window.setInterval(renewBrowserPair, 15000);
    window.addEventListener('online', renewBrowserPair);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) renewBrowserPair(); });
})();
