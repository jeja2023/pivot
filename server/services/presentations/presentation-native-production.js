'use strict';

const { sha256 } = require('./presentation-evidence');
const { canonicalJson } = require('../canonical-json');
const { presentationError } = require('./presentation-schema');
const { confirmedRoster } = require('./presentation-generation-coverage');
const { standardOutline, read, assertApprovedOutlineEvidence } = require('./outline/outline-plans');
const { compilePage, templateCapabilities } = require('./presentation-outline-layout');
const drafts = require('./presentation-generation-drafts');
const service = require('./presentation-service');
const { recordPresentationOutcome } = require('./presentation-metrics');

async function resolveTemplate(user, plan, request) {
    if (plan.deliveryMode === 'native' && (request.templateId !== plan.standardTemplateId || request.templateVersion !== plan.standardTemplateVersion)) {
        throw presentationError('模板与已确认版本不一致，请重新打开大纲核对。', 409, 'PRESENTATION_APPROVAL_MISMATCH');
    }
    const template = await service.resolveTemplateVersionForUser(user, request.templateId, request.templateVersion, { forCreation: true });
    const capabilities = templateCapabilities(template?.definition);
    if (!template || template.id !== request.templateId || !capabilities.supported || (!capabilities.charts && plan.pages.some(page => page.chart))) {
        throw presentationError('当前模板不可用或缺少所需占位符。请预览并选择支持原生排版的模板。', 422, 'PRESENTATION_NATIVE_TEMPLATE');
    }
    return template;
}

async function produce(user, request, hooks) {
    const { signal, progress, guard } = hooks;
    const plan = await read(user, request.planId, 1, request.digest);
    assertApprovedOutlineEvidence(plan);
    await progress({ phase: 'template' });
    const template = await resolveTemplate(user, plan, request);
    const { id: templateId, version: templateVersion, snapshotDigest } = template;
    const id = 'pptgen_' + sha256(canonicalJson([user.id, plan.id, plan.digest, templateId, templateVersion, snapshotDigest])).slice(0, 32);
    const outline = standardOutline(plan), roster = confirmedRoster(outline);
    const generation = await drafts.startPlan(user, id, { title: plan.title, outline, template, templateId, templateVersion,
        instruction: plan.digest, productionProfile: plan.productionProfile }, roster);
    if (generation.native && generation.native.planId !== plan.id) throw presentationError('大纲已变化，请重新确认。', 409);
    generation.native ||= { planId: plan.id, digest: plan.digest, issues: plan.issues.length, parts: {} };
    const acceptedPagination = request.pagination || generation.native.pagination;
    const pending = drafts.selectPending(roster, generation);
    const compiled = [], failures = [], warnings = [];
    const pageMap = roster.map(page => ({ title: page.title, id: page.outlinePageId, count: generation.pages[page.outlinePageId]?.length || 0 }));
    for (const page of pending) {
        const index = roster.indexOf(page);
        signal.throwIfAborted();
        await progress({ phase: 'layout', page: index + 1, total: roster.length });
        try {
            const item = await compilePage(plan, index, template, { signal });
            compiled.push(item);
            warnings.push(...item.warnings);
            pageMap[index].count = item.content.slides.length;
        } catch (error) {
            signal.throwIfAborted();
            if (!error.expose || error.status >= 500) throw error;
            failures.push({ page: index + 1, message: error.message.slice(0, 240) });
            recordPresentationOutcome('layout', { outcome: 'failed', source: 'native' });
        }
    }
    const total = pageMap.reduce((sum, item) => sum + item.count, 0);
    if (!total || total > 60) throw presentationError(failures[0]?.message || '分页后超过六十页，请精简内容。', 422, 'PRESENTATION_DESIGN_CAPACITY');
    const pagination = sha256(canonicalJson([id, pageMap]));
    if (compiled.some(item => item.content.slides.length > 1) && acceptedPagination !== pagination) {
        return { status: 'confirm', pagination, pageMap, total, warnings, failures };
    }
    generation.native.failures = failures;
    if (acceptedPagination === pagination) generation.native.pagination = pagination;
    let current;
    for (let start = 0; start < compiled.length; start += 4) {
        await progress({ phase: 'write', completed: roster.length - pending.length + start, total: roster.length });
        current = await drafts.saveGeneratedBatch(user, id, generation, compiled.slice(start, start + 4), { signal, guard });
    }
    current ||= await service.getPresentation(user, id);
    if (!current || current.template.snapshotDigest !== snapshotDigest) throw presentationError('草稿或模板有变化，请重新打开后继续。', 409);
    return { draftId: id, status: current.generation.pending.length ? 'partial' : plan.issues.length ? 'review' : 'complete',
        completed: current.generation.completed, completedAt: current.generation.native.completedAt, total: roster.length, failures, warnings, pageMap,
        baseVersion: current.version, baseDigest: current.contentDigest };
}

module.exports = { produce };
