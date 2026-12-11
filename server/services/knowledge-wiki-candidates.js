'use strict';

const { transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { contentHash, normalizeText, normalizeWikiCandidate, safeMarkdown } = require('./knowledge-wiki-compiler');

function sanitizeConflictText(value = '', max = 1000) {
    return normalizeText(String(value || '').replace(/[<>&]/g, ch => ({ '<': '＜', '>': '＞', '&': '＆' }[ch] || ch)), max);
}

async function storeWikiCandidatePages({ space, user, candidates, allowedSources, policy, publicPage = row => row, modelVersion = '', validation = null, beforeStore, afterStore } = {}, deps = {}) {
    const now = getBeijingTimestamp();
    const transactionFn = deps.transaction || transaction;
    return await transactionFn(async trx => {
        await beforeStore?.(trx);
        const stored = [];
        const pendingLinks = [];
        const insertedBySlug = new Map();
        for (const candidate of candidates.slice(0, policy.maxPagesPerRun)) {
            const normalized = normalizeWikiCandidate(candidate, allowedSources, validation);
            if (!normalized) continue;
            if (validation) validation.acceptedCandidates = Number(validation.acceptedCandidates || 0) + 1;
            const previous = await trx.queryOne(`
                SELECT * FROM knowledge_wiki_pages
                WHERE space_id = ? AND slug = ? AND deleted_at IS NULL
                ORDER BY version_no DESC, id DESC LIMIT 1 FOR UPDATE
            `, [space.id, normalized.slug]);
            const touchesChangedEvidence = normalized.sourceRefs.some(ref => {
                const source = allowedSources.get(`${ref.documentId}:${ref.versionId}:${ref.blockId}:${ref.chunkId || ''}`);
                return source?.selectedReason === 'changed_block';
            });
            const previousCoverage = typeof previous?.source_coverage_json === 'string'
                ? (() => { try { return JSON.parse(previous.source_coverage_json); } catch (_) { return {}; } })()
                : (previous?.source_coverage_json || {});
            const previousStillCurrent = previous
                && !['stale', 'superseded', 'deleted'].includes(String(previous.status || ''))
                && String(previousCoverage?.manifestHash || '') === String(allowedSources.manifestHash || '');
            if (previousStillCurrent && !touchesChangedEvidence) {
                if (validation) validation.skippedUnchangedCandidates = Number(validation.skippedUnchangedCandidates || 0) + 1;
                continue;
            }
            const versionNo = Number(previous?.version_no || 0) + 1;
            const coverage = {
                sourceCount: normalized.sourceRefs.length,
                supportCount: normalized.sourceRefs.filter(ref => ['supports', 'defines'].includes(ref.supportType)).length,
                conflictCount: normalized.conflicts.length,
                sourceComplete: normalized.sourceRefs.length > 0,
                manifestHash: String(allowedSources.manifestHash || '')
            };
            const page = await trx.queryOne(`
                INSERT INTO knowledge_wiki_pages (
                    space_id, page_type, slug, title, summary, content_markdown, content_hash, version_no,
                    status, confidence, source_coverage_json, claims_json, generated_by, model_version, prompt_version, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?, ?, ?, ?, ?) RETURNING *
            `, [space.id, normalized.pageType, normalized.slug, normalized.title, normalized.summary, normalized.markdown,
                contentHash(normalized.markdown), versionNo, policy.requireReview ? 'review' : 'draft', normalized.confidence,
                JSON.stringify(coverage), JSON.stringify(normalized.claims), user.id, normalizeText(modelVersion, 180), space.prompt_version, now, now]);
            insertedBySlug.set(normalized.slug, page.id);
            for (const ref of normalized.sourceRefs) {
                const source = allowedSources.get(`${ref.documentId}:${ref.versionId}:${ref.blockId}:${ref.chunkId || ''}`);
                await trx.execute(`
                    INSERT INTO knowledge_wiki_page_sources (
                        wiki_page_id, document_id, version_id, block_id, legacy_chunk_id, wiki_section_anchor,
                        source_locator_json, support_type, excerpt_hash, verified_status, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, 'auto_checked', ?, ?)
                    ON CONFLICT(wiki_page_id, document_id, version_id, block_id, legacy_chunk_id, wiki_section_anchor, support_type) DO NOTHING
                `, [page.id, ref.documentId, ref.versionId, ref.blockId, ref.chunkId || null, ref.sectionAnchor,
                    JSON.stringify(source?.locator || {}), ref.supportType, source?.fullContentHash || contentHash(source?.content || ''), now, now]);
            }
            if (normalized.links.length) pendingLinks.push({ pageId: page.id, links: normalized.links });
            stored.push(publicPage(page));
            // 冲突不能只藏在 coverage 数字里。为每个有冲突的主题生成独立的
            // review 页面，供资料管理员看到矛盾说明及同一组受控原始来源。
            if (normalized.conflicts.length) {
                const conflictSlug = `${normalized.slug}-conflict`.slice(0, 120);
                const previousConflict = await trx.queryOne(`
                    SELECT version_no FROM knowledge_wiki_pages
                    WHERE space_id = ? AND slug = ? AND deleted_at IS NULL
                    ORDER BY version_no DESC LIMIT 1 FOR UPDATE
                `, [space.id, conflictSlug]);
                const safeTitle = sanitizeConflictText(normalized.title, 200) || '未命名主题';
                const rawConflictMarkdown = [
                    `# ${safeTitle}：待确认冲突`,
                    '以下内容来自模型对受控资料的冲突识别，未被系统裁决，必须回查原始依据。',
                    ...normalized.conflicts.map(item => `- ${sanitizeConflictText(item, 800)}`)
                ].join('\n\n');
                const conflictMarkdown = safeMarkdown(rawConflictMarkdown, 24000)
                    || `# ${safeTitle}：待确认冲突\n\n存在待人工确认的来源冲突，请回查原始依据。`;
                const conflictPage = await trx.queryOne(`
                    INSERT INTO knowledge_wiki_pages (
                        space_id, page_type, slug, title, summary, content_markdown, content_hash, version_no,
                        status, confidence, source_coverage_json, claims_json, generated_by, model_version, prompt_version, created_at, updated_at
                    ) VALUES (?, 'conflict', ?, ?, ?, ?, ?, ?, 'review', 0, ?::jsonb, ?::jsonb, ?, ?, ?, ?, ?) RETURNING *
                `, [space.id, conflictSlug, `${safeTitle}：待确认冲突`, '存在待人工确认的来源冲突。', conflictMarkdown,
                    contentHash(conflictMarkdown), Number(previousConflict?.version_no || 0) + 1,
                    JSON.stringify({ ...coverage, conflictCount: normalized.conflicts.length, sourceComplete: true, parentPageId: page.id }), JSON.stringify(normalized.claims),
                    user.id, normalizeText(modelVersion, 180), space.prompt_version, now, now]);
                for (const ref of normalized.sourceRefs) {
                    const source = allowedSources.get(`${ref.documentId}:${ref.versionId}:${ref.blockId}:${ref.chunkId || ''}`);
                    await trx.execute(`
                        INSERT INTO knowledge_wiki_page_sources (
                            wiki_page_id, document_id, version_id, block_id, legacy_chunk_id, wiki_section_anchor,
                            source_locator_json, support_type, excerpt_hash, verified_status, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, '冲突来源', ?::jsonb, ?, ?, 'auto_checked', ?, ?)
                        ON CONFLICT(wiki_page_id, document_id, version_id, block_id, legacy_chunk_id, wiki_section_anchor, support_type) DO NOTHING
                    `, [conflictPage.id, ref.documentId, ref.versionId, ref.blockId, ref.chunkId || null,
                        JSON.stringify(source?.locator || {}), ref.supportType, source?.fullContentHash || contentHash(source?.content || ''), now, now]);
                }
                stored.push(publicPage(conflictPage));
            }
        }
        // 两阶段写入页面链接：确保同一编译批次内后生成的页面也能被先生成的页面正确关联。
        for (const entry of pendingLinks) {
            for (const link of entry.links) {
                let targetId = insertedBySlug.get(link.slug);
                if (!targetId) {
                    const target = await trx.queryOne(`
                        SELECT id FROM knowledge_wiki_pages
                        WHERE space_id = ? AND slug = ? AND deleted_at IS NULL
                        ORDER BY version_no DESC, id DESC LIMIT 1
                    `, [space.id, link.slug]);
                    targetId = target?.id;
                }
                if (targetId && Number(targetId) !== Number(entry.pageId)) {
                    await trx.execute(`
                        INSERT INTO knowledge_wiki_page_links (from_page_id, to_page_id, relation_type, anchor, created_at)
                        VALUES (?, ?, ?, ?, ?) ON CONFLICT(from_page_id, to_page_id, relation_type, anchor) DO NOTHING
                    `, [entry.pageId, targetId, link.relationType, link.anchor, now]);
                }
            }
        }
        await afterStore?.(trx, stored);
        return stored;
    });
}

module.exports = { storeWikiCandidatePages };
