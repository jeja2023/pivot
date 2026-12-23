/* 只保存账号下的参数场景，导入文件、设备和审批信息留在项目库之外。 */
(function () {
    'use strict';

    const ROOT = '/apps/modeling-3d/projects';
    const validate = value => window.Pivot.moduleApi('chat.modelScene').validate(value);

    async function request(path, options = {}) {
        const response = await apiFetch(API_BASE + path, {
            cache: 'no-store',
            ...options
        });
        const value = await response.json().catch(() => null);
        if (!response.ok || !value) {
            throw new Error(value?.error?.message || value?.error || '项目操作失败，请检查网络或稍后重试。');
        }
        return value;
    }

    function normalizeProjectDetail(row) {
        return {
            id: row.id,
            name: row.name,
            assigned: row.assigned || {},
            revision: Number(row.revision) || 1,
            versions: (Array.isArray(row.versions) ? row.versions : []).map(version => ({
                revision: Number(version.revision) || 1,
                updated: Number(version.updated) || Date.now(),
                parameters: validate(version.parameters)
            }))
        };
    }

    async function access(active, method, data = {}, signal) {
        if (!active()) throw new Error('应用或账号已切换，请重新打开。');
        if (method === 'list') {
            const payload = await request(ROOT);
            if (!active()) throw new Error('应用或账号已切换，请重新打开。');
            return Array.isArray(payload.rows) ? payload.rows : [];
        }
        if (method === 'open') {
            const row = await request(ROOT + '/' + encodeURIComponent(String(data.id || '')), { signal });
            if (!active()) throw new Error('应用或账号已切换，请重新打开。');
            return normalizeProjectDetail(row);
        }
        if (method === 'save') {
            const name = String(data.name || '').trim().slice(0, 60);
            if (!name) throw new Error('请填写项目名称。');
            const row = await request(ROOT, {
                signal,
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: data.id || undefined,
                    revision: data.id ? data.revision : undefined,
                    name,
                    ...(data.initialPatch ? { initialPatch: data.initialPatch } : { parameters: validate(data.parameters) })
                })
            });
            if (!active()) throw new Error('应用或账号已切换，请重新打开。');
            return normalizeProjectDetail(row);
        }
        if (method === 'delete') {
            const result = await request(ROOT + '/' + encodeURIComponent(String(data.id || '')), {
                method: 'DELETE'
            });
            if (!active()) throw new Error('应用或账号已切换，请重新打开。');
            return result;
        }
        throw new Error('不支持的项目操作。');
    }

    window.Pivot.exposeModule('apps.modelingProjects', { access });
}());
