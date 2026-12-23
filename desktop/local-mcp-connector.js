/** 持久化本机 MCP 连接器，运行在 Electron 主进程，不把设备私钥交给网页。 */
const defaultIdentity = require('./delivery/device-identity');

const HEARTBEAT_INTERVAL_MS = 45000;
const ACTIVE_POLL_INTERVAL_MS = 5000;
const IDLE_POLL_INTERVAL_MS = 20000;
const MAX_BACKOFF_MS = 60000;

function withRetryJitter(delayMs, random = Math.random) {
    const base = Math.max(0, Number(delayMs) || 0);
    const sample = Math.min(1, Math.max(0, Number(random()) || 0));
    return Math.round(base * (0.8 + sample * 0.4));
}

function createLocalMcpConnector({ request, canPoll, getLocalAuthorizationStatus, executeLocalTool, rejectTimed, closeSessions, sessionList, endSession, requireInspection, identity: customIdentity, ensureRegistered: customEnsureRegistered, logger = console, random = Math.random } = {}) {
    if (typeof request !== 'function' || typeof getLocalAuthorizationStatus !== 'function' || typeof executeLocalTool !== 'function') {
        throw new Error('本机连接器缺少受控依赖。');
    }
    const identity = customIdentity || defaultIdentity;
    let running = false;
    let timer = null;
    let registered = false;
    let registeringPromise = null;
    let lastHeartbeatAt = 0;
    let consecutiveErrors = 0;
    let generation = 0;
    const inFlight = new Set();
    const controllers = new Set();

    function assertCurrent(expected) {
        if (expected !== generation) throw Object.assign(new Error('本机连接器已停止，旧任务不能继续。'), { code: 'LOCAL_CONNECTOR_STOPPED' });
    }

    async function call(method, path, body) {
        const response = await request({ method, path, body, timeoutMs: 30000 });
        if (response.status < 200 || response.status >= 300) {
            throw Object.assign(new Error(response.data?.error || '本机连接器请求失败。'), { status: response.status });
        }
        return response.data || {};
    }
    async function challenge(deviceId) {
        const data = await call('POST', '/api/agents/local-devices/challenge', { purpose: 'connector', deviceId });
        if (!data.nonce) throw new Error('服务端未返回连接器挑战值。');
        return data.nonce;
    }
    async function ensureRegistered(deviceId) {
        if (registered) return;
        if (registeringPromise) return registeringPromise;
        const expected = generation;
        registeringPromise = (async () => {
            try {
                if (typeof customEnsureRegistered === 'function') {
                    await customEnsureRegistered(deviceId);
                } else {
                    const nonce = await call('POST', '/api/agents/local-devices/challenge', { purpose: 'register', deviceId });
                    await call('POST', '/api/agents/local-devices', {
                        deviceId,
                        deviceName: getLocalAuthorizationStatus().deviceName || '我的电脑',
                        publicKeyPem: identity.getPublicKeyPem(),
                        nonce: nonce.nonce,
                        signature: identity.signPayload(`register:${nonce.nonce}:${deviceId}`)
                    });
                }
                assertCurrent(expected);
                registered = true;
            } finally {
                registeringPromise = null;
            }
        })();
        return registeringPromise;
    }
    // 撤销和定时心跳按发起顺序送达，每次发送前重新读取授权。
    let heartbeatChain = Promise.resolve();
    function heartbeat() {
        const expected = generation;
        const active = heartbeatChain.then(() => publishGrants(expected));
        heartbeatChain = active.catch(() => {});
        return active;
    }
    async function publishGrants(expected) {
        assertCurrent(expected);
        const deviceId = identity.getDeviceId();
        await ensureRegistered(deviceId);
        assertCurrent(expected);
        const nonce = await challenge(deviceId);
        assertCurrent(expected);
        const status = getLocalAuthorizationStatus();
        const timed = status.grants?.local_workspace?.automaticAuthorization;
        const renderCaps = status.grants?.local_blender?.renderCaps;
        const reply = await call('POST', '/api/mcp/local-device/connector/heartbeat', {
            deviceId, grants: status.grants || {}, nonce,
            signature: identity.signPayload(`connector:${nonce}:${deviceId}` + (timed ? ':' + JSON.stringify(timed) : '')
                + (renderCaps ? ':' + JSON.stringify(renderCaps) : ''))
        });
        if (timed && reply.connector?.automaticAccepted !== true) rejectTimed?.(timed.id);
        assertCurrent(expected);
        lastHeartbeatAt = Date.now();
        return { deviceId, active: Object.values(status.grants || {}).some(grant => grant?.authorized === true) };
    }
    async function claim({ skipWorkspaceChecks = false } = {}) {
        const deviceId = identity.getDeviceId();
        const nonce = await challenge(deviceId);
        const sessions = sessionList?.() || [];
        const runs = [...new Set(sessions.map(item => item.runId))];
        const suffix = runs.length ? ':' + JSON.stringify(runs) : '';
        const response = await call('POST', '/api/mcp/local-device/connector/tasks/claim', {
            deviceId, nonce, ...(runs.length ? { browserRuns: runs } : {}),
            ...(skipWorkspaceChecks ? { skipWorkspaceChecks: true } : {}),
            signature: identity.signPayload('connector-claim:' + nonce + ':' + deviceId + suffix)
        });
        for (const session of sessions) {
            if (!response.liveBrowserRuns?.includes(session.runId)) await endSession(session.id).catch(() => {});
        }
        return response;
    }
    async function complete(task, claimToken, outcome) {
        const deviceId = identity.getDeviceId();
        const nonce = await challenge(deviceId);
        const receipt = outcome.result?.renderParameterDigest ? ':' + require('../server/services/agent-approval-grants').approvalInputHash(outcome.result) : '';
        return await call('POST', `/api/mcp/local-device/connector/tasks/${encodeURIComponent(task.id)}/result`, {
            deviceId, claimToken, nonce,
            signature: identity.signPayload(`connector-result:${nonce}:${deviceId}:${task.id}:${claimToken}` + receipt),
            ...outcome
        });
    }
    let workspaceChecks = 0;
    async function runOnceInternal(expected, background = false) {
        if (canPoll) {
            const ready = await canPoll();
            assertCurrent(expected);
            if (!ready) {
                closeSessions?.();
                registered = false;
                lastHeartbeatAt = 0;
                return { status: 'idle', active: false };
            }
        }
        const status = getLocalAuthorizationStatus();
        const active = Object.values(status.grants || {}).some(grant => grant?.authorized === true);
        const now = Date.now();

        if (!registered || now - lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
            await heartbeat();
        }
        assertCurrent(expected);

        if (!active) return { status: 'idle', active: false };

        const skipWorkspaceChecks = background && workspaceChecks >= 2;
        const claimed = await claim({ skipWorkspaceChecks });
        assertCurrent(expected);
        if (claimed.status !== 'claimed' || !claimed.task) return { status: claimed.status || 'idle', active: true };
        // 仅隔离容器检查可重叠执行，仍受工作树互斥、各自的租约与额度约束。
        if (background && claimed.task.input?.worktreeName && ['workspace.install', 'workspace.test'].includes(claimed.task.toolName)) {
            workspaceChecks++;
            void track(executeClaim(claimed, expected)).catch(() => {
                logger.warn?.('工作区检查回执未能确认，请在原任务核对。');
            }).finally(() => { workspaceChecks--; });
            return { status: 'checking', active: true };
        }
        return executeClaim(claimed, expected);
    }
    async function executeClaim(claimed, expected) {
        const controller = new AbortController();
        controllers.add(controller);
        let leaseTimer;
        let checking = false;
        let renderStage = claimed.task.input?.still && /^blender\.(render|create)$/.test(claimed.task.toolName) ? 'confirm' : '';
        try {
            const check = async () => {
                assertCurrent(expected);
                const deviceId = identity.getDeviceId();
                const nonce = await challenge(deviceId);
                const taskId = claimed.task.id;
                const claimToken = claimed.claimToken;
                const stage = renderStage;
                await call('POST', '/api/mcp/local-device/connector/tasks/' + encodeURIComponent(taskId) + '/check', {
                    deviceId, claimToken, nonce,
                    ...(stage ? { renderStage: stage } : {}),
                    signature: identity.signPayload(`check:connector-result:${nonce}:${deviceId}:${taskId}:${claimToken}` + (stage ? ':' + stage : ''))
                });
                assertCurrent(expected);
            };
            // 等待人工确认和后台渲染/前台切回期间也复核执行权，失败即停止本次本机操作。
            if (claimed.task.input?.runId && /^(browser|blender|workspace|desktop)\./.test(claimed.task.toolName)) {
                leaseTimer = setInterval(async () => {
                    if (checking || !leaseTimer || controller.signal.aborted) return;
                    checking = true;
                    try { await check(); }
                    catch (_) { if (leaseTimer) controller.abort(); }
                    finally { checking = false; }
                }, 5000);
                leaseTimer.unref();
            }
            const result = await executeLocalTool({ check, taskId: claimed.task.id, toolName: claimed.task.toolName,
                ...(renderStage ? { onStage: stage => { renderStage = stage; } } : {}),
                input: claimed.task.input || {}, signal: controller.signal });
            clearInterval(leaseTimer);
            leaseTimer = null;
            assertCurrent(expected);
            controller.signal.throwIfAborted();
            try {
                await complete(claimed.task, claimed.claimToken, { success: true, result });
            } catch (error) {
                // 本机动作可能已生效，回执丢失后阻止同一会话继续写入，并显式标记为结果不确定。
                if (claimed.task.toolName.startsWith('browser.')) requireInspection?.(claimed.task.input || {}, result);
                if (claimed.task.input?.workspaceCheckpoint) {
                    // 只补传同一次领取的结果，不再次调用本机操作。
                    assertCurrent(expected);
                    try {
                        await complete(claimed.task, claimed.claimToken, { success: true, result });
                        return { status: 'completed', taskId: claimed.task.id, active: true };
                    } catch (_) {
                        throw Object.assign(new Error('本机回执未确认，请从项目对话核对结果。'), { code: 'LOCAL_CONNECTOR_EXECUTION_UNCERTAIN' });
                    }
                }
                if (/^(browser|blender|desktop)\./.test(claimed.task.toolName)) {
                    assertCurrent(expected);
                    const uncertain = Object.assign(
                        new Error('本机操作已执行，但回执未能确认。请先核对实际页面、文件或应用状态，勿重复提交。'),
                        { code: 'LOCAL_CONNECTOR_EXECUTION_UNCERTAIN', status: 409 }
                    );
                    await complete(claimed.task, claimed.claimToken, {
                        success: false,
                        error: { message: uncertain.message, code: uncertain.code, status: uncertain.status }
                    }).catch(() => {});
                    assertCurrent(expected);
                    return { status: 'failed', taskId: claimed.task.id, active: true };
                }
                throw error;
            }
            assertCurrent(expected);
            return { status: 'completed', taskId: claimed.task.id, active: true };
        } catch (error) {
            assertCurrent(expected);
            if (controller.signal.aborted) error = Object.assign(new Error('本机执行授权失效或已停止，请核对实际结果。'), { code: 'LOCAL_CONNECTOR_STOPPED' });
            try {
                await complete(claimed.task, claimed.claimToken, { success: false, error: { message: error?.message || '本机执行失败。', code: error?.code || '', status: Number(error?.status || 500) } });
            } catch (failure) {
                // 服务端停止任务时会先作废领取凭据，旧执行器只能退出，不能将停止误报为连接器故障。
                if (!renderStage || !controller.signal.aborted || ![403, 409].includes(failure.status)) throw failure;
                assertCurrent(expected);
                return { status: 'stopped', taskId: claimed.task.id, active: true };
            }
            assertCurrent(expected);
            return { status: 'failed', taskId: claimed.task.id, active: true };
        } finally {
            clearInterval(leaseTimer);
            leaseTimer = null;
            controllers.delete(controller);
        }
    }
    function track(promise) {
        inFlight.add(promise);
        return promise.finally(() => inFlight.delete(promise));
    }
    function runOnce() { return track(runOnceInternal(generation)); }
    /** Immediately publish current grants after a user changes local authorization. */
    async function syncInternal() {
        const registration = await heartbeat();
        return { ...registration, status: 'synced' };
    }
    function sync() { return track(syncInternal()); }
    async function tick() {
        if (!running) return;
        const expected = generation;
        let nextDelay = ACTIVE_POLL_INTERVAL_MS;
        try {
            const outcome = await track(runOnceInternal(expected, true));
            consecutiveErrors = 0;
            if (outcome.status === 'completed' || outcome.status === 'checking') {
                nextDelay = 500;
            } else if (outcome.active === false) {
                nextDelay = IDLE_POLL_INTERVAL_MS;
            } else {
                nextDelay = ACTIVE_POLL_INTERVAL_MS;
            }
        } catch (error) {
            consecutiveErrors += 1;
            const exponentialDelay = Math.min(10000 * Math.pow(2, Math.min(consecutiveErrors - 1, 3)), MAX_BACKOFF_MS);
            nextDelay = withRetryJitter(exponentialDelay, random);
            logger.debug?.('[Pivot 本机连接器] 轮询等待（将在 ' + Math.round(nextDelay / 1000) + 's 后重试）：', error?.message || error);
        }
        if (running && expected === generation) timer = setTimeout(tick, nextDelay);
    }
    function start() { if (!running) { running = true; void tick(); } return status(); }
    function stop() {
        running = false;
        generation++;
        registered = false;
        lastHeartbeatAt = 0;
        for (const controller of controllers) controller.abort();
        if (closeSessions) void track(Promise.resolve(closeSessions())).catch(() => {});
        if (timer) clearTimeout(timer);
        timer = null;
        return status();
    }
    async function stopAndDrain() { stop(); await Promise.allSettled([...inFlight]); return status(); }
    function status() { return { running, deviceId: identity.getIdentityStatus().deviceId || '', identity: identity.getIdentityStatus() }; }
    return { runOnce, start, status, stop, stopAndDrain, sync };
}

module.exports = { createLocalMcpConnector, withRetryJitter };
