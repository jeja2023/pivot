/* global apiFetch, API_BASE, isSuperAdminUser, showToast */
(() => {
    const api = window.Pivot;
    const byId = id => document.getElementById(id);
    const queueLabels = { interactive: '交互请求', background: '后台任务 · 排队不限时', auxiliary: '辅助调用 · 共用预算' };
    const stages = { global: '全局排队', endpoint: '端点排队', preparing: '准备请求', waiting: '等待模型返回', streaming: '接收模型输出' };
    let owner, controller, page = 1, current = [], stopping = '', expanded = false, toggleBound = false;
    const visible = () => typeof isSuperAdminUser === 'function' && isSuperAdminUser()
        && !byId('tab-content-monitor')?.classList.contains('hidden');

    function syncExpanded() {
        const body = byId('monitor-requests-body');
        const toggle = byId('monitor-requests-toggle');
        if (body) body.classList.toggle('hidden', !expanded);
        if (toggle) {
            toggle.setAttribute('aria-expanded', String(expanded));
            toggle.textContent = expanded ? '收起' : '展开查看';
        }
    }

    function bindToggle() {
        if (toggleBound) return;
        const toggle = byId('monitor-requests-toggle');
        if (!toggle) return;
        toggleBound = true;
        toggle.addEventListener('click', () => {
            expanded = !expanded;
            syncExpanded();
            api.legacy.scheduleSettingsWorkspaceScale?.();
        });
    }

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
        expanded = false;
        const panel = byId('monitor-requests');
        panel?.classList.add('hidden');
        panel?.classList.remove('has-active', 'has-warning');
        syncExpanded();
        byId('monitor-requests-list')?.replaceChildren();
        byId('monitor-requests-pages')?.replaceChildren();
    }

    function textNode(tag, text, className) {
        const el = document.createElement(tag);
        el.textContent = text;
        if (className) el.className = className;
        return el;
    }

    const who = item => {
        const displayName = String(item.displayName || item.display_name || '').trim();
        const username = String(item.username || '').trim();
        if (displayName && username && displayName !== username) return username + '（' + displayName + '）';
        return displayName || username || '未知用户';
    };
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

    function headerRow() {
        const head = document.createElement('div');
        head.className = 'model-request-head';
        head.setAttribute('aria-hidden', 'true');
        for (const label of ['模型 / 发起人', '用途与标识', '当前阶段', '耗时与队列', '操作']) {
            head.append(textNode('span', label));
        }
        return head;
    }

    function row(item) {
        const el = document.createElement('article');
        el.className = 'model-request-row';
        const label = item.severity === 'critical' ? '超长等待' : item.severity === 'warning' ? '长时间推理' : '';
        const makeCol = className => {
            const box = document.createElement('div');
            box.className = className;
            el.append(box);
            return box;
        };

        const modelCol = makeCol('model-request-col model-request-col-model');
        const modelHead = document.createElement('div');
        modelHead.className = 'model-request-inline';
        const modelTitle = textNode('strong', item.modelName || '模型编号 ' + item.modelId, 'model-request-primary');
        modelTitle.title = modelTitle.textContent;
        modelHead.append(modelTitle);
        if (label) modelHead.append(textNode('span', label, 'model-request-severity ' + (item.severity === 'critical' ? 'request-critical' : 'request-warning')));
        const userEl = textNode('span', who(item), 'model-request-sub');
        userEl.title = userEl.textContent;
        modelCol.append(modelHead, userEl);

        const refCol = makeCol('model-request-col model-request-col-ref');
        const purposeEl = textNode('strong', purpose(item), 'model-request-primary');
        purposeEl.title = purposeEl.textContent;
        const shortId = '请求 ' + item.id.slice(0, 8);
        const refDetail = item.taskId ? ('任务或会话 ' + item.taskId + ' · ' + shortId) : shortId;
        const refEl = textNode('span', refDetail, 'model-request-sub model-request-mono');
        refEl.title = refDetail;
        refCol.append(purposeEl, refEl);

        const stageCol = makeCol('model-request-col model-request-col-stage');
        const isQueued = item.stage === 'global' || item.stage === 'endpoint';
        const stageBadge = textNode('span', stages[item.stage] || '处理中', 'model-request-stage ' + (isQueued ? 'is-queued' : 'is-active'));
        const mode = item.stream == null ? '' : item.stream ? '流式 · ' : '非流式 · ';
        const streamText = mode + (item.lastDataMs == null ? '尚未收到正文' : '距上次数据 ' + duration(item.lastDataMs));
        const streamEl = textNode('span', streamText, 'model-request-sub');
        streamEl.title = streamText;
        stageCol.append(stageBadge, streamEl);

        const timingCol = makeCol('model-request-col model-request-col-timing');
        const timingLine = document.createElement('div');
        timingLine.className = 'model-request-inline model-request-timing';
        timingLine.append(
            textNode('strong', '推理 ' + duration(item.inferenceMs), 'model-request-primary'),
            textNode('span', '·', 'model-request-sep'),
            textNode('span', '排队 ' + duration(item.queueMs), 'model-request-sub')
        );
        timingCol.append(timingLine);
        if (queueLabels[item.queueClass]) {
            const queueEl = textNode('span', queueLabels[item.queueClass], 'model-request-sub');
            queueEl.title = queueLabels[item.queueClass];
            timingCol.append(queueEl);
        }

        const button = textNode('button', '停止请求', 'btn-danger-outline btn-xs model-request-stop-btn');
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
        bindToggle();
        syncExpanded();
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
            panel.classList.toggle('has-active', Number(data.total) > 0);
            panel.classList.toggle('has-warning', Number(data.warnings) > 0);
            count.textContent = Number(data.total) > 0
                ? '共 ' + data.total + ' 条 · 排队 ' + data.queued + ' · 提醒 ' + data.warnings + '（实例 ' + data.instance + '）'
                : '当前无进行中的模型请求（实例 ' + data.instance + '）';
            const focused = list.contains(document.activeElement) && document.activeElement.dataset.requestId;
            current = data.rows;
            page = data.page;
            list.replaceChildren(...(current.length ? [headerRow(), ...current.map(row)] : [textNode('p', '当前没有排队或推理中的模型请求。', 'monitor-empty')]));
            if (focused) Array.from(list.querySelectorAll('button')).find(el => el.dataset.requestId === focused)?.focus({ preventScroll: true });
            api.legacy.renderWorkspacePagination?.(pager, { total: data.total, page, limit: data.limit,
                onPageChange(next) { page = next; void refresh(); } });
        } catch (_) {
            if (!valid()) return;
            panel.classList.remove('hidden');
            panel.classList.remove('has-active', 'has-warning');
            count.textContent = '暂时无法读取模型请求';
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
