'use strict';

const { exportReview } = require('./review-plan');
const { pageItems } = require('./checklist-limits');
const { createPageRenderer } = require('./outline-layout');
const { outlineNotes } = require('./outline-notes');
const { assertReadableOutlineSvg } = require('./outline-readable-svg');
const { firstPageAction } = require('./authoring-pages');
const { managed } = require('./autonomous-production');
const { componentLayout } = require('./outline-visual-contract');

function componentPage(page, index) {
    const number = index + 1;
    const layoutHint = ['steps', 'sequence'].includes(page.layout) ? 'process' : page.layout === 'split' ? 'comparison'
        : page.layout === 'template' && /阶段|进度|工期|里程碑|时间线|实施计划|流程|步骤/u.test(page.title) ? 'process'
        : page.layout === 'template' && /对比|比较|差异|比选/u.test(page.title) ? 'comparison' : '';
    return { id: 'slide_' + String(number).padStart(2, '0'), page: number, title: page.title,
        tableHeadings: (page.values || []).flatMap((value, i) => /^#{1,6}\s/u.test(value.source?.quote || '')
            && /^\|/u.test(page.values[i + 1]?.source?.quote || '') ? [i] : []),
        points: pageItems(page).map(item => item.text), valueCount: page.values?.length || 0, layoutHint };
}

// 新任务沿用已核验的清单、模板和工作区。旧检查点和仅凭保存材料续作的任务不增加模型调用。
function prepareAutonomousOutline(state) {
    const { request, managedProject, engine } = state;
    const approval = state.review?.approvals?.design;
    if (!request.pageStrategy || request.outlinePlan || request.operation !== 'generate' || state.savedSourcesOnly
        || !approval || approval.basis !== 'automatic' || !managedProject || state.pageRepair
        || state.projectPreparation?.components || state.citationFacts?.length) return false;
    if (state.outline) return true;
    if (state.lastExport || state.authoringPages?.lock || state.milestones?.firstPageWrite
        || state.draftCitationIssues?.length && state.projectPreparation
        || engine?.managedProject !== 1 || engine.currentExport !== 1 || engine.deliveryChecklist !== 1
        || !['check_svg', 'project', 'export', ...(request.profile === 'quick' ? [] : ['finalize'])].every(tool => engine.tools?.includes(tool))
        || (request.inputFiles || []).some(file => file.kind !== 'text')
        || approval.plan.pages.some(page => page.layout === 'custom' || page.values.some(value => value.chart))) return false;
    exportReview(state, managedProject);
    state.outline = { title: request.title, digest: approval.digest, pages: approval.plan.pages.map(componentPage),
        template: { id: state.templateSpec?.id, name: state.templateSpec?.name || request.template?.id || '自由设计' },
        productionProfile: request.productionProfile, visualReviewVersion: 1, issues: state.draftCitationIssues || [] };
    return true;
}

function componentOutline(state) {
    const components = state.projectPreparation?.components;
    const approval = state.review?.approvals?.design;
    if (!components || components.manualPage || !approval?.plan || approval.digest !== components.planDigest
        || components.signature !== state.projectPreparation.validation?.signature
        || !approval.plan.pages.every((_, i) => components.pages?.[i + 1] === state.authoringPages?.proofs?.[i + 1]?.digest
            && components.pages?.[i + 1])) return undefined;
    return { pages: approval.plan.pages.map(componentPage), productionProfile: state.request.productionProfile,
        visualReviewVersion: 1, componentPalette: components.design?.palette };
}

function retryComponentOverflow(state, failure) {
    const number = failure.pageNumber;
    const prepared = state.projectPreparation?.components;
    if (!failure.componentOverflow || !Number.isInteger(number) || ![1, 2].includes(prepared?.design?.componentLayoutVersion)
        || prepared.reflow?.[number] || !prepared.pages?.[number] || !componentOutline(state)
        || state.steps + 2 > state.request.maxSteps || state.pageRepair || state.reviewDraft) return false;
    // 只撤销越界页的证明与依赖整稿的回执，保留批准清单、规范锁、讲稿和其余页。
    (prepared.reflow ||= {})[number] = true;
    delete prepared.pages[number];
    delete state.authoringPages.proofs[number];
    delete state.authoringPages.finalCheck;
    delete state.deliveryReceipt;
    delete state.deliveryReview;
    delete state.lastExport;
    delete state.deliveryRetryAttempted;
    return true;
}

// 仅处理模型已为整份模板稿指定组件的情况。原生图表、媒体和特殊制作流程继续由原驱动处理。
function createComponentAuthor() {
    let renderer, currentDesign;
    return async function nextPage(state) {
        const prep = state.projectPreparation, prepared = prep?.components;
        if (!prepared || state.lastExport || state.reviewDraft || state.citationFacts?.length
            || prep.validation?.exitCode !== 0 || prep.validation.signature !== prepared.signature
            || state.review.approvals.design?.digest !== prepared.planDigest) return null;
        const gate = managed(state);
        if (!gate || gate.moreWork || gate.notesPending || gate.finishBlocked) return null;
        const pages = state.review.approvals.design.plan.pages;
        for (const [index, page] of pages.entries()) {
            const number = index + 1;
            const proof = gate.proofs?.[number];
            const data = componentPage(page, index);
            if (prepared.reflow?.[number]) data.reflow = true;
            const id = data.id;
            const path = state.managedProject + '/svg_output/' + id + '.svg';
            const notesPath = state.managedProject + '/notes/' + id + '.md';
            if (proof?.path && proof.path !== path || proof?.failed || !componentLayout(page.layout)) return null;
            if (proof?.pending) return { actions: [firstPageAction(state, path)] };
            if (proof?.passed && gate.noteFiles?.[notesPath]) continue;
            const note = { action: 'write', path: notesPath, text: outlineNotes({}, data) };
            if (proof?.passed) return { actions: [note] };
            if (prepared.manualPage === number || proof) return null;
            if (currentDesign !== prepared.design) {
                renderer = await createPageRenderer(prepared.design);
                currentDesign = prepared.design;
            }
            for (let variant = 0; variant < 3; variant++) {
                try {
                    const text = renderer(data, variant, page.layout);
                    const { warnings } = await assertReadableOutlineSvg(text, { page: { ...page, page: number, values: pageItems(page) },
                        profile: prepared.design.productionProfile, palette: prepared.design.palette, totalPages: pages.length });
                    (prepared.warnings ||= {})[number] = warnings;
                    return { actions: [{ action: 'write', path, text }, firstPageAction(state, path), note], componentPage: number };
                } catch (failure) {
                    if (!failure.code?.startsWith('PPT_MASTER_OUTLINE_')) throw failure;
                }
            }
            // 页面过密时保留已通过页，继续按原清单请求定向设计。
            if (data.reflow) throw Object.assign(require('./runtime').error(
                `第 ${number} 页重排后仍放不下，请精简该页正文或拆页后继续。`, 'PPT_MASTER_OUTLINE_FINAL_REVIEW_REQUIRED', 422), { pageNumber: number });
            prepared.manualPage = number;
            return null;
        }
        return null;
    };
}

module.exports = { prepareAutonomousOutline, createComponentAuthor, componentOutline, retryComponentOverflow };
