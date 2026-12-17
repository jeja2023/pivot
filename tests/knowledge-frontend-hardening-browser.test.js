/* global window, document, Event */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('知识库前端修复：标签不被切库清空、末页删空回退、只读专题隔离、非管理员隐藏新建数据源及跨账号清理', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
        const page = await browser.newPage();
        const knowledgeHtml = read('client/chat/partials/workspaces/knowledge.html');
        await page.setContent(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head>
            <body data-active-workspace="knowledge"><div id="toast-container"></div>${knowledgeHtml}</body></html>`);

        await page.addScriptTag({
            content: `
                window.API_BASE = '/api';
                window.Pivot = {
                    legacy: {
                        currentUser: { id: 10, username: 'alice', role: 'user' },
                        escapeRagHtml: v => String(v ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'),
                        escapeRagAttr: v => String(v ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'),
                        formatRagDateToCN: v => String(v || '-'),
                        formatRagSize: v => String(v || 0) + ' B',
                        showConfirm: async () => true,
                        renderWorkspacePagination: (id, cfg) => {
                            const el = document.getElementById(id);
                            if (el) el.textContent = 'page=' + cfg.page + ';total=' + cfg.total;
                        }
                    },
                    _mods: {},
                    exposeModule(name, api) { this._mods[name] = Object.assign(this._mods[name] || {}, api); },
                    getModule(name) { return this._mods[name]; },
                    moduleApi(name) { return this._mods[name]; },
                    loadScriptOnce: async () => {}
                };
                window.currentUser = window.Pivot.legacy.currentUser;
                window.PivotSafeHtml = { setHtml(el, html) { if (el) el.innerHTML = html; } };
                window.authHeaders = () => ({});
                window.showToast = (msg) => { window.__toasts.push(msg); };
                window.__toasts = [];
                window.isAdminUser = () => ['admin', 'super_admin'].includes(window.Pivot.legacy.currentUser?.role);
                window.isSuperAdminUser = () => window.Pivot.legacy.currentUser?.role === 'super_admin';
                window.closeKnowledgeGraphModal = () => {};
                window.ragActionLocks = new Set();
                window.Pivot.exposeModule('knowledge.filters', { buildQuery: () => '' });
                window.Pivot.exposeModule('ui.dialogs', { cancelPendingDialogs: () => {} });
                window.Pivot.exposeModule('workspaces.navigation', { showMainWorkspace: () => {} });

                window.__docPages = [];
                window.__apiCalls = [];
                window.apiFetch = async (url) => {
                    window.__apiCalls.push(url);
                    if (url.includes('/rag/collections')) {
                        return new Response(JSON.stringify({
                            data: [
                                { id: 1, name: '我的专题', can_edit: true, doc_count: 2 },
                                { id: 2, name: '只读共享专题', can_edit: false, doc_count: 1 }
                            ]
                        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                    }
                    if (url.includes('/rag/tags')) {
                        const isScoped = url.includes('collectionId=1');
                        return new Response(JSON.stringify({
                            data: isScoped
                                ? [{ tag: '财务', doc_count: 1 }]
                                : [{ tag: '财务', doc_count: 1 }, { tag: '法务', doc_count: 2 }]
                        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                    }
                    if (url.includes('/rag/docs?')) {
                        const m = url.match(/page=(\\d+)/);
                        const p = Number(m ? m[1] : 1);
                        window.__docPages.push(p);
                        if (p === 2) {
                            return new Response(JSON.stringify({ data: [], total: 15, page: 2, limit: 15 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                        }
                        return new Response(JSON.stringify({
                            data: [{ id: 101, name: '制度.pdf', status: 'ready', chunk_count: 3, progress: 100, is_enabled: 1, collection_id: 1, tags: ['法务'], can_edit: true }],
                            total: 15, page: 1, limit: 15
                        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                    }
                    if (url.includes('/rag/summary')) {
                        return new Response(JSON.stringify({ total: 15, ready: 15, partial: 0, processing: 0, error: 0, retryableErrors: 0, chunks: 3, sourceSize: 100 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                    }
                    if (url.includes('/rag/quality-report')) return new Promise(resolve => { window.finishQuality = resolve; });
                    if (url.includes('/knowledge/documents?')) {
                        return new Response(JSON.stringify({
                            data: [
                                { id: 1, title: '草稿文档', lifecycle_status: 'draft', verified_status: 'unverified' },
                                { id: 2, title: '已发布文档', lifecycle_status: 'published', verified_status: 'unverified' }
                            ]
                        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                    }
                    if (url.includes('/knowledge/sources')) {
                        return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                    }
                    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                };
            `
        });

        await page.addScriptTag({ content: read('client/chat/rag.js') });
        await page.addScriptTag({ content: read('client/chat/rag-documents-panels.js') });
        await page.addScriptTag({ content: read('client/chat/rag-documents.js') });
        await page.addScriptTag({ content: read('client/chat/knowledge-retrieval-summary.js') });
        await page.addScriptTag({ content: read('client/chat/knowledge-product.js') });

        // 1. 末页删空后自动回退第 1 页，且只读专题不在上传/整理下拉中出现
        await page.evaluate(async () => {
            await window.Pivot.legacy.loadKnowledgeDocs(2);
            await window.Pivot.legacy.openKnowledgeUploadModal();
        });
        const pageChecks = await page.evaluate(() => ({
            docPages: window.__docPages,
            paginationText: document.getElementById('pagination-ragDocs')?.textContent || '',
            uploadCollectionValues: Array.from(document.querySelectorAll('#knowledge-upload-collection option')).map(o => o.value)
        }));
        assert.deepEqual(pageChecks.docPages, [2, 1]);
        assert.match(pageChecks.paginationText, /page=1;total=15/);
        assert.deepEqual(pageChecks.uploadCollectionValues, ['', '1']);

        // 2. 上传弹窗中勾选“法务”标签后切换专题库，勾选状态不得被清空
        await page.evaluate(async () => {
            const cb = document.querySelector('#knowledge-upload-tags-list input[value="法务"]');
            if (cb) cb.checked = true;
            const sel = document.getElementById('knowledge-upload-collection');
            sel.value = '1';
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            await new Promise(r => setTimeout(r, 20));
        });
        const checkedAfterSwitch = await page.evaluate(() =>
            Array.from(document.querySelectorAll('#knowledge-upload-tags-list input:checked')).map(i => i.value)
        );
        assert.deepEqual(checkedAfterSwitch, ['法务']);

        // 3. 普通用户数据源页隐藏新建数据源按钮，文档列表中 draft 文档不显示“验证”按钮
        await page.evaluate(async () => {
            window.Pivot.moduleApi('knowledge.product').openKnowledgeProduct('sources');
            await new Promise(r => setTimeout(r, 40));
        });
        const sourceVisibility = await page.evaluate(() => ({
            newSourceHidden: document.getElementById('knowledge-product-new-source')?.classList.contains('hidden'),
            emptyCopy: document.getElementById('knowledge-product-sources')?.textContent || ''
        }));
        assert.equal(sourceVisibility.newSourceHidden, true);
        assert.match(sourceVisibility.emptyCopy, /系统管理员统一维护/);

        await page.evaluate(async () => {
            window.Pivot.moduleApi('knowledge.product').switchTab('content');
            await new Promise(r => setTimeout(r, 40));
        });
        const verifyIds = await page.evaluate(() =>
            Array.from(document.querySelectorAll('[data-knowledge-verify]')).map(el => el.dataset.knowledgeVerify)
        );
        assert.deepEqual(verifyIds, ['2']);

        // 关闭工作区时清除面板，迟到的手动检查结果不能重新显示。
        await page.evaluate(async () => {
            const panels = window.Pivot.moduleApi('rag.panels');
            const pending = panels.checkDocumentQuality();
            void panels.checkDocumentQuality();
            window.Pivot.moduleApi('rag.documents').onWorkspaceClose();
            window.Pivot.moduleApi('knowledge.product').resetAccount();
            window.finishQuality(window.Response.json({ overview: { total: 2 }, signals: { score: 90 } }));
            await pending;
        });
        assert.deepEqual(await page.evaluate(() => window.__apiCalls.filter(url => /\/rag\/(quality-report|graph\/)/.test(url))),
            ['/api/rag/quality-report?view=documents&queue=active']);
        assert.ok(await page.evaluate(() => window.__apiCalls.some(url => url.includes('/rag/summary?view=documents&queue=active'))));
        assert.equal(await page.locator('#rag-quality-report').textContent(), '');
        assert.equal(await page.locator('#rag-quality-check-btn').isEnabled(), true);
        const cleaned = await page.evaluate(() => ({
            summaryEmpty: document.getElementById('rag-summary')?.innerHTML === '',
            productDocsEmpty: document.getElementById('knowledge-product-documents')?.innerHTML === '',
            retryBtnDisabled: document.getElementById('rag-retry-failed-btn')?.disabled === true
        }));
        assert.deepEqual(cleaned, { summaryEmpty: true, productDocsEmpty: true, retryBtnDisabled: true });
    } finally {
        await browser.close();
    }
});

test('知识库前端权限隔离：超级管理员对他人文档仅开放删除按钮并在单条/批量删除弹窗提示归属人', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
        const page = await browser.newPage();
        const knowledgeHtml = read('client/chat/partials/workspaces/knowledge.html');
        await page.setContent(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head>
            <body data-active-workspace="knowledge"><div id="toast-container"></div>${knowledgeHtml}</body></html>`);

        await page.addScriptTag({
            content: `
                window.API_BASE = '/api';
                window.__confirms = [];
                window.__apiCalls = [];
                window.__toasts = [];
                window.Pivot = {
                    legacy: {
                        currentUser: { id: 1, username: 'admin', role: 'admin', isSuperAdmin: true },
                        escapeRagHtml: v => String(v ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'),
                        escapeRagAttr: v => String(v ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'),
                        formatRagDateToCN: v => String(v || '-'),
                        formatRagSize: v => String(v || 0) + ' B',
                        showConfirm: async (title, message) => {
                            window.__confirms.push({ title, message });
                            return true;
                        },
                        renderWorkspacePagination: () => {}
                    },
                    _mods: {},
                    exposeModule(name, api) { this._mods[name] = Object.assign(this._mods[name] || {}, api); },
                    getModule(name) { return this._mods[name]; },
                    moduleApi(name) { return this._mods[name]; },
                    loadScriptOnce: async () => {}
                };
                window.currentUser = window.Pivot.legacy.currentUser;
                window.PivotSafeHtml = { setHtml(el, html) { if (el) el.innerHTML = html; } };
                window.authHeaders = () => ({});
                window.showToast = (msg) => { window.__toasts.push(msg); };
                window.isAdminUser = () => true;
                window.isSuperAdminUser = () => true;
                window.closeKnowledgeGraphModal = () => {};
                window.ragActionLocks = new Set();
                window.Pivot.exposeModule('knowledge.filters', { buildQuery: () => '' });
                window.Pivot.exposeModule('ui.dialogs', { cancelPendingDialogs: () => {} });
                window.Pivot.exposeModule('workspaces.navigation', { showMainWorkspace: () => {} });

                window.apiFetch = async (url, options = {}) => {
                    window.__apiCalls.push({ url, method: options.method || 'GET', body: options.body || null });
                    if (url.includes('/rag/docs?')) {
                        return new Response(JSON.stringify({
                            data: [
                                {
                                    id: 201,
                                    user_id: 20,
                                    name: '员工手册.pdf',
                                    status: 'error',
                                    source_path: 'uploads/knowledge_docs/20/handbook.pdf',
                                    chunk_count: 2,
                                    progress: 0,
                                    is_enabled: 1,
                                    can_edit: false,
                                    can_delete: true,
                                    read_only: true,
                                    uploader: { id: 20, username: 'zhangsan', displayName: '张三' }
                                },
                                {
                                    id: 202,
                                    user_id: 30,
                                    name: '不可删只读.pdf',
                                    status: 'ready',
                                    chunk_count: 1,
                                    progress: 100,
                                    is_enabled: 1,
                                    can_edit: false,
                                    can_delete: false,
                                    read_only: true,
                                    uploader: { id: 30, username: 'lisi', displayName: '李四' }
                                }
                            ],
                            total: 2, page: 1, limit: 15
                        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                    }
                    if (url.endsWith('/rag/docs/201') && options.method === 'DELETE') {
                        return new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                    }
                    if (url.endsWith('/rag/docs/batch-delete') && options.method === 'POST') {
                        return new Response(JSON.stringify({ success: true, requested: 2, deleted: 1, skipped: 1 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                    }
                    if (url.includes('/rag/summary')) {
                        return new Response(JSON.stringify({ total: 2, ready: 1, partial: 0, processing: 0, error: 1, retryableErrors: 1, chunks: 3, sourceSize: 100 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                    }
                    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                };
            `
        });

        await page.addScriptTag({ content: read('client/chat/rag.js') });
        await page.addScriptTag({ content: read('client/chat/rag-documents-panels.js') });
        await page.addScriptTag({ content: read('client/chat/rag-documents.js') });

        await page.evaluate(async () => {
            await window.Pivot.legacy.loadKnowledgeDocs(1);
        });

        const rowState = await page.evaluate(() => {
            const row201 = document.querySelector('tr[data-rag-doc-id="201"]');
            const row202 = document.querySelector('tr[data-rag-doc-id="202"]');
            return {
                row201HasDelete: Boolean(row201?.querySelector('.rag-delete-btn')),
                row201HasMeta: Boolean(row201?.querySelector('.rag-doc-meta-btn')),
                row201HasReindex: Boolean(row201?.querySelector('.rag-reindex-btn')),
                row201ToggleDisabled: Boolean(row201?.querySelector('.rag-enable-toggle')?.disabled),
                row202HasDelete: Boolean(row202?.querySelector('.rag-delete-btn'))
            };
        });
        assert.deepEqual(rowState, {
            row201HasDelete: true,
            row201HasMeta: false,
            row201HasReindex: false,
            row201ToggleDisabled: true,
            row202HasDelete: false
        });

        // 单条删除他人文档确认弹窗应明确提示上传者与文档名
        await page.evaluate(async () => {
            await window.Pivot.legacy.deleteKnowledgeDoc('201');
        });
        const singleConfirm = await page.evaluate(() => window.__confirms[0]);
        assert.match(singleConfirm.message, /张三/);
        assert.match(singleConfirm.message, /员工手册\.pdf/);

        // 勾选批量删除他人文档确认弹窗应提示包含其他用户文档，并在部分跳过时提示跳过数量
        await page.evaluate(async () => {
            document.querySelectorAll('.rag-doc-check').forEach(cb => { cb.checked = true; });
            await window.Pivot.legacy.batchDeleteKnowledgeDocs();
        });
        const batchState = await page.evaluate(() => ({
            confirm: window.__confirms[1],
            lastToast: window.__toasts[window.__toasts.length - 1]
        }));
        assert.match(batchState.confirm.message, /包含 2 个其他用户上传的文档/);
        assert.match(batchState.lastToast, /已删除 1 个文档，跳过 1 个/);
    } finally {
        await browser.close();
    }
});

test('知识库工具栏、单行重建与跨页勾选：批量操作同排等高、跳过项保留、每 100 份分批删除', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
        const page = await browser.newPage();
        await page.setViewportSize({ width: 1440, height: 900 });
        const knowledgeHtml = read('client/chat/partials/workspaces/knowledge.html');
        await page.setContent(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head>
            <body data-active-workspace="knowledge"><div id="toast-container"></div>${knowledgeHtml}</body></html>`);
        await page.addStyleTag({ content: read('client/common/styles/theme.css') });
        await page.addStyleTag({ content: read('client/chat/chat.shell.css') });
        await page.addStyleTag({ content: read('client/chat/chat.workspace.knowledge.css') });
        await page.evaluate(() => {
            document.getElementById('knowledge-workbench-modal')?.classList.remove('hidden');
            // 模拟系统管理员打开工作区时展示上传用户列和管理入口。
            document.querySelectorAll('#knowledge-workbench-modal .admin-root-only').forEach(el => el.classList.remove('hidden'));
        });

        await page.addScriptTag({
            content: `
                window.API_BASE = '/api';
                window.__confirms = [];
                window.__docQueries = [];
                window.__batchDeleteBatches = [];
                window.__toasts = [];
                window.Pivot = {
                    legacy: {
                        currentUser: { id: 1, username: 'admin', role: 'admin', isSuperAdmin: true },
                        escapeRagHtml: v => String(v ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'),
                        escapeRagAttr: v => String(v ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'),
                        formatRagDateToCN: v => String(v || '-'),
                        formatRagSize: v => String(v || 0) + ' B',
                        showConfirm: async (title, message) => {
                            window.__confirms.push({ title, message });
                            return true;
                        }
                    },
                    _mods: {},
                    exposeModule(name, api, legacyBindings) {
                        this._mods[name] = Object.assign(this._mods[name] || {}, api);
                        if (Array.isArray(legacyBindings)) {
                            legacyBindings.forEach(item => {
                                if (item?.globalName && item?.exportName) {
                                    this.legacy[item.globalName] = this._mods[name][item.exportName];
                                }
                            });
                        } else if (legacyBindings && typeof legacyBindings === 'object') {
                            Object.entries(legacyBindings).forEach(([globalName, exportName]) => {
                                this.legacy[globalName] = this._mods[name][exportName];
                            });
                        }
                    },
                    getModule(name) { return this._mods[name]; },
                    moduleApi(name) { return this._mods[name]; },
                    loadScriptOnce: async () => {}
                };
                window.currentUser = window.Pivot.legacy.currentUser;
                window.PivotSafeHtml = { setHtml(el, html) { if (el) el.innerHTML = html; } };
                window.authHeaders = () => ({});
                window.showToast = (msg) => { window.__toasts.push(msg); };
                window.isAdminUser = () => true;
                window.isSuperAdminUser = () => true;
                window.closeKnowledgeGraphModal = () => {};
                window.ragActionLocks = new Set();
                window.Pivot.exposeModule('knowledge.filters', { buildQuery: () => 'status=ready' });
                window.Pivot.exposeModule('ui.dialogs', { cancelPendingDialogs: () => {} });
                window.Pivot.exposeModule('workspaces.navigation', { showMainWorkspace: () => {} });

                window.apiFetch = async (url, options = {}) => {
                    if (url.endsWith('/rag/docs/batch-reindex') && options.method === 'POST') {
                        window.__reindexIds = JSON.parse(options.body).docIds;
                        await new Promise(resolve => { window.__finishReindex = resolve; });
                        return Response.json({ scheduled: 1, skipped: 1, items: [
                            { docId: 101, status: 'queued' }, { docId: 102, status: 'skipped' }
                        ] });
                    }
                    if (url.includes('/rag/docs/selection')) {
                        const items = Array.from({ length: 520 }, (_, i) => ({
                            id: 1000 + i,
                            user_id: i < 300 ? 20 : 1,
                            name: 'doc-' + i + '.pdf',
                            can_delete: true
                        }));
                        return new Response(JSON.stringify({
                            data: items,
                            total: 520,
                            limit: 2000,
                            truncated: false,
                            otherOwnerCount: 300
                        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                    }
                    if (url.includes('/rag/docs/106?')) {
                        return new Response(JSON.stringify({ doc: { id: 106, name: '处理中.pdf', status: 'processing', index_job_status: 'running' } }));
                    }
                    if (url.includes('/rag/docs?')) {
                        window.__docQueries.push(url);
                        const pageMatch = url.match(/page=(\\d+)/);
                        const limitMatch = url.match(/limit=(\\d+)/);
                        const p = Number(pageMatch ? pageMatch[1] : 1);
                        const limit = Number(limitMatch ? limitMatch[1] : 15);
                        const docs = p === 2
                            ? [{ id: 102, user_id: 20, name: '二页文档.pdf', status: 'ready', chunk_count: 1, progress: 100, is_enabled: 1, can_edit: false, can_delete: true, read_only: true }]
                            : [
                                { id: 101, name: '首页文档.pdf', status: 'ready', chunk_count: 1 },
                                { id: 103, name: '关键词就绪.txt', status: 'lexical_ready' },
                                { id: 104, name: '部分就绪.pdf', status: 'ready', error_message: '正文未完整索引', chunk_count: 2, extraction_coverage_json: { processedPages: 2, failedPages: [3] } },
                                { id: 105, name: '失败.pdf', status: 'error' },
                                { id: 106, name: '处理中.pdf', status: 'processing', index_job_status: 'running',
                                    ocr_progress: { processed: window.__scanCount || 1250, total: 1500, retry: 1 } },
                                { id: 107, name: '缺少原件.pdf', status: 'error', source_path: '' }
                            ].map(doc => ({ user_id: 1, source_path: doc.name, can_edit: true, can_delete: true, ...doc }));
                        return new Response(JSON.stringify({ data: docs, total: 60, page: p, limit }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                    }
                    if (url.endsWith('/rag/docs/batch-delete') && options.method === 'POST') {
                        const payload = JSON.parse(options.body || '{}');
                        const count = Array.isArray(payload.docIds) ? payload.docIds.length : 0;
                        window.__batchDeleteBatches.push(count);
                        return new Response(JSON.stringify({ success: true, requested: count, deleted: count, skipped: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                    }
                    if (url.includes('/rag/summary')) {
                        return new Response(JSON.stringify({ total: 60, ready: 60, partial: 0, processing: 0, error: 0, retryableErrors: 0, chunks: 60, sourceSize: 1000 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                    }
                    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                };
            `
        });

        await page.addScriptTag({ content: read('client/chat/ui.js') });
        await page.addScriptTag({ content: 'window.showToast = (msg) => { window.__toasts.push(msg); };' });
        await page.addScriptTag({ content: read('client/chat/rag.js') });
        await page.addScriptTag({ content: read('client/chat/rag-documents-panels.js') });
        await page.addScriptTag({ content: read('client/chat/rag-documents.js') });
        await page.addScriptTag({ content: read('client/chat/knowledge-retrieval-summary.js') });

        await page.evaluate(async () => {
            await window.Pivot.legacy.loadKnowledgeDocs(1);
        });
        const batchReindex = page.locator('#rag-batch-reindex-btn');
        const batchDelete = page.locator('#rag-batch-delete-btn');
        assert.equal(await batchReindex.isVisible(), false);
        assert.equal(await batchDelete.isVisible(), false);
        assert.equal(await page.locator('.knowledge-selection-actions #rag-batch-reindex-btn + #rag-batch-delete-btn').count(), 1);
        assert.equal(await page.locator('.knowledge-action-menu #rag-batch-reindex-btn').count(), 0);
        assert.deepEqual(await page.locator('.rag-reindex-btn:enabled').evaluateAll(buttons => buttons.map(button => button.dataset.ragId)), ['101', '103', '104', '105']);
        assert.equal(await page.locator('.rag-reindex-btn + .rag-delete-btn').count(), 6);
        assert.match(await page.locator('.rag-reindex-btn[data-rag-id="106"]:disabled').getAttribute('title'), /正在处理/);
        const scan = page.locator('#rag-docs-body tr[data-rag-doc-id="106"]');
        assert.equal((await scan.locator('.status-badge').innerText()).trim(), '识别重试');
        await page.evaluate(async () => {
            await window.Pivot.legacy.showKnowledgeDocDetail(106);
            document.getElementById('rag-detail-modal').classList.remove('hidden');
            window.__scanCount = 1260;
            await window.Pivot.legacy.loadKnowledgeDocs(1, { background: true });
        });
        assert.equal(await page.locator('#rag-detail-overview [role="status"]').textContent(), '1260/1500 页');
        await page.evaluate(() => {
            window.Pivot.legacy.setKnowledgeModalVisibility?.(document.getElementById('rag-detail-modal'), false);
            document.getElementById('rag-detail-modal').classList.add('hidden');
        });
        for (const width of [1440, 390]) {
            await page.setViewportSize({ width, height: 900 });
            const progress = scan.getByText('1260/1500 页', { exact: true });
            assert.equal(await progress.evaluate(cell => cell.scrollWidth <= cell.clientWidth), true);
        }
        await page.setViewportSize({ width: 1440, height: 900 });
        assert.match(await page.locator('.rag-reindex-btn[data-rag-id="107"]:disabled').getAttribute('title'), /重新上传/);
        const single = page.locator('.rag-reindex-btn[data-rag-id="101"]');
        const updateSingle = status => page.evaluate(state => window.Pivot.getModule('knowledge.retrievalSummary')
            .loadReindexProgress({ knownRun: { kind: 'single', id: 81, docId: 101, status: state, scheduled: 1 } }), status);
        await updateSingle('indexing');
        assert.equal(await single.isDisabled(), true);
        await updateSingle('paused');
        assert.equal(await single.isDisabled(), true);
        assert.equal(await page.locator('.rag-reindex-btn[data-rag-id="103"]').isEnabled(), true);
        await updateSingle('completed');
        assert.equal(await single.isEnabled(), true);
        assert.equal(await page.locator('.rag-reindex-btn[data-rag-id="107"]').isDisabled(), true);
        assert.equal(await page.locator('.knowledge-col-actions').evaluate(el => window.getComputedStyle(el).textAlign), 'left');
        assert.equal(await page.locator('#rag-docs-body .rag-actions').evaluateAll(groups => groups.every(group => {
            const cell = group.parentElement.getBoundingClientRect();
            const viewport = group.closest('.workspace-table-wrap').getBoundingClientRect();
            if (cell.right > viewport.right) return false;
            if (group.firstElementChild.getBoundingClientRect().left !== group.getBoundingClientRect().left) return false;
            return [...group.children].every(button => {
                const rect = button.getBoundingClientRect();
                return rect.left >= cell.left && rect.right <= cell.right && rect.bottom <= cell.bottom;
            });
        })), true);
        const tools = page.locator('#knowledge-tools-summary');
        assert.equal(await page.locator('.knowledge-toolbar-actions > :is(button,details)').count(), 4);
        await tools.press('Enter');
        await tools.press('ArrowDown');
        assert.equal(await page.locator('#knowledge-product-open:focus').count(), 1);
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#knowledge-tools-summary:focus').count(), 1);
        assert.equal(await page.locator('#knowledge-product-open').isVisible(), false);

        const initialLayout = await page.evaluate(() => {
            const clearBtn = document.getElementById('rag-clear-selection-btn');
            const selectScopeBtn = document.getElementById('rag-select-scope-btn');
            const qualityBtn = document.getElementById('rag-quality-check-btn');
            const lastPageBtn = document.querySelector('#pagination-ragDocs button:last-of-type');
            const sizeSelect = document.querySelector('#pagination-ragDocs .workspace-pagination-size');
            const btnRect = lastPageBtn.getBoundingClientRect();
            const selectRect = sizeSelect.getBoundingClientRect();
            const scopeRect = selectScopeBtn.getBoundingClientRect();
            const qualityRect = qualityBtn.getBoundingClientRect();
            return {
                clearBtnDisplay: window.getComputedStyle(clearBtn).display,
                paginationBtnHeight: Math.round(btnRect.height),
                paginationSelectHeight: Math.round(selectRect.height),
                paginationCenterDelta: Math.abs((btnRect.top + btnRect.height / 2) - (selectRect.top + selectRect.height / 2)),
                summaryIdleHeights: [Math.round(scopeRect.height), Math.round(qualityRect.height)],
                summaryIdleCenterDelta: Math.abs((scopeRect.top + scopeRect.height / 2) - (qualityRect.top + qualityRect.height / 2))
            };
        });
        assert.equal(initialLayout.clearBtnDisplay, 'none');
        assert.equal(initialLayout.paginationBtnHeight, 30);
        assert.equal(initialLayout.paginationSelectHeight, 30);
        assert.ok(initialLayout.paginationCenterDelta <= 0.5, `分页下拉与按钮垂直中线偏差过大: ${initialLayout.paginationCenterDelta}`);
        assert.deepEqual(initialLayout.summaryIdleHeights, [28, 28]);
        assert.ok(initialLayout.summaryIdleCenterDelta <= 0.5);

        await page.evaluate(async () => {
            const cb1 = document.querySelector('.rag-doc-check[value="101"]');
            cb1.checked = true;
            cb1.dispatchEvent(new Event('change', { bubbles: true }));
            await window.Pivot.legacy.loadKnowledgeDocs(2);
            const cb2 = document.querySelector('.rag-doc-check[value="102"]');
            cb2.checked = true;
            cb2.dispatchEvent(new Event('change', { bubbles: true }));
            await window.Pivot.legacy.loadKnowledgeDocs(1);
        });
        const crossPageState = await page.evaluate(() => {
            const batchDeleteBtn = document.getElementById('rag-batch-delete-btn');
            const selectScopeBtn = document.getElementById('rag-select-scope-btn');
            const clearBtn = document.getElementById('rag-clear-selection-btn');
            const qualityBtn = document.getElementById('rag-quality-check-btn');
            const scopeRect = selectScopeBtn.getBoundingClientRect();
            const clearRect = clearBtn.getBoundingClientRect();
            const delRect = batchDeleteBtn.getBoundingClientRect();
            const qualityRect = qualityBtn.getBoundingClientRect();
            return {
                doc101Checked: Boolean(document.querySelector('.rag-doc-check[value="101"]')?.checked),
                summaryText: document.getElementById('rag-selection-summary')?.textContent || '',
                batchDeleteText: batchDeleteBtn?.textContent || '',
                batchDeleteDisabled: Boolean(batchDeleteBtn?.disabled),
                batchDeleteVisible: window.getComputedStyle(batchDeleteBtn).display !== 'none',
                activeBtnHeights: [Math.round(scopeRect.height), Math.round(clearRect.height), Math.round(delRect.height), Math.round(qualityRect.height)],
                activeRowCenterDelta: Math.max(
                    Math.abs((scopeRect.top + scopeRect.height / 2) - (delRect.top + delRect.height / 2)),
                    Math.abs((scopeRect.top + scopeRect.height / 2) - (clearRect.top + clearRect.height / 2)),
                    Math.abs((scopeRect.top + scopeRect.height / 2) - (qualityRect.top + qualityRect.height / 2))
                ),
                selectedIds: window.Pivot.getModule('rag.documents').getSelectedRagDocIds()
            };
        });
        assert.equal(crossPageState.doc101Checked, true);
        assert.equal(crossPageState.summaryText, '已选 2 份');
        assert.equal(crossPageState.batchDeleteText, '批量删除');
        assert.equal(await batchReindex.textContent(), '批量重建');
        assert.equal(crossPageState.batchDeleteDisabled, false);
        assert.equal(crossPageState.batchDeleteVisible, true);
        assert.deepEqual(crossPageState.activeBtnHeights, [28, 28, 28, 28]);
        assert.ok(crossPageState.activeRowCenterDelta <= 0.5, `批量操作态按钮垂直中线偏差过大: ${crossPageState.activeRowCenterDelta}`);
        assert.deepEqual(crossPageState.selectedIds, [101, 102]);

        for (const width of [1440, 390, 320]) {
            await page.setViewportSize({ width, height: 900 });
            assert.equal(await page.locator('.knowledge-panel').evaluate(el => el.scrollWidth <= el.clientWidth), true);
            const { rebuild, remove } = await page.evaluate(() => {
                const r1 = document.getElementById('rag-batch-reindex-btn').getBoundingClientRect();
                const r2 = document.getElementById('rag-batch-delete-btn').getBoundingClientRect();
                return {
                    rebuild: { x: r1.x, y: r1.y, width: r1.width, height: r1.height },
                    remove: { x: r2.x, y: r2.y, width: r2.width, height: r2.height }
                };
            });
            assert.ok(rebuild.x + rebuild.width < remove.x && remove.x + remove.width <= width);
            assert.ok(Math.abs(rebuild.y - remove.y) <= 0.5, `批量重建与批量删除不在同一水平线: ${rebuild.y} vs ${remove.y}`);
            assert.ok(Math.abs(rebuild.height - remove.height) <= 0.5, `批量重建与批量删除高度不一致: ${rebuild.height} vs ${remove.height}`);
            await page.locator('#rag-batch-governance-summary').click();
            const panel = await page.locator('.knowledge-action-menu-panel[aria-label="批量治理"]').boundingBox();
            assert.ok(panel.x >= 0 && panel.x + panel.width <= width);
            await page.keyboard.press('Escape');
        }
        await batchReindex.click();
        assert.deepEqual(await page.evaluate(() => window.__reindexIds), [101, 102]);
        assert.equal(await batchReindex.isDisabled(), true);
        assert.equal(await batchDelete.isDisabled(), true);
        await page.evaluate(() => window.__finishReindex());
        await page.waitForFunction(() => !document.getElementById('rag-batch-reindex-btn').disabled);
        assert.deepEqual(await page.evaluate(() => window.Pivot.getModule('rag.documents').getSelectedRagDocIds()), [102]);
        assert.equal(await page.locator('.rag-doc-check[value="101"]').isChecked(), false);

        // 2. 每页条数切换：切到每页 50 条后请求 limit=50 并回到第 1 页
        await page.evaluate(async () => {
            const sizeSelect = document.querySelector('#pagination-ragDocs .workspace-pagination-size');
            sizeSelect.value = '50';
            sizeSelect.dispatchEvent(new Event('change', { bubbles: true }));
            await new Promise(r => setTimeout(r, 30));
        });
        const latestQuery = await page.evaluate(() => window.__docQueries[window.__docQueries.length - 1]);
        assert.match(latestQuery, /page=1&limit=50/);

        // 全选超过单次重建上限时保留勾选，删除仍可按 100 份分批执行。
        await page.evaluate(async () => {
            await window.Pivot.getModule('rag.documents').selectAllFilteredKnowledgeDocs();
        });
        const scopeSummary = await page.evaluate(() => document.getElementById('rag-selection-summary')?.textContent || '');
        assert.equal(scopeSummary, '已选 520 份');
        assert.equal(await page.locator('#rag-docs-chat-btn').evaluate(el => el.scrollWidth <= el.clientWidth), true);
        await batchReindex.click();
        assert.match(await page.evaluate(() => window.__toasts.at(-1)), /最多重建 100 份/);

        await page.evaluate(async () => {
            await window.Pivot.legacy.batchDeleteKnowledgeDocs();
        });
        const deleteOutcome = await page.evaluate(() => ({
            confirmMsg: window.__confirms[0]?.message || '',
            batches: window.__batchDeleteBatches,
            remainingSelected: window.Pivot.getModule('rag.documents').getSelectedRagDocIds().length,
            lastToast: window.__toasts[window.__toasts.length - 1]
        }));
        assert.match(deleteOutcome.confirmMsg, /520 个知识库文档/);
        assert.match(deleteOutcome.confirmMsg, /包含 300 个其他用户上传的文档/);
        assert.deepEqual(deleteOutcome.batches, [100, 100, 100, 100, 100, 20]);
        assert.equal(deleteOutcome.remainingSelected, 0);
        assert.equal(await batchDelete.isVisible(), false);
        assert.equal(await batchReindex.isVisible(), false);
        assert.match(deleteOutcome.lastToast, /已删除 520 个文档/);
    } finally {
        await browser.close();
    }
});
