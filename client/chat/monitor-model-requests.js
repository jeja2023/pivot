/* global apiFetch, API_BASE, isSuperAdminUser, showToast */
(() => {
    const api = window.Pivot;
    const byId = id => document.getElementById(id);
    const queueLabels = { interactive: '交互请求', background: '后台任务 · 排队不限时', auxiliary: '辅助调用 · 共用预算' };
    const stages = { global: '全局排队', endpoint: '端点排队', preparing: '准备请求', waiting: '等待模型返回', streaming: '接收模型输出' };
    let owner, controller, page = 1, current = [], stopping = '';
    const visible = () => typeof isSuperAdminUser === 'function' && isSuperAdminUser()
        && byId('monitor-services-panel')?.getAttribute('aria-hidden') === 'false'
        && !byId('tab-content-monitor')?.classList.contains('hidden');

    function duration(ms) {
        const seconds = Math.floor(ms / 1000);
        if (seconds < 60) return seconds + ' 秒';
        return (seconds >= 3600 ? Math.floor(seconds / 3600) + ' 小时 ' : '')
            + Math.floor(seconds % 3600 / 60) + ' 分 ' + seconds % 60 + ' 秒';
    }

    function clear() {
        controller?.abort();
        controller = null;
        owner = null;
        current = [];
        stopping = '';
        page = 1;
        byId('monitor-requests')?.classList.add('hidden');
        byId('monitor-requests-list')?.replaceChildren();
        byId('monitor-requests-pages')?.replaceChildren();
    }

    function textNode(tag, text, className) {
        const el = document.createElement(tag);
        el.textContent = text;
        if (className) el.className = className;
        return el;
    }

    const who = item => (item.username || '用户') + '（' + (item.userId || '未知') + '）';
    const purpose = item => item.purpose + (item.page ? ' · 第 ' + item.page + ' 页' : '');
    async function stop(item, button) {
        const user = owner;
        const valid = () => visible() && user && user === api.legacy.currentUser?.id && owner === user;
        if (!valid() || stopping) return;
        stopping = item.id;
        button.disabled = true;
        try {
            const approved = await api.legacy.showConfirm('停止这一次模型请求？',
                who(item) + ' · ' + item.modelName + ' · ' + purpose(item) + '（请求 ' + item.id.slice(0, 8) +
                '）。此操作会中断当前请求，所属任务可能需要恢复。共享同一次预检的任务也可能受影响。');
            if (!approved || !valid() || stopping !== item.id) return;
            if (!current.some(row => row.id === item.id)) throw new Error('该请求已离开当前列表，请刷新确认。');
            const response = await apiFetch(API_BASE + '/stats/model-requests/' + encodeURIComponent(item.id) + '/stop', { method: 'POST' });
            if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || '停止失败，请刷新确认。');
            if (valid()) showToast('已向该模型请求发出停止信号。', 'success');
        } catch (error) {
            if (valid()) showToast(error.message || '请刷新核对请求状态。', 'error');
        } finally {
            if (stopping === item.id) {
                stopping = '';
                button.disabled = false;
                if (valid()) void refresh();
            }
        }
    }

    function row(item) {
        const el = document.createElement('article');
        el.className = 'model-request-row';
        const label = item.severity === 'critical' ? '超长等待' : item.severity === 'warning' ? '长时间推理' : '';
        const cell = (title, subtitle) => {
            const box = document.createElement('div');
            box.append(textNode('strong', title), textNode('span', subtitle));
            el.append(box);
            return box;
        };
        const model = cell(item.modelName || '模型编号 ' + item.modelId, who(item));
        if (label) model.append(textNode('strong', label, item.severity === 'critical' ? 'request-critical' : 'request-warning'));
        const ref = cell(purpose(item), item.taskId ? '任务或会话 ' + item.taskId : '请求 ' + item.id.slice(0, 8));
        if (item.taskId) ref.append(textNode('span', '请求 ' + item.id.slice(0, 8)));
        const mode = item.stream == null ? '' : item.stream ? '流式 · ' : '非流式 · ';
        cell(stages[item.stage] || '处理中', mode + (item.lastDataMs == null ? '尚未收到正文' : '距上次数据 ' + duration(item.lastDataMs)));
        const timing = cell('推理 ' + duration(item.inferenceMs), '排队 ' + duration(item.queueMs));
        if (queueLabels[item.queueClass]) timing.append(textNode('span', queueLabels[item.queueClass]));
        const button = textNode('button', '停止请求', 'btn-danger-outline btn-xs');
        button.type = 'button';
        button.dataset.requestId = item.id;
        button.setAttribute('aria-label', '停止请求 ' + item.id.slice(0, 8) + ' ' + purpose(item) + ' ' + who(item));
        button.disabled = Boolean(stopping);
        button.addEventListener('click', () => void stop(item, button));
        el.append(button);
        return el;
    }

    async function refresh() {
        const panel = byId('monitor-requests');
        const account = api.legacy.currentUser?.id;
        if (!panel || !visible() || !account) return clear();
        if (owner !== account) clear();
        owner = account;
        controller?.abort();
        const loading = controller = new AbortController();
        const list = byId('monitor-requests-list'), count = byId('monitor-requests-count'), pager = byId('monitor-requests-pages');
        const valid = () => !loading.signal.aborted && owner === api.legacy.currentUser?.id && visible();
        try {
            const response = await apiFetch(API_BASE + '/stats/model-requests?page=' + page,
                { signal: loading.signal, timeoutMs: 15000, cache: 'no-store', backgroundPoll: true });
            if (!valid()) return;
            if (response.status === 403 || response.status === 401) return clear();
            if (!response.ok) throw new Error('读取请求失败');
            const data = await response.json();
            if (!valid()) return;
            panel.classList.remove('hidden');
            count.textContent = '实例 ' + data.instance + ' · 共 ' + data.total + ' 条 · 排队 ' + data.queued + ' · 提醒 ' + data.warnings;
            const focused = list.contains(document.activeElement) && document.activeElement.dataset.requestId;
            current = data.rows;
            page = data.page;
            list.replaceChildren(...(current.length ? current.map(row) : [textNode('p', '当前没有排队或推理中的模型请求。', 'monitor-empty')]));
            if (focused) Array.from(list.querySelectorAll('button')).find(el => el.dataset.requestId === focused)?.focus({ preventScroll: true });
            api.legacy.renderWorkspacePagination?.(pager, { total: data.total, page, limit: data.limit,
                onPageChange(next) { page = next; void refresh(); } });
        } catch (_) {
            if (!valid()) return;
            panel.classList.remove('hidden');
            count.textContent = '';
            current = [];
            list.replaceChildren(textNode('p', '暂时无法读取模型请求，请刷新指标后重试。', 'monitor-empty'));
            pager.replaceChildren();
        } finally {
            if (controller === loading) {
                controller = null;
                if (!valid()) clear();
            }
            api.legacy.scheduleSettingsWorkspaceScale?.();
        }
    }

    api.exposeModule('settings.modelRequests', { refresh, clear });
})();
