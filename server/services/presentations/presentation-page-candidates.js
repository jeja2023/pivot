'use strict';

const Zip = require('jszip');
const { sha256 } = require('./presentation-evidence');
const { canonicalJson } = require('../canonical-json');
const { NS, parse: parsePptxXml, all, text, compact, objectRecords } = require('./presentation-pptx-xml');
const { normalizePresentation, presentationError } = require('./presentation-schema');
const { applyTemplateLayoutLayers, applyTemplateBrandControls } = require('./presentation-template-reflow');
const { adaptEditorialTemplateForTone } = require('./presentation-editorial-templates');
const { verifyPage, applyProposal } = require('./presentation-free-layout');
const { checkContent, checkReadability } = require('./presentation-approved-delivery');
const { compilePage, diagramKind } = require('./presentation-outline-layout');
const service = require('./presentation-service');
const plans = require('./master/outline-plans');
const tasks = require('./master/tasks');

const stale = () => presentationError('原页、主题、来源或版本已变化，请保存最新内容后重新生成。', 409, 'PRESENTATION_CANDIDATE_STALE');
const unsupported = () => presentationError('设计含无法无损映射的对象，请单独预览，原页已保留。', 422, 'PRESENTATION_CANDIDATE_PREVIEW_ONLY');

function singlePage(plan, index) {
    const page = plan.pages[index];
    if (!page) throw stale();
    const evidence = plan.evidence.filter(item => item.page === index + 1).map(item => ({ ...item, page: 1 }));
    const refs = new Set([...page.sourceRefs, page.chart?.sourceId, ...evidence.map(item => item.sourceId)]);
    return { ...plan, title: page.title, pages: [{ ...page, page: 1 }], evidence,
        sources: (plan.sources || []).filter(source => refs.has(source.id)),
        issues: plan.issues.filter(item => item.page === index + 1).map(item => ({ ...item, page: 1 })) };
}

// 仅取原生对象的几何信息。文字、图表数据、主题和来源始终沿用文稿中的可编辑对象。
async function mappedSlide(buffer, canvas, slide) {
    const zip = await Zip.loadAsync(buffer);
    const presentation = parsePptxXml(await zip.file('ppt/presentation.xml').async('string'));
    if (all(presentation, NS.p, 'sldId').length !== 1) throw unsupported();
    const size = all(presentation, NS.p, 'sldSz')[0];
    const document = parsePptxXml(await zip.file('ppt/slides/slide1.xml').async('string'));
    const records = objectRecords(document);
    if (records.some(item => ['pic', 'grpSp', 'cxnSp'].includes(item.kind))) throw unsupported();
    const available = records.filter(item => compact(text(item.node)) || item.kind === 'graphicFrame');
    const patches = [];
    for (const item of slide.elements.filter(element => !element.locked && element.visible)) {
        if (!['text', 'chart'].includes(item.type)) throw unsupported();
        const found = available.filter(record => item.type === 'text' ? record.kind === 'sp'
            && compact(text(record.node)) === compact(item.content.text) : all(record.node, NS.c, 'chart').length);
        if (found.length !== 1) throw unsupported();
        if (item.type === 'chart') {
            const measure = item.data.metric?.measure;
            const chart = { ...item, data: { ...item.data, columns: ['类别', measure] } };
            const issues = await require('./presentation-pptx-charts').inspectNativeChart(zip, 'ppt/slides/slide1.xml', found[0], chart, new Map());
            if (!measure || issues.length) throw unsupported();
        }
        available.splice(available.indexOf(found[0]), 1);
        const node = found[0].node;
        const transform = all(node, NS.a, 'xfrm')[0] || all(node, NS.p, 'xfrm')[0];
        if (!transform || Number(transform.getAttribute('rot'))) throw unsupported();
        const offset = all(transform, NS.a, 'off')[0], extent = all(transform, NS.a, 'ext')[0];
        if (!offset || !extent || !size) throw unsupported();
        const scaleX = canvas.width / Number(size.getAttribute('cx')), scaleY = canvas.height / Number(size.getAttribute('cy'));
        patches.push({ id: item.id, x: Number(offset.getAttribute('x')) * scaleX, y: Number(offset.getAttribute('y')) * scaleY,
            width: Number(extent.getAttribute('cx')) * scaleX, height: Number(extent.getAttribute('cy')) * scaleY });
    }
    if (available.length) throw unsupported();
    return applyProposal(JSON.stringify({ variants: [{ slide: { elements: patches } }] }), slide, canvas).candidate.slide;
}

async function pageCandidate(user, id, body, signal = AbortSignal.timeout(60000)) {
    signal.throwIfAborted();
    const { action, slideId, baseVersion, baseDigest, variant, taskId } = body;
    if (!['start', 'preview', 'apply', 'undo', 'recheck'].includes(action) || typeof slideId !== 'string' || slideId.length > 96
        || !Number.isSafeInteger(baseVersion) || !/^[a-f0-9]{64}$/u.test(baseDigest || '')
        || (taskId !== undefined && !/^tooltask_[\w-]{32}$/u.test(taskId))
        || (variant !== undefined && !['title-content', 'two-column', 'three-card', 'diagram', 'auto'].includes(variant))) {
        throw presentationError('请选择有效页面、版本和版式。');
    }
    const row = await service.getPresentationRow(user, id, { includeContent: true });
    service.assertPresentationOwnerOrAdmin(user, row);
    const current = service.toPublicPresentation(row, { includeContent: true });
    const canvas = current.content, generation = row.generation_json;
    const original = canvas.slides.find(slide => slide.id === slideId);
    if (!original || !generation?.native || current.version !== baseVersion || current.contentDigest !== baseDigest
        || (action !== 'recheck' && (current.generation.pending.length || original.review.status === 'approved'))) throw stale();
    const { planId, digest, undo } = generation.native;
    const plan = await plans.read(user, planId, 1, digest);
    if (action === 'recheck') return { outline: require('./presentation-outline-layout').revisedOutline(plan, canvas, generation) };
    plans.assertApprovedOutlineEvidence(plan);
    const template = await service.resolveTemplateVersionForUser(user, current.template.id, current.template.version, { forCreation: true });
    checkContent(canvas, generation, plan, template);
    const index = generation.roster.findIndex(page => generation.pages[page.id]?.includes(slideId));
    if (index < 0 || generation.pages[generation.roster[index].id].length !== 1) {
        throw presentationError('拆分页请先在大纲中调整内容，原页已保留。', 422);
    }
    const origin = { index, presentationId: current.id, slideId, baseVersion, baseDigest };
    if (action === 'start') return { task: await tasks.startOutline(user, planId, { revision: 1, digest }, origin) };
    let slide;
    if (action === 'undo') {
        if (undo?.slide.id !== slideId || undo.version !== current.version || undo.digest !== baseDigest) throw stale();
        slide = undo.slide;
    } else if (taskId) {
        const { candidate, rendition } = await tasks.candidateSource(user, taskId);
        if (canonicalJson(origin) !== canonicalJson(candidate)) throw stale();
        const { buffer } = await require('../agent-artifact-cas').readBuffer({ ref: rendition.storage_ref,
            tenantId: rendition.tenant_id, userId: user.id, tenantScoped: true });
        if (sha256(buffer) !== rendition.content_digest) throw stale();
        try { slide = await mappedSlide(buffer, canvas, original); }
        catch (_) { throw unsupported(); }
    } else if (variant === 'diagram') {
        const page = plan.pages[index];
        const diagramType = diagramKind(page, index);
        if (!diagramType || !template.definition.layouts.some(layout => layout.id === 'design-process')) {
            throw presentationError('请先在大纲中明确流程、循环、层级或关联关系，并选用支持图解的模板。', 422);
        }
        const title = original.elements.find(item => item.id === 'title');
        slide = { ...original, layoutId: 'design-process', elements: [title,
            { id: 'diagram', type: 'diagram', diagramType, sourceRefs: original.sourceRefs, items: page.points,
                x: 88, y: 224, width: canvas.width - 176, height: 400, style: { fill: canvas.theme.colors.background,
                    textColor: canvas.theme.colors.text, stroke: canvas.theme.colors.primary,
                    fontSize: Math.max(24, Math.ceil((plan.productionProfile?.minimumBodyFontPt || 18) / 0.75)) } }] };
    } else {
        if (plan.pages[index].chart && variant !== 'auto') throw presentationError('请选择保留原生图表的自动版式。', 422);
        const compiled = await compilePage(plan, index, template, { signal, variant: variant === 'auto' ? undefined : variant });
        if (compiled.content.slides.length !== 1) throw unsupported();
        slide = compiled.content.slides[0];
    }
    const active = adaptEditorialTemplateForTone(template, plan.productionProfile?.colorTone);
    const replacement = { ...slide, id: original.id, index: original.index, review: original.review };
    const draft = { ...canvas, slides: canvas.slides.map(item => item === original ? replacement : item) };
    const content = normalizePresentation(applyTemplateBrandControls(applyTemplateLayoutLayers(draft, active), active));
    checkContent(content, generation, plan, template);
    const page = content.slides[original.index];
    const assets = await service.resolvePresentationAssets(user, content, { presentationId: current.id });
    const assetResolver = async ref => assets.get(ref) || null;
    await checkReadability({ ...content, slides: [page] }, { signal, assetResolver });
    const signature = sha256(canonicalJson([origin, taskId || '', page]));
    if (action === 'preview') {
        const before = await verifyPage(canvas, original, assetResolver, signal);
        const after = await verifyPage(content, page, assetResolver, signal);
        if (!before.preview || !after.preview) throw unsupported();
        return { signature, original: before.preview, candidate: after.preview };
    }
    if (action === 'apply' && body.signature !== signature) throw stale();
    signal.throwIfAborted();
    const saved = await service.savePresentationContent(user, current.id, { baseVersion, baseDigest, content,
        note: action === 'undo' ? '撤销单页换版' : '采纳单页候选' }, { signal, expectedContentDigest: baseDigest,
        candidate: { original, undo: action === 'undo' } });
    return { version: saved.version, digest: saved.contentDigest };
}

module.exports = { pageCandidate, singlePage, mappedSlide };
