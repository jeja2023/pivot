const DEFAULT_SSE_HEARTBEAT_MS = 15000;
const MIN_SSE_HEARTBEAT_MS = 1000;
const MAX_SSE_HEARTBEAT_MS = 60000;
const MAX_PENDING_SSE_BYTES = 4 * 1024 * 1024;

function normalizeSseHeartbeatMs(value = process.env.SSE_HEARTBEAT_MS) {
    if (value === 0 || value === '0') return 0;
    const parsed = Number.parseInt(value, 10);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) return DEFAULT_SSE_HEARTBEAT_MS;
    return Math.min(Math.max(parsed, MIN_SSE_HEARTBEAT_MS), MAX_SSE_HEARTBEAT_MS);
}

function setSseResponseHeaders(res, options = {}) {
    res.setHeader('Content-Type', options.contentType || 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Content-Encoding', 'identity');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.socket?.setNoDelay?.(true);
    res.socket?.setKeepAlive?.(true);
    res.flushHeaders?.();
}

function encodeSseComment(comment = 'keep-alive') {
    const lines = String(comment || 'keep-alive').replace(/[\r\n]+/g, '\n').split('\n');
    return `${lines.map(line => `: ${line}`).join('\n')}\n\n`;
}

function encodeSseData(payload, event = '') {
    const prefix = event ? `event: ${String(event).replace(/[\r\n]+/g, '')}\n` : '';
    const value = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const data = String(value).split(/\r?\n/).map(line => `data: ${line}`).join('\n');
    return `${prefix}${data}\n\n`;
}

function createSseResponseWriter(res, options = {}) {
    if (options.setHeaders !== false) setSseResponseHeaders(res, options);

    const heartbeatMs = normalizeSseHeartbeatMs(options.heartbeatMs);
    let lastActivityAt = Date.now();
    let closed = false;
    let timer = null;
    let pendingBytes = 0;
    const pendingChunks = [];
    let pendingHead = 0;
    let draining = false;
    const drainWaiters = new Set();

    const isWritable = () => !closed && !res.writableEnded && !res.destroyed;
    const cleanup = () => {
        if (closed) return;
        closed = true;
        if (timer) clearInterval(timer);
        timer = null;
        pendingChunks.length = 0;
        pendingHead = 0;
        pendingBytes = 0;
        res.removeListener?.('drain', flushPending);
        res.removeListener?.('finish', cleanup);
        res.removeListener?.('close', cleanup);
        for (const cancel of [...drainWaiters]) cancel();
    };
    const enqueue = chunk => {
        const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        if (pendingBytes + value.length > MAX_PENDING_SSE_BYTES) {
            cleanup();
            try { res.destroy?.(new Error('SSE 客户端背压超过缓冲上限。')); } catch (_) {}
            return false;
        }
        pendingChunks.push(value);
        pendingBytes += value.length;
        return true;
    };
    const flushPending = () => {
        if (draining || !isWritable() || res.writableNeedDrain) return;
        draining = true;
        try {
            while (pendingHead < pendingChunks.length && isWritable()) {
                const value = pendingChunks[pendingHead];
                pendingChunks[pendingHead++] = undefined;
                pendingBytes -= value.length;
                const writable = res.write(value);
                lastActivityAt = Date.now();
                if (!writable) break;
            }
        } catch (error) {
            cleanup();
            options.onError?.(error);
        } finally {
            if (pendingHead === pendingChunks.length || (pendingHead >= 1024 && pendingHead * 2 >= pendingChunks.length)) {
                pendingChunks.splice(0, pendingHead);
                pendingHead = 0;
            }
            draining = false;
        }
    };
    const writeRaw = chunk => {
        if (!isWritable()) {
            cleanup();
            return false;
        }
        try {
            const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
            if (pendingBytes || res.writableNeedDrain) {
                const accepted = enqueue(value);
                flushPending();
                return accepted;
            }
            res.write(value);
            lastActivityAt = Date.now();
            if (options.flush !== false) res.flush?.();
            return true;
        } catch (error) {
            cleanup();
            options.onError?.(error);
            return false;
        }
    };
    const writeComment = comment => writeRaw(encodeSseComment(comment));
    const writeData = (payload, event = '') => writeRaw(encodeSseData(payload, event));
    const waitForDrain = (timeoutMs = 30000) => {
        if (!isWritable()) return Promise.resolve(false);
        if (!pendingBytes && !res.writableNeedDrain) return Promise.resolve(true);
        return new Promise(resolve => {
            const timeout = setTimeout(() => {
                cleanupWait();
                cleanup();
                try { res.destroy?.(); } catch (_) {}
                resolve(false);
            }, Math.max(1, Number(timeoutMs) || 30000));
            const cleanupWait = () => {
                clearTimeout(timeout);
                res.removeListener?.('drain', check);
                res.removeListener?.('close', closedWait);
                res.removeListener?.('finish', closedWait);
                res.removeListener?.('error', closedWait);
                drainWaiters.delete(closedWait);
            };
            const closedWait = () => { cleanupWait(); resolve(false); };
            const check = () => {
                if (!isWritable()) return closedWait();
                if (!pendingBytes && !res.writableNeedDrain) { cleanupWait(); resolve(true); }
            };
            drainWaiters.add(closedWait);
            res.on?.('drain', check);
            res.once?.('close', closedWait);
            res.once?.('finish', closedWait);
            res.once?.('error', closedWait);
            check();
        });
    };

    res.once?.('close', cleanup);
    res.once?.('finish', cleanup);
    res.once?.('error', cleanup);
    res.on?.('drain', flushPending);

    if (heartbeatMs > 0) {
        timer = setInterval(() => {
            if (!isWritable()) {
                cleanup();
                return;
            }
            if (res.writableNeedDrain || Date.now() - lastActivityAt < heartbeatMs) return;
            const frame = typeof options.heartbeatFactory === 'function'
                ? options.heartbeatFactory()
                : encodeSseComment(options.heartbeatComment || 'keep-alive');
            if (frame) writeRaw(frame);
        }, heartbeatMs);
        timer.unref?.();
    }

    return {
        cleanup,
        isWritable,
        waitForDrain,
        touch() { lastActivityAt = Date.now(); },
        writeComment,
        writeData,
        writeEvent(event, payload) { return writeData(payload, event); },
        writeRaw
    };
}

module.exports = {
    DEFAULT_SSE_HEARTBEAT_MS,
    createSseResponseWriter,
    encodeSseComment,
    encodeSseData,
    normalizeSseHeartbeatMs,
    setSseResponseHeaders
};
