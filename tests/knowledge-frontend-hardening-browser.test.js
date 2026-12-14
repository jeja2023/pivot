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
            <body data-active-workspace="knowledge">${knowledgeHtml}</body></html>`);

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
                    if (url.includes('/rag/quality')) return new Response(JSON.stringify({ signals: { score: 90 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                    if (url.includes('/rag/graph/summary')) return new Response(JSON.stringify({ entities: 2, relations: 1 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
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

        // 4. 关闭工作区/退出账号彻底清理状态与面板残留
        await page.evaluate(() => {
            window.Pivot.moduleApi('rag.documents').onWorkspaceClose();
            window.Pivot.moduleApi('knowledge.product').resetAccount();
        });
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
