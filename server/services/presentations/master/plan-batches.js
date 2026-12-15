'use strict';

const { error } = require('./runtime');
const { normalizeStage } = require('./review-plan');
const { checklistLimits, pageItems } = require('./checklist-limits');
const { normalizeTemplateUse } = require('./template-application');

async function preparePlanBatch(batch, state, verifySource) {
    const invalid = (message, batchIssue = 'stage') => Object.assign(error(message, 'PPT_MASTER_ACTION_INVALID', 422), { batchIssue });
    const saved = state.planBatch;
    if (state.citationDraft && state.citationRepair?.length) throw invalid('已收齐页面，请按待核对项修正引用或提交修正后的完整清单。');
    if (!state.request.draftFirst || state.request.operation === 'create_template' || state.pageRepair || state.review?.approvals?.design
        || !state.review || !batch || typeof batch !== 'object' || Array.isArray(batch)) throw invalid('当前阶段不能分批登记页面清单。');
    const { pages } = batch;
    const offset = batch.offset === undefined ? (saved?.pages.length || 0) : batch.offset;
    const fixed = state.request.operation === 'generate' && ['default', 'quick', 'image_to_pptx'].includes(state.request.profile);
    const pageCount = saved?.pageCount ?? (batch.pageCount === undefined && fixed ? state.request.pageCount : batch.pageCount);
    if (!Number.isSafeInteger(pageCount) || pageCount < 1 || pageCount > 100 || fixed && pageCount !== state.request.pageCount
        || batch.pageCount !== undefined && batch.pageCount !== pageCount || offset !== (saved?.pages.length || 0)
        || !Array.isArray(pages) || !pages.length || pages.length > 6 || offset + pages.length > pageCount) {
        throw invalid('请按已登记的总页数和下一 offset 分批提交，每批 1 至 6 页。', 'range');
    }
    const cleanProject = value => value === undefined ? undefined : String(value).trim().replace(/^\.\//, '').replace(/\/+$/, '');
    const batchProject = cleanProject(batch.project);
    const project = saved?.project ?? (batchProject || state.managedProject);
    const summary = saved?.summary ?? batch.summary;
    if (saved && (batchProject !== undefined && batchProject !== project || batch.summary !== undefined && batch.summary !== summary)) {
        throw invalid('分批登记期间须沿用已登记的项目、页数和方案说明。', 'identity');
    }
    const input = { kind: 'confirmation', stage: 'design', question: '登记页面清单', plan: { project, summary, pages } };
    let normalized;
    try { normalized = (await normalizeStage(input, state, verifySource, { partial: true, pageOffset: offset })).plan; }
    catch (failure) {
        if (!failure.citationIssues || !failure.citationDraft?.plan) throw failure;
        if (failure.citationIssues.some(issue => issue.imagePath && !state.reviewedImageDigests?.includes(issue.imageDigest))) throw failure;
        // 分批只保存候选清单。过早替换成占位符会丢失原值、引文、图表关系和标题语境。
        normalized = failure.citationDraft.plan;
    }
    const combined = [...(saved?.pages || []), ...normalized.pages];
    if (combined.reduce((count, page) => count + pageItems(page).length, 0) > checklistLimits(state).total) throw invalid('分批清单已超过整稿正文和关键数据容量，请减少待提交的条目。', 'capacity');
    const draft = { project: normalized.project, summary: normalized.summary, pageCount, pages: combined };
    if (saved?.issues?.length) draft.issues = saved.issues;
    if (combined.length < pageCount) return { planBatch: draft };
    // 旧检查点只有占位文字，不能还原原值，仍需保留当时的待核对提示。
    const plan = { project, summary, pages: combined };
    const templateUse = normalizeTemplateUse(state, batch, combined);
    if (templateUse) plan.templateUse = templateUse;
    try {
        const compiled = await normalizeStage({ ...input, plan }, state, verifySource, { partial: true, trustedPlaceholders: draft.issues });
        if (templateUse) compiled.plan.templateUse = templateUse;
        return { requestInput: { kind: input.kind, question: input.question, context: compiled.plan.summary, ...compiled }, batchIssues: draft.issues || [] };
    } catch (failure) {
        if (failure.citationDraft) {
            if (templateUse) failure.citationDraft.plan.templateUse = templateUse;
            failure.completedBatch = true;
        }
        throw failure;
    }
}

function batchGuidance(state) {
    if (!state.request.draftFirst || state.request.operation === 'create_template' || state.review?.approvals?.design || state.citationDraft) return '';
    const count = state.planBatch?.pages.length || 0;
    const total = state.planBatch?.pageCount || state.request.pageCount;
    const size = Math.min(4, total - count);
    if (count || total > 6 && state.request.requireOutlineContent) {
        const titles = state.planBatch?.pages.map(page => page.title);
        return (titles?.length ? '已登记的标题按页序为 ' + JSON.stringify(titles) + '。不要重复这些页面。' : '')
            + '本轮优先分批提交清单，已收集 ' + count + '/' + total + ' 页。只提交第 ' + (count + 1) + ' 至 ' + (count + size)
            + ' 页。不要同时提交 requestInput 或 actions。宿主合并后复核全部页。格式为 ' + JSON.stringify({
                planPages: { offset: count, ...(!count ? { pageCount: total, project: state.managedProject, summary: '简要说明' } : {}),
                    pages: [{ title: '本页标题', keyPoints: ['本页定性要点'], layout: 'template', values: [] }] }
            });
    }
    return '长清单可只提交 planPages:{offset:0,pageCount,project,summary,pages}，每批 1 至 6 页。后续只填 offset 与 pages，全部齐页后宿主合并。';
}

// 仅接收缺正文页面的补丁。原清单、标题、引文和已核实页面由宿主持有，合并后仍走完整校验。
function patchMissingBody(output, repair) {
    if (!Object.hasOwn(output, 'repairBody')) return output;
    const rows = output.repairBody;
    if (!repair || Object.keys(output).length !== 1 || !Array.isArray(rows) || rows.length !== repair.missingBody.length
        || new Set(rows.map(row => row?.page)).size !== rows.length
        || rows.some(row => !repair.missingBody.includes(row?.page) || !Array.isArray(row.keyPoints)
            || Object.keys(row).some(key => !['page', 'keyPoints'].includes(key)))) {
        throw error('请只为指定页补充正文要点。', 'PPT_MASTER_ACTION_INVALID', 422);
    }
    const turn = globalThis.structuredClone(repair.turn);
    const pages = (turn.planPages || turn.requestInput.plan).pages;
    for (const row of rows) pages[row.page - repair.pageOffset - 1].keyPoints = row.keyPoints;
    return turn;
}

module.exports = { preparePlanBatch, batchGuidance, patchMissingBody };
