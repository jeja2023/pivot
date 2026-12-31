/* 上下文压缩预览和异步任务跟踪按账号、会话绑定。 */
(function initializeContextCompaction() {
    'use strict';

    const requests = new Set();
    const legacy = window.Pivot.legacy;
    const identity = () => ({
        userId: String(legacy.currentUser?.id || ''),
        sessionId: String(legacy.currentSessionId || ''),
        modelId: document.getElementById('model-selector')?.value || ''
    });
    const sameSession = target => {
        const current = identity();
        return current.userId === target.userId && current.sessionId === target.sessionId;
    };
    const sameSelection = target => sameSession(target) && identity().modelId === target.modelId;
    const waitForStatus = () => new Promise(resolve => window.setTimeout(resolve, 1200));
    const sessionKey = target => `${target.userId}:${target.sessionId}`;
    let current = null;
    let statusTimer;
    const running = () => current && sameSession(current.target) && current.job.status === 'running';
    const busy = () => Boolean(running() || requests.has(sessionKey(identity())));

    function render() {
        const pending = busy();
        const pill = document.getElementById('context-usage-pill');
        const button = document.querySelector('.chat-context-popover-compact');
        if (pill) {
            pill.disabled = pending;
            pill.classList.toggle('is-busy', pending);
            pill.setAttribute('aria-busy', String(pending));
            pill.setAttribute('aria-label', pending ? '正在处理上下文压缩' : pill.dataset.tooltip || '查看上下文用量');
        }
        if (button) {
            button.disabled = pending;
            button.textContent = pending ? '正在处理…' : '预览压缩范围';
        }
        const status = document.getElementById('chat-compaction-status');
        if (!status) return;
        const job = current && sameSession(current.target) && !current.dismissed ? current.job : null;
        status.hidden = !job;
        status.dataset.status = job?.status || '';
        const action = job?.automatic ? '自动压缩' : '压缩';
        const released = job?.releasedTokens ?? job?.result?.releasedTokens;
        const saving = released > 0 ? `，已释放 ${released.toLocaleString('zh-CN')} Token` : '';
        const messages = {
            running: `正在${action}上下文，可以继续发送消息。`,
            completed: `上下文${action}完成${saving}。`,
            failed: `上下文${action}失败，原文已保留，可稍后重试。`,
            cancelled: `已优先处理新消息，本次${action}已停止，原文已保留。`
        };
        const text = job ? messages[job.status] || job.message || '当前会话没有可压缩的早期轮次。' : '';
        if (status.textContent !== text) status.textContent = text;
    }

    function reset() {
        clearTimeout(statusTimer);
        current = null;
        render();
    }

    function sync(job) {
        const target = identity();
        if (!target.userId || !target.sessionId || (current && !sameSession(current.target))) reset();
        if (!job?.id || !target.userId || !target.sessionId) return render();
        // 状态查询、实时通知和手动轮询可能乱序返回，同一任务的终态不能倒退。
        if (current && (job.startedAt < current.job.startedAt
            || (job.id === current.job.id && current.job.status !== 'running'))) return render();
        clearTimeout(statusTimer);
        current = { target, job };
        render();
        if (job.status === 'running') {
            statusTimer = window.setTimeout(() => void recover(target, job), 4000);
        } else {
            statusTimer = window.setTimeout(() => {
                current.dismissed = true;
                render();
            }, 8000);
        }
    }

    async function recover(target, job) {
        if (!sameSession(target) || current?.job !== job) return;
        const meta = await legacy.refreshCurrentContextUsage?.(target.sessionId);
        if (!sameSession(target) || current?.job !== job) return;
        if (meta && !meta.compaction) return reset();
        sync(meta?.compaction || job);
    }

    async function request(url, options) {
        const response = await legacy.apiFetch(url, options);
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || '暂时无法读取压缩状态，请稍后重试。');
        return data;
    }

    function describePreview(preview) {
        const count = preview.turnCount ? `将整理 ${preview.turnCount} 个较早的可压缩轮次，共 ${preview.messageCount} 条消息。` : '将合并已有短期摘要。';
        const start = legacy.formatChatDateTime?.(preview.firstAt);
        const end = legacy.formatChatDateTime?.(preview.lastAt);
        const lines = [count];
        if (start && end) lines.push(`时间范围 ${start} 至 ${end}`);
        if (preview.retainedTurns) lines.push(`继续保留 ${preview.retainedTurns} 轮原文供模型使用。`);
        if (preview.estimatedFreedTokens > 0) lines.push(`预计至少释放约 ${preview.estimatedFreedTokens.toLocaleString('zh-CN')} Token。`);
        lines.push('归档消息仍可在原会话回看。摘要失败时会保留原上下文。');
        return lines.join('\n');
    }

    async function trackJob(target, endpoint, job) {
        if (sameSession(target) && job.status === 'running') sync(job);
        for (let attempt = 0; attempt < 200; attempt += 1) {
            if (!sameSession(target)) return;
            if (current?.job.id === job.id && current.job.status !== 'running' && attempt) return;
            const data = await request(`${endpoint}?jobId=${encodeURIComponent(job.id)}`);
            if (data.job.status !== 'running') {
                if (!sameSession(target)) return;
                const refreshed = current?.job.id === job.id && current.job.status === 'completed';
                sync(data.job);
                if (!refreshed) await legacy.refreshCurrentContextUsage?.(target.sessionId);
                if (!sameSession(target)) return;
                if (!data.job.automatic && data.job.status === 'failed') {
                    legacy.showToast(data.job.message, 'error');
                }
                return;
            }
            await waitForStatus();
        }
        if (sameSession(target)) legacy.showToast('压缩仍在后台运行，可稍后打开上下文用量查看。', 'info');
    }

    async function run() {
        const target = identity();
        if (!target.sessionId) return legacy.showToast('请先选择一个会话。', 'warning');
        const key = sessionKey(target);
        if (busy()) return;
        const endpoint = `${legacy.API_BASE || '/api'}/sessions/${encodeURIComponent(target.sessionId)}/compact`;
        requests.add(key);
        render();
        try {
            const data = await request(`${endpoint}?modelId=${encodeURIComponent(target.modelId)}`);
            if (!sameSelection(target)) return;
            if (data.job) return await trackJob(target, endpoint, data.job);
            if (!data.preview) return legacy.showToast('当前没有可压缩的完整早期轮次。', 'info');
            const confirmed = await legacy.showConfirm('压缩上下文', describePreview(data.preview));
            if (!confirmed || !sameSelection(target) || running()) return;
            const started = await request(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ modelId: data.modelId, selectionId: data.preview.selectionId, async: true }) });
            await trackJob(target, endpoint, started.job);
        } catch (error) {
            if (sameSession(target)) legacy.showToast(error.message || '上下文压缩失败，请稍后重试。', 'error');
        } finally {
            requests.delete(key);
            render();
        }
    }

    document.addEventListener('pivot:chat-session-changing', reset);
    document.addEventListener('pivot:chat-session-updated', render);
    window.Pivot.moduleApi('chat.tasks')?.subscribe?.((type, event) => {
        const target = identity();
        if (!target.sessionId || !target.userId) return;
        if (type === 'connected' || type === 'realtime.resync') {
            void legacy.refreshCurrentContextUsage?.(target.sessionId);
            return;
        }
        if (type !== 'chat.context_compaction' && type !== 'chat.context_compacted') return;
        let data;
        try { data = JSON.parse(event.data); } catch (_) { return; }
        if (String(data?.sessionId) !== target.sessionId) return;
        sync(data.compaction);
        if (type === 'chat.context_compacted') void legacy.refreshCurrentContextUsage?.(target.sessionId);
    });
    window.Pivot.exposeModule('chat.contextCompaction', { run, sync, render });
})();
