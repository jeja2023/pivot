'use strict';

const crypto = require('node:crypto');
const taskStore = require('../../tool-tasks');
const repository = require('../../../repositories/presentation-master-tasks');
const service = require('../presentation-service');
const runtime = require('./runtime');
const contract = require('./contract');
const { checkInputSize } = require('./input-snapshots');
const { drive } = require('./driver');
const { componentOutline, retryComponentOverflow } = require('./component-production');
const { driveOutline, outlineProgress, retryOutlinePage, outlineCompletionMessage } = require('./outline-production');
const { legacyPageProgress, retryLegacySource } = require('./authoring-pages');
const outlinePlans = require('./outline-plans');
const { actionSummary, usageDiagnosticsView } = require('./observations');
const { prepareDelivery, commitDelivery } = require('./delivery');
const { pendingInput, parseDecision, isLegacyDirection } = require('./confirmation');
const { markMilestone } = require('./milestones');
const { checkModel } = require('./model-preflight');
const { getRunnableModelForUserAsync } = require('../../models');
const { initializeReview, invalidateLegacyReceipt, reopenReview, resetCitationRepair, approvalIssue, exportReview, verifyReceipt, reviewRecoveryGuidance } = require('./review-plan');
const { CITATION_REVIEW_REQUIRED } = require('./citation-repair');
const { canRecheckDraft } = require('./citation-recovery');
const { registerSupplement } = require('./user-supplements');
const { createReviewPreviewService, exportForPreview } = require('./review-previews');
const progressSnapshots = require('./progress-snapshots');
const { logger } = require('../../../logger');
const { imageCoverage } = require('./model-input');
const { progressFor } = require('./workflow-progress');
const { checkpointProgressView } = require('./checkpoint-progress');
const { startPageRepair } = require('./automatic-page-repair');
const deployment = require('./deployment');
const active = require('./continuation').createContinuationCoordinator();
const { assertTenantContext } = require('../../agent-tenant-context');

function reviewDraftFor(row, task) {
    return ['failed', 'expired'].includes(task.status) ? row.result_json.state?.reviewDraft : null;
}

function citationPaused(state, code) {
    return code === CITATION_REVIEW_REQUIRED || Boolean(state?.citationPause)
        || code === 'PPT_MASTER_PHASE_LIMIT' && state?.workflowProgress?.phase === 'design' && Boolean(state.citationRepair?.length)
        || code === 'PPT_MASTER_ACTION_INVALID' && Boolean(state?.citationRepair?.length && state.citationRepairAttempts >= 3);
}

function draftContinuation(pending) {
    return pending?.kind === 'confirmation' && (pending.stage === 'design' || isLegacyDirection(pending));
}

async function checkpointIdentity(user, id, state, identify = runtime.identity) {
    const verifyWorkspace = Boolean(state.bootstrapped || state.managedProject
        || state.deliveryReceipt || (state.prepared && state.request.inputFiles?.length));
    try {
        return await identify({ user, id, identity: state.runtimeImage, verifyWorkspace });
    } catch (failure) {
        if (verifyWorkspace && failure.code === 'PPT_SERVICE_JOB_MISSING') {
            throw runtime.error('原制作工作区已过期或不可用，请从已确认大纲或原材料重新制作。', 'PPT_MASTER_WORKSPACE_EXPIRED', 409);
        }
        throw failure;
    }
}

async function ensureAccess(user, request, { forCreation = false } = {}) {
    if (request.outlinePlan?.tenantId) {
        const { tenantId } = await assertTenantContext(user);
        if (Number(tenantId) !== Number(request.outlinePlan.tenantId)) {
            throw runtime.error('当前组织无权查看此制作任务。', 'PPT_MASTER_OUTLINE_NOT_FOUND', 404);
        }
    }
    let visionRequired = false;
    if (request.template?.type === 'organization') {
        const template = await service.resolveTemplateVersionForUser(user, request.template.id, request.template.version, { forCreation: true });
        if (!template?.sourceAvailable || (template.sourceFormat || template.definition?.importMetadata?.sourceFormat) !== 'pptx') throw runtime.error('单位模板版本已不存在、未获授权或没有可保留的PPTX原稿，请重新选择模板。', 'PPT_MASTER_TEMPLATE_FORBIDDEN', 403);
    }
    if (request.presentationId && !await service.getPresentation(user, request.presentationId)) throw runtime.error('关联文稿已不存在或无权访问。', 'PPT_MASTER_PRESENTATION_FORBIDDEN', 403);
    const ids = [...new Set([request.sourceAssetId, ...(request.assetIds || [])].filter(Boolean))];
    const assets = await service.accessiblePresentationAssets(user, ids);
    for (const id of ids) {
        const asset = assets.get(String(id));
        if (!asset) throw runtime.error('源文件或补充素材已不存在或无权访问。', 'PPT_MASTER_SOURCE_FORBIDDEN', 403);
        if (forCreation) checkInputSize(asset.filename, asset.byteSize);
        if (forCreation && id === request.sourceAssetId) contract.primaryExtension(request, asset.mimeType);
        if (/^image\/(?:png|jpeg|webp)$/.test(asset.mimeType || '') && (id === request.sourceAssetId || !request.decorativeImages)) visionRequired = true;
    }
    return visionRequired;
}
function collectQualityWarnings(state, visualReview) {
    if (!state) return [];
    const list = [
        ...(Array.isArray(state.outlineProduction?.qualityWarnings) ? state.outlineProduction.qualityWarnings : []),
        ...(state.outlineProduction?.pages || []).flatMap(page => Array.isArray(page?.warnings) ? page.warnings : []),
        ...(Array.isArray(state.outlineProduction?.visualReview?.warnings) ? state.outlineProduction.visualReview.warnings : []),
        ...(Array.isArray(visualReview?.warnings) ? visualReview.warnings : []),
        ...Object.values(state.projectPreparation?.components?.warnings || {}).flat()
    ];
    const seen = new Set();
    const deduped = [];
    for (const item of list) {
        if (!item?.message) continue;
        const key = `${item.page || 0}|${item.code || ''}|${item.message}`;
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push({ page: Number(item.page || 0), code: String(item.code || 'ADVISORY'), message: String(item.message) });
        if (deduped.length >= 40) break;
    }
    return deduped;
}

function publicResult(row, task) {
    const data = row.result_json || {}, state = data.state;
    const hasPriorDelivery = Boolean(data.publishedRevision && data.publicResult?.files?.some(file => file.format === 'pptx'));
    const pending = pendingInput(row.id, state, row.input_request);
    const continuing = !state?.response && draftContinuation(pending);
    const inputRequest = continuing ? { kind: 'continue', promptId: pending.promptId,
        question: '已保留当前制作进度，可以继续准备最终页面清单。' } : pending;
    const progress = continuing ? { ...data.progress, message: inputRequest.question } : data.progress;
    const paused = ['failed', 'expired'].includes(task.status) && citationPaused(state, task.error?.code);
    const qualityWarnings = collectQualityWarnings(state, task.status === 'completed' && data.publicResult?.checks?.visualReview);
    return { ...task, toolName: repository.TOOL, progress: progress || { phase: 'preparing', message: '正在准备完整制作引擎。' },
        request: state ? { title: state.request.title, operation: state.request.operation, profile: state.request.profile, presentationId: state.request.presentationId,
            pageCount: state.request.pageCount, modelId: state.request.modelId, maxSteps: state.request.maxSteps, tokenBudget: state.request.tokenBudget, productionProfile: state.request.productionProfile, template: state.request.template || null } : undefined,
        usedTokens: state?.usedTokens ?? data.usedTokens ?? 0, steps: state?.steps ?? data.steps ?? 0,
        actionSummary: actionSummary(state?.messages), inspectionDiagnostic: state?.inspectionDiagnostic,
        ...(state?.productionStats ? { productionStats: state.productionStats } : {}),
        ...(state?.phaseTimings && Object.keys(state.phaseTimings).length ? { phaseTimings: state.phaseTimings } : {}),
        ...(qualityWarnings.length ? { qualityWarnings } : {}),
        workflowProgress: state && progressFor(state),
        ...(['completed', 'failed', 'expired', 'cancelled'].includes(task.status) ? { checkpointProgress: checkpointProgressView(state, pending) } : {}),
        modelRequest: state?.modelRequest, milestones: state?.milestones,
        imageCoverage: state?.prepared ? imageCoverage(state) : undefined, actionRetries: state?.actionRetries || 0,
        lastActionCorrection: state?.lastActionCorrection,
        usageDiagnostics: usageDiagnosticsView(state, task.error),
        recoverable: Boolean(state && !data.workspaceCleanedAt && (!state.pendingKind || state.response) && (task.status === 'failed' || task.status === 'expired' || task.status === 'working' && Number(data._leaseUntil || 0) < Date.now() / 1000)),
        ...(paused ? { citationReview: { canRecheck: Boolean(state && canRecheckDraft(state)),
            items: (state?.citationRepair || []).map(({ location, text, title, reason }) => ({ location, text, title, reason })) } } : {}),
        ...(reviewDraftFor(row, task) ? { hasReviewDraft: true } : {}),
        ...(data.savedReviewPages && !data.savedReviewPages.renditionDigest ? { hasSavedReviewPages: true } : {}),
        ...(data.progressSnapshots ? { progressSnapshot: progressSnapshots.snapshotView(data.progressSnapshots) } : {}),
        ...(hasPriorDelivery || task.status === 'completed' && data.publicResult?.files?.some(file => file.format === 'pptx')
            || (!data.savedReviewPages || data.savedReviewPages.sourceRevision !== row.review_revision) && exportForPreview(row, task) ? { canPreviewExport: true } : {}),
        ...(reviewDraftFor(row, task) && state.pageReview ? { pageReview: state.pageReview, draftRevision: state.reviewDraft.sha256,
            canRepairPages: !state.outline && !state.request.outlinePlan && state.engine?.pageRepair === 1 && Boolean(state.pageSources?.length) } : {}),
        ...(state?.request?.draftFirst ? { draftFirst: true, draftCitationIssues: state.draftCitationIssues || [] } : {}),
        ...(state?.outline ? {
            ...(state.request.outlinePlan ? { outlinePlanId: state.request.outlinePlan.id } : { pageStrategy: state.request.pageStrategy }),
            outlinePages: outlineProgress(state).map(page => data.workspaceCleanedAt ? { ...page, canRetry: false } : page),
            ...(state.outlineProduction?.visualSystem?.palette ? {
                visualTheme: {
                    themeName: state.outlineProduction.visualSystem.themeName || '',
                    palette: state.outlineProduction.visualSystem.palette
                }
            } : {})
        } : { outlinePages: legacyPageProgress(state), outlinePlanId: (state?.request || row.input_request)?.outlinePlan?.id }),
        canRegenerate: ['completed', 'failed', 'expired'].includes(task.status) && Boolean(state?.request?.title) && !state.request.runId && !state.request.outlinePlan && !data.library?.copyOf,
        ...(state?.request?.regeneratedFrom ? { regeneratedFrom: state.request.regeneratedFrom } : {}),
        ...((task.status === 'input_required' || ['expired', 'failed'].includes(task.status)) && !state?.response && inputRequest ? { inputRequest } : {}),
        ...(hasPriorDelivery ? { hasPriorDelivery: true } : {}),
        result: hasPriorDelivery ? { ...data.publicResult, message: task.error?.message || progress?.message || '' }
            : ['completed', 'failed', 'cancelled', 'expired'].includes(task.status) ? data.publicResult || { message: data.message || '' } : undefined };
}
async function accessibleTask(user, id) {
    let row = await repository.read(user, id);
    if (!row) return null;
    const task = await taskStore.getForUser(id, user);
    if (!task) return null;
    if (row.status !== task.status) row = await repository.read(user, id);
    if (!row) return null;
    await ensureAccess(user, row.result_json.state?.request || row.input_request);
    return { row, task };
}
async function get(user, id) {
    const result = await accessibleTask(user, id);
    if (!result) return result;
    const value = publicResult(result.row, result.task);
    const waiting = value.status === 'working' && require('../../model-request-monitor').taskQueueMessage(user, id);
    if (waiting) value.progress = { ...value.progress, modelQueueMessage: waiting };
    return value;
}
const reviewPreviews = createReviewPreviewService(accessibleTask);
const readSnapshot = (user, id, kind) => progressSnapshots.readSnapshot(user, id, kind, accessibleTask);
async function readReviewDraft(user, id, { lookup = accessibleTask, readOutput = runtime.readOutput } = {}) {
    const result = await lookup(user, id);
    const draft = result && reviewDraftFor(result.row, result.task);
    if (!draft) throw runtime.error('待核验草稿暂不可用，请刷新任务状态。', 'PPT_MASTER_DRAFT_UNAVAILABLE', 404);
    let buffer;
    try {
        buffer = await readOutput(user, id, 'review-draft.pptx');
    } catch (error) {
        if (!['ENOENT', 'PPT_SERVICE_OUTPUT_MISSING'].includes(error.code)) throw error;
        throw runtime.error('待核验草稿已不可用，请在检查点可用时继续制作。', 'PPT_MASTER_DRAFT_UNAVAILABLE', 404);
    }
    const current = await lookup(user, id);
    const stillAvailable = current && reviewDraftFor(current.row, current.task);
    if (!stillAvailable || stillAvailable.sha256 !== draft.sha256 || buffer.length !== draft.byteSize
        || crypto.createHash('sha256').update(buffer).digest('hex') !== draft.sha256) {
        throw runtime.error('待核验草稿已变化，请刷新任务后重试。', 'PPT_MASTER_DRAFT_CHANGED', 409);
    }
    const title = current.row.result_json.state.request.title || '演示文稿';
    return { buffer, filename: title.replace(/[\r\n\\/]/g, '_') + '-待核验草稿.pptx' };
}
async function prepareInputs(user, id, request, deps = {}) {
    const storeInput = deps.inputFile || runtime.inputFile;
    const input = (owner, taskId, name, buffer) => storeInput(owner, taskId, name, buffer, { signal: deps.signal });
    const inputFiles = [], inputDigests = [];
    for (const [index, material] of request.materials.entries()) {
        const name = 'material-' + (index + 1) + '.md';
        const file = await input(user, id, name, Buffer.from(material.text, 'utf8'));
        material.path = file; inputFiles.push({ path: file, title: material.title, kind: 'text' }); inputDigests.push(material.digest);
    }
    if (request.template?.type === 'organization') {
        const template = await service.resolveTemplateVersionForUser(user, request.template.id, request.template.version, { forCreation: true });
        if (!template?.sourceAvailable || (template.sourceFormat || template.definition?.importMetadata?.sourceFormat) !== 'pptx') throw runtime.error('单位模板没有可用的授权PPTX源文件。', 'PPT_MASTER_TEMPLATE_FORBIDDEN', 403);
        const ref = template.definition?.importMetadata?.sourceRef;
        if (!ref) throw runtime.error('单位模板的源文件引用缺失，请管理员重新导入。');
        const tenant = await require('../../agent-tenant-context').assertTenantContext(user);
        const loaded = await require('../../agent-artifact-cas').readBuffer({ ref, tenantId: tenant.tenantId, userId: user.id, tenantScoped: true });
        const file = await input(user, id, 'source.pptx', loaded.buffer);
        inputFiles.push({ path: file, title: template.name, kind: 'native_pptx', templateVersion: template.version });
        inputDigests.push(crypto.createHash('sha256').update(loaded.buffer).digest('hex'));
    }
    if (request.sourceAssetId) {
        const loaded = await (deps.getAsset || service.getPresentationAsset)(user, request.sourceAssetId);
        if (!loaded) throw runtime.error('源文件不存在或无权访问。', 'PPT_MASTER_SOURCE_FORBIDDEN', 403);
        const extension = contract.primaryExtension(request, loaded.asset.mimeType);
        const file = await input(user, id, 'source' + extension, loaded.buffer);
        inputFiles.push({ path: file, title: loaded.asset.filename, kind: extension === '.pptx' ? 'native_pptx' : 'image' });
        inputDigests.push(crypto.createHash('sha256').update(loaded.buffer).digest('hex'));
    }
    for (const assetId of request.assetIds || []) {
        if (assetId === request.sourceAssetId) continue;
        const loaded = await (deps.getAsset || service.getPresentationAsset)(user, assetId);
        if (!loaded) throw runtime.error('补充素材不存在或无权访问。', 'PPT_MASTER_SOURCE_FORBIDDEN', 403);
        const extension = ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/mpeg': '.mp3', 'audio/ogg': '.ogg',
            'video/mp4': '.mp4', 'font/ttf': '.ttf', 'font/otf': '.otf', 'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx' })[loaded.asset.mimeType];
        if (!extension) throw runtime.error('补充素材格式尚未支持，请使用图片、音频、视频、字体或PPTX。');
        const file = await input(user, id, 'asset-' + assetId + extension, loaded.buffer);
        inputFiles.push({ path: file, title: loaded.asset.filename, kind: loaded.asset.mimeType,
            ...(request.decorativeImages && /^image\/(?:png|jpeg|webp)$/.test(loaded.asset.mimeType) ? { imageRole: 'decorative' } : {}) });
        inputDigests.push(crypto.createHash('sha256').update(loaded.buffer).digest('hex'));
    }
    return { ...request, inputFiles, inputDigests, materials: request.materials.map(({ text: _text, ...material }) => material) };
}
async function run(id, user, deps = {}) {
    if (!active.begin(id)) return;
    const lease = crypto.randomUUID(), store = deps.store || taskStore, repo = deps.repository || repository;
    let claimed;
    try { claimed = await repo.claim(user, id, lease); } catch (error) { active.finish(id); throw error; }
    if (!claimed) { active.finish(id); return; }
    const controller = store.beginExecution(id), signal = controller.signal;
    let state, progress = { phase: 'preparing', message: '正在准备完整制作引擎。' }, renewing = false;
    const ensureLeaseAlive = async () => {
        signal.throwIfAborted();
        const leased = repo.executionStatus ? await repo.executionStatus(user, id) : {
            ...await repo.read(user, id), status: (await store.getForUser(id, user))?.status
        };
        if (leased?.status !== 'working') throw runtime.error('制作任务已停止或过期。', 'PPT_MASTER_STOPPED', 409);
        if ((leased.lease ?? leased.result_json?._lease) !== lease || Number(leased.leaseUntil ?? leased.result_json?._leaseUntil) < Date.now() / 1000) throw runtime.error('制作任务租约已被其他执行单元接管。', 'PPT_MASTER_LEASE_LOST', 409);
        if (!await (deps.parentActive || repository.parentActive)(state.request.runId, user)) throw runtime.error('所属任务已停止，制作引擎不再继续执行。', 'PPT_MASTER_PARENT_STOPPED', 409);
    };
    const ensureCurrent = async () => {
        await ensureLeaseAlive();
        await (deps.ensureAccess || ensureAccess)(user, state.request);
    };
    const checkpoint = async (nextState, nextProgress) => {
        await ensureLeaseAlive(); state = nextState;
        progress = { ...nextProgress, steps: state.steps, maxSteps: state.request.maxSteps, usedTokens: state.usedTokens, tokenBudget: state.request.tokenBudget };
        if (!await repo.save(user, id, lease, state, progress)) throw runtime.error('制作任务租约已变化，旧执行已停止。', 'PPT_MASTER_LEASE_LOST', 409);
    };
    const heartbeat = setInterval(() => {
        if (renewing || !state) return;
        renewing = true;
        // 心跳仅做轻量级租约与运行态续期，避免每 10 秒重复查询全套模板与素材权限。
        ensureLeaseAlive().then(() => repo.renew(user, id, lease)).then(saved => {
            if (!saved) throw runtime.error('制作任务租约已变化。', 'PPT_MASTER_LEASE_LOST', 409);
        }).catch(error => controller.abort(error)).finally(() => { renewing = false; });
    }, 10000);
    heartbeat.unref?.();
    try {
        const row = await repo.read(user, id);
        state = row.result_json.state;
        if (!state) {
            // 只有从原任务通过权限复核的重新生成入口能登记继承资料。
            const { inheritedSupplements, previousPlan, ...request } = row.input_request;
            state = { request, steps: 0, usedTokens: 0, bootstrapped: false,
                ...(inheritedSupplements?.length ? { userSupplements: inheritedSupplements, inheritedSupplementCount: inheritedSupplements.length } : {}),
                ...(previousPlan ? { previousPlan } : {}) };
        }
        state.startedAt ||= Date.parse(row.created_at) || Date.now();
        const currentRuntime = await checkpointIdentity(user, id, state);
        deployment.assertCheckpoint(state, currentRuntime);
        state.runtimeImage ||= currentRuntime;
        await ensureCurrent();
        if (state.request.outlinePlan && !state.outline) {
            const { id: planId, revision, digest } = state.request.outlinePlan;
            const { materials, ...approved } = await outlinePlans.read(user, planId, revision, digest);
            const candidate = state.request.outlinePlan.candidate;
            const scoped = candidate ? require('../presentation-page-candidates').singlePage(approved, candidate.index) : approved;
            state.outline = { ...scoped, visualReviewVersion: 1 };
            state.request.materials = candidate ? materials.filter(material => scoped.sources.some(source => source.id === material.id)) : materials;
        }
        if (!state.prepared) { state.request = await prepareInputs(user, id, state.request, { ...deps, signal }); state.prepared = true; await checkpoint(state, progress); }
        if (initializeReview(state)) {
            if (state.bootstrapped) state.messages?.push({ role: 'user', content: '请按当前宿主要求核对方案与现有文件。旧确认缺少可核验清单，请重新提交最终方案供用户批准。' });
            await checkpoint(state, { phase: 'preparing', message: '已启用最终方案确认与交付核验。' });
        }
        if (invalidateLegacyReceipt(state)) {
            await checkpoint(state, { phase: 'delivery', message: '正在按最新清单重新核对已导出文件中的正文要点。' });
        }
        const issue = state.request.outlinePlan ? '' : approvalIssue(state);
        if (issue) {
            state.previousPlan = state.review.approvals.design.plan;
            delete state.revisionReadOffsets;
            reopenReview(state);
            state.messages.push({ role: 'user', content: issue + '原清单可通过 read 读取 previous-plan.json。请沿用已核实事实重提清单。' });
            await checkpoint(state, { phase: 'authoring', message: '正在重新核对已保存清单的标题数据和模板规则。' });
        }
        const captureProgress = async (nextState, action, output) => {
            try { await progressSnapshots.capture(user, id, lease, nextState, action, output, { signal, ensureCurrent }); }
            catch (error) {
                signal.throwIfAborted();
                logger.warn({ taskId: id, code: error.code || error.name }, 'PPT Master 制作快照未保存');
            }
        };
        let result, prepared;
        for (let finalPass = 0; finalPass < 4; finalPass++) {
            result = state.deliveryReceipt ? { receipt: state.deliveryReceipt }
                : await (deps.drive || (state.request.outlinePlan ? driveOutline : drive))(user, id, state, { signal, ensureCurrent, checkpoint, captureProgress, taskId: id }, deps.driverDeps || {});
            await ensureCurrent();
            if (result.pending) {
                await checkpoint(state, { phase: 'input_required', message: result.pending.question });
                await store.requestInput(id, user, result.pending, { expectedLease: lease }); return;
            }
            if (state.deliveryReview) {
                const templateApplication = verifyReceipt(result.receipt, exportReview(state, state.deliveryReview.project, state.deliveryReview.templateOnly));
                if (templateApplication) result.receipt = { ...result.receipt, packageCheck: { ...result.receipt.packageCheck, templateApplication } };
            }
            else throw runtime.error('交付缺少已批准的核验记录，请重新确认。', 'PPT_MASTER_CHECKLIST_UNVERIFIED', 422);
            if (state.outline && (!state.outlineProduction?.checkedReadable || state.outline.visualReviewVersion !== 1)) {
                throw runtime.error('这份任务的页面尚未通过当前交付检查，请打开已确认大纲重新制作。', 'PPT_MASTER_OUTLINE_FINAL_REVIEW_REQUIRED', 409);
            }
            const outline = state.outline || componentOutline(state);
            if (outline && !deps.deliver) await checkpoint(state, { phase: 'delivery', message: '正在核对最终 PPTX 的逐页渲染与整稿构图。' });
            const reviewStarted = Date.now();
            try {
                prepared = deps.deliver ? null : await (deps.prepareDelivery || prepareDelivery)(user, id, state.request, result.receipt,
                    { signal, engine: state.engine, outline, exportPath: state.lastExport?.path,
                        checklist: outline ? exportReview(state, state.deliveryReview.project).checklist : undefined });
                break;
            } catch (reviewErr) {
                if (finalPass < 3 && retryComponentOverflow(state, reviewErr)) {
                    await checkpoint(state, { phase: 'authoring', message: `第 ${reviewErr.pageNumber} 页导出后文字越界，正在调整换行并复检整稿。` });
                    continue;
                }
                const autoRepairs = Number(state.outlineProduction?.finalAutoRepairs || 0);
                const repairedPages = Array.isArray(state.outlineProduction?.finalAutoRepairedPages)
                    ? state.outlineProduction.finalAutoRepairedPages : [];
                const targetPage = reviewErr.code === 'PPT_MASTER_OUTLINE_FINAL_REVIEW_REQUIRED' && reviewErr.pageNumber > 0
                    ? state?.outlineProduction?.pages?.[reviewErr.pageNumber - 1] : null;
                if (finalPass < 3 && state.outline && targetPage && autoRepairs < 3 && !repairedPages.includes(reviewErr.pageNumber)) {
                    const cap = state.outlineProduction?.aiWindow ? 8 : 6;
                    if (targetPage.attempts < cap) {
                        state.outlineProduction.finalAutoRepairs = autoRepairs + 1;
                        state.outlineProduction.finalAutoRepairedPages = [...repairedPages, reviewErr.pageNumber];
                        targetPage.status = 'pending';
                        targetPage.retryUntil = Math.min(cap, Math.max(targetPage.retryUntil, targetPage.attempts + 2));
                        targetPage.failures.push({ code: reviewErr.code, message: reviewErr.message, digest: targetPage.sourceDigest });
                        targetPage.qualityFeedback = reviewErr.message;
                        delete state.deliveryReceipt;
                        delete state.deliveryRetryAttempted;
                        await checkpoint(state, { phase: 'authoring', message: `第 ${reviewErr.pageNumber} 页终稿视觉复核未通过，正在自动重排修复。` });
                        continue;
                    }
                }
                throw reviewErr;
            } finally {
                if (!deps.deliver) {
                    const timings = state.phaseTimings ||= {};
                    timings.deliveryReviewMs = (timings.deliveryReviewMs || 0) + Math.max(0, Date.now() - reviewStarted);
                }
            }
        }
        if (state.outlineProduction && prepared?.metadata?.checks?.visualReview) state.outlineProduction.visualReview = prepared.metadata.checks.visualReview;
        await ensureCurrent();
        const completion = result.receipt.templateOnly ? '模板工作区通过上游校验，完整模板源包已登记。尚未自动发布到组织模板库。'
            : state.outline ? outlineCompletionMessage(state)
                : state.request.draftFirst ? state.draftCitationIssues?.length
                    ? `初稿已生成，仍有 ${state.draftCitationIssues.length} 处数据待核对，请补充依据后再用于汇报。`
                    : '初稿已生成。可预览、下载或提出修改要求。'
                    : '制作完成。可下载原生 PPTX 和项目源包，复杂对象可在 PowerPoint 或上游项目中继续编辑。';
        const sourceWarning = prepared?.sourcePackageWarning;
        const message = state.outline && sourceWarning ? completion + ' ' + sourceWarning : sourceWarning || completion;
        const finish = async executor => {
            const completionStore = executor ? taskStore.createToolTaskStore({ queryOne: executor.queryOne, execute: executor.execute }) : store;
            const output = deps.deliver ? await deps.deliver(user, id, state.request, result.receipt, { signal, engine: state.engine })
                : await commitDelivery(user, id, state.request, prepared, executor);
            signal.throwIfAborted();
            markMilestone(state, 'delivered');
            const completed = await completionStore.complete(id, user, { state, usedTokens: state.usedTokens, steps: state.steps, progress: { ...progress, phase: 'finished', message },
                publicResult: { ...output, engineRevision: state.engine?.revision || runtime.lock.revision, message } }, { expectedLease: lease });
            if (executor && completed?.status !== 'completed') throw runtime.error('交付时任务已停止，未提交文件记录。', 'PPT_MASTER_STOPPED', 409);
        };
        if (deps.deliver) await finish();
        else await repo.withExecution(user, id, lease, finish);
        if (!deps.deliver) await recordTrial(user, state, 'readback', 'complete');
    } catch (error) {
        if (error.code === 'PPT_MASTER_OUTLINE_FINAL_REVIEW_REQUIRED' && error.pageNumber > 0) {
            const page = state?.outlineProduction?.pages[error.pageNumber - 1];
            if (page) {
                page.status = 'needs_attention';
                page.retryUntil = page.attempts;
                page.failures.push({ code: error.code, message: error.message });
                page.qualityFeedback = error.message;
                delete state.deliveryReceipt;
            }
        }
        const latestTask = await store.getForUser(id, user).catch(() => null);
        if (!deps.deliver) await recordTrial(user, state, /EXPORT|FINAL_REVIEW/u.test(error.code) ? 'readback'
            : /MODEL/u.test(error.code) ? 'model' : /TEMPLATE/u.test(error.code) ? 'template'
                : /VALID|CHECK/u.test(error.code) ? 'validation' : 'write',
        latestTask?.status === 'cancelled' ? 'cancelled' : /TIMEOUT/u.test(error.code) ? 'timeout' : 'failed');
        if (latestTask?.status === 'working') await store.complete(id, user, { state, progress: { ...progress, phase: 'interrupted' }, publicResult: { message: String(error.message).slice(0, 1200) } },
            { expectedLease: lease, failed: true, errorCode: error.code || 'PPT_MASTER_FAILED', errorMessage: String(error.message).slice(0, 1200) });
    } finally { clearInterval(heartbeat); await repo.release(user, id, lease).catch(() => {}); store.endExecution(id, controller); active.finish(id); }
}
async function start(user, input, context = {}) {
    const { tenantId } = await assertTenantContext(user);
    const available = await runtime.availability();
    const normalized = contract.normalize(input);
    const request = { ...normalized, draftFirst: context.outlinePlan ? context.outlinePlan.hasIssues : normalized.operation !== 'create_template',
        ...(!context.outlinePlan && normalized.operation === 'generate' && ['default', 'quick'].includes(normalized.profile)
            ? { requireOutlineContent: true, pageStrategy: normalized.profile === 'quick' ? 'components' : 'precision' } : {}),
        ...(context.outlinePlan ? { outlinePlan: context.outlinePlan } : {}), runId: String(context.run?.id || context.runId || ''),
        ...(context.regeneratedFrom ? { regeneratedFrom: context.regeneratedFrom, inheritedSupplements: context.inheritedSupplements,
            previousPlan: context.previousPlan } : {}) };
    if (request.previousPlan || request.inheritedSupplements?.length) {
        request.sourceDigest = crypto.createHash('sha256').update(require('../../canonical-json').canonicalJson([
            normalized.sourceDigest, request.inheritedSupplements || [], request.previousPlan || null
        ])).digest('hex');
    }
    runtime.requireReady(available, request.operation);
    if (context.outlinePlan && available.outlineReady === false) {
        throw runtime.error('制作服务暂不支持按大纲制作，可先生成可编辑初稿。', 'PPT_MASTER_OUTLINE_ENGINE_UNAVAILABLE', 503);
    }
    const visionRequired = await ensureAccess(user, request, { forCreation: true });
    if (!context.outlinePlan) await checkModel(user, request, { visionRequired, signal: context.signal });
    context.signal?.throwIfAborted();
    const task = await repository.admit(user, client => { deployment.assertAccepting(); return taskStore.createToolTaskStore({ queryOne: client.queryOne, execute: client.execute }).create({ user, tenantId, toolName: repository.TOOL, inputRequest: request, ttlMs: 60 * 60 * 1000 }); }, '', context.outlinePlan?.requestKey);
    if (task.reused) return get(user, task.id);
    setImmediate(() => run(task.id, user, { driverDeps: { budget: context.budget } }).catch(error => require('../../../logger').logger.warn({ taskId: task.id, code: error.code }, '完整PPT制作任务无法登记状态')));
    return { ...task, progress: { phase: 'preparing', message: '制作任务已创建。' } };
}
async function recordTrial(user, state, stage, outcome) {
    const ref = state?.request?.outlinePlan;
    if (!ref?.tenantId || ref.candidate) return;
    await require('../presentation-production-trials').delivery(user, ref.tenantId, { planId: ref.id, master: true },
        stage, outcome, { delivered: outcome === 'complete', usedTokens: state.usedTokens });
}

async function startOutline(user, planId, input, candidate) {
    if (!Number.isSafeInteger(input.revision) || !/^[a-f0-9]{64}$/u.test(input.digest || '')) {
        throw runtime.error('请提供有效的已确认大纲版本和摘要。');
    }
    const plan = await outlinePlans.read(user, planId, input.revision, input.digest);
    outlinePlans.assertApprovedOutlineEvidence(plan);
    const template = outlinePlans.templateSnapshot(input.templateId || plan.template.id);
    if (input.templateId && input.templateVersion !== template.version || !input.templateId && plan.template.version !== template.version) {
        throw runtime.error('所选模板版本已变化，请重新选择。', 'PPT_MASTER_OUTLINE_TEMPLATE_INVALID', 409);
    }
    const selectedModelId = typeof input.modelId === 'string' || typeof input.modelId === 'number'
        ? String(input.modelId).trim() : '';
    let effectiveModelId = plan.modelId;
    if (selectedModelId && selectedModelId !== String(plan.modelId || '')) {
        const chosen = await getRunnableModelForUserAsync(selectedModelId, user);
        if (!chosen || chosen.secret_error) {
            throw runtime.error('所选制作模型不可用，请重新选择。', 'PPT_MASTER_MODEL_UNAVAILABLE', 403);
        }
        effectiveModelId = String(chosen.id);
    }
    const { tenantId } = await require('../../agent-tenant-context').assertTenantContext(user);
    const { OUTLINE_LAYOUT_REVISION } = require('./outline-layout');
    const requestKey = crypto.createHash('sha256').update(JSON.stringify([tenantId, plan.id, plan.digest, template.id, template.version, effectiveModelId, OUTLINE_LAYOUT_REVISION, ...(candidate ? [candidate] : [])])).digest('hex');
    const ref = { id: plan.id, revision: plan.revision, digest: plan.digest, templateVersion: template.version, tenantId, requestKey,
        hasIssues: plan.issues.length > 0, ...(candidate ? { candidate } : {}) };
    try {
        return await start(user, { title: candidate ? plan.pages[candidate.index].title.slice(0, 120) : plan.title,
            instruction: '按用户确认的大纲制作。', modelId: effectiveModelId, pageCount: candidate ? 1 : plan.pages.length,
            ...(candidate ? { presentationId: candidate.presentationId } : {}),
            template: { type: 'runtime', id: template.id }, productionProfile: plan.productionProfile },
        { outlinePlan: ref });
    } catch (error) {
        await recordTrial(user, { request: { outlinePlan: ref } }, 'template', 'failed');
        throw error;
    }
}
async function candidateSource(user, id) {
    const result = await accessibleTask(user, id);
    const candidate = result?.row.result_json?.state?.request?.outlinePlan?.candidate;
    if (!candidate || result.task.status !== 'completed' || result.row.result_json.library?.archived) {
        throw runtime.error('候选尚未完成或已经失效，请重新美化。', 'PPT_MASTER_CANDIDATE_INVALID', 409);
    }
    return { candidate, ...await require('./completed-preview').completedSource(user, id, result) };
}
async function respond(user, id, input, deps = {}) {
    const repo = deps.repository || repository, store = deps.store || taskStore;
    const row = await repo.read(user, id), task = await store.getForUser(id, user);
    if (!row || !task) throw runtime.error('制作任务不存在或无权访问。', 'PPT_MASTER_NOT_FOUND', 404);
    if (task.status !== 'input_required' && !(['expired', 'failed'].includes(task.status) && row.result_json.state?.pendingKind)) throw runtime.error('当前任务没有待确认问题。', 'PPT_MASTER_NOT_WAITING', 409);
    const state = row.result_json.state;
    if (row.result_json.workspaceCleanedAt) throw runtime.error('制作工作区保留期已结束，请重新制作。', 'PPT_MASTER_WORKSPACE_EXPIRED', 409);
    const pending = pendingInput(id, state, row.input_request);
    if (state.pendingInput?.imageReview && (input?.decision !== 'clarify' || !pending || input.promptId !== pending.promptId)) {
        throw runtime.error('请刷新并核对当前图片，再提交转录答复。', 'PPT_MASTER_CONFIRMATION_CHANGED', 409);
    }
    const decision = parseDecision(input, pending, { continueDraft: draftContinuation(pending) });
    deployment.assertCheckpoint(state, await checkpointIdentity(user, id, state, deps.identity));
    await (deps.ensureAccess || ensureAccess)(user, state.request);
    if (decision.answer) decision.source = registerSupplement(state, decision.answer, decision.decision, decision.promptId);
    if (decision.decision === 'continue' && state.request.operation !== 'create_template') state.request.draftFirst = true;
    state.response = decision;
    const accept = () => repo.acceptResponse(user, id, state);
    const accepted = task.status === 'input_required' ? await accept() : await repo.admit(user, () => { deployment.assertAccepting(); return accept(); }, id);
    if (!accepted) throw runtime.error('确认问题状态已变化，请刷新后核对。', 'PPT_MASTER_BUSY', 409);
    active.continue(id, () => (deps.run || run)(id, user).catch(() => {})); return (deps.get || get)(user, id);
}
async function cancel(user, id) {
    if (!await repository.read(user, id)) return null;
    await taskStore.requestCancel(id, user);
    try { return await get(user, id); } catch (error) {
        if (![403, 404].includes(error.status)) throw error;
        const task = await taskStore.getForUser(id, user);
        return task && { id: task.id, status: task.status };
    }
}
async function latest(user, presentationId) { const row = await repository.latest(user, presentationId); return row ? get(user, row.id) : null; }
async function recent(user, { list = repository.recent, checkAccess = ensureAccess } = {}) {
    const items = await list(user), visible = [];
    for (const item of items) {
        const request = item.request || {};
        try { await checkAccess(user, request); }
        catch (error) { if ([403, 404].includes(error.status)) continue; throw error; }
        visible.push({ id: item.id, status: item.status, title: request.title || '演示文稿', createdAt: item.created_at,
            ...(item.has_saved_review_pages ? { hasSavedReviewPages: true } : {}),
            ...(item.has_progress_snapshot ? { hasProgressSnapshot: true } : {}) });
    }
    return visible;
}
async function listDrafts(user, options, { list = repository.draftCandidates, checkAccess = ensureAccess,
    rendition = require('../../agent-artifact-renditions').getRenditionForUser } = {}) {
    if (options.status && !['draft', 'archived'].includes(options.status)) return [];
    const { tenantId } = await require('../../agent-tenant-context').assertTenantContext(user);
    const match = value => value ? '%' + value.replace(/[\\%_]/g, '\\$&') + '%' : '';
    const filters = { ...options, search: match(options.search), createdBy: match(options.createdBy), tag: match(options.tag) };
    const drafts = new Map();
    const append = async row => {
        if (drafts.has(row.id)) return;
        try {
            await checkAccess(user, row.request);
            if (!(await rendition(row.rendition_id, user))) return;
        } catch (error) {
            if ([403, 404].includes(error.status)) return;
            throw error;
        }
        const template = row.request.template;
        const engineTemplate = template?.type === 'runtime' && require('../presentation-template-catalog').runtimeTemplate(template.id);
        drafts.set(row.id, { id: row.id, masterDraft: true, title: row.artifact_title, status: row.library?.archived ? 'archived' : 'draft', updatedAt: row.updated_at,
            ...(row.native_version ? { nativeVersion: Number(row.native_version) } : {}),
            favorite: row.library?.favorite === true, tags: row.library?.tags || [],
            ownerName: row.nickname || row.username, template: { id: template?.id, name: engineTemplate?.name || 'PPT Master' } });
    };
    const limit = options.all ? 100 : filters.limit;
    for (let offset = 0; ; offset += limit) {
        const rows = await list(user, tenantId, { ...filters, limit, offset });
        for (const row of rows) await append(row);
        if (!options.all || rows.length < limit) break;
    }
    return [...drafts.values()];
}
async function activeTask(user) {
    const row = await repository.findActive(user);
    if (!row) return null;
    try { return await get(user, row.id); } catch (error) {
        if (![403, 404].includes(error.status)) throw error;
        const task = await taskStore.getForUser(row.id, user);
        return task && { id: task.id, status: task.status, progress: { message: '该任务的来源已不可访问，可停止任务。' } };
    }
}
async function resume(user, id, input = {}, signal) {
    const row = await repository.read(user, id), state = row?.result_json.state;
    if (row?.result_json.workspaceCleanedAt) throw runtime.error('制作工作区保留期已结束，请从已确认大纲或原材料重新制作。', 'PPT_MASTER_WORKSPACE_EXPIRED', 409);
    if (!state || active.has(id)) throw runtime.error('任务尚在执行或没有可恢复的检查点。', 'PPT_MASTER_BUSY', 409);
    deployment.assertCheckpoint(state, await checkpointIdentity(user, id, state));
    await ensureAccess(user, state.request);
    if (state.request.outlinePlan) {
        const outline = state.request.outlinePlan;
        const approved = await outlinePlans.read(user, outline.id, outline.revision, outline.digest);
        outlinePlans.assertApprovedOutlineEvidence(approved);
        if (state.outline && state.outline.visualReviewVersion !== 1) {
            throw runtime.error('旧检查点缺少成稿视觉复核，请从已确认大纲重新制作。', 'PPT_MASTER_OUTLINE_FINAL_REVIEW_REQUIRED', 409);
        }
        if (input.outlinePage !== undefined) retryOutlinePage(state, input.outlinePage);
        else if (state.outlineProduction?.projectError) {
            throw runtime.error('请更换模板或调整大纲后重新制作。', 'PPT_MASTER_OUTLINE_PROJECT_INVALID', 409);
        } else if (state.outlineProduction?.pages.some(page => page.status === 'needs_attention')) {
            throw runtime.error('请在逐页检查中选择要重试的页面。', 'PPT_MASTER_OUTLINE_PAGE_RETRY_UNAVAILABLE', 409);
        }
        const allowCompleted = Boolean(input.outlinePage !== undefined && row.status === 'completed');
        if (!await repository.admit(user, () => { deployment.assertAccepting(); return repository.resume(user, id, state, null, allowCompleted, row.review_revision); }, id)) {
            throw runtime.error('任务状态已变化，请刷新后重试。', 'PPT_MASTER_BUSY', 409);
        }
        setImmediate(() => run(id, user).catch(() => {}));
        return get(user, id);
    }
    if (input.resumeNote !== undefined && (typeof input.resumeNote !== 'string' || input.resumeNote.length > 4000)) {
        throw runtime.error('补充说明请填写四千字以内的有效文字。');
    }
    const resumeNote = input.resumeNote?.trim() || '';
    if (state.outline && state.request.pageStrategy) {
        if (input.pages !== undefined || input.outlinePage !== undefined && Object.keys(input).some(key => key !== 'outlinePage')) {
            throw runtime.error('请在逐页检查中单独选择要重新制作的页面。', 'PPT_MASTER_OUTLINE_PAGE_RETRY_UNAVAILABLE', 409);
        }
        if (input.outlinePage !== undefined) {
            exportReview(state, state.managedProject);
            retryOutlinePage(state, input.outlinePage);
        } else if (!input.revisePlan && state.outlineProduction?.pages.some(page => page.status === 'needs_attention')) {
            throw runtime.error('请在逐页检查中选择要重试的页面。', 'PPT_MASTER_OUTLINE_PAGE_RETRY_UNAVAILABLE', 409);
        }
    } else if (input.outlinePage !== undefined) retryLegacySource(state, input.outlinePage);
    else if (row.error_code === 'PPT_MASTER_PAGE_SOURCE_RETRIES_EXHAUSTED') {
        throw runtime.error('请在逐页检查中选择要重试的页面。', 'PPT_MASTER_OUTLINE_PAGE_RETRY_UNAVAILABLE', 409);
    }
    if (input.revisePlan !== undefined && typeof input.revisePlan !== 'boolean'
        || input.revisePlan && !resumeNote || input.pages !== undefined && resumeNote) {
        throw runtime.error('请填写调整说明，并选择普通续作或按页修复。');
    }
    const modelId = input.modelId === undefined ? state.request.modelId : String(input.modelId || '').trim();
    if (!modelId || modelId.length > 160) throw runtime.error('请选择可用的制作模型。');
    const changedModel = modelId !== state.request.modelId;
    const paused = citationPaused(state, row.error_code);
    const workflow = progressFor(state);
    const hadCitationDraft = Boolean(state.citationDraft && state.citationRepair?.length);
    const recheck = paused && !resumeNote && !changedModel && hadCitationDraft && canRecheckDraft(state);
    if (paused && !resumeNote && !changedModel && !recheck) throw runtime.error('请补充可核对的事实、填写修改意见，或切换制作模型后继续。', CITATION_REVIEW_REQUIRED, 409);
    if (input.pages !== undefined) {
        if (!['failed', 'expired'].includes(row.status) || !state.reviewDraft || !state.pageReview || !state.pageSources?.length || state.engine?.pageRepair !== 1) {
            throw runtime.error('当前任务没有可按页修复的草稿，请检查任务或重新生成整份。', 'PPT_MASTER_PAGE_REPAIR_UNAVAILABLE', 409);
        }
        if (input.draftRevision !== state.reviewDraft.sha256) throw runtime.error('草稿已更新，请刷新后重新选择页面。', 'PPT_MASTER_DRAFT_CHANGED', 409);
        const failedPages = new Set(state.pageReview.failedPages.map(page => page.page));
        if (!Array.isArray(input.pages) || !input.pages.length || input.pages.length > failedPages.size
            || new Set(input.pages).size !== input.pages.length || input.pages.some(page => !failedPages.has(page))) {
            throw runtime.error('请选择需要修复的未通过页面。');
        }
        if (input.repairNote !== undefined && (typeof input.repairNote !== 'string' || input.repairNote.length > 1000)) {
            throw runtime.error('修改意见请填写一千字以内的文字。');
        }
        const pages = [...input.pages].sort((a, b) => a - b);
        const project = state.review?.approvals?.design?.plan?.project;
        const previousPages = state.pageRepair?.pages;
        if (!startPageRepair(state, project, pages, 1, { previousPages, note: input.repairNote?.trim() })) {
            throw runtime.error('缺少原导出回执，暂不能从此检查点修页。请下载保留的草稿或重新生成整份。', 'PPT_MASTER_PAGE_REPAIR_UNAVAILABLE', 409);
        }
    }
    if (changedModel) {
        await checkModel(user, { ...state.request, modelId, previousPlan: state.previousPlan,
            inheritedSupplements: state.userSupplements?.slice(0, state.inheritedSupplementCount || 0) }, { visionRequired: imageCoverage(state).total > 0, signal });
        signal?.throwIfAborted();
    }
    const maxSteps = Number(input.maxSteps || state.request.maxSteps), tokenBudget = contract.normalizeTokenBudget(input.tokenBudget, state.request.tokenBudget);
    if (!Number.isInteger(maxSteps) || maxSteps < state.request.maxSteps || maxSteps > 160) throw runtime.error('继续轮次只能在上限内增加，不能重置累计消耗。');
    state.request.maxSteps = maxSteps; state.request.tokenBudget = tokenBudget; state.request.modelId = modelId;
    if (recheck) state.savedSourcesOnly = true;
    else if (resumeNote || changedModel) {
        delete state.savedSourcesOnly;
        delete state.savedRecheckFailed;
        delete state.savedRecheckVersion;
    }
    if (resumeNote) {
        const source = registerSupplement(state, resumeNote, 'resume');
        resetCitationRepair(state, { allowRevision: input.revisePlan === true });
        if (input.revisePlan === true) {
            reopenReview(state);
            delete state.planBatch;
        }
        state.messages ||= [];
        state.messages.push({ role: 'user', content: '用户在检查点补充说明 [引用来源 ' + source + ']：' + resumeNote });
    } else if (paused && (changedModel || recheck)) resetCitationRepair(state);
    const stalled = ['PPT_MASTER_NO_PROGRESS', 'PPT_MASTER_AUTHORING_READ_LIMIT'].includes(row.error_code);
    if (stalled || row.error_code === 'PPT_MASTER_PHASE_LIMIT' || workflow && workflow.calls >= workflow.limit) delete state.workflowProgress;
    else if (state.workflowProgress && workflow && workflow.calls > Math.max(0, workflow.limit - 4)) {
        state.workflowProgress.calls = Math.max(0, workflow.limit - 4);
    }
    delete state.firstPageInspectionRounds;
    if (state.projectPreparation) delete state.projectPreparation.recoveryRounds;
    if (stalled || state.inspectionRepairPending) delete state.focusModelHistory;
    state.inspectionRepairAttempts = 0;
    delete state.inspectionRepairPending;
    delete state.inspectionDiagnostic;
    // 仅在超时、连接断开或上下文超限恢复时优先整理历史，避免普通阶段/工具续跑误清空已读指引与材料。
    if (['PPT_MASTER_MODEL_TIMEOUT', 'PPT_MASTER_MODEL_CONNECTION', 'PPT_MASTER_UPSTREAM_CONTEXT_LIMIT', 'ECONNABORTED', 'ETIMEDOUT'].includes(row.error_code)
        || row.error_code === 'AI_ENDPOINT_CIRCUIT_OPEN' && /timeout of \d+ms exceeded/i.test(row.error_message || '')) {
        state.focusModelHistory = true;
    }
    if (state.messages) {
        const recoveryCode = paused && row.error_code === 'PPT_MASTER_PHASE_LIMIT' ? CITATION_REVIEW_REQUIRED : row.error_code;
        const repair = input.pages === undefined && !(hadCitationDraft && state.citationDraft)
            ? reviewRecoveryGuidance(state, recoveryCode, row.error_message) : '';
        let workspaceCheck = '沿用已确认写入的回执。若文件的实际状态不明确，先用 list/read 核对再继续。';
        if (stalled) workspaceCheck = '从已保存的动作回执推进当前阶段。如某项文件状态仍不明确，先定向核对。';
        if (input.pages !== undefined) {
            workspaceCheck = '按本次选页范围修复源页。整稿复检、定稿和导出由宿主执行。';
        } else if (recheck) {
            workspaceCheck = '仅使用原任务的已保存清单和原材料重新核对引文，不调用模型。';
        } else if (hadCitationDraft) {
            workspaceCheck = state.citationDraft
                ? '沿用已保存的完整清单。按当前待核对条目的 id 和原文提交 repairCitations。只在缺少具体证据时定向回读。'
                : '以此前保存的清单为基础，按用户明确的修改要求重提完整清单。只在缺少具体证据时定向回读。';
        }
        state.messages.push({ role: 'user', content: '宿主中断后从已保存检查点继续。' + workspaceCheck
            + '不能盲目覆盖或重复创建项目。累计用量与步骤没有重置。' + repair });
    }
    const allowCompleted = Boolean(state.outline && state.request.pageStrategy && input.outlinePage !== undefined && row.status === 'completed');
    if (!await repository.admit(user, () => { deployment.assertAccepting(); return repository.resume(user, id, state, input.pages === undefined ? null : input.draftRevision, allowCompleted, row.review_revision); }, id)) throw runtime.error('任务状态已变化或仍持有有效执行租约。', 'PPT_MASTER_BUSY', 409);
    setImmediate(() => run(id, user).catch(() => {})); return get(user, id);
}

async function regenerate(user, id, dependencies = {}, input = {}) {
    if (input.note !== undefined && (typeof input.note !== 'string' || !input.note.trim() || input.note.length > 4000)) {
        throw runtime.error('修改要求请填写一至四千字。');
    }
    const previous = await (dependencies.lookup || accessibleTask)(user, id);
    if (!previous || !['completed', 'failed', 'expired'].includes(previous.task.status) || previous.row.result_json.state?.request?.runId) {
        throw runtime.error('此任务当前不能重新生成整份。', 'PPT_MASTER_REGENERATE_UNAVAILABLE', 409);
    }
    const request = previous.row.result_json.state?.request || previous.row.input_request;
    if (request.outlinePlan || previous.row.result_json.library?.copyOf) throw runtime.error('请从原制作记录或已确认大纲创建新的制作任务。', 'PPT_MASTER_REGENERATE_UNAVAILABLE', 409);
    const readOriginal = dependencies.readOriginal || runtime.inputBuffer;
    const materials = await Promise.all((request.materials || []).map(async material => {
        if (typeof material.text === 'string') return material;
        const path = /^inputs\/(material-[1-9]\d*\.md)$/.exec(material.path || '');
        if (!path) throw runtime.error('原材料快照已不可用，请使用原材料新建制作。', 'PPT_MASTER_REGENERATE_UNAVAILABLE', 409);
        try {
            const buffer = await readOriginal(user, id, path[1], 500000);
            if (crypto.createHash('sha256').update(buffer).digest('hex') !== material.digest) throw new Error();
            return { ...material, text: buffer.toString('utf8') };
        } catch (_) {
            throw runtime.error('原材料快照已不可用，请使用原材料新建制作。', 'PPT_MASTER_REGENERATE_UNAVAILABLE', 409);
        }
    }));
    const { sourceAssetId, ...settings } = request;
    const priorState = previous.row.result_json.state;
    const inherited = { userSupplements: globalThis.structuredClone(priorState?.userSupplements || request.inheritedSupplements || []), steps: 0 };
    let instruction = settings.instruction;
    if (input.note) {
        const revised = instruction + '\n\n本次整份修改要求：\n' + input.note.trim();
        if (revised.length <= 16000) instruction = revised;
        else registerSupplement(inherited, input.note.trim(), 'revise');
    }
    const previousPlan = priorState?.review?.approvals?.design?.plan || priorState?.previousPlan || request.previousPlan;
    return (dependencies.start || start)(user, { ...settings, instruction, ...(sourceAssetId ? { sourceAssetId } : {}), materials },
        { ...(dependencies.signal ? { signal: dependencies.signal } : {}), regeneratedFrom: id, inheritedSupplements: inherited.userSupplements, previousPlan });
}

module.exports = { start, startOutline, candidateSource, get, readReviewDraft, readSnapshot, ...reviewPreviews, respond, cancel, latest, recent, listDrafts, activeTask, run, resume, regenerate,
    ...require('./library-documents').createLibraryDocuments(accessibleTask) };
