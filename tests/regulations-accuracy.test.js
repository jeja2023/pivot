'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildRegulationAiQueryPlan } = require('../server/services/regulations/ai-planning');
const { validateRegulationAiGrounding } = require('../server/services/regulations/grounding');
const { buildRegulationQaReport, buildRegulationQaReportIr } = require('../server/services/regulations/collaboration');
const { searchPage, searchOptions } = require('../server/services/regulations/search-options');

test('法规问答日期不得吞掉日的第二位，错误日期不能静默改变时点', () => {
    for (const date of ['2025-12-31', '2024-02-29', '2025-10-10']) {
        assert.equal(buildRegulationAiQueryPlan({ question: date + '的规定' }).effectiveAt, date);
    }
    assert.equal(buildRegulationAiQueryPlan({ question: '查2025年11月15日' }).effectiveAt, '2025-11-15');
    assert.throws(() => buildRegulationAiQueryPlan({ question: '查2025-02-30' }), { statusCode: 400 });
    assert.throws(() => searchOptions({ article: '第十二条及以后' }, false), { statusCode: 400 });
    assert.throws(() => searchOptions({ status: 'archived' }, false), { statusCode: 400 });
});

test('法规核验仅接受所引条文本身及其原文，报告与页面保留同一编号', () => {
    const quote = '申请人应在五个工作日内提交资料。';
    const sources = [
        { index: 1, label: '示例规范 / 第一条', contextExcerpt: '其他条文另有规定的从其规定。' },
        { index: 3, label: '测试办法 / 第十二条', viaLink: true, pageStart: 8, contextExcerpt: quote + '参见第九条。' }
    ];
    const verify = (text, sourceIds = [3]) => validateRegulationAiGrounding({ sources, answer: JSON.stringify({
        answerability: 'adequate', claims: [{ text, sourceIds, quote }]
    }) });
    for (const text of ['《虚构办法》第九十九条', '《示例规范》第一条', '《测试办法》第九条', '第十二条[1]']) {
        assert.equal(verify(text).grounding.accepted, false, text);
    }
    assert.equal(verify('第十二条', [1, 3]).grounding.accepted, false);
    assert.equal(validateRegulationAiGrounding({ sources, answer: '《示例规范》第一条[3]。《测试办法》第十二条[1]' }).grounding.accepted, false);
    const result = verify('《测试办法》第12条规定提交资料');
    assert.equal(result.grounding.accepted, true);
    const report = { ...result, sources, question: '测试' };
    for (const output of [buildRegulationQaReport(report), JSON.stringify(buildRegulationQaReportIr(report))]) {
        assert.ok(output.includes('[3] 测试办法'));
        assert.ok(output.includes(quote));
        assert.ok(output.includes('其他检索候选'));
        assert.ok(output.includes('第 8 页'));
    }
});

test('法规检索超时只降级语义，双路失败明确报告不可用', async t => {
    const shared = require('../server/services/regulations/shared');
    const file = require.resolve('../server/services/regulations/search');
    const previous = require.cache[file];
    const saved = process.env.API_REQUEST_WATCHDOG_MS;
    t.after(() => {
        if (saved == null) delete process.env.API_REQUEST_WATCHDOG_MS;
        else process.env.API_REQUEST_WATCHDOG_MS = saved;
        require.cache[file] = previous;
    });
    process.env.API_REQUEST_WATCHDOG_MS = '300';
    const lexical = t.mock.method(shared, 'queryWithStatementTimeout', async () => [{ article_id: 1, content: '命中' }]);
    t.mock.method(shared, 'generateEmbeddings', async (_inputs, _mode, _http, _user, options) => {
        assert.ok(options.timeoutMs <= 225);
        return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('超时')), { once: true }));
    });
    delete require.cache[file];
    const { searchRegulationArticlesHybrid } = require(file);
    const diagnostics = {};
    assert.equal((await searchRegulationArticlesHybrid({ query: '命中', diagnostics }))[0].article_id, 1);
    assert.equal(diagnostics.fallback, 'keyword');
    lexical.mock.mockImplementation(async () => { throw new Error('模拟数据库故障'); });
    await assert.rejects(searchRegulationArticlesHybrid({ query: '命中' }), { statusCode: 503 });
});

test('法规跨版本查询、固定证据、废止条款、分页定位及治理统计一致', { skip: process.env.PIVOT_TEST_PG_SYNC !== 'true' }, async () => {
    const { queryOne, query, execute } = require('../server/db/client');
    const catalog = require('../server/services/regulations/catalog');
    const { buildRegulationAiContext } = require('../server/services/regulations/analysis');
    const { createSavedSearch, listSavedSearches } = require('../server/services/regulations/search');
    const { listRegulationQualitySummary } = require('../server/services/regulations/governance');
    const repository = require('../server/repositories/policy-reviews');
    const { id: documentId } = await queryOne("INSERT INTO regulation_documents (title,status,created_by_user,updated_by_user) VALUES ('跨期测试制度','active',1,1) RETURNING id");
    const version = async (label, from, to) => (await queryOne(`
        INSERT INTO regulation_versions(document_id,version_label,source_name,source_path,source_format,article_count,effect_status,review_status,effective_from,effective_to)
        VALUES (?,?,'sample.pdf','uploads/regulations/sample.pdf','pdf',50,'effective','approved',?,?) RETURNING id
    `, [documentId, label, from, to])).id;
    try {
        const old = await version('旧版', '2020-01-01', '2025-12-14');
        const current = await version('新版', '2025-12-15', null);
        await execute('UPDATE regulation_documents SET current_version_id=?,article_count=50,version_count=2 WHERE id=?', [current, documentId]);
        const prior = await queryOne("INSERT INTO regulation_articles(document_id,version_id,article_label,content) VALUES (?,?,'第十二条','旧版样例条款') RETURNING id", [documentId, old]);
        const rows = await query(`INSERT INTO regulation_articles(document_id,version_id,sort_order,article_label,content,heading_path)
            SELECT ?, ?, n, CASE WHEN n=12 THEN '第十二条' ELSE '第'||n||'条' END, '新版样例条款'||n, CASE WHEN n<=30 THEN '第一章' ELSE '第二章' END
            FROM generate_series(1,50) n RETURNING id,sort_order`, [documentId, current]);
        const id = n => rows.find(row => row.sort_order === n).id;
        const options = { title: '《跨期测试制度》', article: '12', fullText: '样例', effectiveAt: '2025-12-31' };
        const lookup = async (opts = {}) => (await searchPage({ ...options, ...opts }, false, true)).matches.map(row => row.article_id);
        assert.deepEqual(await lookup(), [id(12)]);
        assert.deepEqual(await lookup({ effectiveAt: '2025-12-03' }), [prior.id]);
        const first = await searchPage({ ...options, article: '', limit: 20 }, false, false);
        const second = await searchPage({ ...options, article: '', limit: 20, offset: 20 }, false, false);
        assert.equal(first.hasMore, true);
        assert.equal(new Set([...first.matches, ...second.matches].map(row => row.article_id)).size, 40);
        const saved = await createSavedSearch({ userId: 1, name: '高级检索', ...options, issuingBody: '示例机构', status: 'active', searchMode: 'keyword' });
        const preset = (await listSavedSearches({ userId: 1 })).find(entry => entry.id === saved.id);
        assert.equal(preset.filters_json.issuingBody, '示例机构');
        assert.equal(preset.filters_json.article, '12');
        assert.equal(preset.filters_json.searchMode, 'keyword');
        const audit = require('../server/services/regulations/ai-audit');
        const answer = await audit.recordRegulationAiAnswer({ documentId, userId: 1, question: '核对原文', answer: '核对原文[3]',
            sources: [{ index: 3, articleId: id(12), versionId: current, documentId }], usage: { grounding: { status: 'verified' } } });
        const report = await audit.getRegulationReportSnapshot(1, answer.id);
        assert.equal(report.sources[0].index, 3);
        assert.equal(report.grounding.status, 'verified');
        assert.equal(await audit.getRegulationReportSnapshot(2, answer.id), null);
        const detail = await catalog.getRegulationDocumentDetail(documentId, { articleLimit: 50 });
        assert.equal(detail.articlesTruncated, false);
        assert.equal((await catalog.getRegulationDocumentDetail(documentId, { articleLimit: 20, targetArticleId: id(46) })).articleOffset, 40);
        assert.equal((await catalog.getRegulationVersionStorageById(current, documentId)).source_format, 'pdf');
        assert.deepEqual((await catalog.readRegulationNavigation(documentId, current)).entries.map(row => row.id), [id(1), id(31)]);
        assert.equal((await catalog.readRegulationNavigation(documentId, current, { query: '条款46' })).entries[0].id, id(46));
        const fixed = { query: '仅此条', documentId, articleIds: [id(12)], restrictToSelected: true, effectiveAt: options.effectiveAt };
        await execute(`INSERT INTO regulation_article_links(document_id,version_id,source_article_id,target_article_id,review_status,confidence)
            VALUES (?,?,?,?,'approved',0.95)`, [documentId, current, id(12), id(13)]);
        assert.deepEqual((await buildRegulationAiContext(fixed)).sources.map(row => row.articleId), [id(12)]);
        await assert.rejects(buildRegulationAiContext({ ...fixed, articleIds: [prior.id] }), { statusCode: 409 });
        await execute("UPDATE regulation_articles SET status='repealed',amended_date='2025-12-25' WHERE id=?", [id(12)]);
        assert.deepEqual(await lookup(), []);
        assert.deepEqual(await lookup({ effectiveAt: '2025-12-24' }), [id(12)]);
        assert.equal((await repository.clauses(documentId, current, '2025-12-25')).length, 49);
        await assert.rejects(buildRegulationAiContext(fixed), { statusCode: 409 });
        await execute("UPDATE regulation_versions SET effective_to='2025-12-18' WHERE id=?", [old]);
        await execute('INSERT INTO regulation_article_locations(article_id,page_number,char_start,char_end,confidence) VALUES (?,1,0,5,0.4)', [id(1)]);
        await assert.rejects(catalog.findRegulationVersionEffectiveOn(documentId, '2025-12-17'), { statusCode: 409 });
        const summary = await listRegulationQualitySummary();
        assert.ok(summary.versions.conflict && summary.locations.unreliable);
        for (const governanceScope of ['source', 'conflict', 'unreliable']) {
            const list = await catalog.listRegulationDocuments({ governanceScope });
            assert.ok(list.data.some(row => row.id === documentId), governanceScope);
        }
    } finally {
        await execute('DELETE FROM regulation_documents WHERE id=?', [documentId]);
    }
});
