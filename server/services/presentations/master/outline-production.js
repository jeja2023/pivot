'use strict';

const runtime = require('./runtime');
const { sha256 } = require('../presentation-evidence');
const { canonicalJson } = require('../../canonical-json');
const { runtimeTemplate } = require('../presentation-template-catalog');
const { prepareManagedProject } = require('./workflow-progress');
const { loadTemplateSpec, installTemplate } = require('./template-application');
const { recordDraftPlan, exportReview, verifyReceipt, pageReviewFor, pageRepairSources } = require('./review-plan');
const { inspectPageSource } = require('./authoring-pages');
const { checkIssues } = require('./repair-check-diagnostics');
const { projectValidationDetails } = require('./project-validation-diagnostics');
const { sourceBundleLimit } = require('./delivery');
const { markMilestone } = require('./milestones');
const { deliverWithRecovery } = require('./delivery-recovery');
const { designFromSpec, projectFiles, createPageRenderer, slidePath } = require('./outline-layout');

const ATTEMPTS_PER_RUN = 3;
const MAX_ATTEMPTS = ATTEMPTS_PER_RUN * 2;
const temporaryServiceErrors = new Set(['PPT_SERVICE_TIMEOUT', 'PPT_SERVICE_UNAVAILABLE', 'PPT_SERVICE_BUSY']);

function pageContract(page, project, outline, templateSpec) {
    const contract = { id: page.id, page: page.page, title: page.title, values: page.points.map(text => ({ text })),
        layoutHint: page.layoutHint, path: slidePath(project, page.page), outlineDigest: outline.digest, templateDigest: templateSpec.digest };
    return { ...contract, digest: sha256(canonicalJson(contract)) };
}

async function driveOutline(user, id, state, hooks, deps = {}) {
    const execute = async action => {
        await hooks.ensureCurrent();
        return (deps.execute || runtime.execute)(user, id, action, hooks);
    };
    const report = (phase, message) => hooks.checkpoint(state, { phase, message });
    const requireTool = async (tool, args, code, message) => {
        const result = await execute({ action: 'run', tool, args });
        if (result.exitCode !== 0) throw runtime.error(message, code, 422);
        return result;
    };
    const writeProjectFile = async (path, text) => {
        const digest = sha256(text);
        const result = await execute({ action: 'write', path, text });
        if (result.path !== path || result.sha256 !== digest) {
            throw runtime.error('文件写入回执与预期不符。', 'PPT_MASTER_OUTLINE_WRITE_UNVERIFIED', 422);
        }
        return result;
    };
    const outline = state.outline;
    if (!outline?.pages?.length || outline.digest !== state.request.outlinePlan.digest) {
        throw runtime.error('当前任务的已确认大纲无法核对。', 'PPT_MASTER_OUTLINE_CHANGED', 409);
    }
    state.messages ||= [];
    const production = state.outlineProduction ||= { pages: [], projectReady: false };
    const health = await execute({ action: 'health' });
    if (health.status !== 'ready' || health.managedProject !== 1 || health.currentExport !== 1 || health.deliveryChecklist !== 1
        || !['write', 'run'].every(action => !health.actions || health.actions.includes(action))) {
        throw runtime.error('制作服务尚未具备按大纲制作所需能力，请更新服务或生成可编辑初稿。', 'PPT_MASTER_OUTLINE_ENGINE_UNAVAILABLE', 503);
    }
    state.engine = health;
    if (state.templateSpec && state.templateSpec.id !== state.request.template.id) {
        throw runtime.error('制作检查点的模板与任务不一致。', 'PPT_MASTER_OUTLINE_TEMPLATE_INVALID', 409);
    }
    if (!production.projectReady) {
        await report('preparing', '正在准备模板和项目规范。');
        if (production.projectError) throw runtime.error(production.projectError, 'PPT_MASTER_OUTLINE_PROJECT_INVALID', 422);
        try {
            await prepareManagedProject(state, execute);
            const template = runtimeTemplate(state.request.template.id);
            if (!template || template.version !== state.request.outlinePlan.templateVersion) {
                throw runtime.error('模板版本已变化，请重新选择模板。', 'PPT_MASTER_OUTLINE_TEMPLATE_INVALID', 422);
            }
            const exists = health.selectedTemplateRecovery !== 1 && (await execute({ action: 'list' })).files?.some(item => item.path.startsWith('selected-template/'));
            if (!exists) await execute({ action: 'copy_template', source: template.path, path: 'selected-template',
                ...(health.selectedTemplateRecovery === 1 ? { ensureSelectedTemplate: true } : {}) });
            const checked = await execute({ action: 'validate_template', path: 'selected-template', kind: template.kind });
            if (checked.exitCode !== 0) throw runtime.error('所选模板未通过项目校验，请重新选择。', 'PPT_MASTER_OUTLINE_TEMPLATE_INVALID', 422);
            await loadTemplateSpec(state, execute);
            await installTemplate(state, state.managedProject, execute);
            production.design = designFromSpec(state.templateSpec.text);
            const project = state.managedProject;
            for (const [name, content] of Object.entries(projectFiles(outline, production.design))) {
                await writeProjectFile(project + '/' + name, content);
            }
            const validation = await execute({ action: 'run', tool: 'project', args: ['validate', project] });
            if (validation.exitCode !== 0) {
                const details = projectValidationDetails(validation);
                throw runtime.error('项目规范未通过校验。' + details.join('。').slice(0, 600), 'PPT_MASTER_OUTLINE_PROJECT_INVALID', 422);
            }
            const pages = outline.pages.map(page => pageContract(page, project, outline, state.templateSpec));
            recordDraftPlan(state, { project, summary: outline.title, pages,
                templateUse: { id: state.templateSpec.id, digest: state.templateSpec.digest } });
            production.pages = pages.map(contract => ({ contract, status: 'pending', attempts: 0, retryUntil: ATTEMPTS_PER_RUN, failures: [] }));
            production.projectReady = true;
            markMilestone(state, 'firstPlan');
            await report('authoring', '项目规范已通过校验，正在制作页面。');
        } catch (failure) {
            if (!temporaryServiceErrors.has(failure.code)) production.projectError = failure.expose ? failure.message : '模板项目准备失败，请核对执行服务。';
            throw failure;
        }
    }
    const project = state.managedProject;
    const renderer = await (deps.createPageRenderer || createPageRenderer)(production.design);
    for (const page of production.pages) {
        if (page.status === 'passed') continue;
        const { contract } = page;
        while (page.attempts < page.retryUntil) {
            const variant = page.attempts % ATTEMPTS_PER_RUN;
            const attempt = page.attempts + 1;
            page.attempts = attempt;
            page.status = 'checking';
            state.steps++;
            await report('authoring', `正在制作和检查第 ${contract.page} / ${production.pages.length} 页。`);
            let diff = null, actual = null;
            try {
                const svg = renderer(outline.pages[contract.page - 1], variant);
                const digest = sha256(svg);
                const knownFailure = page.failures.find(item => item.digest === digest && item.run === page.retryUntil);
                if (knownFailure) {
                    page.status = 'needs_attention';
                    await report('authoring', `已保存第 ${contract.page} 页的相同失败记录。`);
                    continue;
                }
                page.candidateDigest = digest;
                const started = Date.now();
                try { diff = inspectPageSource(svg, contract, health); }
                catch (_) { throw runtime.error('页面 SVG 格式无效。', 'PPT_MASTER_OUTLINE_SOURCE_XML', 422); }
                actual = diff.actual;
                if (diff.missingTitle || diff.missingValues.length) {
                    throw runtime.error('页面的标题或正文与已确认大纲不一致。', 'PPT_MASTER_PAGE_SOURCE_REVIEW_REQUIRED', 422);
                }
                const action = { action: 'write', path: contract.path, text: svg };
                const result = await writeProjectFile(contract.path, svg);
                page.status = 'written';
                markMilestone(state, 'firstPageWrite');
                await report('authoring', `第 ${contract.page} 页已写入，正在核验版式。`);
                const layout = await execute({ action: 'run', tool: 'check_svg',
                    args: [project, '--canonical-authoring', '--stage', 'page', '--page', contract.path, '--json'] });
                if (layout.exitCode !== 0) {
                    const reasons = checkIssues(layout, [contract.path])[0]?.reasons || [];
                    throw runtime.error('页面版式未通过矢量检查。' + reasons.join('、'), 'PPT_MASTER_OUTLINE_PAGE_LAYOUT', 422);
                }
                page.status = 'passed';
                page.sourceDigest = result.sha256;
                page.checkedAt = new Date().toISOString();
                page.checkMs = Date.now() - started;
                await report('authoring', `第 ${contract.page} 页已通过检查。`);
                await hooks.captureProgress?.(state, action, result);
                break;
            } catch (failure) {
                hooks.signal?.throwIfAborted();
                if (temporaryServiceErrors.has(failure.code)) {
                    page.attempts--;
                    page.status = 'pending';
                    page.serviceFailures = (page.serviceFailures || 0) + 1;
                    if (page.serviceFailures >= 3) {
                        page.attempts = page.retryUntil;
                        page.status = 'needs_attention';
                        page.failures.push({ code: failure.code, message: '制作服务多次连接失败，已暂停本页。' });
                    }
                    await report('authoring', '制作服务连接中断，当前页面等待恢复。');
                    throw failure;
                }
                page.failures.push({ code: failure.code || 'PPT_MASTER_OUTLINE_PAGE_FAILED',
                    message: failure.expose ? failure.message : '页面检查失败，请核对制作记录。',
                    run: page.retryUntil, digest: page.candidateDigest, actual,
                    missingTitle: diff?.missingTitle === true, missingValues: diff?.missingValues || [] });
                page.status = 'needs_attention';
                await report('authoring', `第 ${contract.page} 页的检查结果已保存。`);
            }
        }
    }
    if (production.pages.some(page => page.status !== 'passed')) {
        throw runtime.error('部分页面仍需处理。已保存通过页，请在逐页检查中重试。', 'PPT_MASTER_OUTLINE_PAGES_PENDING', 422);
    }
    await report('delivery_review', '正在检查并导出整份演示文稿。');
    const finalCheck = await execute({ action: 'run', tool: 'check_svg', args: [project, '--canonical-authoring', '--stage', 'final', '--json'] });
    if (finalCheck.exitCode !== 0) {
        const issues = checkIssues(finalCheck, production.pages.map(page => page.contract.path));
        for (const issue of issues) {
            const page = production.pages[issue.page - 1];
            if (!page) continue;
            page.status = 'needs_attention';
            page.retryUntil = page.attempts;
            page.failures.push({ code: 'PPT_MASTER_OUTLINE_FINAL_LAYOUT', message: '整稿版式检查未通过。' + issue.reasons.join('、') });
        }
        throw runtime.error('整稿矢量检查未通过，请核对逐页结果与模板。', 'PPT_MASTER_OUTLINE_FINAL_LAYOUT', 422);
    }
    await requireTool('finalize', [project], 'PPT_MASTER_OUTLINE_EXPORT_FAILED', '整稿定稿失败。');
    const path = project + '/exports/final.pptx';
    const exportArgs = [project, '--no-notes', '-o', path];
    const exported = await requireTool('export', exportArgs, 'PPT_MASTER_OUTLINE_EXPORT_FAILED', 'PPTX 导出失败。');
    state.lastExport = { path, args: exportArgs };
    await hooks.captureProgress?.(state, { action: 'run', tool: 'export', args: exportArgs }, exported);
    const expected = exportReview(state, project);
    const receipt = await deliverWithRecovery(state, { action: 'deliver', path, checklist: expected.checklist, retainReviewDraft: true,
        templateSource: state.templateSpec.path, ...(health.boundedSourceBundle === 1 ? { sourceBundleLimit: sourceBundleLimit() } : {}) }, execute, hooks);
    if (receipt.reviewFailure) {
        const { sha256: digest, byteSize } = receipt.reviewDraft || {};
        if (/^[a-f0-9]{64}$/u.test(digest || '') && Number.isSafeInteger(byteSize) && byteSize > 0 && byteSize <= 60 * 1024 * 1024) {
            state.reviewDraft = { sha256: digest, byteSize };
            state.pageReview = pageReviewFor(state, receipt.pageReview, expected.checklist);
            state.pageSources = pageRepairSources(receipt.pageReview, project, expected.checklist.length);
            for (const rejected of state.pageReview?.failedPages || []) {
                const page = production.pages[rejected.page - 1];
                page.status = 'needs_attention';
                page.retryUntil = page.attempts;
                page.failures.push({ code: 'PPT_MASTER_DELIVERY_REVIEW_REQUIRED', message: 'PPTX 回读发现该页内容缺失。',
                    missingTitle: rejected.missingTitle, missingValues: rejected.items.map(item => item.index) });
            }
        }
        throw runtime.error('PPTX 回读未通过，请查看逐页检查。', 'PPT_MASTER_DELIVERY_REVIEW_REQUIRED', 422);
    }
    verifyReceipt(receipt, expected);
    state.deliveryReview = { project, templateOnly: false };
    state.deliveryReceipt = receipt;
    await report('delivery', 'PPTX 已通过清单核验，正在登记交付。');
    return { receipt };
}

function retryOutlinePage(state, pageNumber) {
    const page = state.outlineProduction?.pages.find(item => item.contract.page === pageNumber);
    if (!page || page.status !== 'needs_attention' || page.attempts >= MAX_ATTEMPTS || page.attempts < page.retryUntil) {
        throw runtime.error('本页当前无法重试，请检查任务状态或调整大纲后重新制作。', 'PPT_MASTER_OUTLINE_PAGE_RETRY_UNAVAILABLE', 409);
    }
    page.retryUntil = Math.min(MAX_ATTEMPTS, page.attempts + ATTEMPTS_PER_RUN);
    page.status = 'pending';
    page.serviceFailures = 0;
}

function outlineProgress(state) {
    if (!state?.outline) return undefined;
    const pages = state.outlineProduction?.pages || [];
    return state.outline.pages.map(page => {
        const current = pages[page.page - 1];
        return { page: page.page, id: page.id, title: page.title, points: page.points,
            status: current?.status || 'pending', attempts: current?.attempts || 0,
            checkedAt: current?.checkedAt, checkMs: current?.checkMs,
            failures: current?.failures || [], canRetry: current?.status === 'needs_attention'
                && current.attempts >= current.retryUntil && current.attempts < MAX_ATTEMPTS,
            evidenceIssues: state.outline.issues.filter(issue => issue.page === page.page) };
    });
}

module.exports = { driveOutline, outlineProgress, retryOutlinePage };
