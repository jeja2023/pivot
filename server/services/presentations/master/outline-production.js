'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const runtime = require('./runtime');
const { getRuntimeSettingValue, RUNTIME_SETTING_KEYS } = require('../../runtime-settings');
const { sha256 } = require('../presentation-evidence');
const { canonicalJson } = require('../../canonical-json');
const { runtimeTemplate } = require('../presentation-template-catalog');
const { prepareManagedProject } = require('./workflow-progress');
const { loadTemplateSpec, installTemplate } = require('./template-application');
const { recordDraftPlan, exportReview, verifyReceipt, pageReviewFor, pageRepairSources } = require('./review-plan');
const { inspectPageSource } = require('./authoring-pages');
const { checkIssues, MODULE_TEXT_OVERFLOW } = require('./repair-check-diagnostics');
const { projectValidationDetails } = require('./project-validation-diagnostics');
const { sourceBundleLimit } = require('./delivery');
const { markMilestone } = require('./milestones');
const { deliverWithRecovery } = require('./delivery-recovery');
const { designFromSpec, projectFiles, createPageRenderer, slidePath } = require('./outline-layout');
const { RUN_LEVEL_MODEL_ERRORS, TRANSIENT_MODEL_ERRORS, MODEL_FAILURE_CODES, planOutlineVisualSystem, authorOutlinePage, extractSvgDiagnostics } = require('./outline-ai-page-author');
const { requiresOutlineReconfirmation } = require('./outline-plans');
const { assertReadableOutlineSvg } = require('./outline-readable-svg');
const { assertPageCompositionIntent } = require('./outline-ai-svg-readability-normalizer');
const { describeSvgComposition, repeatedComposition } = require('./outline-composition-review');
const { paletteFor, componentLayout } = require('./outline-visual-contract');
const { chartVisibleText } = require('./outline-chart');
const { outlineNotes } = require('./outline-notes');
const { readInterruptedPage, canReflowExhaustedPage } = require('./outline-page-recovery');

const ATTEMPTS_PER_RUN = 3;
const AI_WINDOW_ATTEMPTS = 4;
const PROGRESS_SNAPSHOT_INTERVAL = 3;
const MAX_ATTEMPTS = ATTEMPTS_PER_RUN * 2;
const MAX_AI_ATTEMPTS = AI_WINDOW_ATTEMPTS * 2;
const incompleteSvg = new Set(['PPT_MASTER_OUTLINE_AI_SVG_TRUNCATED', 'PPT_MASTER_OUTLINE_AI_SVG_INVALID']);
const temporaryServiceErrors = new Set(['PPT_SERVICE_TIMEOUT', 'PPT_SERVICE_UNAVAILABLE', 'PPT_SERVICE_BUSY', 'PPT_SERVICE_CAPACITY']);
const UNCONFIRMED_TEXT_MESSAGE = 'AI 候选稿包含未确认的文字。';
const legacyUnconfirmedText = /^\s*(?:页面包含已确认大纲之外的文字(?=$|[\s，。,.；;：:])|候选稿混入了未确认的文字，无法在保留大纲内容的同时自动移除。?$)/u;

function resolvePageConcurrency(requested) {
    if (Number.isInteger(requested) && requested >= 1) return Math.min(6, requested);
    return getRuntimeSettingValue(RUNTIME_SETTING_KEYS.pptPageConcurrency);
}

function addTiming(state, key, deltaMs) {
    if (!Number.isFinite(deltaMs) || deltaMs < 0) return;
    const timings = state.phaseTimings ||= {};
    timings[key] = Math.round((timings[key] || 0) + deltaMs);
}

function pageContract(page, project, outline, templateSpec) {
    const chartValues = page.chart?.rows.map(row => ({
        text: row.label, chart: { series: page.chart.measure, category: row.label, number: row.value }
    })) || [];
    const contract = {
        id: page.id, page: page.page, title: page.title, values: [...page.points.map(text => ({ text })), ...chartValues],
        extraText: chartVisibleText(page.chart),
        layoutHint: page.layoutHint, path: slidePath(project, page.page), outlineDigest: outline.digest, templateDigest: templateSpec?.digest || ''
    };
    return { ...contract, digest: sha256(canonicalJson(contract)) };
}

// 仅在自主初稿中排除宿主写入且与登记清单逐项相符的占位。原文、讲稿、未登记的标记和标准大纲仍须核对。
function outlineForEvidenceCheck(state, autonomous) {
    const { outline, draftCitationIssues } = state;
    const approval = state.review?.approvals?.design;
    if (!autonomous || !state.request.draftFirst || !draftCitationIssues?.length || approval?.basis !== 'automatic') return outline;
    const pages = outline.pages.map((page, index) => {
        const saved = approval.plan.pages[index];
        const issues = draftCitationIssues.filter(issue => issue.page === index + 1);
        if (!saved || !issues.length || page.page !== index + 1) return page;
        const title = page.title === saved.title && page.title === `第 ${index + 1} 页（关键数据待核对）` ? '' : page.title;
        const points = page.points.filter((point, i) => !(point === `数据待核对（第 ${i + 1} 项）`
            && saved.values[i]?.text === point && issues.some(issue => issue.item === i + 1)));
        return { ...page, title, points };
    });
    return { ...outline, pages };
}

async function driveOutline(user, id, state, hooks, deps = {}) {
    const execute = async action => {
        await hooks.ensureCurrent();
        return (deps.execute || runtime.execute)(user, id, action, hooks);
    };
    let checkpointChain = Promise.resolve();
    const report = (phase, message) => {
        const next = checkpointChain.then(() => hooks.checkpoint(state, { phase, message }));
        checkpointChain = next.then(() => {}, () => {});
        return next;
    };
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
    const autonomous = !state.request.outlinePlan && Boolean(state.request.pageStrategy);
    const quick = autonomous && state.request.pageStrategy === 'components';
    const precision = autonomous && !quick;
    const expectedDigest = autonomous ? state.review?.approvals?.design?.digest : state.request.outlinePlan?.digest;
    if (!outline?.pages?.length || !expectedDigest || outline.digest !== expectedDigest) {
        throw runtime.error('当前任务的已确认大纲无法核对。', 'PPT_MASTER_OUTLINE_CHANGED', 409);
    }
    if (autonomous) exportReview(state, state.managedProject);
    if (requiresOutlineReconfirmation(outlineForEvidenceCheck(state, autonomous))) throw runtime.error('该制作清单含有核对提示，请打开大纲，重新确认后制作。', 'PPT_MASTER_OUTLINE_EVIDENCE_REQUIRED', 409);
    state.messages ||= [];
    const production = state.outlineProduction ||= { pages: [], projectReady: false };
    if (production.projectReady && !production.checkedReadable) {
        throw runtime.error('此检查点未使用当前的可读性检查，请从已确认大纲重新制作。', 'PPT_MASTER_OUTLINE_FINAL_REVIEW_REQUIRED', 409);
    }
    const health = autonomous ? state.engine : await execute({ action: 'health' });
    if (health.status !== 'ready' || health.managedProject !== 1 || health.currentExport !== 1 || health.deliveryChecklist !== 1
        || !['write', 'run'].every(action => !health.actions || health.actions.includes(action))) {
        throw runtime.error('制作服务尚未具备按大纲制作所需能力，请更新服务或生成可编辑初稿。', 'PPT_MASTER_OUTLINE_ENGINE_UNAVAILABLE', 503);
    }
    state.engine = health;
    if (state.templateSpec && state.templateSpec.id !== state.request.template?.id) {
        throw runtime.error('制作检查点的模板与任务不一致。', 'PPT_MASTER_OUTLINE_TEMPLATE_INVALID', 409);
    }
    const authorPage = deps.authorPage === null ? null : (deps.authorPage || authorOutlinePage);
    const planVisualSystem = deps.planVisualSystem === null ? null : (deps.planVisualSystem || planOutlineVisualSystem);
    const useAi = !quick && Boolean(authorPage) && (precision || typeof deps.createPageRenderer !== 'function'
        && (typeof deps.authorPage === 'function' || Boolean(state.request?.modelId)));
    const useVisualPlanner = useAi && Boolean(planVisualSystem)
        && (typeof deps.planVisualSystem === 'function' || Boolean(state.request?.modelId));
    const modelCache = {};
    const takeStep = () => {
        if (autonomous && state.steps >= state.request.maxSteps) {
            throw runtime.error('本次制作达到步骤上限，已保存通过页，请提高上限后继续。', 'PPT_MASTER_STEP_LIMIT', 422);
        }
        state.steps++;
    };
    if (!production.projectReady) {
        const prepareStarted = Date.now();
        await report('preparing', '正在准备模板和项目规范。');
        if (production.projectError) throw runtime.error(production.projectError, 'PPT_MASTER_OUTLINE_PROJECT_INVALID', 422);
        try {
            if (!autonomous) {
                await prepareManagedProject(state, execute);
                const template = runtimeTemplate(state.request.template.id);
                if (!template || template.version !== state.request.outlinePlan.templateVersion) {
                    throw runtime.error('模板版本已变化，请重新选择模板。', 'PPT_MASTER_OUTLINE_TEMPLATE_INVALID', 422);
                }
                const exists = health.selectedTemplateRecovery !== 1 && (await execute({ action: 'list' })).files?.some(item => item.path.startsWith('selected-template/'));
                if (!exists) await execute({
                    action: 'copy_template', source: template.path, path: 'selected-template',
                    ...(health.selectedTemplateRecovery === 1 ? { ensureSelectedTemplate: true } : {})
                });
                const checked = await execute({ action: 'validate_template', path: 'selected-template', kind: template.kind });
                if (checked.exitCode !== 0) throw runtime.error('所选模板未通过项目校验，请重新选择。', 'PPT_MASTER_OUTLINE_TEMPLATE_INVALID', 422);
                await loadTemplateSpec(state, execute);
            }
            const templateDesign = designFromSpec(state.templateSpec?.text || '', state.templateSpec?.id, outline.productionProfile);
            const basePalette = paletteFor(templateDesign, templateDesign.palette, outline.productionProfile);
            const baseDesign = { ...templateDesign, ...basePalette, palette: basePalette, productionProfile: outline.productionProfile,
                ...(autonomous ? { componentLayoutVersion: 2, groupedText: health.checklistGroupedValues === 1 } : {}),
                totalPages: outline.pages.length };
            let visualSystem = production.visualSystem || null;
            // 模板安装（远程工作区）与全稿视觉规划（大模型调用）互不依赖，并行执行以缩短准备阶段耗时。
            const planStarted = Date.now();
            const planPromise = (useVisualPlanner && !visualSystem) ? (async () => {
                if (precision) takeStep();
                await report('preparing', '正在结合主题与模板规范规划全稿视觉系统…');
                try {
                    const proposal = await planVisualSystem({
                        user, state, outline, baseDesign, templateSpec: state.templateSpec, hooks, deps, modelCache
                    });
                    if (precision && !proposal) throw runtime.error('未取得有效的视觉方案。', 'PPT_MASTER_MODEL_OUTPUT_INVALID', 422);
                    return proposal;
                } catch (planErr) {
                    hooks.signal?.throwIfAborted();
                    if (RUN_LEVEL_MODEL_ERRORS.has(planErr?.code) || precision && planErr.code === 'PPT_MASTER_LEASE_LOST') throw planErr;
                    if (TRANSIENT_MODEL_ERRORS.has(planErr?.code)) {
                        await delay(1500, undefined, { signal: hooks.signal }).catch(() => { hooks.signal?.throwIfAborted(); });
                        try {
                            const retried = await planVisualSystem({
                                user, state, outline, baseDesign, templateSpec: state.templateSpec, hooks, deps, modelCache
                            });
                            if (!precision || retried) return retried;
                        } catch (retryErr) {
                            hooks.signal?.throwIfAborted();
                            if (RUN_LEVEL_MODEL_ERRORS.has(retryErr?.code)) throw retryErr;
                        }
                    }
                    // 视觉规划偶发失败时优雅回退至模板默认视觉系统，避免在准备阶段整任务中断。
                    production.qualityWarnings = [...(production.qualityWarnings || []), {
                        page: 0,
                        code: 'VISUAL_PLAN_FALLBACK',
                        message: precision ? '全稿视觉规划未完成，已沿用基础配色，仍逐页调用模型精排。'
                            : '全稿视觉规划未完成，已自动沿用所选模板配色与版式继续制作。'
                    }];
                    return null;
                } finally {
                    addTiming(state, 'visualPlanMs', Date.now() - planStarted);
                }
            })() : Promise.resolve(visualSystem);
            const [installed, planned] = await Promise.allSettled([
                autonomous ? null : installTemplate(state, state.managedProject, execute), planPromise
            ]);
            hooks.signal?.throwIfAborted();
            if (installed.status === 'rejected') throw installed.reason;
            if (planned.status === 'rejected') throw planned.reason;
            const plannedVisualSystem = planned.value;
            if (plannedVisualSystem) {
                visualSystem = plannedVisualSystem;
                production.visualSystem = visualSystem;
            }
            production.design = visualSystem ? {
                ...baseDesign,
                bg: visualSystem.palette.bg,
                text: visualSystem.palette.text,
                accent: visualSystem.palette.accent,
                primary: visualSystem.palette.primary,
                palette: visualSystem.palette,
                themeName: visualSystem.themeName
            } : baseDesign;
            const project = state.managedProject;
            if (!quick) {
                for (const [name, content] of Object.entries(projectFiles(outline, production.design))) {
                    await writeProjectFile(project + '/' + name, content);
                }
                const validation = await execute({ action: 'run', tool: 'project', args: ['validate', project] });
                if (validation.exitCode !== 0) {
                    const details = projectValidationDetails(validation);
                    throw runtime.error('项目规范未通过校验。' + details.join('。').slice(0, 600), 'PPT_MASTER_OUTLINE_PROJECT_INVALID', 422);
                }
            }
            const pages = outline.pages.map(page => pageContract(page, project, outline, state.templateSpec));
            if (!autonomous) recordDraftPlan(state, {
                project, summary: outline.title, pages,
                templateUse: { id: state.templateSpec.id, digest: state.templateSpec.digest }
            });
            const initialWindow = useAi ? AI_WINDOW_ATTEMPTS : ATTEMPTS_PER_RUN;
            production.aiWindow = useAi;
            production.checkedReadable = true;
            production.pages = pages.map(contract => ({ contract, status: 'pending', attempts: 0, retryUntil: initialWindow, failures: [] }));
            production.projectReady = true;
            markMilestone(state, 'firstPlan');
            await report('authoring', visualSystem ? `全稿视觉系统「${visualSystem.themeName}」已就绪，正在逐页精排。` : '项目规范已通过校验，正在制作页面。');
        } catch (failure) {
            if (!autonomous && !temporaryServiceErrors.has(failure.code) && !MODEL_FAILURE_CODES.has(failure.code)) {
                production.projectError = failure.expose ? failure.message : '模板项目准备失败，请核对执行服务。';
            }
            throw failure;
        } finally {
            addTiming(state, 'preparingMs', Date.now() - prepareStarted);
        }
    }
    const project = state.managedProject;
    const renderer = await (deps.createPageRenderer || createPageRenderer)(production.design);
    const activeWindow = production.aiWindow ? AI_WINDOW_ATTEMPTS : ATTEMPTS_PER_RUN;
    const cap = production.aiWindow ? MAX_AI_ATTEMPTS : MAX_ATTEMPTS;
    let aiDisabledForRun = false, aiDisableReason = '';
    let aiSuccessCount = production.pages.filter(item => item.status === 'passed' && item.renderMode === 'ai').length;
    let consecutiveTransientFailures = 0, incompletePages = 0;
    const blueprintFor = page => !precision && !page.forceAi && !page.qualityFeedback && componentLayout(
        production.visualSystem?.pageBlueprints?.find(item => item.page === page.contract.page)?.layout);
    let workspaceChain = Promise.resolve();
    const withWorkspaceLock = fn => {
        const next = workspaceChain.then(fn, fn);
        workspaceChain = next.then(() => {}, () => {});
        return next;
    };
    let fatalError = null;
    let pagesSinceLastSnapshot = 0;
    let lastSnapshotPayload = null;
    const flushProgressSnapshot = async (ignoreError = false) => {
        if (!lastSnapshotPayload || !hooks.captureProgress) return;
        const payload = lastSnapshotPayload;
        lastSnapshotPayload = null;
        pagesSinceLastSnapshot = 0;
        try {
            await hooks.captureProgress(state, payload.action, payload.result);
        } catch (error) {
            if (!ignoreError) throw error;
        }
    };

    async function producePage(page) {
        if (fatalError || page.status === 'passed') return;
        const { contract } = page;
        const pageData = outline.pages[contract.page - 1];
        const chosen = useAi && !pageData.chart && blueprintFor(page);
        const windowStart = Math.max(0, page.retryUntil - activeWindow);
        let retryFeedback = page.qualityFeedback ? { previousError: page.qualityFeedback } : null;
        let forceFallbackForPage = page.retryUntil > cap, lastAiFailure = page.pendingWrite?.fallbackReason || '';
        let fallbackAttempts = 0;
        let firstPageTransientRetries = 0;
        let interrupted = page.status === 'written' || (page.status === 'checking' && page.attempts >= page.retryUntil);
        while (interrupted || page.attempts < page.retryUntil) {
            if (fatalError) return;
            hooks.signal?.throwIfAborted();
            const restoring = interrupted;
            interrupted = false;
            const attemptInWindow = Math.max(0, page.attempts - windowStart - Number(restoring));
            const structured = restoring && page.pendingWrite ? page.pendingWrite.mode === 'structured'
                : quick || Boolean(chosen && !attemptInWindow);
            const tryingAi = restoring && page.pendingWrite ? page.pendingWrite.mode === 'ai'
                : !structured && !pageData.chart && useAi && !aiDisabledForRun && !forceFallbackForPage && attemptInWindow < activeWindow - 1;
            const mode = structured ? 'structured' : tryingAi ? 'ai' : pageData.chart ? 'chart' : 'fallback';
            // 续作可能只剩一次检查，直接使用最紧凑的保底档，避免从头重复已失败的版式。
            if (autonomous && page.attempts >= cap - 1) fallbackAttempts = ATTEMPTS_PER_RUN - 1;
            const variant = tryingAi ? 0 : Math.min(ATTEMPTS_PER_RUN - 1, fallbackAttempts++);
            if (!restoring) {
                takeStep();
                page.attempts++;
                page.status = 'checking';
                delete page.candidateDigest;
                delete page.pendingWrite;
            }
            const progressText = restoring ? `正在复核中断前的第 ${contract.page} 页源稿。` : tryingAi
                ? (retryFeedback ? `正在按版式核验意见优化第 ${contract.page} / ${production.pages.length} 页。`
                    : `正在按所选模板精排第 ${contract.page} / ${production.pages.length} 页。`)
                : (structured ? '正在按视觉方案排版第 ' + contract.page + ' 页。' : useAi ? `第 ${contract.page} / ${production.pages.length} 页切换保底版式并检查。`
                    : `正在制作和检查第 ${contract.page} / ${production.pages.length} 页。`);
            const modelStep = state.steps;
            await report('authoring', progressText);
            let diff = null, actual = null;
            try {
                let svg;
                const modelStarted = Date.now();
                if (restoring) {
                    svg = await withWorkspaceLock(() => readInterruptedPage(page, project, execute));
                } else if (tryingAi) {
                    try {
                        svg = await authorPage({
                            user, state, outline, page: pageData, contract, design: production.design,
                            visualSystem: production.visualSystem, templateSpec: state.templateSpec, retryFeedback,
                            hooks: precision ? { ...hooks, modelStep, modelPage: contract.page } : hooks, deps, modelCache
                        });
                    } finally {
                        addTiming(state, 'aiModelMs', Date.now() - modelStarted);
                        page.aiAttempts = (page.aiAttempts || 0) + 1;
                    }
                } else {
                    const hint = autonomous ? state.review.approvals.design.plan.pages[contract.page - 1].layout : chosen;
                    const content = autonomous && (page.qualityFeedback || page.componentReflow) ? { ...pageData, reflow: true } : pageData;
                    svg = renderer(content, variant, structured || autonomous ? hint : undefined);
                }
                const digest = sha256(svg);
                const knownFailure = page.failures.find(item => item.digest === digest && item.run === page.retryUntil);
                if (knownFailure) {
                    page.status = page.attempts < page.retryUntil ? 'checking' : 'needs_attention';
                    if (tryingAi) {
                        lastAiFailure = knownFailure.message;
                        forceFallbackForPage = true;
                    }
                    await report('authoring', `已保存第 ${contract.page} 页的相同失败记录。`);
                    continue;
                }
                page.candidateDigest = digest;
                const started = Date.now();
                try {
                    diff = inspectPageSource(svg, contract, health, {
                        verifyClosedText: true,
                        totalPages: outline.pages.length,
                        pruneExtraText: tryingAi && !restoring
                    });
                }
                catch (_) { throw runtime.error('页面 SVG 格式无效。', 'PPT_MASTER_OUTLINE_SOURCE_XML', 422); }
                actual = diff.actual;
                if (diff.unexpectedText) {
                    throw runtime.error(UNCONFIRMED_TEXT_MESSAGE, 'PPT_MASTER_PAGE_SOURCE_REVIEW_REQUIRED', 422);
                }
                if (diff.missingTitle || diff.missingValues.length) {
                    throw runtime.error('页面的标题或正文与已确认大纲不一致。', 'PPT_MASTER_PAGE_SOURCE_REVIEW_REQUIRED', 422);
                }
                svg = diff.cleanedSvg || svg;
                const readability = await assertReadableOutlineSvg(svg, { chart: Boolean(pageData.chart), page: contract, profile: outline.productionProfile,
                    palette: outline.productionProfile ? production.design.palette : null, totalPages: outline.pages.length });
                const pageWarnings = [...(readability?.warnings || [])];
                const candidateComposition = outline.visualReviewVersion === 1
                    ? describeSvgComposition(svg, pageData, outline.pages.length) : null;
                if (outline.visualReviewVersion === 1 && (tryingAi || structured && !quick)) {
                    assertPageCompositionIntent(svg, pageData, outline.pages.length);
                }
                // PPT Master 服务按任务工作区加独占锁，仅对工作区写入、矢量检查与快照串行化，不再阻塞多页并行 AI 精排。
                await withWorkspaceLock(async () => {
                    if (fatalError) return;
                    hooks.signal?.throwIfAborted();
                    if (outline.visualReviewVersion === 1 && candidateComposition) {
                        const priorCompositions = production.pages
                            .filter(item => item.status === 'passed' && item.contract.page !== contract.page && item.composition)
                            .map(item => item.composition);
                        const duplicate = repeatedComposition([...priorCompositions, candidateComposition]);
                        if (duplicate && duplicate.page === contract.page) {
                            pageWarnings.push({
                                page: contract.page,
                                code: 'COMPOSITION_SIMILAR',
                                message: `第 ${contract.page} 页与不同用途的第 ${duplicate.previousPage} 页构图较为接近，如需增强区分度可单页重排。`
                            });
                        }
                    }
                    const checkArgs = [project, ...(quick ? ['--quick-generate'] : []), '--canonical-authoring', '--stage', 'page', '--page', contract.path, '--json'];
                    const notesName = contract.path.split('/').at(-1).replace(/\.svg$/u, '.md');
                    const notesPath = project + '/notes/' + notesName;
                    const notesText = outlineNotes(outline, pageData);
                    const action = { action: 'write', path: contract.path, text: svg };
                    let result, layout;
                    const checkStarted = Date.now();
                    if (!restoring && !quick && health.authorPageBatch === 1) {
                        const batch = await execute({
                            action: 'author_page_batch',
                            svgPath: contract.path,
                            svgText: svg,
                            checkArgs,
                            notesPath,
                            notesText
                        });
                        if (batch?.written?.path !== contract.path || batch?.written?.sha256 !== sha256(svg)) {
                            throw runtime.error('文件写入回执与预期不符。', 'PPT_MASTER_OUTLINE_WRITE_UNVERIFIED', 422);
                        }
                        result = { ...batch.written, notesVerified: batch.notes?.path === notesPath && batch.notes.sha256 === sha256(notesText) };
                        layout = batch.check;
                        page.pendingWrite = { sha256: result.sha256, mode,
                            fallbackReason: lastAiFailure || aiDisableReason };
                        page.status = 'written';
                        markMilestone(state, 'firstPageWrite');
                    } else {
                        result = restoring ? { path: contract.path, sha256: digest } : await writeProjectFile(contract.path, svg);
                        page.pendingWrite = { sha256: result.sha256, mode,
                            fallbackReason: lastAiFailure || aiDisableReason };
                        page.status = 'written';
                        markMilestone(state, 'firstPageWrite');
                        await report('authoring', `第 ${contract.page} 页已写入，正在核验版式。`);
                        layout = await execute({ action: 'run', tool: 'check_svg', args: checkArgs });
                    }
                    addTiming(state, 'svgCheckMs', Date.now() - checkStarted);
                    if (!Number.isInteger(layout?.exitCode)) {
                        throw runtime.error('页面检查回执不完整，请重试该页。', 'PPT_MASTER_OUTLINE_WRITE_UNVERIFIED', 422);
                    }
                    if (layout.exitCode !== 0) {
                        const reasons = checkIssues(layout, [contract.path])[0]?.reasons || [];
                        const layoutError = runtime.error('页面版式未通过矢量检查。' + reasons.join('、'), 'PPT_MASTER_OUTLINE_PAGE_LAYOUT', 422);
                        layoutError.svgDiagnostics = extractSvgDiagnostics(layout);
                        layoutError.moduleTextOverflow = reasons.includes(MODULE_TEXT_OVERFLOW);
                        throw layoutError;
                    }
                    if (restoring || quick || health.authorPageBatch !== 1) {
                        await writeProjectFile(notesPath, notesText);
                    } else if (result.notesVerified !== true) {
                        throw runtime.error('单页讲稿写入回执与预期不符，请重试该页。', 'PPT_MASTER_OUTLINE_WRITE_UNVERIFIED', 422);
                    }
                    page.status = 'passed';
                    page.renderMode = page.pendingWrite.mode;
                    delete page.pendingWrite;
                    if (candidateComposition) page.composition = candidateComposition;
                    if (pageWarnings.length) page.warnings = pageWarnings;
                    else delete page.warnings;
                    delete page.qualityFeedback;
                    delete page.forceAi;
                    if (tryingAi) {
                        aiSuccessCount++;
                        consecutiveTransientFailures = 0;
                        incompletePages = 0;
                    }
                    if (mode === 'fallback' && (lastAiFailure || aiDisableReason)) page.fallbackReason = lastAiFailure || aiDisableReason;
                    else delete page.fallbackReason;
                    page.sourceDigest = result.sha256;
                    page.checkedAt = new Date().toISOString();
                    page.checkMs = Date.now() - started;
                    await report('authoring', '第 ' + contract.page + ' 页已通过' + ({ ai: '模板精排与版式', structured: '方案排版', chart: '原生图表', fallback: '保底版式' })[mode] + '检查。');
                    pagesSinceLastSnapshot++;
                    lastSnapshotPayload = { action, result };
                    if (pagesSinceLastSnapshot >= PROGRESS_SNAPSHOT_INTERVAL || production.pages.every(item => item.status === 'passed')) {
                        await flushProgressSnapshot(false);
                    }
                });
                if (fatalError) return;
                break;
            } catch (failure) {
                hooks.signal?.throwIfAborted();
                if (autonomous && ['PPT_MASTER_LEASE_LOST', 'PPT_MASTER_STOPPED', 'PPT_MASTER_PARENT_STOPPED',
                    'PPT_MASTER_SOURCE_FORBIDDEN', 'PPT_MASTER_PRESENTATION_FORBIDDEN'].includes(failure.code)) throw failure;
                if (precision && tryingAi && !restoring) {
                    const call = state.usageDiagnostics?.findLast(entry => entry.step === modelStep && entry.turnSummary?.precisionPage === contract.page);
                    if (call) Object.assign(call.turnSummary, { outcome: MODEL_FAILURE_CODES.has(failure.code) ? 'model_failed' : 'failed',
                        errorCode: failure.code, pageRejected: true });
                }
                if (temporaryServiceErrors.has(failure.code)) {
                    if (!restoring && page.status !== 'written') {
                        page.attempts--;
                        page.status = 'pending';
                    }
                    page.serviceFailures = (page.serviceFailures || 0) + 1;
                    if (page.serviceFailures >= 3) {
                        page.attempts = page.retryUntil;
                        page.status = 'needs_attention';
                        page.failures.push({ code: failure.code, message: '制作服务多次连接失败，已暂停本页。' });
                    }
                    await report('authoring', '制作服务连接中断，当前页面等待恢复。');
                    fatalError ||= failure;
                    throw failure;
                }
                delete page.pendingWrite;
                // 显式保留未越界的结果，区分旧检查点缺失标记和本轮仅有 AI 稿越界。
                if (autonomous && !tryingAi) page.componentReflow = Boolean(page.componentReflow || failure.moduleTextOverflow);
                if (tryingAi) {
                    lastAiFailure = failure.expose ? failure.message : '模型精排未通过校验。';
                    const invalidSvg = incompleteSvg.has(failure.code);
                    const last = page.failures.at(-1);
                    if (invalidSvg && last?.run === page.retryUntil && incompleteSvg.has(last.code)) {
                        forceFallbackForPage = true;
                        // 首次探测连续两次无法返回完整源页，或多页出现同类故障时，停止本轮自由绘制。
                        if (!precision && (++incompletePages >= 2 || aiSuccessCount === 0)) {
                            aiDisabledForRun = true;
                            aiDisableReason = '模型反复返回不完整的 SVG，本轮剩余页面将按大纲排版。可在逐页检查中单页重排，或调整大纲并切换模型。';
                            production.qualityWarnings ||= [];
                            if (!production.qualityWarnings.some(item => item.code === 'SVG_GENERATION_STOPPED')) {
                                production.qualityWarnings.push({ page: 0, code: 'SVG_GENERATION_STOPPED', message: aiDisableReason });
                            }
                            await report('authoring', aiDisableReason);
                        }
                    }
                    const timedOut = failure.code === 'PPT_MASTER_MODEL_TIMEOUT';
                    const isTransient = TRANSIENT_MODEL_ERRORS.has(failure.code);
                    const canRetryTimeout = timedOut && attemptInWindow < activeWindow - 2
                        && !page.failures.some(item => item.run === page.retryUntil && item.code === failure.code);
                    const canRetryFirstTransient = isTransient && !timedOut && aiSuccessCount === 0 && firstPageTransientRetries < 2;
                    if (canRetryFirstTransient) {
                        firstPageTransientRetries++;
                        page.attempts = Math.max(0, page.attempts - 1);
                        await report('authoring', `模型服务短暂繁忙，稍后自动重试第 ${contract.page} 页精排（第 ${firstPageTransientRetries}/2 次）。`);
                        await delay(1500 * firstPageTransientRetries, undefined, { signal: hooks.signal }).catch(() => { hooks.signal?.throwIfAborted(); });
                        continue;
                    }
                    if (MODEL_FAILURE_CODES.has(failure.code) && !canRetryTimeout) {
                        // 自主精排逐页处理可恢复错误。鉴权、预算或端点故障必须暂停，即使已有通过页。
                        if (precision ? RUN_LEVEL_MODEL_ERRORS.has(failure.code) : aiSuccessCount === 0) {
                            page.attempts = Math.max(0, page.attempts - 1);
                            page.status = 'pending';
                            page.failures.push({
                                code: failure.code,
                                message: lastAiFailure,
                                run: page.retryUntil,
                                missingTitle: false,
                                missingValues: []
                            });
                            await report('authoring', lastAiFailure);
                            fatalError ||= failure;
                            throw failure;
                        }
                        if (RUN_LEVEL_MODEL_ERRORS.has(failure.code)) {
                            aiDisabledForRun = true;
                            aiDisableReason = lastAiFailure;
                        } else if (!precision && TRANSIENT_MODEL_ERRORS.has(failure.code)) {
                            // 连续两页受阻后暂停本轮剩余页面的 AI 精排。
                            consecutiveTransientFailures++;
                            if (consecutiveTransientFailures >= 2) {
                                aiDisabledForRun = true;
                                aiDisableReason = lastAiFailure;
                            }
                        }
                        forceFallbackForPage = true;
                    } else {
                        retryFeedback = {
                            previousError: lastAiFailure,
                            ...(invalidSvg ? { invalidSvg: true } : {}),
                            missingTitle: diff?.missingTitle === true,
                            missingPoints: (diff?.missingValues || []).map(index => ({ index, text: contract.values[index - 1]?.text || '' })),
                            ...(diff?.unexpectedText ? {
                                unexpectedText: true,
                                unexpectedItems: diff.unexpectedItems
                            } : {}),
                            ...(retryFeedback?.truncated || failure.code === 'PPT_MASTER_OUTLINE_AI_SVG_TRUNCATED' ? { truncated: true } : {}),
                            ...(retryFeedback?.timedOut || timedOut ? { timedOut: true } : {}),
                            svgDiagnostics: failure.svgDiagnostics || ''
                        };
                    }
                } else if (fallbackAttempts < ATTEMPTS_PER_RUN
                    && (failure.moduleTextOverflow || ['PPT_MASTER_OUTLINE_LAYOUT_OVERFLOW', 'PPT_MASTER_OUTLINE_CHART_CAPACITY', 'PPT_MASTER_OUTLINE_PAGE_COMPOSITION'].includes(failure.code))) {
                    // 首次保底遇到内容越界或构图碰撞时，继续尝试更紧凑的后续档位。
                    if (page.attempts >= page.retryUntil && page.retryUntil < cap) {
                        page.retryUntil = Math.min(cap, page.attempts + (ATTEMPTS_PER_RUN - fallbackAttempts));
                    }
                }
                page.failures.push({
                    code: failure.code || 'PPT_MASTER_OUTLINE_PAGE_FAILED',
                    message: failure.expose ? failure.message : '页面检查失败，请核对制作记录。',
                    run: page.retryUntil, digest: page.candidateDigest, actual,
                    missingTitle: diff?.missingTitle === true, missingValues: diff?.missingValues || [],
                    ...(diff?.unexpectedItems?.length ? { unexpectedItems: diff.unexpectedItems } : {})
                });
                page.status = page.attempts < page.retryUntil ? 'checking' : 'needs_attention';
                await report('authoring', page.status === 'checking'
                    ? `第 ${contract.page} 页正在自动调整。` : `第 ${contract.page} 页的检查结果已保存。`);
            }
        }
    }

    const authoringStarted = Date.now();
    const pendingPages = production.pages.filter(page => page.status !== 'passed');
    // 启用 AI 精排且尚无已通过页时，先独立完成首页面探测，确保模型不可用或熔断时立即中止而不浪费并发调用。
    if (useAi && aiSuccessCount === 0 && pendingPages.length) {
        const probe = pendingPages.findIndex(page => !blueprintFor(page) && !outline.pages[page.contract.page - 1].chart);
        if (probe >= 0) {
            try { await producePage(pendingPages.splice(probe, 1)[0]); }
            catch (failure) { fatalError ||= failure; }
        }
    }
    const requestedConcurrency = Number(deps.concurrency);
    const maxConcurrency = resolvePageConcurrency(Number.isInteger(requestedConcurrency) ? requestedConcurrency : undefined);
    const workerCount = useAi && !state.request.tokenBudget && pendingPages.length > 1
        ? Math.min(pendingPages.length, maxConcurrency)
        : 1;
    let nextIndex = 0;
    // 解除前序页面完成等待，避免单页重试造成整队阻塞；仅对远端工作区写入与检查加互斥锁。
    const workers = Array.from({ length: workerCount }, async () => {
        while (!fatalError) {
            const current = pendingPages[nextIndex++];
            if (!current) break;
            try {
                await producePage(current);
            } catch (error) {
                fatalError ||= error;
                break;
            }
        }
    });
    await Promise.all(workers);
    addTiming(state, 'pageAuthoringMs', Date.now() - authoringStarted);
    if (fatalError) {
        if (!temporaryServiceErrors.has(fatalError.code)) {
            await withWorkspaceLock(() => flushProgressSnapshot(true)).catch(() => {});
        }
        throw fatalError;
    }
    if (production.pages.some(page => page.status !== 'passed')) {
        await withWorkspaceLock(() => flushProgressSnapshot(true));
        const exhausted = production.pages.filter(page => page.status === 'needs_attention' && page.attempts >= cap
            && !canReflowExhaustedPage(state, page, cap));
        if (exhausted.length) {
            const numbers = exhausted.map(page => page.contract.page).join('、');
            throw runtime.error(`第 ${numbers} 页重试次数已用尽。已保存通过页，请查看或调整大纲后重新制作。`, 'PPT_MASTER_OUTLINE_PAGES_PENDING', 422);
        }
        throw runtime.error('部分页面仍需处理。已保存通过页，请在逐页检查中重试。', 'PPT_MASTER_OUTLINE_PAGES_PENDING', 422);
    }
    await report('delivery_review', '正在检查并导出整份演示文稿。');
    const finalCheckStarted = Date.now();
    const finalCheck = await execute({ action: 'run', tool: 'check_svg', args: [project, ...(quick ? ['--quick-generate'] : []), '--canonical-authoring', '--stage', 'final', '--json'] });
    addTiming(state, 'finalCheckMs', Date.now() - finalCheckStarted);
    if (finalCheck.exitCode !== 0) {
        const issues = checkIssues(finalCheck, production.pages.map(page => page.contract.path));
        const finalDiagnostics = extractSvgDiagnostics(finalCheck);
        for (const issue of issues) {
            const page = production.pages[issue.page - 1];
            if (!page) continue;
            const reasonText = '整稿版式检查未通过。' + issue.reasons.join('、');
            page.status = 'needs_attention';
            page.retryUntil = page.attempts;
            page.qualityFeedback = finalDiagnostics ? `${reasonText}\n${finalDiagnostics}` : reasonText;
            page.failures.push({ code: 'PPT_MASTER_OUTLINE_FINAL_LAYOUT', message: reasonText, digest: page.sourceDigest });
        }
        const detail = !issues.length && finalDiagnostics ? ' ' + finalDiagnostics.slice(0, 300) : '';
        throw runtime.error('整稿矢量检查未通过，请核对逐页结果与模板。' + detail, 'PPT_MASTER_OUTLINE_FINAL_LAYOUT', 422);
    }
    const exportStarted = Date.now();
    if (!quick) await requireTool('finalize', [project], 'PPT_MASTER_OUTLINE_EXPORT_FAILED', '整稿定稿失败。');
    const path = project + '/exports/final.pptx';
    const exportArgs = [project, ...(quick ? ['--quick-generate'] : []), '--with-notes',
        ...(outline.pages.some(page => page.chart) ? ['--native-charts-and-tables'] : []), '-o', path];
    const exported = await requireTool('export', exportArgs, 'PPT_MASTER_OUTLINE_EXPORT_FAILED', 'PPTX 导出失败。');
    addTiming(state, 'exportMs', Date.now() - exportStarted);
    state.lastExport = { path, args: exportArgs };
    await hooks.captureProgress?.(state, { action: 'run', tool: 'export', args: exportArgs, skipSubset: true }, exported);
    const expected = exportReview(state, project);
    const receipt = await deliverWithRecovery(state, {
        action: 'deliver', path, checklist: expected.checklist, retainReviewDraft: true,
        ...(expected.templateUse ? { templateSource: state.templateSpec.path } : {}),
        ...(health.boundedSourceBundle === 1 ? { sourceBundleLimit: sourceBundleLimit() } : {})
    }, execute, hooks);
    if (receipt.reviewFailure) {
        const { sha256: digest, byteSize } = receipt.reviewDraft || {};
        if (/^[a-f0-9]{64}$/u.test(digest || '') && Number.isSafeInteger(byteSize) && byteSize > 0 && byteSize <= sourceBundleLimit()) {
            state.reviewDraft = { sha256: digest, byteSize };
            state.pageReview = pageReviewFor(state, receipt.pageReview, expected.checklist);
            state.pageSources = pageRepairSources(receipt.pageReview, project, expected.checklist.length);
            for (const rejected of state.pageReview?.failedPages || []) {
                const page = production.pages[rejected.page - 1];
                page.status = 'needs_attention';
                page.retryUntil = page.attempts;
                page.failures.push({
                    code: 'PPT_MASTER_DELIVERY_REVIEW_REQUIRED', message: 'PPTX 回读发现该页内容缺失。',
                    missingTitle: rejected.missingTitle, missingValues: rejected.items.map(item => item.index)
                });
            }
        }
        throw runtime.error('PPTX 回读未通过，请查看逐页检查。', 'PPT_MASTER_DELIVERY_REVIEW_REQUIRED', 422);
    }
    verifyReceipt(receipt, expected);
    if (autonomous) {
        // 只有程序生成的页面承诺固定边距。混排时仍要核对这些页，不把模型的自由构图当成越界。
        outline.componentPalette = production.design.palette;
        outline.componentPages = production.pages.filter(page => ['structured', 'fallback'].includes(page.renderMode))
            .map(page => page.contract.page);
    }
    state.deliveryReview = { project, templateOnly: false };
    state.deliveryReceipt = receipt;
    await report('delivery', 'PPTX 已通过清单核验，正在登记交付。');
    return { receipt };
}

function canRetryFallbackPage(state, page, cap) {
    return Boolean(page && page.status === 'passed' && ['fallback', 'structured'].includes(page.renderMode)
        && state.outlineProduction?.aiWindow && page.attempts < cap);
}

function retryOutlinePage(state, pageNumber) {
    const step = state.outlineProduction?.aiWindow ? AI_WINDOW_ATTEMPTS : ATTEMPTS_PER_RUN;
    const cap = state.outlineProduction?.aiWindow ? MAX_AI_ATTEMPTS : MAX_ATTEMPTS;
    const page = state.outlineProduction?.pages.find(item => item.contract.page === pageNumber);
    const retryablePending = page && page.status === 'needs_attention' && page.attempts < cap && page.attempts >= page.retryUntil;
    const retryableFallback = canRetryFallbackPage(state, page, cap);
    const reflowOnly = canReflowExhaustedPage(state, page, cap);
    if (!retryablePending && !retryableFallback && !reflowOnly) {
        throw runtime.error('本页当前无法重试，请检查任务状态或调整大纲后重新制作。', 'PPT_MASTER_OUTLINE_PAGE_RETRY_UNAVAILABLE', 409);
    }
    if (retryableFallback) {
        page.forceAi = true;
        delete page.renderMode;
        delete page.fallbackReason;
    }
    delete state.deliveryReceipt;
    delete state.deliveryRetryAttempted;
    delete state.outlineProduction.visualReview;
    delete page.pendingWrite;
    delete page.candidateDigest;
    delete page.checkedAt;
    delete page.checkMs;
    if (reflowOnly) page.componentReflow = true;
    page.retryUntil = reflowOnly ? cap + 1 : Math.min(cap, page.attempts + step);
    page.status = 'pending';
    page.serviceFailures = 0;
}

function outlineProgress(state) {
    if (!state?.outline) return undefined;
    const cap = state.outlineProduction?.aiWindow ? MAX_AI_ATTEMPTS : MAX_ATTEMPTS;
    const pages = state.outlineProduction?.pages || [];
    const finalPages = new Set((state.outlineProduction?.visualReview?.pages || []).map(item => item.page));
    return state.outline.pages.map(page => {
        const current = pages[page.page - 1];
        const canRetry = (current?.status === 'needs_attention' && current.attempts >= current.retryUntil && current.attempts < cap)
            || canRetryFallbackPage(state, current, cap) || canReflowExhaustedPage(state, current, cap);
        const fallbackReason = legacyUnconfirmedText.test(current?.fallbackReason) ? UNCONFIRMED_TEXT_MESSAGE : current?.fallbackReason;
        const failures = (current?.failures || []).map(failure => legacyUnconfirmedText.test(failure.message)
            ? { ...failure, message: UNCONFIRMED_TEXT_MESSAGE } : failure);
        return {
            page: page.page, id: page.id, title: page.title, points: page.points,
            status: current?.status || 'pending', attempts: current?.attempts || 0,
            ...(current?.aiAttempts ? { aiAttempts: current.aiAttempts } : {}),
            ...(current?.renderMode ? { renderMode: current.renderMode } : {}),
            ...(fallbackReason ? { fallbackReason } : {}),
            ...(current?.status === 'passed' && finalPages.has(page.page) ? { finalVisual: 'passed' } : {}),
            ...(current?.warnings?.length ? { warnings: current.warnings } : {}),
            checkedAt: current?.checkedAt, checkMs: current?.checkMs,
            failures, canRetry,
            evidenceIssues: state.outline.issues.filter(issue => issue.page === page.page)
        };
    });
}

function outlineCompletionMessage(state) {
    const pages = (state.outlineProduction?.pages || []).filter(item => item.status === 'passed');
    const aiCount = pages.filter(item => item.renderMode === 'ai').length;
    const structured = pages.filter(item => item.renderMode === 'structured').length;
    const charts = pages.filter(item => item.renderMode === 'chart').length;
    const fallback = pages.filter(item => item.renderMode === 'fallback').map(item => item.contract.page);
    const summary = [
        aiCount > 0 && (fallback.length || charts || structured ? aiCount + ' 页完成 AI 模板精排。' : '全部 ' + aiCount + ' 页完成 AI 模板精排。'),
        structured > 0 && structured + ' 页按 AI 视觉方案排版。',
        charts > 0 && (charts + ' 页包含经核对的原生图表。'),
        fallback.length > 0 && (fallback.length + ' 页使用保底版式（第 ' + fallback.join('、') + ' 页）。')
    ].filter(Boolean).join('');
    if (state.request.pageStrategy) {
        const pending = state.draftCitationIssues?.length;
        return (pending ? `初稿已生成，仍有 ${pending} 处数据待核对，请补充依据后再用于汇报。` : '初稿已生成。')
            + 'AI 精排 ' + aiCount + ' 页，程序排版 ' + structured + ' 页，保底 ' + fallback.length + ' 页。'
            + (fallback.length ? '第 ' + fallback.join('、') + ' 页使用保底版式，可在逐页检查中查看原因。' : '');
    }
    const description = state.request.draftFirst ? '待核对初稿已生成。' : '制作完成。';
    const detail = state.request.draftFirst ? '可在逐页检查中查看待核对事项和版式结果。'
        : fallback.length ? '可在逐页检查中查看切换原因。' : '可下载原生 PPTX 和项目源包。';
    return description + summary + detail;
}

module.exports = { driveOutline, outlineProgress, retryOutlinePage, outlineCompletionMessage };
