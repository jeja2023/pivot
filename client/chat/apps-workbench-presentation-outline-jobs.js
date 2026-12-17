(function () {
    'use strict';
    const API = '/api/apps/presentations/ai/outline/jobs';
    function assertWatching(signal) {
        if (signal.aborted) throw signal.reason || Object.assign(new Error('已停止等待大纲。'), { name: 'AbortError' });
    }

    function pause(ms, signal) {
        return new Promise(resolve => {
            const finish = () => {
                signal.removeEventListener('abort', finish);
                window.clearTimeout(timer);
                resolve();
            };
            const timer = window.setTimeout(finish, ms);
            signal.addEventListener('abort', finish, { once: true });
        });
    }

    function create(requestJson) {
        const taskUrl = id => API + '/' + encodeURIComponent(id);
        const latest = guided => requestJson(API + '/latest?guided=' + String(guided), { cache: 'no-store' });
        const get = (id, signal) => requestJson(taskUrl(id), { signal, cache: 'no-store' });
        const cancel = id => requestJson(taskUrl(id), { method: 'DELETE' });
        const start = options => {
            const { signal: _signal, ...backgroundOptions } = options;
            return requestJson(API, backgroundOptions);
        };
        async function wait(pending, signal, onProgress) {
            let { task } = await pending;
            let failures = 0;
            while (task?.status === 'working') {
                assertWatching(signal);
                const progress = task.progress;
                onProgress(task.modelQueueMessage || (progress?.phase === 'materials'
                    ? `正在提取材料（${progress.processed}/${progress.total}）…` : '正在生成大纲…'));
                await pause(task.pollAfterMs || 1500, signal);
                assertWatching(signal);
                try {
                    ({ task } = await get(task.id, signal));
                    failures = 0;
                } catch (error) {
                    if (signal.aborted || (error.status && error.status < 500) || ++failures >= 3) throw error;
                }
            }
            assertWatching(signal);
            if (task?.status !== 'completed' || !task.outline) throw new Error(task?.error?.message || '最近的大纲任务不可用，请重新生成。');
            return task;
        }
        return { start, latest, get, wait, cancel };
    }

    function createView(helpers, { getMode, isReviewing, setBusy, showOutline }) {
        const byId = id => document.getElementById(id);
        const recovery = byId('presentation-create-recover-outline-btn');
        const closeButton = byId('presentation-create-cancel-btn');
        const jobs = create(helpers.requestJson);
        let sequence = 0, current = null, available = false;

        function update() {
            recovery?.classList.toggle('hidden', isReviewing() || !available);
        }

        async function refresh() {
            if (!recovery) return;
            const ticket = sequence;
            const { task } = await jobs.latest(getMode());
            if (ticket !== sequence) return;
            available = task?.guided === getMode() && ['working', 'completed'].includes(task?.status);
            recovery.textContent = task?.status === 'completed' ? '查看最近生成的大纲' : '查看最近的大纲任务';
            recovery.title = available ? task.topic : '';
            update();
        }

        async function watch(pending, controller, button) {
            const run = current = { pending };
            if (closeButton) closeButton.textContent = '关闭';
            if (recovery && recovery !== button) recovery.disabled = true;
            try {
                return await jobs.wait(pending, controller.signal, label => { if (button) button.textContent = label; });
            } finally {
                if (current === run) reset(false, button);
            }
        }

        function reset(clearAvailability = true, busyButton = null) {
            sequence++;
            current = null;
            if (clearAvailability) available = false;
            if (recovery && recovery !== busyButton) recovery.disabled = false;
            if (closeButton) closeButton.textContent = '取消';
        }

        async function restore() {
            if (current || isReviewing()) return;
            const controller = helpers.beginAiRequest();
            const restoreButton = setBusy(recovery, '正在读取大纲任务…');
            const guided = getMode();
            const pending = jobs.latest(guided).then(({ task }) => task ? jobs.get(task.id) : { task: null });
            try {
                const result = await watch(pending, controller, recovery);
                await showOutline(result, result.request, result.guided, null, controller.signal);
            } catch (error) {
                if (!controller.signal.aborted) throw error;
            } finally {
                helpers.endAiRequest(controller);
                restoreButton();
            }
        }

        async function stop() {
            const run = current;
            helpers.abortAiRequest();
            if (!run) return;
            const { task } = await run.pending;
            if (task?.status !== 'working') return;
            const cancelled = await jobs.cancel(task.id);
            if (cancelled.task?.status === 'cancelled') helpers.toast('已停止大纲生成。', 'warning');
            await refresh();
        }

        return { update, refresh, reset, restore, stop, watching: () => Boolean(current),
            start: (options, controller, button) => watch(jobs.start(options), controller, button) };
    }

    window.Pivot.exposeModule('apps.presentations.outlineJobs', { createView });
})();
