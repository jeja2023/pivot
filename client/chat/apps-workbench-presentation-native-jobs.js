(function () {
    'use strict';
    const api = '/api/apps/presentations/native/jobs';
    const byId = id => document.getElementById(id);
    const post = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    function setBusy(busy) {
        const root = byId('presentation-native-modal');
        if (!root) return;
        const selector = 'button.presentation-native-doc-action, .presentation-native-doc-action button, #presentation-native-editor :is(input,textarea,select,button), #presentation-native-entry-grid :is(input,select,button)';
        for (const control of root.querySelectorAll(selector)) {
            if (busy && control.dataset.nativeBusy === undefined) {
                control.dataset.nativeBusy = control.disabled ? 'disabled' : 'enabled';
                control.disabled = true;
            } else if (!busy && control.dataset.nativeBusy !== undefined) {
                control.disabled = control.dataset.nativeBusy === 'disabled';
                delete control.dataset.nativeBusy;
            }
        }
    }

    function create({ current, sequence, request, node, button, completed, download, showError }) {
        let active = null, timer, reconnect;
        const valid = ticket => ticket === active && current(ticket.epoch);
        const cancelWatch = () => {
            clearTimeout(timer);
            if (reconnect) window.removeEventListener('online', reconnect);
            reconnect = null;
        };
        function reset() {
            cancelWatch();
            active = null;
            setBusy(false);
        }
        function watchLater(ticket, ms, retries) {
            timer = window.setTimeout(() => {
                if (valid(ticket)) void poll(ticket, retries).catch(error => { if (valid(ticket)) showError(error); });
            }, ms);
        }
        function render(ticket, message, disconnected = false) {
            const panel = byId('presentation-native-status');
            const job = ticket.job;
            const labels = { working: '正在处理', completed: '处理完成', failed: '处理未完成', cancelled: '已停止', expired: '任务已过期' };
            delete panel.dataset.downloadChoice;
            panel.dataset.jobStatus = disconnected ? 'failed' : job.status;
            panel.replaceChildren(node('strong', 'presentation-native-status-badge', disconnected ? '进度查询中断' : labels[job.status] || '原稿任务'),
                node('p', 'presentation-native-status-text', message || job.error?.message || job.progress?.message || '正在准备。'));
            if (disconnected) {
                reconnect = () => { if (valid(ticket)) void restart(ticket); };
                window.addEventListener('online', reconnect, { once: true });
                panel.appendChild(button('重新查询', () => restart(ticket), true));
            }
            if (job.status === 'working') panel.appendChild(button('停止任务', () => restart(ticket, 'cancel')));
            if (job.recoverable) panel.appendChild(button('从检查点继续', () => restart(ticket, 'resume')));
            if (job.result?.file) panel.appendChild(button('下载MP4视频', async () => {
                const file = job.result.file;
                const data = await request('/api/agents/renditions/' + file.renditionId + '/download-token', post({}));
                if (valid(ticket)) download('/api/agents/renditions/' + file.renditionId + '/download?token=' + encodeURIComponent(data.token), file.filename);
            }));
        }
        async function restart(prior, action = '') {
            if (!valid(prior)) return;
            cancelWatch();
            const ticket = active = { ...prior, busy: true };
            try {
                if (action) {
                    if (action === 'resume') setBusy(true);
                    const data = await request(ticket.url + '/' + action, post({}));
                    if (!valid(ticket)) return;
                    if (data.task) ticket.job = data.task;
                }
                await poll(ticket);
            } catch (error) {
                if (!valid(ticket)) return;
                setBusy(ticket.job.status === 'working');
                render(ticket, error.message || '操作未完成，请重新查询。', true);
            } finally {
                ticket.busy = false;
            }
        }
        async function poll(ticket, retries = 0) {
            if (!valid(ticket)) return;
            let data;
            try { data = await request(ticket.url); }
            catch (error) {
                if (!valid(ticket)) return;
                if (retries < 8 && (!error.status || error.status >= 500)) {
                    render(ticket, '暂时无法读取进度，正在重新连接，不会重复创建任务。');
                    watchLater(ticket, 3000, retries + 1);
                } else {
                    render(ticket, '后台任务可能仍在运行，请重新查询或停止任务。', true);
                }
                return;
            }
            if (!valid(ticket)) return;
            ticket.job = data.task;
            const { status, result } = ticket.job;
            render(ticket);
            if (status === 'working') {
                setBusy(true);
                watchLater(ticket, 1500, 0);
            } else if (status === 'completed' && result?.documentId && !result.file) {
                await completed(result, ticket.afterSave);
            } else setBusy(false);
        }
        async function start(input, known = null, afterSave = null) {
            if (active?.busy || active?.job?.status === 'working') throw new Error('已有原稿任务正在执行，请等待完成或停止后再操作。');
            cancelWatch();
            const ticket = active = { epoch: sequence(), busy: true, afterSave };
            setBusy(true);
            try {
                const job = known || (await request(api, post(input))).task;
                if (!valid(ticket)) return;
                ticket.job = job;
                ticket.url = api + '/' + encodeURIComponent(job.id);
                if (job.reused && job.status === 'completed' && job.result?.documentId) await completed(job.result, afterSave);
                else await poll(ticket);
            } catch (failure) {
                if (valid(ticket)) reset();
                throw failure;
            } finally {
                ticket.busy = false;
            }
        }
        return { start, reset, busy: () => Boolean(active && valid(active) && (active.busy || active.job?.status === 'working')) };
    }
    window.Pivot.exposeModule('apps.presentations.nativeJobs', { create, setBusy });
})();
