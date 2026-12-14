/* global apiFetch, API_BASE, renderTableMessage, formatDateToCN, renderPagination, isSuperAdminUser, downloadFileByFetch, showToast */
(function () {
    'use strict';
    const $ = id => document.getElementById(id);
    const owner = () => window.Pivot.legacy.currentUser;
    const labels = {
        success: '成功', failed: '失败', pending: '待处理', denied: '拒绝', interrupted: '中断', unknown: '未知',
        cancelled: '已取消', skipped: '已跳过', partial: '部分完成', accepted: '已接纳',
        web: '网页', api: '接口', usage: '计量', mcp: '工具', worker: '后台', desktop: '桌面',
        tools: '任务工具调用', user: '用户', system: '系统', device: '设备', anonymous: '未登录', link: '受控链接',
        audit: '审计', chat: '对话', model: '模型', agent: '自动化', tool: '工具', settings: '设置',
        document: '文档', analysis: '数据分析', account: '账号', speech: '语音', delivery: '文件交付', knowledge: '知识库', other: '其他'
    };
    const label = key => Object.hasOwn(labels, key) ? labels[key] : '未知';
    let request, account, boundary, applied = '', jobTimer, jobId, jobVersion = 0;
    const fields = () => Array.from(document.querySelectorAll('#audit-filters [id^="log-filter-"]'));
    function filters() {
        const params = new URLSearchParams();
        for (const field of fields()) {
            const value = field.value.trim();
            const key = field.id.slice('log-filter-'.length);
            if (value && (key !== 'dataset' || isSuperAdminUser())) params.set(key === 'user' ? 'username' : key, value);
        }
        return params;
    }

    function reset() {
        request?.abort(); clearTimeout(jobTimer); jobVersion++; jobId = null;
        account = null; boundary = null; applied = '';
        $('log-list-body')?.replaceChildren();
        $('audit-filters')?.reset();
        $('pagination-logs')?.replaceChildren();
        $('audit-download')?.classList.add('hidden');
        $('audit-retry')?.classList.add('hidden');
        for (const id of ['audit-package-status','audit-summary','audit-health-detail','audit-health-status']) {
            if ($(id)) $(id).textContent = '';
        }
        if ($('audit-health')) $('audit-health').hidden = true;
    }

    function healthStatus(health) {
        const container = $('audit-health');
        container.hidden = !health;
        if (!health) return;
        const { queues, file } = health;
        const pending = queues.reduce((total, item) => total + item.pending, 0);
        const warning = (health.disk && health.disk.status !== 'ok') || health.cleanupFailed || health.recentDrops || queues.some(item => item.unhealthy) || !file.ready || file.lastError;
        container.classList.toggle('has-warning', Boolean(warning));
        $('audit-health-status').textContent = [
            warning ? '日志写入或清理需要检查' : '日志服务正常',
            '本实例待写 ' + pending + ' 条', '审计保留 ' + health.auditDays + ' 天',
            health.paused ? '已暂停审计清理' : '按期清理'
        ].join(' · ');
        const names = { auditLogs: '通用审计', apiCallLogs: '接口调用', mcpCallLogs: '工具调用', modelUsageEvents: '模型计量' };
        const lines = queues.map(q => [
            names[q.name] || q.name, '待写 ' + q.pending, '最久等待 ' + Math.ceil(q.oldestMs / 1000) + ' 秒',
            '累计丢弃 ' + q.dropped, q.persistenceFailed && '持久化失败', q.recoveryPending && '待恢复',
            q.lastFailureAt && '最近异常 ' + formatDateToCN(q.lastFailureAt),
            q.lastSuccessAt && '最近写入 ' + formatDateToCN(q.lastSuccessAt)
        ].filter(Boolean).join(' · '));
        lines.push(`运行日志${file.ready && !file.lastError ? '正常' : '异常'}，缓冲丢弃 ${file.dropped} 条，归档最多 ${file.maxArchives} 份，最长 ${file.archiveDays} 天。`);
        lines.push(`接口记录保留 ${health.apiDays} 天，工具记录保留 ${health.mcpDays} 天。审计清理${health.cleanupFailed ? '出现异常' : health.lastCleanup ? '最近完成于 ' + formatDateToCN(health.lastCleanup) : '暂无完成记录'}。`);
        if (health.disk?.freeBytes != null) lines.push('日志所在磁盘可用 ' + (health.disk.freeBytes / 1024 ** 3).toFixed(1) + ' GiB');
        $('audit-health-detail').replaceChildren(...lines.map(text => {
            const row = document.createElement('p'); row.textContent = text; return row;
        }));
    }

    function trace(key, value) {
        $('audit-filters').reset();
        if (isSuperAdminUser()) $('log-filter-dataset').value = 'all';
        $('log-filter-' + key).value = value;
        document.querySelector('#audit-filters details').open = true;
        window.Pivot.legacy.loadLogs(1);
    }

    function row(record, index) {
        const m = record.audit_meta || {};
        const tr = document.createElement('tr');
        const cell = (value, cls) => {
            const td = document.createElement('td');
            td.textContent = value ?? '—'; td.title = td.textContent;
            if (cls) td.className = cls;
            tr.append(td); return td;
        };
        cell(index, 'text-center'); cell(formatDateToCN(record.timestamp));
        cell(record.username || (m.actorType ? label(m.actorType) : '未标明'));
        cell(label(m.module) + ' / ' + label(m.source));
        cell(record.action);
        cell(label(m.result), ['denied','interrupted','failed'].includes(m.result) ? 'audit-failed' : m.result === 'success' ? 'audit-ok' : '');
        const detail = document.createElement('details'); detail.className = 'audit-event';
        const summary = document.createElement('summary');
        summary.textContent = record.details || '查看详情'; detail.append(summary);
        const info = [['记录', label(record.dataset) + ' #' + record.id], ['显示名', record.nickname], ['执行者', label(m.actorType)],
            ['部门', m.unit], ['IP', record.ip_address], ['操作码', m.code], ['对象', [m.objectType,m.objectId].filter(Boolean).join(' ')],
            ['请求编号', m.requestId], ['操作编号', m.operationId], ['任务编号', m.runId],
            ['发起人编号', m.initiatorId || record.user_id], ['尝试次数', m.attempt], ['HTTP 状态', m.httpStatus], ['原因码', m.reason], ['耗时', m.durationMs == null ? '' : m.durationMs + ' 毫秒']];
        for (const [name, value] of info) {
            if (!value) continue;
            const line = document.createElement('p'); line.textContent = name + ' ' + value; detail.append(line);
        }
        for (const [key, name] of [['runId','任务'],['requestId','请求'],['operationId','操作'],['objectId','对象']]) {
            if (!m[key] || (key === 'operationId' && m.runId === m[key])) continue;
            const button = document.createElement('button');
            button.className = 'btn-secondary'; button.type = 'button'; button.textContent = '追踪' + name;
            button.addEventListener('click', () => trace(key, m[key])); detail.append(button);
        }
        cell('').append(detail);
        return tr;
    }

    async function load(page, limit) {
        if (!$('audit-filters')) return;
        if (account && account !== owner()) reset();
        account = owner();
        const current = account, params = filters(), query = params.toString();
        const tbody = $('log-list-body');
        if (query !== applied || page === 1) boundary = null;
        if (query !== applied) page = 1;
        if (boundary) params.set('boundary', boundary);
        params.set('page', page); params.set('limit', limit);
        request?.abort();
        const controller = new AbortController();
        request = controller;
        $('audit-filters').onsubmit = event => { event.preventDefault(); window.Pivot.legacy.loadLogs(1); };
        $('audit-package-btn').onclick = createPackage;
        $('audit-retry').onclick = () => pollJob(jobId);
        $('logs-export-btn').disabled = true;
        $('audit-summary').textContent = '正在查询操作记录…';
        try {
            const res = await apiFetch(API_BASE + '/admin/logs?' + params, { signal: controller.signal, timeoutMs: 30000, cache: 'no-store' });
            const data = await res.json();
            if (controller.signal.aborted || owner() !== current) return;
            if (!res.ok) throw new Error(data.error || '查询失败，请重试。');
            boundary = data.boundary; applied = query;
            healthStatus(data.health);
            $('logs-export-btn').disabled = !isSuperAdminUser();
            $('audit-summary').textContent = `共 ${data.total} 条 · ${data.asOf || '本次查询'} 已提交记录 · 展开详情可追踪关联事件`;
            tbody.replaceChildren(...data.data.map((item, i) => row(item, (page - 1) * limit + i + 1)));
            if (!data.data.length) renderTableMessage(tbody, 7, '暂无匹配的日志');
            renderPagination('logs', data.total, page);
            if (isSuperAdminUser() && !jobId && !jobTimer) void pollJob();
        } catch (error) {
            if (controller.signal.aborted || owner() !== current) return;
            $('audit-summary').textContent = '查询失败，请检查条件后重试。';
            healthStatus(null); renderTableMessage(tbody, 7, '暂时无法获取日志');
            renderPagination('logs', 0, 1);
            showToast(error.message || '日志查询失败', 'error');
        }
    }

    function clear() { $('audit-filters').reset(); return window.Pivot.legacy.loadLogs(1); }
    function download() {
        const params = filters();
        if (params.toString() !== applied) return showToast('筛选条件已改变，请先查询。', 'warning');
        if (boundary) params.set('boundary', boundary);
        return downloadFileByFetch(API_BASE + '/admin/logs/export?' + params, 'audit_logs.csv', { streamCsv: true });
    }

    async function pollJob(id, create = false) {
        clearTimeout(jobTimer); jobTimer = null;
        const ticket = ++jobVersion, user = owner();
        const current = () => ticket === jobVersion && user === owner();
        const status = $('audit-package-status');
        if (!status || !isSuperAdminUser()) return;
        const button = $('audit-package-btn'), link = $('audit-download');
        button.disabled = true; link.classList.add('hidden'); $('audit-retry').classList.add('hidden');
        try {
            const url = API_BASE + '/admin/compliance/jobs' + (id ? '?id=' + encodeURIComponent(id) : '');
            const res = await apiFetch(url, create ? { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ start: $('log-filter-start').value, end: $('log-filter-end').value }) } : { cache: 'no-store' });
            const data = await res.json();
            if (!current()) return;
            if (!res.ok) throw new Error(data.error || '无法查询合规包');
            const job = data.job;
            jobId = job?.id || null;
            if (!job) { status.textContent = '合规包按日期汇总全部用户的审计、会话和用量，其他筛选仅影响日志导出。'; return; }
            if (job.status === 'queued') {
                status.textContent = '正在生成合规包，可离开页面，稍后返回查看。';
                jobTimer = setTimeout(() => pollJob(job.id), 2500);
                return;
            }
            if (job.status !== 'ready') {
                status.textContent = job.error_code === 'EXPORT_TOO_LARGE' ? '合规包过大，请缩小日期范围重新生成。' : '合规包生成失败，请重新生成。';
                return;
            }
            const range = [job.filters?.start || '最早', job.filters?.end || '最新'].join(' 至 ');
            status.textContent = '全站合规包 · ' + range + ' · 有效期至 ' + formatDateToCN(job.expires_at);
            link.classList.remove('hidden');
            link.onclick = () => current() && downloadFileByFetch(API_BASE + '/admin/compliance/jobs/' +
                encodeURIComponent(job.id) + '/download', 'pivot_compliance_audit.zip', { streamZip: true });
        } catch (error) {
            if (!current()) return;
            status.textContent = error.message || '请求失败，请重新查询。';
            $('audit-retry').classList.remove('hidden');
        } finally { if (current()) button.disabled = Boolean(jobTimer); }
    }

    async function createPackage() {
        if (!isSuperAdminUser()) return;
        if ($('tab-content-logs')?.classList.contains('hidden')) {
            await window.Pivot.legacy.switchTab('logs');
            return;
        }
        if (!$('audit-filters')?.reportValidity()) return;
        return pollJob(null, true);
    }
    window.Pivot.exposeModule('settings.audit', { load, clear, download, createPackage, reset });
})();
