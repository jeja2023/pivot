'use strict';

const { query, queryOne } = require('../db/client');
const { isSuperAdmin } = require('../permissions');
const { buildRetrievalScopeSql } = require('./rag-index/retrieval-scope-builder');
const { buildRagSearchTerms } = require('./rag-tokenizer');
const { normalizeId, normalizeText, parseJson } = require('./knowledge-wiki-compiler');

function buildWikiPageEligibility(user, scope = {}, { pageAlias = 'page', spaceAlias = 'space', historical = false } = {}) {
    const scoped = buildRetrievalScopeSql(scope, 'wiki_doc', user);
    const ownerSql = isSuperAdmin(user) ? '' : 'AND derived_doc.owner_user_id = ?';
    const spaceAccess = isSuperAdmin(user) ? '' : `AND ${spaceAlias}.owner_user_id = ? AND topic.user_id = ?`;
    return {
        sql: `EXISTS (SELECT 1 FROM knowledge_collections topic
                WHERE topic.id = ${spaceAlias}.collection_id AND topic.deleted_at IS NULL ${spaceAccess})
            AND EXISTS (SELECT 1 FROM knowledge_wiki_page_sources source WHERE source.wiki_page_id = ${pageAlias}.id)
            AND NOT EXISTS (
                SELECT 1 FROM knowledge_wiki_page_sources source
                WHERE source.wiki_page_id = ${pageAlias}.id AND NOT EXISTS (
                    SELECT 1 FROM knowledge_documents derived_doc
                    JOIN knowledge_docs wiki_doc ON wiki_doc.id = derived_doc.legacy_doc_id
                    ${scoped.accessJoin}
                    WHERE derived_doc.id = source.document_id
                        ${historical ? 'AND EXISTS (SELECT 1 FROM knowledge_document_versions previous WHERE previous.id = source.version_id AND previous.document_id = derived_doc.id)' : 'AND derived_doc.current_version_id = source.version_id'}
                        AND derived_doc.collection_id = ${spaceAlias}.collection_id
                        AND derived_doc.deleted_at IS NULL AND derived_doc.lifecycle_status = 'published'
                        AND derived_doc.verified_status <> 'expired' ${historical ? '' : "AND source.verified_status <> 'invalid'"}
                        AND wiki_doc.deleted_at IS NULL AND wiki_doc.status IN ('ready', 'lexical_ready')
                        AND COALESCE(wiki_doc.is_enabled, 1) = 1
                        ${ownerSql} ${scoped.sql} ${scoped.accessSql}
                )
            )`,
        params: [...(spaceAccess ? [user.id, user.id] : []), ...(ownerSql ? [user.id] : []), ...scoped.params, ...scoped.accessParams]
    };
}

async function getAccessibleProductDocuments(ids, user, deps = {}) {
    const uniqueIds = [...new Set((Array.isArray(ids) ? ids : [ids]).map(Number).filter(Number.isSafeInteger))];
    if (!uniqueIds.length) return new Map();
    if (deps.getProductDocumentForUser && !deps.getProductDocumentsForUser) {
        return new Map((await Promise.all(uniqueIds.map(async id => [id, await deps.getProductDocumentForUser(id, user)])))
            .filter(([, document]) => Boolean(document)));
    }
    const getDocuments = deps.getProductDocumentsForUser || require('./knowledge-product-access').getProductDocumentsForUser;
    return await getDocuments(uniqueIds, user);
}

async function isWikiContextCurrent(pages, user, scope) {
    const access = buildWikiPageEligibility(user, scope);
    const ids = [...new Set((pages || []).map(page => page.id))];
    if (!ids.length) return true;
    const row = await queryOne(`SELECT COUNT(*) AS count FROM knowledge_wiki_pages page
        JOIN knowledge_wiki_spaces space ON space.id = page.space_id AND space.deleted_at IS NULL AND space.status = 'active'
        WHERE page.id IN (${ids.map(() => '?').join(',')}) AND page.deleted_at IS NULL AND page.status = 'published' AND ${access.sql}`,
    [...ids, ...access.params]);
    return Number(row?.count) === ids.length;
}


async function searchWikiPages({ user, queryText, spaceId = null, limit = 5, scope = {}, helpers = {} } = {}, deps = {}) {
    const safeText = normalizeText(queryText, 1000);
    if (!safeText || !user?.id) return [];
    const safeSpaceId = normalizeId(spaceId);
    const config = (deps.getKnowledgeWikiConfig || helpers.getKnowledgeWikiConfig)(deps.env);
    if (config.enabled !== true) return [];
    const safeLimit = Math.max(1, Math.min(Number.parseInt(limit, 10) || config.searchLimit || 5, 20));
    const terms = buildRagSearchTerms(safeText, 12)
        .map(term => String(term || '').trim()).filter(Boolean).slice(0, 12);
    if (!terms.length) return [];
    const lexicalMatch = terms.map(() => 'txt.body ILIKE ?').join(' OR ');
    const lexicalParams = terms.map(term => `%${term.replace(/[\\%_]/g, '\\$&')}%`);
    const exactMatchParam = `%${safeText.replace(/[\\%_]/g, '\\$&')}%`;
    const rankTermExpression = terms.map(() => 'CASE WHEN txt.body ILIKE ? THEN 0.25 ELSE 0 END').join(' + ');
    const access = buildWikiPageEligibility(user, scope);
    if (safeSpaceId && !await helpers.getWikiSpaceForUser(safeSpaceId, user, deps)) return [];
    const rows = await (deps.query || query)(`
        SELECT page.*, space.owner_user_id, space.collection_id,
                (CASE WHEN page.title ILIKE ? THEN 3
                      WHEN page.summary ILIKE ? THEN 2
                      WHEN page.content_markdown ILIKE ? THEN 1 ELSE 0 END
                 + ts_rank_cd(vec.tsv, q.tsq)
                 + (${rankTermExpression})) AS rank
        FROM knowledge_wiki_pages page
        JOIN knowledge_wiki_spaces space ON space.id = page.space_id
        CROSS JOIN LATERAL (SELECT COALESCE(page.title, '') || ' ' || COALESCE(page.summary, '') || ' ' || COALESCE(page.content_markdown, '') AS body) txt
        CROSS JOIN LATERAL (SELECT to_tsvector('simple', txt.body) AS tsv) vec
        CROSS JOIN LATERAL (SELECT plainto_tsquery('simple', ?) AS tsq) q
        WHERE page.status = 'published' AND page.deleted_at IS NULL AND space.deleted_at IS NULL AND space.status = 'active'
          ${safeSpaceId ? 'AND space.id = ?' : ''}
          AND ${access.sql}
          AND ((${lexicalMatch}) OR vec.tsv @@ q.tsq)
        ORDER BY rank DESC, page.updated_at DESC, page.id DESC LIMIT ?
    `, [exactMatchParam, exactMatchParam, exactMatchParam, ...lexicalParams, safeText, ...(safeSpaceId ? [safeSpaceId] : []), ...access.params, ...lexicalParams, safeLimit]);
    return rows
        .filter(row => Number(row.rank || 0) > 0)
        .map(row => ({ ...helpers.publicPage(row), rank: Number(row.rank || 0) }));
}

async function retrieveWikiContext({ user, queryText, spaceId = null, limit = 3, scope = {}, helpers = {} } = {}, deps = {}) {
    const pages = await searchWikiPages({ user, queryText, spaceId, limit, scope, helpers }, deps);
    if (!pages.length) return { pages: [], context: '', citations: [] };
    const pageIds = pages.map(page => page.id);
    const placeholders = pageIds.map(() => '?').join(', ');
    const sourceRows = await (deps.query || query)(`
        SELECT source.*, document.title AS document_title, version.version_no, block.heading_path, citation.citation_key
        FROM knowledge_wiki_page_sources source
        JOIN knowledge_documents document ON document.id = source.document_id
        JOIN knowledge_document_versions version ON version.id = source.version_id AND version.document_id = document.id
        LEFT JOIN knowledge_blocks block ON block.id = source.block_id AND block.version_id = version.id
        LEFT JOIN LATERAL (SELECT citation_key FROM knowledge_citations WHERE document_id = source.document_id
          AND version_id = source.version_id AND block_id = source.block_id ORDER BY id DESC LIMIT 1) citation ON TRUE
        WHERE source.wiki_page_id IN (${placeholders})
          AND source.support_type IN ('supports', 'defines')
          AND source.verified_status <> 'invalid'
        ORDER BY source.wiki_page_id ASC, source.id ASC
    `, pageIds);
    const sourcesByPageId = new Map();
    for (const source of sourceRows) {
        const list = sourcesByPageId.get(Number(source.wiki_page_id)) || [];
        list.push({
            documentId: Number(source.document_id), versionId: Number(source.version_id), blockId: normalizeId(source.block_id),
            chunkId: normalizeId(source.legacy_chunk_id), title: source.document_title, versionNo: Number(source.version_no || 0),
            headingPath: source.heading_path || '', sectionAnchor: source.wiki_section_anchor || '', supportType: source.support_type,
            verifiedStatus: source.verified_status, locator: parseJson(source.source_locator_json, {}), citationKey: source.citation_key || ''
        });
        sourcesByPageId.set(Number(source.wiki_page_id), list);
    }
    const details = [];
    for (const page of pages) {
        if (page.status !== 'published') continue;
        const supporting = sourcesByPageId.get(Number(page.id)) || [];
        if (!supporting.length || !Array.isArray(page.claims) || page.claims.length === 0) continue;
        details.push({ page, sources: supporting });
    }
    const context = details.map(item => [
        `【Wiki 综合页：${item.page.title}】`,
        item.page.summary || '',
        `【已核验声明】${item.page.claims.slice(0, 8).map(claim => String(claim.statement || '').slice(0, 400)).filter(Boolean).join('；') || '无可注入的声明。'}`,
        `【原始依据】${item.sources.map(source => `${source.title} v${source.versionNo}${source.headingPath ? ` / ${source.headingPath}` : ''}${source.sectionAnchor ? ` / ${source.sectionAnchor}` : ''}`).join('；')}`
    ].join('\n')).join('\n\n');
    return {
        pages: details.map(item => ({ ...item.page, sourceCount: item.sources.length })),
        context,
        citations: details.flatMap(item => item.sources.map(source => ({
            pageId: item.page.id, pageTitle: item.page.title, citationKey: source.citationKey,
            documentId: source.documentId, versionId: source.versionId, blockId: source.blockId,
            title: source.title, headingPath: source.headingPath
        })))
    };
}

async function getWikiMetrics({ spaceId, user, lookbackDays = 30, helpers = {} } = {}, deps = {}) {
    const space = await helpers.getWikiSpaceForUser(spaceId, user, deps);
    if (!space) return null;
    const safeDays = Math.max(1, Math.min(Number.parseInt(lookbackDays, 10) || 30, 3650));
    const summary = await (deps.queryOne || queryOne)(`
        SELECT COUNT(*) AS pages,
               COUNT(*) FILTER (WHERE status = 'published') AS published_pages,
               COUNT(*) FILTER (WHERE status = 'review') AS review_pages,
               COUNT(*) FILTER (WHERE status = 'stale') AS stale_pages,
               COUNT(*) FILTER (WHERE status = 'failed') AS failed_pages,
               AVG(COALESCE((source_coverage_json->>'sourceCount')::double precision, 0)) AS avg_source_count,
               AVG(COALESCE((source_coverage_json->>'conflictCount')::double precision, 0)) AS avg_conflict_count,
               AVG(CASE WHEN jsonb_typeof(claims_json) = 'array' THEN jsonb_array_length(claims_json) ELSE 0 END) AS avg_claim_count,
               COUNT(*) FILTER (WHERE jsonb_typeof(claims_json) = 'array' AND jsonb_array_length(claims_json) > 0) AS sourced_claim_pages
        FROM knowledge_wiki_pages WHERE space_id = ? AND deleted_at IS NULL
    `, [space.id]);
    const runs = await (deps.query || query)(`
        SELECT status, COUNT(*) AS count
        FROM knowledge_wiki_compile_runs
        WHERE space_id = ? AND created_at >= CURRENT_TIMESTAMP - (?::integer * INTERVAL '1 day')
        GROUP BY status ORDER BY status
    `, [space.id, safeDays]);
    const evaluation = await (deps.queryOne || queryOne)(`
        SELECT COUNT(*) AS total_results,
               AVG(COALESCE((result.metrics_json::jsonb->>'citationPrecision')::double precision, NULL)) AS citation_precision,
               AVG(COALESCE((result.metrics_json::jsonb->>'answerPointCoverage')::double precision, NULL)) AS answer_point_coverage,
               AVG(COALESCE((result.metrics_json::jsonb->>'wikiPageCount')::double precision, 0)) AS wiki_pages_per_case
        FROM knowledge_eval_results result
        JOIN knowledge_eval_runs run ON run.id = result.run_id
        WHERE run.user_id = ? AND run.config_json::jsonb->>'wikiSpaceId' = ?
          AND result.status = 'completed' AND result.created_at >= CURRENT_TIMESTAMP - (?::integer * INTERVAL '1 day')
    `, [space.owner_user_id, String(space.id), safeDays]);
    return {
        space: helpers.publicSpace(space), lookbackDays: safeDays,
        pages: {
            total: Number(summary?.pages || 0), published: Number(summary?.published_pages || 0), review: Number(summary?.review_pages || 0),
            stale: Number(summary?.stale_pages || 0), failed: Number(summary?.failed_pages || 0),
            averageSourceCount: Number(summary?.avg_source_count || 0), averageConflictCount: Number(summary?.avg_conflict_count || 0),
            averageClaimCount: Number(summary?.avg_claim_count || 0), sourcedClaimPages: Number(summary?.sourced_claim_pages || 0)
        },
        compileRuns: Object.fromEntries(runs.map(row => [row.status, Number(row.count || 0)])),
        evaluation: {
            totalResults: Number(evaluation?.total_results || 0), citationPrecision: evaluation?.citation_precision == null ? null : Number(evaluation.citation_precision),
            answerPointCoverage: evaluation?.answer_point_coverage == null ? null : Number(evaluation.answer_point_coverage),
            wikiPagesPerCase: Number(evaluation?.wiki_pages_per_case || 0)
        }
    };
}

module.exports = { buildWikiPageEligibility, getAccessibleProductDocuments, getWikiMetrics, isWikiContextCurrent, retrieveWikiContext, searchWikiPages };
