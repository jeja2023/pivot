'use strict';

const { createHash } = require('node:crypto');
const { canonicalJson } = require('../../canonical-json');
const { error } = require('./runtime');
const { getSupplement } = require('./user-supplements');
const { compact, containsValue, matchesDisplayedValue, matchesChartNumber, locateCitation, verifiedCorrection,
    originalLine, extendCitation, uniqueSentence, supportsClaimContext, CITATION_REVIEW_REQUIRED } = require('./citation-repair');
const { checklistLimits, pageItems, inspectBodies, bodyIssueMessage } = require('./checklist-limits');
const { imageOrigin, imageTranscription, supplementImageOrigin } = require('./image-evidence');
const { normalizeTemplateUse } = require('./template-application');
const { writeCorrection, listGuidance } = require('./action-parameters');
const { missingTitleClaims, quantitativeClauses } = require('./title-evidence');
const { componentLayout } = require('./outline-visual-contract');

const digest = value => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
const draftPlanDigest = plan => createHash('sha256').update(canonicalJson(plan), 'utf8').digest('hex');
const invalid = message => error(message, 'PPT_MASTER_ACTION_INVALID', 422);
const checklistError = message => error(message, 'PPT_MASTER_CHECKLIST_REQUIRED', 409);
const labels = { direction: '沟通方向', design: '最终页面与关键数据清单', template: '模板制作方案' };
const citationKey = ({ text, chart }) => digest([compact(text), ...(chart ? [compact(chart.series), compact(chart.category), chart.number] : [])]);
const sourceLabel = path => path === 'instruction' ? '制作要求' : path.startsWith('user-supplement:') ? '用户补充 ' + path.split(':')[1] : path || '来源待核对';
const sourcePath = /^inputs\/[A-Za-z0-9][A-Za-z0-9_.-]*\.md$/;
const projectPath = /^(?!inputs(?:\/|$)|delivery(?:\/|$))[A-Za-z0-9_\p{L}][A-Za-z0-9_\p{L}-]*(?:\/[A-Za-z0-9_\p{L}][A-Za-z0-9_\p{L}-]*)*$/u;

function confirmationStage(request) {
    return request.operation === 'create_template' ? 'template' : 'design';
}

function initializeReview(state) {
    if (state.review?.version === 1) return false;
    state.review = { version: 1, approvals: {} };
    delete state.deliveryReceipt;
    delete state.deliveryReview;
    delete state.reviewDraft;
    delete state.pageReview;
    delete state.pageSources;
    delete state.pageRepair;
    delete state.pendingKind; delete state.pendingInput; delete state.response;
    state.confirmedGates = 0;
    delete state.confirmationReceipts; delete state.confirmationRevisionPending;
    return true;
}

function valueText(value, max, label, multiline = false) {
    const text = typeof value === 'string' ? value.trim().normalize('NFC') : '';
    const forbidden = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u : /[\u0000-\u001f\u007f\ud800-\udfff]/u;
    if (!text || text.length > max || forbidden.test(text)) throw invalid(label + '为空、过长或含无效字符。');
    return text;
}

function nextStage(state) {
    const stage = confirmationStage(state.request);
    return state.review.approvals[stage] ? undefined : stage;
}

function checklistFor(plan) {
    return plan.pages.map(page => [page.title, pageItems(page).map(value => value.chart
        ? [value.text, value.chart.series, value.chart.category, value.chart.number] : value.text)]);
}

function fixedPageCount(request) {
    return request.operation === 'generate' && ['default', 'quick', 'image_to_pptx'].includes(request.profile);
}

function citationExcerpt(source, anchor, fallbackQuote = '') {
    const start = source.indexOf(anchor);
    if (start !== -1 && source.indexOf(anchor, start + anchor.length) === -1) {
        return source.slice(Math.max(0, start - 60), start + anchor.length + 60);
    }
    const query = compact(anchor || fallbackQuote);
    if (!query || !source) return '';
    const numbers = [...new Set(query.match(/\d+(?:[.,]\d+)*/g) || [])];
    const grams = new Set();
    const chars = Array.from(query.replace(/[^\p{L}\p{N}]/gu, ''));
    for (let i = 0; i + 1 < chars.length && grams.size < 40; i++) grams.add(chars[i] + chars[i + 1]);
    if (!numbers.length && !grams.size) return '';
    let best = '', bestScore = 0;
    for (const raw of source.split(/(?<=[。！？；\n])/u)) {
        const sentence = raw.trim();
        if (sentence.length < 4) continue;
        const normalized = compact(sentence);
        let score = 0;
        for (const num of numbers) if (normalized.includes(num)) score += 6;
        for (const gram of grams) if (normalized.includes(gram)) score += 1;
        if (score > bestScore) { bestScore = score; best = sentence; }
    }
    const minScore = numbers.length ? 6 : Math.max(2, Math.min(4, Math.ceil(grams.size * 0.35)));
    return bestScore >= minScore ? best.slice(0, 240) : '';
}

const STAGE_ALIASES = Object.freeze({
    design: 'design', '页面清单': 'design', '最终清单': 'design', '最终页面与关键数据清单': 'design', '内容方案': 'design', '大纲清单': 'design',
    template: 'template', '模板': 'template', '模板方案': 'template', '模板制作方案': 'template',
    direction: 'direction'
});

function resolveInputStage(rawStage, expectedStage) {
    const trimmed = String(rawStage ?? '').trim();
    if (!trimmed) return expectedStage;
    return STAGE_ALIASES[trimmed.toLowerCase()] || STAGE_ALIASES[trimmed] || trimmed;
}

function normalizeProjectInput(rawProject, managedProject) {
    const cleaned = String(rawProject ?? '').trim().replace(/^\.\//, '').replace(/\/+$/, '');
    if (!cleaned && managedProject) return managedProject;
    return cleaned;
}

async function normalizeStage(input, state, verifySource, { partial = false, trustedPlaceholders = [], pageOffset = 0 } = {}) {
    const expectedStage = confirmationStage(state.request);
    const stage = resolveInputStage(input.stage, expectedStage);
    if (stage !== expectedStage) {
        throw invalid('请按制作流程提交当前待确认阶段：' + (labels[nextStage(state)] || '已批准方案的修订') + '。');
    }
    if (!input.plan || typeof input.plan !== 'object' || Array.isArray(input.plan)) throw invalid('请提供结构化的待确认方案。');
    const unread = Object.entries(state.revisionReadOffsets || {}).find(([, offset]) => offset != null);
    if (unread) throw invalid(`请先用 read 从 ${unread[0]} 的 offset=${unread[1]} 继续读取原稿修订依据。`);
    const rawPages = input.plan.pages;
    const rawSummary = String(input.plan.summary ?? '').trim()
        || (Array.isArray(rawPages) && rawPages.length && typeof rawPages[0]?.title === 'string' && rawPages[0].title.trim()
            ? `共 ${rawPages.length} 页：${rawPages[0].title.trim().slice(0, 80)}` : '');
    const summary = valueText(rawSummary, 4000, '方案说明');
    const project = valueText(normalizeProjectInput(input.plan.project, state.managedProject), 180, '任务项目目录');
    if (!projectPath.test(project)) throw invalid('请填写实际任务项目的相对目录。');
    if (state.managedProject && project !== state.managedProject) throw invalid('请使用宿主已经准备的项目：' + state.managedProject);
    if (stage === 'template') return { stage, plan: { summary, project } };

    const { pages } = input.plan;
    if (!Array.isArray(pages) || !pages.length || pages.length > 100) throw invalid('请逐页提交有顺序的清单，每页都要填写页面标题和关键数据数组。');
    const expected = state.request.pageCount;
    if (!partial && fixedPageCount(state.request) && pages.length !== expected) {
        throw Object.assign(invalid(`制作要求为 ${expected} 页。请提交包含全部 ${expected} 页的页面清单。`),
            { correctionKind: 'plan_page_count' });
    }
    const bodies = state.request.draftFirst && inspectBodies(pages, pageOffset);
    if (bodies?.issues?.length) {
        const missingBody = bodies.issues.map(issue => issue.page);
        throw Object.assign(invalid(bodies.issues.slice(0, 6).map(bodyIssueMessage).join('')), {
            missingBody, pageOffset, correctionKind: 'plan_body', bodyIssue: bodies.issues[0]
        });
    }
    const normalized = [], sources = new Map(), failures = [], seen = new Set(), verified = new Set(), missingBody = [];
    const requiredFacts = new Map((partial ? [] : state.citationFacts || []).map(fact => [fact.key, fact]));
    const approved = new Set(state.review.approvals.design?.plan?.pages?.flatMap(page => page.values.map(citationKey)));
    if (!partial && state.request.draftFirst && state.citationDraft?.plan) {
        const pending = new Set((state.citationRepair || []).map(({ page, item }) => page + '/' + item));
        for (const [index, page] of state.citationDraft.plan.pages.entries()) {
            for (const [position, value] of page.values.entries()) {
                if (!value.source || pending.has((index + 1) + '/' + (position + 1))) continue;
                const key = citationKey(value);
                requiredFacts.set(key, { ...value, key, page: index + 1, item: position + 1, title: page.title, path: value.source.path });
                approved.add(key);
            }
        }
    }
    const availablePaths = new Set(['instruction', ...(state.request.inputFiles || []).filter(file => file.kind === 'text' && sourcePath.test(file.path)).map(file => file.path),
        ...(state.userSupplements || []).map(entry => entry.path)]);
    const readSource = async path => {
        if (!sources.has(path)) {
            const raw = getSupplement(state, path)?.text ?? await verifySource(path);
            sources.set(path, { raw, normalized: compact(raw) });
        }
        return sources.get(path);
    };
    const { perPage, total } = checklistLimits(state);
    let totalValues = 0;
    for (const [pageIndex, page] of pages.entries()) {
        const pageNumber = pageOffset + pageIndex + 1;
        const title = valueText(page?.title, 180, '第 ' + pageNumber + ' 页标题（最多 180 字）');
        // 封面、目录及定性说明页常省略 values，无损归一化为空数组而非直接打回。
        const entries = page?.values === undefined || page?.values === null
            ? (Array.isArray(page?.items) ? page.items : Array.isArray(page?.facts) ? page.facts : [])
            : page.values;
        if (!Array.isArray(entries) || entries.length > perPage) throw invalid('第 ' + (pageOffset + pageIndex + 1) + ' 页关键数据无效，每页最多核验 ' + perPage + ' 项。');
        const rawValues = entries.slice(), keyPoints = [];
        if (bodies) {
            for (const text of bodies.points[pageIndex]) {
                if (text === title) continue;
                if (!quantitativeClauses(text).length) { keyPoints.push(text); continue; }
                // 保留已有数据的下标及图表关系。新增的数字走与 values 相同的逐项证据、修复和占位流程。
                if (entries.some(entry => !entry?.chart && (typeof entry === 'string' ? entry : entry?.text)?.trim?.() === text)) continue;
                const source = typeof verifySource === 'function' && await uniquePointSource(text, availablePaths, readSource);
                rawValues.push({ text, ...(source ? { source } : {}) });
            }
        }
        if (rawValues.length > perPage || (totalValues += rawValues.length) > total) {
            throw invalid(`每页最多核验 ${perPage} 项关键数据，全稿最多 ${total} 项。请将密集数据分布到适当页面，没有关键数据的页面填空数组。`);
        }
        const values = [];
        for (const [valueIndex, rawEntry] of rawValues.entries()) {
            const entry = typeof rawEntry === 'string' ? { text: rawEntry } : rawEntry;
            const text = valueText(entry?.text, 120, `第 ${pageNumber} 页第 ${valueIndex + 1} 项关键数据原文（单行，最多 120 字）`);
            const value = { text };
            if (entry.chart !== undefined) {
                const series = valueText(entry.chart?.series, 120, '图表系列');
                const category = valueText(entry.chart?.category, 120, '图表分类');
                const rawNumber = typeof entry.chart?.number === 'number' && Number.isFinite(entry.chart.number)
                    ? String(entry.chart.number) : entry.chart?.number;
                const number = valueText(rawNumber, 48, '图表数字');
                const numericLiteral = /^[+-]?[0-9]+(?:\.[0-9]+)?$/.test(number)
                    && matchesChartNumber(text, number);
                if (!numericLiteral) {
                    throw invalid('图表数据须提供与清单文字同单位的等值十进制数，以及系列和分类。');
                }
                value.chart = { series, category, number };
            }
            const key = citationKey(value);
            seen.add(key);
            const previous = requiredFacts.get(key);
            const needsNumericEvidence = Boolean(entry.chart) || quantitativeClauses(text).length > 0;
            const fact = { key, ...value, title, page: pageIndex + 1, item: valueIndex + 1 };
            values.push(value);
            if (entry.source === undefined) {
                if (previous || state.request.draftFirst && needsNumericEvidence
                    && !(text === `数据待核对（第 ${valueIndex + 1} 项）`
                        && trustedPlaceholders.some(issue => issue.page === pageNumber && issue.item === valueIndex + 1))) {
                    failures.push({ ...fact, path: previous?.path || '', excerpt: previous?.excerpt,
                        reason: valueIndex >= entries.length ? '正文中的业务数字已转为关键数据，请附原文依据。' : '仍需为该数据项提供可核对的引用。' });
                }
                continue;
            }
            let path, quote;
            try {
                path = valueText(entry.source?.path, 140, '关键数据来源');
                quote = valueText(entry.source?.quote, 350, '关键数据引文', true);
            } catch (failure) {
                if (failure.code !== 'PPT_MASTER_ACTION_INVALID') throw failure;
            }
            const requestedImage = imageOrigin(state, path);
            const transcription = requestedImage && imageTranscription(state, requestedImage);
            if (requestedImage && !transcription) {
                failures.push({ ...fact, path, imagePath: path, imageDigest: requestedImage.digest,
                    reason: '这项数据来自图片，需用户核对原图并输入可引用的原文。' });
                continue;
            }
            if (transcription) path = transcription.path;
            const origin = requestedImage || supplementImageOrigin(state, path);
            const qualitativeOnly = state.request.draftFirst && !previous && !origin && !needsNumericEvidence;
            if (!availablePaths.has(path)) {
                if (qualitativeOnly) continue;
                failures.push({ ...fact, path: '', reason: '请为本项提供当前任务的文本材料、制作要求或已登记的用户补充。' });
                continue;
            }
            const source = await readSource(path);
            if (!quote) {
                const empty = entry.source?.quote == null || typeof entry.source.quote === 'string' && !entry.source.quote.trim();
                const original = empty && !origin && state.request.draftFirst && needsNumericEvidence ? uniqueSentence(source, text)
                    : empty && typeof entry.source?.quote === 'string' ? originalLine(source, text) : '';
                if (original) {
                    value.source = { path, quote: original, ...(origin ? { imageOrigin: origin } : {}) };
                    verified.add(value);
                } else if (!qualitativeOnly) {
                    failures.push({ ...fact, path, reason: '引文为空、过长或含无效字符。请提供含本项数据的连续原文。' });
                }
                continue;
            }
            value.source = { path, quote, ...(origin ? { imageOrigin: origin } : {}) };
            const normalizedQuote = compact(quote);
            const quoteFound = containsValue(source.normalized, normalizedQuote);
            const containsText = matchesDisplayedValue(normalizedQuote, text);
            const original = !quoteFound && containsText ? (state.request.draftFirst && !origin && needsNumericEvidence ? uniqueSentence(source, text) : originalLine(source, text))
                : quoteFound && !containsText ? extendCitation(source, quote, text) : '';
            if (state.request.draftFirst && needsNumericEvidence && (original || quoteFound && containsText)
                && !supportsClaimContext(source, original || quote, text)) {
                failures.push({ ...fact, path, reason: '原文含计划、条件、否定或待确认限定，请保留原文口径，不能直接作为实绩。' });
                continue;
            }
            if (original) {
                value.source.quote = original;
                verified.add(value);
                continue;
            }
            if (!quoteFound || !containsText) {
                if (!quoteFound && previous) {
                    const located = await locateCitation(availablePaths, path, quote, text, readSource);
                    if (located && (!state.request.draftFirst || supportsClaimContext(await readSource(located.path), located.quote, text))) {
                        value.source = located;
                        verified.add(value);
                        continue;
                    }
                }
                if (qualitativeOnly) {
                    delete value.source;
                    continue;
                }
                const reason = quoteFound ? '关键数据未完整出现在引文中，请核对数字、单位及原文范围。'
                    : '关键数据引文与材料原文不一致，请重新查阅该来源并引用连续原文。';
                const excerpt = citationExcerpt(source.raw, quoteFound ? quote : text, quote);
                failures.push({ ...fact, path, reason, ...(excerpt ? { excerpt } : {}) });
            } else verified.add(value);
        }
        const normalizedPage = { title, values };
        if (state.request.draftFirst) {
            if (componentLayout(page.layout) || (state.request.pageStrategy && page.layout === 'custom')) normalizedPage.layout = page.layout;
            if (keyPoints.length) normalizedPage.keyPoints = keyPoints;
            if (state.request.requireOutlineContent && !normalizedPage.keyPoints?.length && !values.some(value => value.text !== title)) {
                missingBody.push(pageOffset + pageIndex + 1);
            }
            if (page.titleSource !== undefined) {
                let citation;
                try {
                    citation = { path: valueText(page.titleSource?.path, 140, '标题数据来源'),
                        quote: valueText(page.titleSource?.quote, 350, '标题引文', true) };
                } catch (error) {
                    if (error.code !== 'PPT_MASTER_ACTION_INVALID') throw error;
                }
                const origin = citation && imageOrigin(state, citation.path);
                if (origin) {
                    const transcription = imageTranscription(state, origin);
                    if (transcription) citation = { ...citation, path: transcription.path, imageOrigin: origin };
                    else if (missingTitleClaims({ ...normalizedPage, values: values.filter(value => verified.has(value)) }).length) {
                        failures.push({ page: pageIndex + 1, title, text: title, path: origin.path, imagePath: origin.path, imageDigest: origin.digest,
                            titleClaim: true, reason: '标题数字来自图片，请核对原图并输入原文。' });
                    }
                }
                const titleMaterial = citation && availablePaths.has(citation.path) && await readSource(citation.path);
                if (titleMaterial && containsValue(titleMaterial.normalized, citation.quote)
                    && quantitativeClauses(title).every(claim => !matchesDisplayedValue(citation.quote, claim)
                        || supportsClaimContext(titleMaterial, citation.quote, claim))) {
                    const verifiedOrigin = citation.imageOrigin || supplementImageOrigin(state, citation.path);
                    normalizedPage.titleSource = { ...citation, ...(verifiedOrigin ? { imageOrigin: verifiedOrigin } : {}) };
                }
            }
            // 只有已核对的数据项能证明标题。缺少依据的标题分句进入既有逐项修复和占位流程。
            const missing = missingTitleClaims({ ...normalizedPage, values: values.filter(v => verified.has(v)) });
            for (const claim of new Set(missing)) {
                if (failures.some(f => f.page === pageIndex + 1 && (f.text === claim || f.titleClaim && f.imagePath))) continue;
                let position = values.findIndex(value => value.text === claim);
                if (claim.length > 120 || position < 0 && (values.length >= perPage || totalValues >= total)) {
                    failures.push({ key: citationKey({ text: claim }), page: pageIndex + 1, title, text: claim, path: '', titleClaim: true,
                        reason: '标题中的业务数字需要对应指标、单位及原文依据。可补充 titleSource 或删除该分句。' });
                    continue;
                }
                if (position < 0) {
                    position = values.push({ text: claim }) - 1;
                    totalValues++;
                }
                const fact = { key: citationKey(values[position]), page: pageIndex + 1, item: position + 1, title, text: claim,
                    path: '', reason: '标题中的业务数字需要对应指标、单位及原文依据。' };
                failures.push(fact);
                seen.add(fact.key);
            }
        }
        const itemCount = pageItems(normalizedPage).length;
        totalValues += itemCount - normalizedPage.values.length;
        if (itemCount > perPage || totalValues > total) {
            throw invalid(`第 ${pageOffset + pageIndex + 1} 页的正文和关键数据超出核验容量。每页最多 ${perPage} 项，全稿最多 ${total} 项，请合并或重新分配内容。`);
        }
        normalized.push(normalizedPage);
    }
    if (missingBody.length) throw Object.assign(invalid('第 ' + missingBody.join('、') + ' 页缺少正文要点。请为这些页面填写实际结论或内容，并保留已提交的所有页面与证据。'),
        { missingBody, pageOffset });
    for (const [key, fact] of requiredFacts) {
        if (fact.allowOmit || seen.has(key)) continue;
        const matchingPages = normalized.filter(page => page.title === fact.title);
        if (!approved.has(key) && matchingPages.length === 1) {
            const candidates = matchingPages[0].values.filter(value => verified.has(value) && !value.previousText
                && verifiedCorrection(fact, value, sources.get(fact.path)?.raw));
            if (candidates.length === 1) {
                candidates[0].previousText = fact.text;
                continue;
            }
        }
        failures.push({ ...fact, missing: true, reason: '之前待核对的数据项仍需保留，或由用户说明如何调整。' });
    }
    const plan = { summary, project, pages: normalized };
    const templateUse = !partial && normalizeTemplateUse(state, input.plan, normalized);
    if (templateUse) plan.templateUse = templateUse;
    if (failures.length) {
        const citationIssues = failures.map(({ page, item, path, title, text, reason, excerpt, missing, titleClaim, imagePath, imageDigest }) => ({
            location: `第 ${page} 页${titleClaim ? '标题' : '第 ' + item + ' 项'}（${sourceLabel(path)}）`, page, item, title, text, path, reason,
            ...(titleClaim ? { titleClaim: true } : {}), ...(imagePath ? { imagePath, imageDigest } : {}),
            ...(excerpt ? { excerpt } : {}), ...(missing ? { missing: true } : {})
        }));
        const detail = citationIssues.slice(0, 4).map(({ location, reason }) => `${location}的${reason}`).join('');
        const remaining = citationIssues.length - 4;
        throw Object.assign(invalid(detail + (remaining > 0 ? `另有 ${remaining} 项引用待核对。` : '')), {
            citationIssues, citationFacts: failures, citationDraft: { kind: 'confirmation', stage, question: input.question, plan }
        });
    }
    return { stage, plan };
}

async function uniquePointSource(text, paths, readSource) {
    let match;
    for (const path of paths) {
        const source = await readSource(path);
        const quote = uniqueSentence(source, text);
        if (!quote) continue;
        if (match || !supportsClaimContext(source, quote, text)) return null;
        match = { path, quote };
    }
    return match;
}

async function normalizeCitationPatch(patch, state, verifySource) {
    const cached = new Map();
    const read = path => {
        if (!cached.has(path)) cached.set(path, verifySource(path));
        return cached.get(path);
    };
    try {
        return await normalizeStage(patch.draft, state, read);
    } catch (failure) {
        if (failure.citationIssues) {
            const unresolved = new Set(failure.citationIssues.map(issue => issue.page + '/' + issue.item));
            const before = state.citationDraft.plan, after = failure.citationDraft.plan;
            let reverted = false;
            for (const { page, item, text } of patch.edits) {
                if (!unresolved.has(page + '/' + item)) continue;
                const prior = before.pages[page - 1]?.values[item - 1];
                const replacement = after.pages[page - 1]?.values[item - 1];
                if (!prior || !replacement || prior.text === replacement.text && prior.chart?.number === replacement.chart?.number) continue;
                const use = after.templateUse;
                if (use?.page === page && use.visibleText === replacement.text) use.visibleText = text;
                after.pages[page - 1].values[item - 1] = prior;
                reverted = true;
            }
            // 重新核对撤回的事实修正，同时保留同批已通过的引文。
            if (reverted) {
                try { return await normalizeStage(failure.citationDraft, state, read); }
                catch (rechecked) { failure = rechecked; }
            }
        }
        if (patch.ignored) failure.citationPatchIgnored = patch.ignored;
        throw failure;
    }
}

function reopenReview(state, stage = confirmationStage(state.request)) {
    if (!state.review || stage !== confirmationStage(state.request)) return;
    const approvals = state.review.approvals;
    if (approvals[stage] && state.lastExport?.path) {
        state.deferredExport = state.lastExport.path;
        delete state.deliveryPendingPath;
    }
    delete approvals[stage];
    if (stage === 'design' && state.request.pageStrategy && state.outline) {
        delete state.outline;
        delete state.outlineProduction;
        delete state.lastExport;
    }
    if (stage === 'design' && state.authoringPages) {
        state.authoringPages = { paths: {}, first: 'unwritten' };
    }
    delete state.deliveryReceipt;
    delete state.deliveryReview;
    delete state.reviewDraft;
    delete state.pageReview;
    delete state.pageSources;
    delete state.pageRepair;
    state.confirmedGates = Object.keys(approvals).length;
}

function applyReviewDecision(state, pending, approved) {
    const approvals = state.review.approvals;
    if (pending.stage !== confirmationStage(state.request) || !pending.plan) return false;
    const postingDigest = digest(pending.plan), previous = approvals[pending.stage];
    if (approved && previous?.digest === postingDigest) return false;
    reopenReview(state, pending.stage);
    if (approved) approvals[pending.stage] = { promptId: pending.promptId, digest: postingDigest, plan: pending.plan };
    state.confirmedGates = Object.keys(approvals).length;
    return true;
}

function recordDraftPlan(state, plan) {
    reopenReview(state, 'design');
    state.review.approvals.design = { basis: 'automatic', digest: draftPlanDigest(plan), plan };
}

function restoreDraftTemplateBinding(state) {
    const approval = state.review?.approvals?.design;
    if (state.request.template?.type !== 'runtime' || approval?.basis !== 'automatic'
        || approval.plan?.templateUse || state.installedTemplateProject !== approval.plan?.project
        || !approval.plan?.project || approval.digest !== draftPlanDigest(approval.plan)) return false;
    approval.plan.templateUse = normalizeTemplateUse(state, approval.plan, approval.plan.pages);
    approval.digest = draftPlanDigest(approval.plan);
    return true;
}

// 旧检查点可能仅核过 values。仅识别旧版清单的完整摘要，不接受其他不匹配的回执。
function invalidateLegacyReceipt(state) {
    const receipt = state.deliveryReceipt?.packageCheck;
    const pages = state.review?.approvals?.design?.plan?.pages;
    if (!receipt?.checklistDigest || !state.deliveryReview || state.deliveryReview.templateOnly || state.request.outlinePlan
        || !pages?.some(page => pageItems(page).length > (page.values?.length || 0))) return false;
    const previous = checklistFor({ pages: pages.map(page => ({ title: page.title, values: page.values })) });
    if (receipt.checklistDigest !== digest(previous)) return false;
    delete state.deliveryReceipt;
    if (state.lastExport?.path) state.deliveryPendingPath = state.lastExport.path;
    return true;
}

function approvalIssue(state) {
    const plan = state.review?.approvals?.design?.plan;
    if (!plan) return '';
    const { perPage, total } = checklistLimits(state);
    const counts = (plan.pages || []).map(page => pageItems(page).length);
    if (counts.some(count => count > perPage) || counts.reduce((sum, count) => sum + count, 0) > total) {
        return '原清单的正文和关键数据超出当前执行器的核验容量。';
    }
    if (state.request.draftFirst && !state.request.outlinePlan && plan.pages?.some(page => missingTitleClaims(page).length)) return '原标题中的业务数字仍需核对来源。';
    if (state.request.template?.type === 'runtime' && state.templateSpec) {
        try { normalizeTemplateUse(state, plan, plan.pages); }
        catch (failure) { return failure.message; }
    }
    return '';
}

function exportReview(state, project, templateOnly = false) {
    const missing = nextStage(state);
    if (missing) throw checklistError('请先提交并取得用户对' + labels[missing] + '的明确批准，再执行导出。');
    const approval = state.review.approvals[templateOnly ? 'template' : 'design'];
    const planDigest = approval?.basis === 'automatic' ? draftPlanDigest : digest;
    if (!approval || approval.digest !== planDigest(approval.plan) || approval.plan.project !== project) {
        throw checklistError('导出项目与用户批准的方案不一致，请核对任务目录和确认记录。');
    }
    const issue = approvalIssue(state);
    if (issue) throw checklistError(issue + '请重提最终页面清单。');
    if (state.request.template?.type === 'runtime' && (!state.templateSpec || approval.plan.templateUse?.id !== state.templateSpec.id
        || approval.plan.templateUse.digest !== state.templateSpec.digest)) {
        throw checklistError('请重新提交采用所选模板的最终清单并取得确认，再执行导出。');
    }
    const checklist = templateOnly ? null : checklistFor(approval.plan);
    const templateUse = !templateOnly && normalizeTemplateUse(state, approval.plan, approval.plan.pages);
    return { checklist, checklistDigest: checklist && digest(checklist), ...(templateUse ? { templateUse } : {}) };
}

function verifyReceipt(receipt, expected) {
    if (!expected.checklist) return;
    if (expected.templateUse && receipt?.packageCheck?.templateSpecDigest !== expected.templateUse.digest) {
        throw error('交付文件的模板安装记录与已确认清单不一致，请重新应用模板并导出。', 'PPT_MASTER_CHECKLIST_UNVERIFIED', 422);
    }
    if (receipt?.packageCheck?.checklistDigest !== expected.checklistDigest
        || receipt.packageCheck.slideCount !== expected.checklist.length
        || receipt.packageCheck.checkedPages !== expected.checklist.length
        || receipt.packageCheck.checkedValues !== expected.checklist.reduce((count, page) => count + page[1].length, 0)) {
        throw error('交付回执缺少当前清单的完整核验，请更新 PPT Master 执行服务后继续。', 'PPT_MASTER_CHECKLIST_UNVERIFIED', 422);
    }
    const use = expected.templateUse;
    if (!use) return undefined;
    if (!use.rule) return { styleReview: 'manual' };
    const page = expected.checklist[use.page - 1];
    if (!page || use.visibleText !== page[0] && !page[1].includes(use.visibleText)) {
        throw error('交付缺少模板规则对应页的已核验内容，请重新核对清单。', 'PPT_MASTER_CHECKLIST_UNVERIFIED', 422);
    }
    return { page: use.page, visibleText: use.visibleText, rule: use.rule, styleReview: 'manual' };
}

function pageReviewFor(state, report, checklist) {
    if (!Array.isArray(report?.passedPages) || !Array.isArray(report?.failedPages) || !report.failedPages.length) return null;
    const pageNumbers = [...report.passedPages, ...report.failedPages.map(item => item?.page)];
    if (pageNumbers.length !== checklist.length || new Set(pageNumbers).size !== checklist.length
        || pageNumbers.some(page => !Number.isInteger(page) || page < 1 || page > checklist.length)) return null;
    const pages = state.review?.approvals?.design?.plan?.pages;
    return { passedPages: [...report.passedPages].sort((a, b) => a - b), failedPages: report.failedPages.map(item => {
        const [title, values] = checklist[item.page - 1];
        const missingItems = Array.isArray(item.missingValues) ? [...new Set(item.missingValues)] : [];
        return { page: item.page, title, missingTitle: item.missingTitle === true,
            items: missingItems.filter(index => Number.isInteger(index) && index > 0 && index <= values.length).map(index => {
                const value = values[index - 1], source = pages?.[item.page - 1]?.values?.[index - 1]?.source;
                return { index, text: Array.isArray(value) ? value[0] : value,
                    ...(Array.isArray(value) ? { chart: { series: value[1], category: value[2], number: value[3] } } : {}),
                    ...(source ? { source } : {}) };
            }) };
    }).sort((a, b) => a.page - b.page) };
}

function repairActionAllowed(state, action) {
    const project = state.review.approvals?.design?.plan?.project;
    if (['read', 'read_runtime', 'read_history', 'read_images', 'list'].includes(action.action)) return true;
    if (action.action === 'write') {
        return state.pageRepair.sourceFiles.includes(action.path);
    }
    if (action.action !== 'run') return false;
    if (action.tool === 'project') return ['info', 'page-context', 'page-context-report', 'validate'].includes(action.args?.[0]) && action.args[1] === project;
    if (state.pageRepair.automatic) return false;
    if (!['check_svg', 'export'].includes(action.tool) || action.args?.[0] !== project) return false;
    if (action.tool === 'export') return !action.args.some(arg => arg === '--roundtrip' || arg === '-s' || arg.startsWith('--source'));
    return true;
}

function pageRepairSources(report, project, count) {
    const files = report?.pageSources, prefix = project + '/svg_output/';
    if (!Array.isArray(files) || files.length !== count || new Set(files).size !== count) return null;
    return files.every(file => typeof file === 'string' && file.startsWith(prefix)
        && /^[^/\\:]+\.svg$/.test(file.slice(prefix.length)) && !file.slice(prefix.length).startsWith('.')) ? files : null;
}

function reviewGuidance(state) {
    if (!state.review) return '';
    const stage = nextStage(state);
    if (state.request.draftFirst && !stage) return '当前初稿清单已由宿主校验，请按该清单写入页面并核验导出。对缺少证据的数据保留清单中的待核对文字。';
    const draftGuidance = state.request.draftFirst && stage === 'design'
        ? '此任务先制作初稿。使用 requestInput.kind=confirmation 仅向宿主提交内部清单，宿主会自动校验并推进。每页另在 keyPoints 填写结论及定性正文要点，涉及业务数字的要点放入 values。'
        : '等 Pivot 返回用户批准，无需另起确认服务。';
    const pageCount = stage === 'design' && fixedPageCount(state.request) && state.request.pageCount;
    if (state.citationDraft && state.citationRepair?.length) return '已收齐清单。按 citationRepairEvidence 逐项修复，保留已核实的数据、页序和版式。';
    if (stage === 'design' && state.request.draftFirst && (state.planBatch || pageCount > 6 && state.request.requireOutlineContent)) {
        return '按 planPages 分批登记。每页含标题 title 和正文 keyPoints。业务数字放在 values，逐项填写 text 和 source:{path,quote}，保留原指标、数值、单位和口径。没有数据时填空数组。需要新材料时先按路径读取。';
    }
    return stage
        ? `当前宿主确认协议优先：下一阶段为 ${stage}（${labels[stage]}）。用 requestInput.kind=confirmation、stage=${stage}、question、plan 提交。${draftGuidance} plan 填写 summary，填写实际 project，design 另填顺序 pages:[{title,values:[{text,source?:{path,quote}}]}]。${pageCount ? `完整清单的 pages 必须按顺序含全部 ${pageCount} 页，无关键数据的页面填 values:[]。` : ''}引用材料时先读取实际来源，复制含指标、数字、单位和限定条件的连续原文作 quote，从该引文截取页面实际显示的 text。制作要求仅能佐证其中明确写出的事实。完成清单校验前禁止导出。`
        : '宿主确认阶段：必需阶段均已批准。按已批准的项目与清单继续制作；修改清单须重新提交用户批准。';
}

function reviewRecoveryGuidance(state, code, message) {
    const reason = String(message || '').slice(0, 500);
    if (code === 'PPT_MASTER_ACTION_INVALID' && reason) {
        if (/^同批第 [1-6] 项 list 含不支持的参数。(?:请移除或修正 path。)?请仅提交 action。$/u.test(reason)) {
            return '\n上次文件盘点在执行前被拒绝。' + listGuidance + '如已掌握所需文件，按最近一次项目校验诊断继续修正。';
        }
        if (/^同批第 [1-6] 项 write 含不支持的参数/u.test(reason)) {
            return '\n上次回复在写入前被拒绝。' + reason + writeCorrection + '沿用已保存的清单和有效写入回执，按最近的项目校验结果继续。';
        }
        return '\n上次无效回复未执行。失败原因：' + reason + '\n若保有待修清单，按待核对项提交局部修正；需要重提方案时，提交完整清单。';
    }
    if (code === CITATION_REVIEW_REQUIRED) {
        return '\n上次停在清单引文核对。结合用户补充的原文修正数据项，或按明确的修改要求重提清单。';
    }
    if (code === 'PPT_MASTER_NO_PROGRESS') {
        return '\n上一轮已因反复读取或检查暂停。复用已有文件和回执，读取当前上下文缺少的具体范围，或推进当前阶段的确认、写入、导出。缺少必要事实时提交具体问题。';
    }
    const sourceTargetHint = () => {
        const plan = state.review?.approvals?.design?.plan;
        if (!plan?.pages?.length) return '';
        const failedAction = [...(state.usageDiagnostics || [])].reverse()
            .flatMap(item => item?.turnSummary?.actions || [])
            .find(entry => entry?.pageCheck?.kind === 'source_content' && Number.isInteger(entry.pageCheck.page));
        const pageNumber = failedAction?.pageCheck?.page
            || (state.authoringPages && state.authoringPages.first !== 'passed' ? 1 : 0);
        const target = pageNumber > 0 ? plan.pages[pageNumber - 1] : null;
        if (!target) return '';
        return `\n第 ${pageNumber} 页已登记清单原文：${JSON.stringify({ title: target.title, values: (target.values || []).filter(v => !v.chart).map(v => v.text) })}。请将上述标题和正文原样放入可见 <text> 后重新写入该页 SVG。`;
    };
    if (code === 'PPT_MASTER_PHASE_LIMIT') {
        return '\n当前阶段在有限轮次内未完成。请沿用已有资料、回执和批准内容，直接提交本阶段产出（避免重复通读已读指引）或提出确实需要用户补充的问题。' + sourceTargetHint();
    }
    if (code === 'PPT_MASTER_TOOL_REPEATED_FAILURE') {
        return '\n上次有连续制作工具执行失败。根据最近保存的错误回执修正对应动作。已有成功回执的同批动作无需重做。' + sourceTargetHint();
    }
    if (code === 'PPT_MASTER_DELIVERY_REEXPORT_FAILED' || code === 'PPT_MASTER_OPERATION_FAILED' && require('./delivery-recovery').isStaleExport(reason)) {
        return '\n上次交付的导出回执已失效或复检失败。请修正失败项，按已批准清单重新校验和导出，再提交实际导出的 PPTX。';
    }
    const needsDeliveryRepair = code === 'PPT_MASTER_DELIVERY_REVIEW_REQUIRED'
        || code === 'PPT_MASTER_OPERATION_FAILED' && /^交付(?:第 \d+ 页|页数不符)/.test(reason);
    if (!needsDeliveryRepair) return '';
    const page = /^交付第 (\d+) 页/.exec(reason);
    const expected = page && state.review?.approvals?.design?.plan?.pages[Number(page[1]) - 1];
    const guidance = '\n上次交付核验：' + reason + '\n复用已生成稿件，按已确认清单局部修正，再重新导出和核验。';
    if (!expected) return guidance;
    return guidance + '\n该页已确认内容：' + JSON.stringify({ title: expected.title, values: pageItems(expected).map(value => value.text) })
        + '\n完整标题及文字型关键数据各放在单个可回读的文本对象中，可在同一对象内换行。';
}

function resetCitationRepair(state, { allowRevision = false } = {}) {
    delete state.citationRepairAttempts;
    delete state.citationRepairRequired;
    delete state.citationPause;
    if (allowRevision) {
        state.citationFacts = state.citationFacts?.map(fact => ({ ...fact, allowOmit: true }));
        if (state.citationDraft) {
            state.messages ||= [];
            state.messages.push({ role: 'user', content: JSON.stringify({ unapprovedCitationPlan: state.citationDraft.plan }) });
            delete state.citationDraft;
        }
        delete state.citationRepair;
    }
}

module.exports = { initializeReview, invalidateLegacyReceipt, normalizeStage, normalizeCitationPatch, applyReviewDecision, recordDraftPlan, restoreDraftTemplateBinding, reopenReview, resetCitationRepair, approvalIssue, exportReview, verifyReceipt, pageReviewFor, pageRepairSources, repairActionAllowed, reviewGuidance, reviewRecoveryGuidance, labels };
