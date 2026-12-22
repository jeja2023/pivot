'use strict';

(function () {
    const legacy = window.Pivot.legacy;
    const endpoint = '/apps/code-workspace/authorizations';
    const esc = value => escapeCodeHtml(String(value ?? ''));
    async function request(path, options) {
        const response = await apiFetch(API_BASE + endpoint + path, options);
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || '无法核对授权，请稍后刷新。');
        return data;
    }
    function remaining(end) {
        const seconds = Math.max(0, Math.ceil((end - Date.now()) / 1000));
        return seconds ? '剩余 ' + Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒' : '已到期';
    }
    function item(row, trial) {
        const scope = row.scope;
        const active = !row.revoked_at && scope.expires > Date.now();
        const state = row.revoked_at ? ({ site: '站点已停用', device: '设备已撤销', user: '用户已撤销' })[row.reason] || '已撤销'
            : !active ? '已到期' : !trial ? '试用未启用' : !row.active ? '等待设备同步' : '已授权';
        return `<li><strong>${esc(scope.worktreeName)}</strong> · ${state} · 已执行 ${Number(row.used)} 次
            <p>项目 ${esc(scope.projectId.slice(0, 8))} · 设备 ${esc(scope.deviceId.slice(0, 8))} · 会话 ${esc(scope.sessionId)}</p>
            <p>${esc(new Date(row.created_at).toLocaleString('zh-CN'))} 至 ${esc(new Date(scope.expires).toLocaleString('zh-CN'))}</p>
            <details><summary>文件和测试范围</summary>
            <p>${scope.create ? '可新建和修改' : '仅可修改'} · ${esc(scope.paths.join('、') || '未授权文件')}</p>
            ${scope.commands.map(cmd => '<p>' + esc([cmd.command, ...cmd.args, cmd.postgres && '独立数据库'].filter(Boolean).join(' ')) + '</p>').join('')}
            </details>
            ${active ? '<span data-expiry="' + Number(scope.expires) + '">' + remaining(scope.expires) + '</span> <button type="button" class="btn-danger" data-revoke="' + esc(row.id) + '">撤销授权</button>'
                : row.revoked_at ? '撤销于 ' + esc(new Date(row.revoked_at).toLocaleString('zh-CN')) : ''}</li>`;
    }
    async function open() {
        const owner = legacy.currentUser?.id;
        const modal = document.createElement('dialog');
        modal.className = 'workspace-modal workspace-permissions';
        modal.setAttribute('aria-label', '管理限时授权');
        document.body.append(modal);
        const valid = () => modal.isConnected && legacy.currentUser?.id === owner;
        let page = 1, busy = false;
        const tick = setInterval(() => {
            if (!valid()) return modal.close();
            for (const el of modal.querySelectorAll('[data-expiry]')) el.textContent = remaining(Number(el.dataset.expiry));
        }, 1000);
        modal.onclose = () => { clearInterval(tick); modal.remove(); };
        async function draw() {
            const data = await request('?page=' + page);
            if (!valid()) return;
            PivotSafeHtml.setHtml(modal, `<div class="workspace-modal-header"><strong>管理限时授权</strong><button type="button" class="btn-secondary workspace-modal-close" data-close>关闭</button></div>
                <div class="workspace-modal-body">
                ${data.canManage ? '<div class="workspace-grants-toolbar"><button type="button" data-policy class="' + (data.enabled ? 'btn-danger' : 'btn-secondary') + '">' +
                    (data.enabled ? '紧急停用全站限时授权' : '重新开放试用') + '</button></div>' : ''}
                <p>仅列出本账号近 90 天的授权。撤销后请核对已开始操作的回执。</p>
                <ul>${data.items.map(row => item(row, data.trial)).join('') || '<li class="workspace-grants-empty">暂无授权记录</li>'}</ul>
                </div>
                <div class="workspace-modal-footer"><div class="pagination workspace-pagination" data-grants-pagination></div></div>`);
            const pager = modal.querySelector('[data-grants-pagination]');
            if (pager) {
                const limit = 15;
                const approxTotal = data.hasMore ? page * limit + 1 : (page - 1) * limit + data.items.length;
                if (typeof legacy.renderWorkspacePagination === 'function') {
                    legacy.renderWorkspacePagination(pager, {
                        total: approxTotal,
                        page,
                        limit,
                        alwaysShow: true,
                        onPageChange: targetPage => {
                            if (busy || !valid() || targetPage === page) return;
                            page = targetPage;
                            void draw().catch(error => { if (valid()) { modal.close(); showToast(error.message, 'error'); } });
                        }
                    });
                } else {
                    PivotSafeHtml.setHtml(pager, `<button type="button" class="btn-secondary" data-prev ${page === 1 ? 'disabled' : ''}>上一页</button><span class="pagination-info">第 ${page} 页</span><button type="button" class="btn-secondary" data-next ${data.hasMore ? '' : 'disabled'}>下一页</button>`);
                }
            }
            modal.querySelector('[data-close]').focus();
            modal.onclick = async event => {
                const button = event.target.closest('button');
                if (!button || busy || !valid()) return;
                if (button.hasAttribute('data-close')) return modal.close();
                if (!button.dataset.revoke && !button.hasAttribute('data-policy') && !button.hasAttribute('data-prev') && !button.hasAttribute('data-next')) return;
                busy = true;
                try {
                    if (button.dataset.revoke) {
                        await request('/' + encodeURIComponent(button.dataset.revoke), { method: 'DELETE' });
                    } else if (button.hasAttribute('data-policy')) {
                        await request('', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: !data.enabled }) });
                    } else page += button.hasAttribute('data-next') ? 1 : -1;
                    if (valid()) await draw();
                } catch (error) { if (valid()) { modal.close(); showToast(error.message, 'error'); } }
                finally { busy = false; }
            };
        }
        modal.showModal();
        try { await draw(); } catch (error) { modal.close(); showToast(error.message, 'error'); }
    }
    window.Pivot.exposeModule('chat.workspaceGrants', { open });
}());
