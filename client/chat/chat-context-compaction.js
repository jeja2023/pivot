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
        if (sameSession(target) && job.status === 'running') legacy.showToast('正在后台压缩当前会话，可以继续对话。', 'info');
        for (let attempt = 0; attempt < 200; attempt += 1) {
            if (identity().userId !== target.userId) return;
            const data = await request(`${endpoint}?jobId=${encodeURIComponent(job.id)}`);
            if (data.job.status !== 'running') {
                if (!sameSession(target)) return;
                await legacy.refreshCurrentContextUsage?.(target.sessionId);
                if (!sameSession(target)) return;
                const tone = data.job.status === 'completed' ? 'success' : data.job.status === 'failed' ? 'error' : 'info';
                legacy.showToast(data.job.message, tone);
                return;
            }
            await waitForStatus();
        }
        if (sameSession(target)) legacy.showToast('压缩仍在后台运行，可稍后打开上下文用量查看。', 'info');
    }

    async function run() {
        const target = identity();
        if (!target.sessionId) return legacy.showToast('请先选择一个会话。', 'warning');
        const key = `${target.userId}:${target.sessionId}`;
        if (requests.has(key)) return legacy.showToast('正在处理当前会话的压缩请求。', 'info');
        const endpoint = `${legacy.API_BASE || '/api'}/sessions/${encodeURIComponent(target.sessionId)}/compact`;
        requests.add(key);
        try {
            const data = await request(`${endpoint}?modelId=${encodeURIComponent(target.modelId)}`);
            if (!sameSelection(target)) return;
            if (data.job) return await trackJob(target, endpoint, data.job);
            if (!data.preview) return legacy.showToast('当前没有可压缩的完整早期轮次。', 'info');
            const confirmed = await legacy.showConfirm('压缩上下文', describePreview(data.preview));
            if (!confirmed || !sameSelection(target)) return;
            const started = await request(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ modelId: data.modelId, selectionId: data.preview.selectionId, async: true }) });
            await trackJob(target, endpoint, started.job);
        } catch (error) {
            if (sameSession(target)) legacy.showToast(error.message || '上下文压缩失败，请稍后重试。', 'error');
        } finally {
            requests.delete(key);
        }
    }

    window.Pivot.exposeModule('chat.contextCompaction', { run });
})();
