'use strict';

const { pageItems } = require('./checklist-limits');
const { createPageRenderer } = require('./outline-layout');
const { outlineNotes } = require('./outline-notes');
const { assertReadableOutlineSvg } = require('./outline-readable-svg');
const { firstPageAction } = require('./authoring-pages');
const { managed } = require('./autonomous-production');
const { componentLayout } = require('./outline-visual-contract');

function componentPage(page, index) {
    const number = index + 1;
    return { id: 'slide_' + String(number).padStart(2, '0'), page: number, title: page.title,
        points: pageItems(page).map(item => item.text), layoutHint: '' };
}

function componentOutline(state) {
    const components = state.projectPreparation?.components;
    const approval = state.review?.approvals?.design;
    if (!components || components.manualPage || !approval?.plan || approval.digest !== components.planDigest
        || components.signature !== state.projectPreparation.validation?.signature
        || !approval.plan.pages.every((_, i) => components.pages?.[i + 1] === state.authoringPages?.proofs?.[i + 1]?.digest
            && components.pages?.[i + 1])) return undefined;
    return { pages: approval.plan.pages.map(componentPage), productionProfile: state.request.productionProfile };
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
                    await assertReadableOutlineSvg(text, { page: { ...page, page: number, values: pageItems(page) },
                        profile: prepared.design.productionProfile, palette: prepared.design.palette, totalPages: pages.length });
                    return { actions: [{ action: 'write', path, text }, firstPageAction(state, path), note], componentPage: number };
                } catch (failure) {
                    if (!failure.code?.startsWith('PPT_MASTER_OUTLINE_')) throw failure;
                }
            }
            // 页面过密时保留已通过页，继续按原清单请求定向设计。
            prepared.manualPage = number;
            return null;
        }
        return null;
    };
}

module.exports = { createComponentAuthor, componentOutline };
