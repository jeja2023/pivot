/* global IDBKeyRange */
/* 手动保存参数场景至服务端数据库永久保存（按账号隔离）。
 * 隔离页内的导入文件、设备和审批信息不进入项目库。
 * 首次加载时自动一次性将旧版浏览器 IndexedDB 中的本机项目迁入服务端。 */
(function () {
    'use strict';

    const ROOT = '/apps/modeling-3d/projects';
    const MIGRATION_FLAG_PREFIX = 'pivot_m3d_migrated:';

    function scene(value) {
        if (value && typeof value === 'object' && !Array.isArray(value) && value.empty === true) {
            return { empty: true };
        }
        const vector = (v, min, max) => Array.isArray(v) && v.length === 3
            && v.every(n => Number.isFinite(n) && n >= min && n <= max);
        const invalid = () => { throw new Error('模型参数不完整或超出范围，请检查对象和布尔工具。'); };
        let tools = 0;
        function part(item) {
            if (!['cube', 'sphere', 'cylinder'].includes(item?.shape) || !vector(item.dimensions, 0.001, 10000)) invalid();
            const result = { shape: item.shape, dimensions: item.dimensions };
            for (const [name, min, max] of [['color', 0, 1], ['location', -10000, 10000], ['rotation', -360, 360]]) {
                if (item[name] === undefined) continue;
                if (!vector(item[name], min, max)) invalid();
                result[name] = item[name];
            }
            for (const name of ['roughness', 'metallic']) {
                if (item[name] === undefined) continue;
                if (!Number.isFinite(item[name]) || item[name] < 0 || item[name] > 1) invalid();
                result[name] = item[name];
            }
            if (item.cutters !== undefined) {
                if (!Array.isArray(item.cutters) || !item.cutters.length || item.cutters.length > 4) invalid();
                result.cutters = item.cutters.map(({ operation, diameter, x = 0, y = 0 }) => {
                    if (++tools > 16 || !['subtract', 'add', 'intersect'].includes(operation) || !Number.isFinite(diameter)
                        || diameter < 0.001 || !Number.isFinite(x) || !Number.isFinite(y)
                        || 2 * Math.abs(x) + diameter >= item.dimensions[0] || 2 * Math.abs(y) + diameter >= item.dimensions[1]) invalid();
                    return { operation, diameter, x, y };
                });
            }
            return result;
        }
        const model = part(value);
        if (value.parts !== undefined) {
            if (!Array.isArray(value.parts) || !value.parts.length || value.parts.length > 15) invalid();
            model.parts = value.parts.map(part);
        }
        return model;
    }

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

    function readFlag(owner) {
        try { return window.localStorage?.getItem(MIGRATION_FLAG_PREFIX + owner) === '1'; }
        catch (_) { return true; }
    }

    function writeFlag(owner) {
        try { window.localStorage?.setItem(MIGRATION_FLAG_PREFIX + owner, '1'); }
        catch (_) { /* 隐私模式无法写入标记时下次跳过即可。 */ }
    }

    async function readLegacyIndexedDb(owner) {
        if (!window.indexedDB) return [];
        const db = await new Promise((resolve, reject) => {
            const open = window.indexedDB.open('pivot-modeling-projects', 1);
            open.onupgradeneeded = () => {
                if (!open.result.objectStoreNames.contains('projects')) open.result.createObjectStore('projects');
            };
            open.onerror = open.onblocked = () => reject(new Error('无法读取旧版项目库。'));
            open.onsuccess = () => resolve(open.result);
        });
        try {
            return await new Promise((resolve, reject) => {
                const tx = db.transaction('projects', 'readonly');
                const store = tx.objectStore('projects');
                const req = store.getAll(IDBKeyRange.bound([String(owner), ''], [String(owner), '\uffff']));
                req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
                req.onerror = () => reject(req.error || new Error('读取旧版项目失败。'));
            });
        } finally { db.close(); }
    }

    async function migrateLegacyProjects(owner, active) {
        if (readFlag(owner)) return;
        let legacyRows = [];
        try {
            legacyRows = await readLegacyIndexedDb(owner);
        } catch (_) {
            writeFlag(owner);
            return;
        }
        if (!active()) return;
        if (!legacyRows.length) {
            writeFlag(owner);
            return;
        }
        const batch = legacyRows.slice(0, 50).map(item => ({
            id: item.id,
            name: item.name,
            revision: item.revision,
            versions: Array.isArray(item.versions) ? item.versions : []
        }));
        await request(ROOT + '/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ projects: batch })
        });
        writeFlag(owner);
    }

    function normalizeProjectDetail(row) {
        return {
            id: row.id,
            name: row.name,
            revision: Number(row.revision) || 1,
            versions: (Array.isArray(row.versions) ? row.versions : []).map(version => ({
                revision: Number(version.revision) || 1,
                updated: Number(version.updated) || Date.now(),
                parameters: scene(version.parameters)
            }))
        };
    }

    async function access(owner, active, method, data = {}) {
        if (!active()) throw new Error('应用或账号已切换，请重新打开。');
        if (method === 'list') {
            await migrateLegacyProjects(owner, active).catch(() => {});
            if (!active()) throw new Error('应用或账号已切换，请重新打开。');
            const payload = await request(ROOT);
            if (!active()) throw new Error('应用或账号已切换，请重新打开。');
            return Array.isArray(payload.rows) ? payload.rows : [];
        }
        if (method === 'open') {
            const row = await request(ROOT + '/' + encodeURIComponent(String(data.id || '')));
            if (!active()) throw new Error('应用或账号已切换，请重新打开。');
            return normalizeProjectDetail(row);
        }
        if (method === 'save') {
            const name = String(data.name || '').trim().slice(0, 60);
            if (!name) throw new Error('请填写项目名称。');
            const row = await request(ROOT, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: data.id || undefined,
                    revision: data.id ? data.revision : undefined,
                    name,
                    parameters: scene(data.parameters)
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

    window.Pivot.exposeModule('apps.modelingProjects', { scene, access });
}());
