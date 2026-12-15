/* global window, document, sessionStorage, getKnowledgeGraphRestoreDocId */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { getPgPool } = require('../server/db/pg-connection');
const { runWithScopedSession } = require('../server/db/scoped-session');
const { queryOne, execute } = require('../server/db/client');
const migrations = require('../server/db/migrations');
const { listEntities, listRelations } = require('../server/services/knowledge-graph');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('图谱列表使用候选裁剪与有界计数，系统管理员跨用户视角正确排序且不跨表全量分组', async () => {
    const client = await getPgPool().connect();
    try {
        await client.query('BEGIN');
        const statements = [];
        await runWithScopedSession({
            query(sql, params) {
                statements.push({ sql, params });
                return client.query(sql, params);
            }
        }, async () => {
            const suffix = `${process.pid}_${Date.now()}`;
            const ownerA = await queryOne(`INSERT INTO users (username, password_hash, role, status)
                VALUES (?, 'hash', 'user', 'active') RETURNING id`, [`kg_list_a_${suffix}`]);
            const ownerB = await queryOne(`INSERT INTO users (username, password_hash, role, status)
                VALUES (?, 'hash', 'user', 'active') RETURNING id`, [`kg_list_b_${suffix}`]);
            const docA = await queryOne(`INSERT INTO knowledge_docs (user_id, name, status, is_enabled, chunk_count)
                VALUES (?, '制度A.md', 'ready', 1, 2) RETURNING id`, [ownerA.id]);
            const docB = await queryOne(`INSERT INTO knowledge_docs (user_id, name, status, is_enabled, chunk_count)
                VALUES (?, '制度B.md', 'ready', 1, 2) RETURNING id`, [ownerB.id]);
            const docDisabled = await queryOne(`INSERT INTO knowledge_docs (user_id, name, status, is_enabled, chunk_count)
                VALUES (?, '已停用.md', 'ready', 0, 1) RETURNING id`, [ownerA.id]);

            const hub = await queryOne(`INSERT INTO knowledge_entities
                (user_id, name, normalized_name, type, source_doc_id, evidence_count, confidence)
                VALUES (?, '核心枢纽_${suffix}', ?, 'system', ?, 2, 0.9) RETURNING id`, [ownerA.id, `核心枢纽_${suffix}`, docA.id]);
            const spoke = await queryOne(`INSERT INTO knowledge_entities
                (user_id, name, normalized_name, type, source_doc_id, evidence_count, confidence)
                VALUES (?, '关联节点_${suffix}', ?, 'process', ?, 5, 0.8) RETURNING id`, [ownerA.id, `关联节点_${suffix}`, docA.id]);
            const peer = await queryOne(`INSERT INTO knowledge_entities
                (user_id, name, normalized_name, type, source_doc_id, evidence_count, confidence)
                VALUES (?, '跨用户实体_${suffix}', ?, 'department', ?, 3, 0.85) RETURNING id`, [ownerB.id, `跨用户实体_${suffix}`, docB.id]);
            const hidden = await queryOne(`INSERT INTO knowledge_entities
                (user_id, name, normalized_name, type, source_doc_id, evidence_count, confidence)
                VALUES (?, '停用来源实体_${suffix}', ?, 'concept', ?, 1, 0.7) RETURNING id`, [ownerA.id, `停用来源实体_${suffix}`, docDisabled.id]);

            await execute(`INSERT INTO knowledge_entity_mentions (user_id, entity_id, doc_id, source_state)
                VALUES (?, ?, ?, 'active'), (?, ?, ?, 'active'), (?, ?, ?, 'active'), (?, ?, ?, 'active')`, [
                ownerA.id, hub.id, docA.id,
                ownerA.id, spoke.id, docA.id,
                ownerB.id, peer.id, docB.id,
                ownerA.id, hidden.id, docDisabled.id
            ]);
            await execute(`INSERT INTO knowledge_relations
                (user_id, source_entity_id, target_entity_id, relation_type, source_doc_id, status, confidence, source_state)
                VALUES (?, ?, ?, 'responsible_for', ?, 'active', 0.92, 'active'),
                       (?, ?, ?, 'depends_on', ?, 'active', 0.86, 'active'),
                       (?, ?, ?, 'references', ?, 'active', 0.88, 'active'),
                       (?, ?, ?, 'related_to', ?, 'active', 0.95, 'active')`, [
                ownerA.id, hub.id, spoke.id, docA.id,
                ownerA.id, spoke.id, hub.id, docA.id,
                ownerA.id, hub.id, peer.id, docA.id,
                ownerA.id, hub.id, hidden.id, docDisabled.id
            ]);

            statements.length = 0;
            const superAdmin = { id: 1, username: 'admin', role: 'admin' };
            const adminEntities = await listEntities({ userId: 1, user: superAdmin, query: suffix, limit: 20 });
            assert.equal(adminEntities.total, 3);
            assert.equal(adminEntities.totalCapped, false);
            assert.deepEqual(adminEntities.data.map(row => Number(row.id)), [Number(hub.id), Number(spoke.id), Number(peer.id)]);
            assert.equal(adminEntities.data[0].relation_count, 3);
            assert.equal(adminEntities.data[0].mention_count, 1);
            assert.equal(adminEntities.data[1].relation_count, 2);
            assert.equal(adminEntities.data[2].relation_count, 1);

            const entitySql = statements[0].sql;
            assert.match(entitySql, /WITH candidates AS/u);
            assert.doesNotMatch(entitySql, /GROUP BY m\.entity_id|GROUP BY r1\.source_entity_id/u);
            assert.match(statements[1].sql, /FROM \(SELECT 1 FROM knowledge_entities e WHERE[\s\S]*LIMIT \$\d+\) bounded/u);

            const userEntities = await listEntities({ userId: ownerA.id, user: { id: ownerA.id, role: 'user' }, query: suffix });
            assert.deepEqual(userEntities.data.map(row => Number(row.id)), [Number(hub.id), Number(spoke.id)]);

            statements.length = 0;
            const adminRelations = await listRelations({ userId: 1, user: superAdmin, docId: docA.id, limit: 10 });
            assert.equal(adminRelations.total, 3);
            assert.equal(adminRelations.totalCapped, false);
            assert.equal(adminRelations.data.length, 3);
            assert.match(statements[1].sql, /LIMIT \$\d+\) bounded/u);

            const userBRelations = await listRelations({ userId: ownerB.id, user: { id: ownerB.id, role: 'user' }, docId: docA.id });
            assert.equal(userBRelations.total, 0);
            assert.deepEqual(userBRelations.data, []);
        });
    } finally {
        await client.query('ROLLBACK');
        client.release();
    }
});

test('图谱列表排序索引迁移已注册并覆盖全局与按用户排序键', async () => {
    const migration = migrations.find(item => item.id === '202612150002_knowledge_graph_list_indexes');
    assert.ok(migration, '应已注册图谱列表排序索引迁移');
    const ddls = [];
    await migration.upPg({ query: async sql => { ddls.push(sql); } });
    assert.equal(ddls.length, 4);
    assert.ok(ddls.some(sql => sql.includes('idx_knowledge_entities_evidence_rank')));
    assert.ok(ddls.some(sql => sql.includes('idx_knowledge_entities_user_evidence_rank')));
    assert.ok(ddls.some(sql => sql.includes('idx_kg_relations_status_rank')));
    assert.ok(ddls.some(sql => sql.includes('idx_kg_relations_user_status_rank')));
});

test('知识图谱首屏加载失败时清除自动恢复标记，避免重进知识库循环触发超时请求', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
        const page = await browser.newPage();
        const knowledgeHtml = read('client/chat/partials/workspaces/knowledge.html');
        await page.route('http://pivot.test/**', route => route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head>
                <body data-active-workspace="knowledge"><div id="toast-container"></div>${knowledgeHtml}</body></html>`
        }));
        await page.goto('http://pivot.test/chat');
        await page.addScriptTag({
            content: `
                window.API_BASE = '/api';
                window.currentUser = { id: 1, username: 'admin', role: 'admin' };
                window.__toasts = [];
                window.__graphEntityHits = 0;
                window.__failEntities = true;
                window.Pivot = {
                    legacy: {
                        currentUser: window.currentUser,
                        escapeRagHtml: v => String(v ?? ''),
                        escapeRagAttr: v => String(v ?? ''),
                        setKnowledgeModalVisibility(target, visible) {
                            const el = typeof target === 'string' ? document.getElementById(target) : target;
                            if (el) el.classList.toggle('hidden', !visible);
                        }
                    },
                    _mods: {},
                    exposeModule(name, api) { this._mods[name] = Object.assign(this._mods[name] || {}, api); },
                    getModule(name) { return this._mods[name]; },
                    moduleApi(name) { return this._mods[name]; }
                };
                window.Pivot.exposeModule('rag.graphEvents', { bindModal: () => {} });
                window.PivotSafeHtml = { setHtml(el, html) { if (el) el.innerHTML = html; } };
                window.authHeaders = () => ({});
                window.showToast = msg => { window.__toasts.push(msg); };
                window.getCachedKnowledgeDoc = () => null;
                window.fetchKnowledgeJson = async () => ({ entities: 12000, relations: 30000, topTypes: [], quality: {} });
                window.apiFetch = async url => {
                    if (url.includes('/rag/graph/entities')) {
                        window.__graphEntityHits += 1;
                        if (window.__failEntities) {
                            return new Response(JSON.stringify({ error: '服务繁忙超时' }), { status: 503 });
                        }
                        return new Response(JSON.stringify({
                            data: [{ id: 1, name: '枢纽', type: 'system', mention_count: 1000, mention_count_capped: true, relation_count: 1200, relation_count_capped: true, confidence: 0.9 }],
                            total: 10000,
                            totalCapped: true
                        }), { status: 200 });
                    }
                    if (url.includes('/rag/graph/relations')) {
                        return new Response(JSON.stringify({ data: [], total: 10000, totalCapped: true }), { status: 200 });
                    }
                    return new Response(JSON.stringify({ data: [] }), { status: 200 });
                };
            `
        });
        await page.addScriptTag({ content: read('client/chat/rag-graph-layout.js') });
        await page.addScriptTag({ content: read('client/chat/rag-graph-ui.js') });
        await page.addScriptTag({ content: read('client/chat/rag-graph-render.js') });
        await page.addScriptTag({ content: read('client/chat/rag.js') });
        await page.addScriptTag({ content: read('client/chat/rag-graph-controller.js') });

        const afterFailure = await page.evaluate(async () => {
            await window.Pivot.legacy.openKnowledgeGraph();
            return {
                active: sessionStorage.getItem('pivot_knowledge_graph_active:1'),
                restoreDocId: getKnowledgeGraphRestoreDocId(),
                toasts: window.__toasts.slice()
            };
        });
        assert.equal(afterFailure.active, null);
        assert.equal(afterFailure.restoreDocId, null);
        assert.ok(afterFailure.toasts.includes('服务繁忙超时'));

        const afterSuccess = await page.evaluate(async () => {
            window.__failEntities = false;
            await window.Pivot.legacy.openKnowledgeGraph();
            return {
                active: sessionStorage.getItem('pivot_knowledge_graph_active:1'),
                entityCountText: document.getElementById('rag-graph-entity-count')?.textContent,
                relationCountText: document.getElementById('rag-graph-relation-count')?.textContent,
                entityMetaText: document.getElementById('rag-graph-entities')?.textContent
            };
        });
        assert.equal(afterSuccess.active, 'true');
        assert.equal(afterSuccess.entityCountText, '10000+');
        assert.equal(afterSuccess.relationCountText, '10000+');
        assert.match(afterSuccess.entityMetaText, /提及 1000\+/u);
        assert.match(afterSuccess.entityMetaText, /关系 1200\+/u);
    } finally {
        await browser.close();
    }
});
