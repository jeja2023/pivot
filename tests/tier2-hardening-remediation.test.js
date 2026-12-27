'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { PDFDocument } = require('pdf-lib');

const root = path.resolve(__dirname, '..');
const skipWithoutDatabase = { skip: !process.env.DATABASE_URL };

test('P6: 知识库稠密候选仓库查询标记受控 SQL 鉴权且不污染可枚举属性', async () => {
    const knowledgeRepo = require('../server/repositories/knowledge');
    const symbol = Symbol.for('pivot.rag.sqlAuthorizedDenseResults');
    const scopeFilter = { sql: '', params: [], accessJoin: '', accessSql: '', accessParams: [] };

    const vectorRows = await knowledgeRepo.listAccessibleChunkEmbeddings(
        { userId: 1, scopeFilter, queryVector: [1, 0, 0], limit: 2 },
        {
            query: async () => [
                { id: 11, content: '第一段', dense_score: 0.92 },
                { id: 12, content: '第二段', dense_score: 0.85 }
            ]
        }
    );
    assert.equal(vectorRows[symbol], true);
    assert.deepEqual(Object.keys(vectorRows), ['0', '1']);
    assert.equal(JSON.parse(JSON.stringify(vectorRows)).length, 2);

    const fallbackRows = await knowledgeRepo.listAccessibleChunkEmbeddings(
        { userId: 1, scopeFilter, queryVector: null, limit: 5 },
        { query: async () => [{ id: 21, content: '回退段', embedding: '[1,0,0]' }] }
    );
    assert.equal(fallbackRows[symbol], true);

    const ragIndexSource = fs.readFileSync(path.join(root, 'server/services/rag-index/index.js'), 'utf8');
    assert.match(ragIndexSource, /chunks\?\.\[SQL_AUTHORIZED_DENSE_RESULTS\] === true/);
    assert.match(ragIndexSource, /retainAuthorizedDenseCandidates/);
});

test('F12: 数据分析视图、仪表盘、仪表盘项目与告警规则支持原子乐观锁', skipWithoutDatabase, async () => {
    const { queryOne, execute } = require('../server/db/client');
    const governance = require('../server/services/data-analysis/governance');
    const suffix = `${process.pid}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const userRow = await queryOne(
        'INSERT INTO users (username, password_hash, unit, role, status) VALUES (?, ?, ?, ?, ?) RETURNING id, username, unit, role, status',
        [`gov_lock_${suffix}`, 'hash', 'A', 'user', 'active']
    );
    const datasetId = `ds_lock_${suffix}`;
    const columns = JSON.stringify([{ key: 'amount', name: '金额', type: 'number', numeric: true }]);
    try {
        await execute(
            `INSERT INTO analysis_datasets (id, user_id, name, scope, row_count, columns_json, profile_json, preview_json)
             VALUES (?, ?, ?, 'personal', 10, ?, '[]', '[]')`,
            [datasetId, userRow.id, `测试数据集_${suffix}`, columns]
        );

        const view = await governance.saveAnalysisView({
            user: userRow,
            datasetId,
            body: { name: '初始视图', viewType: 'query', config: { limit: 10 } }
        });
        assert.equal(view.version, 1);

        const updatedView = await governance.saveAnalysisView({
            user: userRow,
            datasetId,
            viewId: view.id,
            body: { name: '更新视图', viewType: 'query', config: { limit: 20 }, expectedVersion: 1 }
        });
        assert.equal(updatedView.version, 2);

        await assert.rejects(
            () => governance.saveAnalysisView({
                user: userRow,
                datasetId,
                viewId: view.id,
                body: { name: '过期覆盖', viewType: 'query', config: { limit: 30 }, expectedVersion: 1 }
            }),
            err => err.status === 409 && err.code === 'ANALYSIS_GOVERNANCE_CONFLICT'
        );

        await assert.rejects(
            () => governance.saveAnalysisView({
                user: userRow,
                datasetId,
                viewId: view.id,
                body: { name: '非法版本', viewType: 'query', config: {}, expectedVersion: 0 }
            }),
            err => err.status === 400
        );

        const dash = await governance.saveDashboard({
            user: userRow,
            body: { name: '初始仪表盘' }
        });
        assert.equal(dash.version, 1);

        const updatedDash = await governance.saveDashboard({
            user: userRow,
            dashboardId: dash.id,
            body: { name: '更新仪表盘', expectedVersion: 1 }
        });
        assert.equal(updatedDash.version, 2);

        await assert.rejects(
            () => governance.saveDashboard({
                user: userRow,
                dashboardId: dash.id,
                body: { name: '过期仪表盘覆盖', expectedVersion: 1 }
            }),
            err => err.status === 409 && err.code === 'ANALYSIS_GOVERNANCE_CONFLICT'
        );

        const item = await governance.saveDashboardItem({
            user: userRow,
            dashboardId: dash.id,
            body: { datasetId, title: '初始图表', itemType: 'chart', config: {} }
        });
        assert.equal(item.version, 1);

        const updatedItem = await governance.saveDashboardItem({
            user: userRow,
            dashboardId: dash.id,
            itemId: item.id,
            body: { datasetId, title: '更新图表', itemType: 'chart', config: {}, expectedVersion: 1 }
        });
        assert.equal(updatedItem.version, 2);

        await assert.rejects(
            () => governance.saveDashboardItem({
                user: userRow,
                dashboardId: dash.id,
                itemId: item.id,
                body: { datasetId, title: '过期图表覆盖', itemType: 'chart', config: {}, expectedVersion: 1 }
            }),
            err => err.status === 409 && err.code === 'ANALYSIS_GOVERNANCE_CONFLICT'
        );

        const alert = await governance.saveAlertRule({
            user: userRow,
            body: { datasetId, name: '金额告警', operator: 'gt', threshold: 100, metricConfig: { aggregation: 'sum', fieldKey: 'amount' } }
        });
        assert.ok(alert.updatedAt);

        await assert.rejects(
            () => governance.saveAlertRule({
                user: userRow,
                alertId: alert.id,
                body: {
                    datasetId,
                    name: '过期告警覆盖',
                    operator: 'gt',
                    threshold: 200,
                    metricConfig: { aggregation: 'sum', fieldKey: 'amount' },
                    expectedUpdatedAt: '2020-01-01T00:00:00.000Z'
                }
            }),
            err => err.status === 409 && err.code === 'ANALYSIS_GOVERNANCE_CONFLICT'
        );

        const updatedAlert = await governance.saveAlertRule({
            user: userRow,
            alertId: alert.id,
            body: {
                datasetId,
                name: '合法告警更新',
                operator: 'gt',
                threshold: 150,
                metricConfig: { aggregation: 'sum', fieldKey: 'amount' },
                expectedUpdatedAt: alert.updatedAt
            }
        });
        assert.equal(updatedAlert.threshold, 150);

        await assert.rejects(
            () => governance.saveAlertRule({
                user: userRow,
                alertId: alert.id,
                body: {
                    datasetId,
                    name: '非法更新时间',
                    operator: 'gt',
                    threshold: 160,
                    metricConfig: { aggregation: 'sum', fieldKey: 'amount' },
                    expectedUpdatedAt: '不是合法时间'
                }
            }),
            err => err.status === 400
        );
    } finally {
        await execute('DELETE FROM analysis_alert_rules WHERE user_id = ?', [userRow.id]);
        await execute('DELETE FROM analysis_dashboard_items WHERE user_id = ?', [userRow.id]);
        await execute('DELETE FROM analysis_dashboards WHERE user_id = ?', [userRow.id]);
        await execute('DELETE FROM analysis_saved_views WHERE user_id = ?', [userRow.id]);
        await execute('DELETE FROM analysis_datasets WHERE id = ?', [datasetId]);
        await execute('DELETE FROM users WHERE id = ?', [userRow.id]);
    }
});

test('F12: PPT 元数据修改与版本回滚均兼容 baseVersion/expectedVersion 冲突校验', skipWithoutDatabase, async () => {
    const { getPgPool } = require('../server/db/pg-connection');
    const {
        createPresentation,
        savePresentationContent,
        updatePresentationMetadata,
        rollbackPresentation
    } = require('../server/services/presentations/presentation-service');
    const pool = getPgPool();
    const suffix = crypto.randomBytes(5).toString('hex');
    const tenant = await pool.query(
        "INSERT INTO organizations (name, slug, status) VALUES ($1, $2, 'active') RETURNING id",
        [`乐观锁测试组织_${suffix}`, `ppt-lock-${suffix}`]
    );
    const tenantId = Number(tenant.rows[0].id);
    const userRow = await pool.query(
        "INSERT INTO users (username, password_hash, nickname, unit, role, status, created_at) VALUES ($1, 'hash', $1, 'QA', 'admin', 'active', NOW()) RETURNING id, username, role",
        [`ppt_lock_${suffix}`]
    );
    const user = { id: Number(userRow.rows[0].id), username: userRow.rows[0].username, role: 'admin', tenant_id: tenantId };
    let created;
    try {
        created = await createPresentation(user, { title: '第一版汇报' });
        assert.equal(created.version, 1);

        const nextContent = JSON.parse(JSON.stringify(created.content));
        nextContent.title = '第二版汇报';
        if (Array.isArray(nextContent.slides) && nextContent.slides[0]) {
            const extraSlide = JSON.parse(JSON.stringify(nextContent.slides[0]));
            extraSlide.id = `slide_extra_${suffix}`;
            nextContent.slides.push(extraSlide);
        }
        const saved = await savePresentationContent(user, created.id, {
            baseVersion: created.version,
            baseDigest: created.contentDigest,
            title: '第二版汇报',
            content: nextContent,
            note: '保存第二版'
        });
        assert.equal(saved.version, 2);

        await assert.rejects(
            () => updatePresentationMetadata(user, created.id, { title: '旧版本改名', baseVersion: 1 }),
            err => err.status === 409 && err.code === 'PRESENTATION_VERSION_CONFLICT'
        );

        await assert.rejects(
            () => rollbackPresentation(user, created.id, 1, '旧版本回滚', { expectedVersion: 1 }),
            err => err.status === 409 && err.code === 'PRESENTATION_VERSION_CONFLICT'
        );

        const rolled = await rollbackPresentation(user, created.id, 1, '基于最新回滚', { expectedVersion: saved.version });
        assert.equal(rolled.version, 3);
    } finally {
        if (created?.id) {
            await pool.query('DELETE FROM presentation_documents WHERE tenant_id = $1', [tenantId]).catch(() => {});
        }
        await pool.query('DELETE FROM agent_artifacts WHERE user_id = $1', [user.id]).catch(() => {});
        await pool.query('DELETE FROM users WHERE id = $1', [user.id]).catch(() => {});
        await pool.query('DELETE FROM organizations WHERE id = $1', [tenantId]).catch(() => {});
    }
});

test('P3: 全部 9 处次级后台续租定时器均具备重入保护', () => {
    const files = [
        'server/services/policy-review/runtime.js',
        'server/services/knowledge-wiki.js',
        'server/services/knowledge-sources.js',
        'server/services/knowledge-evaluations.js',
        'server/services/long-term-memory/memory-jobs.js',
        'server/services/presentations/storyline/tasks.js',
        'server/services/presentations/presentation-delivery-jobs.js',
        'server/services/presentations/presentation-outline-jobs.js',
        'server/services/presentations/presentation-quality-tasks.js'
    ];
    for (const rel of files) {
        const source = fs.readFileSync(path.join(root, rel), 'utf8');
        assert.match(source, /let renewing = false;/, `${rel} 缺少 renewing 状态标志`);
        assert.match(source, /if \(renewing\) return;\s*renewing = true;/, `${rel} 缺少重入保护判断`);
        assert.match(source, /\.finally\(\(\) => \{\s*renewing = false;\s*\}\)/, `${rel} 缺少 finally 复位`);
    }
});

test('P8: PDF 引用高亮不再二次整文件 readFile，且 DuckDB 默认内存上限与并发数联动', async () => {
    const { renderCitationHighlight } = require('../server/services/knowledge-pdf-highlight');
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pivot-tier2-pdf-'));
    const pdfPath = path.join(tmpDir, 'sample.pdf');
    const originalReadFile = fsp.readFile;
    let readFileCount = 0;
    try {
        const doc = await PDFDocument.create();
        doc.addPage([320, 240]).drawText('Streaming verification works well.', { x: 24, y: 180, size: 14 });
        const bytes = Buffer.from(await doc.save());
        await fsp.writeFile(pdfPath, bytes);
        const hash = crypto.createHash('sha256').update(bytes).digest('hex');

        fsp.readFile = async function patchedReadFile(target, ...rest) {
            if (path.resolve(String(target)) === path.resolve(pdfPath)) readFileCount += 1;
            return originalReadFile.call(this, target, ...rest);
        };
        const png = await renderCitationHighlight({
            filePath: pdfPath,
            page: 1,
            quote: 'Streaming verification works well.',
            expectedHash: hash
        });
        assert.ok(Buffer.isBuffer(png) && png.length > 0);
        assert.equal(readFileCount, 1, '高亮渲染后应通过流式哈希复核，不应二次调用 fs.readFile');
    } finally {
        fsp.readFile = originalReadFile;
        await fsp.rm(tmpDir, { recursive: true, force: true });
    }

    const probeLimit = envPatch => execFileSync(
        process.execPath,
        ['-e', "process.stdout.write('\\n' + require('./server/services/data-analysis/shared').DATA_ANALYSIS_DUCKDB_MEMORY_LIMIT);"],
        { cwd: root, env: { ...process.env, DATA_ANALYSIS_DUCKDB_MEMORY_LIMIT: '', ...envPatch }, encoding: 'utf8' }
    ).trim().split(/\r?\n/).pop();

    assert.equal(probeLimit({ DATA_ANALYSIS_MAX_CONCURRENT: '1' }), '1024MB');
    assert.equal(probeLimit({ DATA_ANALYSIS_MAX_CONCURRENT: '4' }), '512MB');
    assert.equal(probeLimit({ DATA_ANALYSIS_MAX_CONCURRENT: '8' }), '256MB');
    assert.equal(probeLimit({ DATA_ANALYSIS_MAX_CONCURRENT: '16' }), '256MB');
    assert.equal(probeLimit({ DATA_ANALYSIS_MAX_CONCURRENT: '4', DATA_ANALYSIS_DUCKDB_MEMORY_LIMIT: '768MB' }), '768MB');

    const syncCheckOutput = execFileSync(process.execPath, [path.join(root, 'scripts/check_sync_io_hotpaths.js')], {
        cwd: root,
        encoding: 'utf8'
    });
    assert.match(syncCheckOutput, /同步 I\/O 热路径检查通过/);
});

test('A6 与 F2: 清理退役 PPT Master 推荐、失效测试引用并收敛文档提取入口', () => {
    const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
    assert.equal(readme.includes('PPTMaster独立服务部署与更新.md'), false, 'README 不应再推荐已退役的 PPT Master 独立服务');

    const review = JSON.parse(fs.readFileSync(path.join(root, 'scripts/raw_sql_review.json'), 'utf8'));
    const missingTests = [];
    for (const entry of review.entries || []) {
        const matches = (entry.verification || '').match(/[A-Za-z0-9_/-]+\.test\.js/g) || [];
        for (const testName of matches) {
            const rel = testName.startsWith('tests/') ? testName : `tests/${testName}`;
            if (!fs.existsSync(path.join(root, rel))) missingTests.push(`${entry.file} -> ${testName}`);
        }
    }
    assert.deepEqual(missingTests, [], 'raw_sql_review.json 不应引用已删除的测试文件');

    const facade = require('../server/services/document-processing/text-extraction');
    assert.equal(typeof facade.extractDocumentText, 'function');
    assert.equal(typeof facade.extractPdfTextByPage, 'function');
    assert.equal(typeof facade.renderPdfPages, 'function');

    for (const rel of [
        'server/services/presentations/presentation-evidence.js',
        'server/services/presentations/presentation-pdf-review.js',
        'server/services/policy-review/materials.js',
        'server/services/chat-attachment-text-cache.js',
        'server/services/chat-presentation-materials.js',
        'server/services/doc-preview.js',
        'server/services/knowledge-pdf-highlight.js'
    ]) {
        const source = fs.readFileSync(path.join(root, rel), 'utf8');
        assert.equal(/require\(['"][^'"]*document-text['"]\)/.test(source), false, `${rel} 不应直接引用 server/document-text.js`);
        assert.match(source, /document-processing\/text-extraction/, `${rel} 应通过 document-processing/text-extraction.js 调用`);
    }

    const sessionMetaRepo = require('../server/repositories/session-knowledge-metadata');
    const sessionsRepo = require('../server/repositories/sessions');
    assert.equal(sessionsRepo.listMessageKnowledgeMetadata, sessionMetaRepo.listMessageKnowledgeMetadata);
    assert.equal(sessionsRepo.listMessageKnowledgeMetadataBatch, sessionMetaRepo.listMessageKnowledgeMetadataBatch);
    const historySource = fs.readFileSync(path.join(root, 'server/services/chat-knowledge-history.js'), 'utf8');
    assert.equal(/require\(['"][^'"]*repositories\/sessions['"]\)/.test(historySource), false, 'chat-knowledge-history 不应反向依赖 repositories/sessions');
    const archOutput = execFileSync(process.execPath, [path.join(root, 'scripts/check_architecture_boundaries.js')], {
        cwd: root,
        encoding: 'utf8'
    });
    assert.match(archOutput, /架构边界检查通过/);
});
