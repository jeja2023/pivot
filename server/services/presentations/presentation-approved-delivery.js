'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { normalizePresentation, presentationError } = require('./presentation-schema');
const { approvedParagraphs } = require('./presentation-outline-layout');
const { applyTemplateLayoutLayers, applyTemplateBrandControls } = require('./presentation-template-reflow');
const { adaptEditorialTemplateForTone } = require('./presentation-editorial-templates');
const { outlineNotes } = require('./outline/outline-notes');
const { read, assertApprovedOutlineEvidence } = require('./outline/outline-plans');

function reject(page, reason) {
    throw presentationError((page ? '第 ' + page + ' 页' : '文稿') + reason + '。请核对已确认大纲后重新交付。', 422, 'PRESENTATION_APPROVAL_MISMATCH');
}

function decorations(slide) {
    return slide.elements.filter(item => /^pivot(?:Template|Brand)_/.test(item.id))
        .map(({ id, type, visible, content, assetRef, x, y, width, height }) => ({ id, type, visible, content, assetRef, x, y, width, height }));
}

function checkContent(content, generation, plan, template) {
    if (plan.issues?.length) reject(plan.issues[0].page, '仍有待核对的资料或图表');
    const expectedIds = generation.roster?.flatMap(item => generation.pages[item.id] || []);
    if (expectedIds && !same(expectedIds, content.slides.map(slide => slide.id))) reject(0, '页序与确认记录不一致');
    if (content.title !== plan.title || generation.native.digest !== plan.digest) reject(0, '标题或确认版本已变化');
    if (!template || content.template.id !== template.id || content.template.version !== template.version
        || template.snapshotDigest !== generation.templateDigest || content.template.snapshotDigest !== template.snapshotDigest) reject(0, '模板版本已变化');
    const identifiers = item => [item.id, item.title, item.type, item.locator, item.digest, item.excerpt, item.excerptTruncated];
    if (!same(content.sources.map(identifiers), plan.materials.map(identifiers))) reject(0, '来源已变化');
    const active = adaptEditorialTemplateForTone(template, plan.productionProfile?.colorTone);
    const reference = normalizePresentation(applyTemplateBrandControls(applyTemplateLayoutLayers(content, active), active));
    let position = 0;
    for (const [index, page] of plan.pages.entries()) {
        const id = 'outline_page_' + (index + 1);
        const ids = generation.pages[id], parts = generation.native.parts[id];
        if (!ids?.length || ids.length !== parts?.length) reject(index + 1, '缺少已确认的分页记录');
        if (ids.length > 1 && !generation.native.pagination) reject(index + 1, '拆分未确认');
        const refs = [...new Set([...page.sourceRefs, ...plan.evidence.filter(item => item.page === index + 1).map(item => item.sourceId),
            ...(page.chart ? [page.chart.sourceId] : [])])];
        let point = 0;
        for (const [part, slideId] of ids.entries()) {
            const slide = content.slides[position], number = position + 1;
            if (slide?.id !== slideId || slideId !== 'native_' + (index + 1) + '_' + (part + 1)) reject(number, '放映顺序与确认记录不一致');
            const expected = reference.slides[position++];
            if (expected.layoutId !== slide.layoutId || !same(decorations(slide), decorations(expected))
                || !same(slide.background, expected.background)) reject(number, '母版或固定标识与模板不一致');
            const items = slide.elements.filter(item => !/^pivot(?:Template|Brand)_/.test(item.id));
            if (items.filter(item => item.type === 'diagram').length > 1 || items.some(item => item.type === 'diagram')
                && items.some(item => item.id !== 'title' && item.type !== 'diagram')) reject(number, '图解对象与正文不匹配');
            if (items.some(item => !item.visible || !['text', 'chart', 'diagram'].includes(item.type) || !same(item.sourceRefs, refs)
                || item.type === 'text' && item.style.fontSize < (plan.productionProfile?.minimumBodyFontPt || 9) / 0.75
                || (item.type === 'diagram' && (item.graph || slide.layoutId !== 'design-process'
                    || require('./presentation-outline-layout').diagramKind(page, index) !== item.diagramType)))
                || !same(slide.sourceRefs, refs)) reject(number, '对象或来源与大纲不一致');
            if (items.find(item => item.id === 'title')?.content?.text !== page.title
                || !same(approvedParagraphs(slide), page.points.slice(point, point + parts[part]))) reject(number, '标题或正文有变动');
            point += parts[part];
            if (slide.speakerNotes !== (part ? '' : outlineNotes(plan, page).trim())) reject(number, '讲稿或来源说明有变动');
            const charts = items.filter(item => item.type === 'chart');
            const chart = !part && page.chart;
            if (charts.length !== (chart ? 1 : 0)) reject(number, '原生图表数量不一致');
            if (chart) {
                const { measure, unit } = chart, displayName = measure + '（' + unit + '）';
                const element = charts[0];
                const expectedType = chart.type === 'column' ? 'bar' : chart.type;
                const expectedHoriz = chart.type === 'bar' ? 'horizontal' : undefined;
                const actualHoriz = element.options?.barOrientation;
                if (element.chartType !== expectedType
                    || (expectedHoriz && actualHoriz && actualHoriz !== expectedHoriz)
                    || element.title !== displayName || !same(element.data, { columns: ['类别', displayName],
                        metric: { measure, unit, displayName }, rows: chart.rows.map(row => [row.label, Number(row.value)]) })) {
                    reject(number, '图表的指标、单位、类别或数值有变动');
                }
            }
        }
        if (point !== page.points.length) reject(index + 1, '未完整保留原文');
    }
    if (position !== content.slides.length) reject(0, '含未确认的页面');
}

async function verifyApprovedDelivery(user, generation, content, format, options) {
    if (!generation?.native || !['pptx', 'pdf', 'html'].includes(format)) return;
    const { planId, digest } = generation.native;
    const plan = await read(user, planId, 1, digest);
    assertApprovedOutlineEvidence(plan);
    const template = await require('./presentation-service').resolveTemplateVersionForUser(user,
        content.template.id, content.template.version, { forCreation: true });
    checkContent(content, generation, plan, template);
    if ((format === 'pptx' && !options.includeNotes) || (!options.showSourceRefs && content.sources.length)) {
        throw presentationError('正式交付需要保留来源与 PPTX 讲稿，请在导出选项中启用。', 422, 'PRESENTATION_APPROVAL_OPTIONS');
    }
    return { generation, plan, template, content };
}

async function checkReadability(content, options) {
    const review = await require('./presentation-render-quality').runRenderedPresentationQuality(content, { ...options, measureAllText: true });
    for (const issue of review.issues) {
        const index = content.slides.findIndex(slide => slide.id === issue.slideId);
        const slide = content.slides[index];
        if (issue.level === 'blocking' && (issue.code !== 'TEXT_OVERFLOW'
            || slide?.elements.find(item => item.id === issue.elementId)?.locked)) reject(index + 1, issue.message);
        if (!slide) continue;
        if (issue.code === 'ELEMENT_OVERLAP') {
            const objects = issue.elementId.split(',').map(id => slide.elements.find(element => element.id === id));
            if (objects.every(item => item && !['shape'].includes(item.type))) reject(index + 1, '正文与其他对象严重重叠');
        }
        if (issue.code === 'LOW_CONTRAST' || issue.code === 'TEXT_TOO_SMALL') {
            const element = slide.elements.find(item => item.id === issue.elementId);
            const colors = require('../../../client/chat/presentation-colors');
            if (element && !element.locked && (element.style.fontSize < 12
                || colors.contrast(element.style.color, colors.textBackground(slide, element)) < 1.5)) reject(index + 1, '文字过小或对比度过低');
        }
    }
}

async function assertDownloadAccess(user, rendition) {
    const { queryOne } = require('../../db/client');
    const entry = await queryOne(`SELECT d.client_id, d.generation_json->'native'->>'planId' AS plan_id, e.checks_json
        FROM presentation_exports e JOIN presentation_documents d ON d.id=e.presentation_id
        WHERE e.rendition_id=? AND d.tenant_id=? AND d.owner_user_id=? AND d.deleted_at IS NULL AND e.status='ready' LIMIT 1`,
    [rendition.id, rendition.tenant_id, user.id]);
    if (!entry) throw presentationError('当前交付记录无权访问，请重新打开文稿。', 403);
    const service = require('./presentation-service');
    const row = await service.getPresentationRow(user, entry.client_id, { includeContent: true });
    service.assertPresentationOwnerOrAdmin(user, row);
    const snapshotPlanId = entry.checks_json?.planId || entry.plan_id || '';
    const snapshotPlanDigest = entry.checks_json?.planDigest || row.generation_json?.native?.digest || '';
    if (snapshotPlanId) {
        if (!snapshotPlanDigest) throw presentationError('缺少已确认大纲快照摘要，请重新导出后再下载。', 409);
        await read(user, snapshotPlanId, 1, snapshotPlanDigest);
        if (['pptx', 'pdf', 'html'].includes(rendition.format) && entry.checks_json?.approved !== true) {
            throw presentationError('此版本尚未完成交付核验。', 409);
        }
    }
    // 旧版下载复核生成文件时的来源和素材，不用当前页内容替代旧版本。
    const { buffer } = await require('../agent-artifact-cas').readBuffer({ ref: rendition.ir_ref, tenantId: rendition.tenant_id, userId: user.id, tenantScoped: true });
    const snapshot = JSON.parse(buffer.toString('utf8'));
    if (require('./presentation-schema').computePresentationDigest(snapshot) !== rendition.ir_digest) reject(0, '交付快照摘要无效');
    await require('./presentation-analysis-sources').assertAnalysisSources(snapshot, user);
    if (snapshotPlanId) {
        const template = await service.resolveTemplateVersionForUser(user, snapshot.template.id, snapshot.template.version, { forCreation: true });
        if (!template || template.snapshotDigest !== snapshot.template.snapshotDigest) reject(0, '模板已不可用');
    }
    await service.assertPresentationAssetOwnership(user, snapshot, { trustedRefs: require('./presentation-schema').collectPresentationAssetRefs(snapshot) });
}

module.exports = { verifyApprovedDelivery, checkContent, checkReadability, assertDownloadAccess };
