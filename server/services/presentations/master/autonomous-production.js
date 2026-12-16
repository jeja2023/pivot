'use strict';

const { createHash } = require('node:crypto');
const { authoringGate, pageNumber, firstPageAction, sourcePath, requireAuthoringPages, joinPageTextLines } = require('./authoring-pages');
const { specName, signature, changesProjectInputs, isProjectValidation } = require('./project-preparation');
const { svgPage, option, checkTarget, svgMode, matchesPageCheck } = require('./tool-checks');
const { confirmedWrite } = require('./observations');
const { error } = require('./runtime');
const { parse: parseSvgXml, serialize: serializeSvgXml } = require('../presentation-pptx-xml');
const { minimumBodyPx } = require('./outline-visual-contract');
const { imageContractFailure, imageRepairTurn, resourceError } = require('./project-image-resources');

const hash = text => createHash('sha256').update(text).digest('hex');
const isCheck = action => action?.action === 'run' && action.tool === 'check_svg';

function managed(state) {
    const tools = state.engine?.tools;
    return !state.pageRepair && state.engine?.managedProject === 1 && state.engine.currentExport === 1
        && state.engine.deliveryChecklist === 1 && state.review?.approvals?.design?.basis === 'automatic'
        && tools?.includes('export') && (state.request.profile === 'quick' || tools.includes('finalize'))
        && authoringGate(state);
}

function finalAction(state) {
    return { action: 'run', tool: 'check_svg', args: [state.managedProject,
        ...(state.request.profile === 'quick' ? ['--quick-generate'] : []), '--canonical-authoring', '--stage', 'final', '--json'] };
}

function prepareSource(state, action) {
    if (action?.action !== 'write' || typeof action.text !== 'string'
        || !/\/(?:svg_output|authoring-svg-flat)\/[^/]+\.svg$/iu.test(action.path || '')) return;
    try {
        const doc = parseSvgXml(action.text);
        const root = doc.documentElement;
        if (root?.localName !== 'svg') return;
        const { stripUnsupportedInspectableNodes } = require('./outline-ai-svg-readability-normalizer');
        const cleaned = stripUnsupportedInspectableNodes(root, null, { allowImage: true });
        const before = serializeSvgXml(doc);
        if (cleaned) action.text = before;
        if (!managed(state) || root.getAttribute('viewBox') !== '0 0 1280 720') return;
        const { fitManagedPage } = require('./outline-ai-svg-normalizer');
        const number = pageNumber(action.path);
        const pages = state.review.approvals.design.plan.pages;
        if (!pages[number - 1]) return;
        if (state.engine.checklistGroupedValues !== 1) joinPageTextLines(root, pages[number - 1]);
        // 保留模板母版、原生数据和图片。任何文本内容变化均放弃调整。
        const content = () => Array.from(root.getElementsByTagName('text'), node => node.textContent.replace(/\s+/gu, ''));
        const previous = JSON.stringify(content());
        fitManagedPage(root, { contract: { ...pages[number - 1], page: number }, totalPages: pages.length,
            declaredSizes: state.projectPreparation?.sizes || [], minBodyPx: minimumBodyPx(state.request.productionProfile) });
        const fitted = serializeSvgXml(doc);
        if (previous === JSON.stringify(content()) && Buffer.byteLength(fitted) <= 180000 && fitted !== before) action.text = fitted;
    } catch (_) { /* 未完成的候选交由源稿及执行器检查，不能生成通过回执。 */ }
}

function isCanonicalFinal(state, action) {
    if (!isCheck(action) || option(action.args, '--page')) return false;
    const expected = finalAction(state).args;
    return action.args.length === expected.length && expected.every((arg, i) => action.args[i] === arg);
}

function prepareBatch(state, turn) {
    const gate = turn.actions && managed(state);
    if (!gate) return turn;
    const actions = [];
    let checked = false, finalized = false;
    for (const [i, action] of turn.actions.entries()) {
        if (action.action === 'run' && ['finalize', 'export'].includes(action.tool)) {
            if (!checked) actions.push(finalAction(state));
            checked = true;
            if (action.tool === 'export' && !finalized && state.request.profile !== 'quick') {
                actions.push({ action: 'run', tool: 'finalize', args: [state.managedProject] });
            }
            finalized = true;
        } else if (isCanonicalFinal(state, action)) checked = true;
        else if (['write', 'copy', 'copy_template'].includes(action.action) || changesProjectInputs(action, state.managedProject)) {
            checked = finalized = false;
        }
        actions.push(action);
        const path = sourcePath(action, state.managedProject);
        if (!path || action.action !== 'write') continue;
        const expected = firstPageAction(state, path);
        if (!matchesPageCheck(turn.actions[i + 1], expected)) actions.push(expected);
    }
    return { ...turn, actions };
}

function checkScope(state, action) {
    if (!isCheck(action) || ![state.managedProject, state.managedProject + '/svg_output'].includes(checkTarget(action))
        || ['template', 'roundtrip'].includes(svgMode(action.args))) return null;
    const path = svgPage(action);
    if (!path) return null;
    return { path, number: pageNumber(path) };
}

function currentVersion(state) {
    const prep = state.projectPreparation;
    return [state.review.approvals.design.digest, state.engine?.runtimeId || state.engine?.revision,
        prep && signature(prep.files), state.templateSpec?.digest].join('|');
}

function deckVersion(state) {
    const proofs = state.authoringPages.proofs || {};
    return hash(JSON.stringify([currentVersion(state), Object.values(proofs).map(item => [item.path, item.digest])]));
}

function checkKey(action) {
    return hash(JSON.stringify(action.args));
}

// 检查只复用同一页、同版源稿及同参数的成功回执。最终复检仍须覆盖当前整稿。
function reuseAction(state, action) {
    if (state.pageRepair) return null;
    const gate = authoringGate(state);
    if (!gate) return null;
    const project = state.managedProject;
    const scope = checkScope(state, action);
    if (scope) {
        if (gate.paths[scope.number] !== scope.path) {
            throw error('该页尚无对应的写入回执，请先按已登记页序写入源稿，再检查该页。', 'PPT_MASTER_PAGE_NOT_WRITTEN', 422);
        }
        const proof = gate.proofs?.[scope.number];
        if (proof?.passed && proof.version === currentVersion(state) && proof.check === checkKey(action)) {
            return { exitCode: 0, reused: true, message: '本页及依赖未变，复用本页已通过的矢量检查。' };
        }
    }
    if (isCanonicalFinal(state, action) && managed(state)) {
        requireAuthoringPages(state, project);
        if (gate.finalCheck === deckVersion(state)) return { exitCode: 0, reused: true, message: '整稿未变，复用本次整稿复检结果。' };
    }
    const prep = state.projectPreparation;
    if (gate.lock && isProjectValidation(action, project) && action.args.length === 2
        && prep?.validation?.exitCode === 0 && prep.validation.signature === gate.lock && signature(prep.files) === gate.lock) {
        return { exitCode: 0, reused: true, message: '已锁定的两份规范及关联资源未变，复用本次项目校验。' };
    }
    const name = specName(action, project);
    if (gate.lock && (name || ['apply_template', 'import_template', 'import_native'].includes(action.tool))) {
        return { preserved: true, message: '已开始制作，保留已校验的设计规范与执行锁。修改共享规范须先重新确认方案。' };
    }
    const path = sourcePath(action, project);
    if (!path || action.action !== 'write') return null;
    const proof = gate.proofs?.[pageNumber(path)];
    if (proof?.path !== path || proof.version !== currentVersion(state)) return null;
    if (!proof.failed && proof.digest === hash(action.text)) return { reused: true, path, message: '源页内容未变，沿用已确认的写入文件。' };
    if (proof.passed) return { preserved: true, path, message: '该页已通过检查，已保留原稿。请只修订未完成或复检未通过的页面。' };
    return null;
}

function recordProduction(state, action, observation) {
    if (state.pageRepair) return;
    const gate = state.authoringPages;
    if (!gate || !state.managedProject || !state.review?.approvals?.design) return;
    const project = state.managedProject;
    if (gate.imageRepair) {
        if (action.action === 'write' && !confirmedWrite(action, observation)) throw resourceError('规范修复未取得有效写入回执。');
        if (isProjectValidation(action, project)) {
            const prep = state.projectPreparation;
            if (observation.error || prep.validation?.exitCode !== 0 || prep.validation.signature !== gate.imageRepair.expected) {
                throw resourceError('规范修复后的项目或文件摘要未通过复核。');
            }
            gate.lock = prep.validation.signature;
        }
    }
    const path = sourcePath(action, project);
    if (path && confirmedWrite(action, observation)) {
        const page = pageNumber(path);
        gate.proofs ||= {};
        gate.proofs[page] = { path, digest: observation.result.sha256, version: currentVersion(state), pending: true };
        if (/data-pptx-replace-with=["'](?:chart|table)["']/u.test(action.text)) gate.nativeObjects = true;
        delete gate.finalCheck;
        delete gate.finishBlocked;
        if (state.projectPreparation?.validation?.exitCode === 0) gate.lock = signature(state.projectPreparation.files);
        return;
    }
    if (changesProjectInputs(action, project) || action.tool === 'split_notes') {
        delete gate.finalCheck;
        if (!observation.error && !action.path?.startsWith(project + '/notes/') && action.tool !== 'split_notes') {
            // 资源、主题或模板变化后，旧的版式检查不能证明新版仍有效。
            for (const proof of Object.values(gate.proofs || {})) {
                delete proof.check;
                delete proof.passed;
                delete proof.pending;
            }
        }
    }
    if (!observation.error && action.action === 'write' && action.path.startsWith(project + '/notes/')) {
        if (state.projectPreparation?.components && !confirmedWrite(action, observation)) {
            throw error('讲稿写入版本无法确认，请从检查点继续。', 'PPT_MASTER_OUTLINE_WRITE_UNVERIFIED', 422);
        }
        gate.notes = true;
        if (action.path.endsWith('/total.md')) gate.notesPending = true;
        else if (/\.md$/iu.test(action.path)) {
            gate.noteFiles ||= {};
            gate.noteFiles[action.path] = true;
        }
    }
    if (!observation.error && action.tool === 'split_notes') {
        gate.notes = gate.splitNotes = true;
        delete gate.notesPending;
    }
    if (observation.error || action.tool === 'export' && !observation.result?.progressExport) gate.finishBlocked = true;
    if (!isCheck(action)) return;
    const scope = checkScope(state, action);
    const ok = !observation.error && observation.result?.exitCode === 0;
    if (scope) {
        const proof = gate.proofs?.[scope.number];
        if (proof?.path !== scope.path || !matchesPageCheck(action, firstPageAction(state, scope.path))) return;
        delete proof.pending;
        proof.passed = ok;
        proof.failed = !ok;
        proof.check = checkKey(action);
        if (!ok) delete gate.finalCheck;
        if (ok) delete proof.reason;
    } else if (isCanonicalFinal(state, action)) {
        const repairing = gate.imageRepair;
        if (repairing) {
            if (gate.lock !== repairing.expected) throw resourceError('尚未核对修复后的设计规范。');
            delete gate.imageRepair;
            const stats = state.productionStats ||= {};
            stats.repairedImageTables = (stats.repairedImageTables || 0) + 1;
        }
        if (!ok) {
            delete gate.finalCheck;
            gate.finishBlocked = true;
            if (imageContractFailure(observation.result) && managed(state) && state.request.profile === 'default') {
                const prep = state.projectPreparation;
                if (repairing || !gate.lock || !prep?.files || gate.lock !== signature(prep.files) || prep.validation?.signature !== gate.lock
                    || prep.validation.exitCode !== 0) throw resourceError('已保留通过页，暂不能自动修复当前版本。');
                gate.imageRepair = { from: prep.files['design_spec.md'] };
            }
        } else {
            gate.finalCheck = deckVersion(state);
            delete gate.finishBlocked;
            for (const proof of Object.values(gate.proofs || {})) {
                if (repairing) {
                    proof.version = currentVersion(state);
                    delete proof.check;
                }
                proof.passed = true;
                delete proof.pending;
                delete proof.failed;
                delete proof.reason;
            }
        }
    }
    if (!ok) {
        for (const issue of observation.svgCheckPages || []) {
            const proof = gate.proofs?.[issue.page];
            if (!proof) continue;
            proof.failed = true;
            proof.passed = false;
            proof.reason = issue.reasons.join('、');
        }
    }
}

async function recoverFinalCheck(state, execute, resume) {
    const gate = managed(state);
    if (!gate || state.lastExport || state.reviewDraft || state.citationFacts?.length) return null;
    const final = finalAction(state);
    if (gate.imageRepair) return imageRepairTurn(state, execute, final);
    // 旧版没有保存项目级错误分类。所有源页已确认时，仅在本次恢复入口重新取得一次整稿诊断。
    if (resume && gate.finishBlocked && state.failedChecks?.some(action => isCanonicalFinal(state, action))
        && state.review.approvals.design.plan.pages.every((_, i) => gate.proofs?.[i + 1]?.passed && gate.paths[i + 1])) {
        return { actions: [final] };
    }
    return null;
}

function completionTurn(state) {
    const gate = managed(state);
    if (!gate || gate.first !== 'passed' || state.lastExport || state.reviewDraft || state.citationFacts?.length) return null;
    // 崩溃可能落在非首页写入及其自动检查之间。复用已写源页，仍让执行器检查工作区真实内容。
    for (const [number, proof] of Object.entries(gate.proofs || {})) {
        if (proof.pending && proof.path === gate.paths[number] && proof.version === currentVersion(state)) {
            return { actions: [firstPageAction(state, proof.path)] };
        }
    }
    if (gate.finishBlocked || gate.notesPending || gate.moreWork) return null;
    const pages = state.review.approvals.design.plan.pages;
    // 已约定讲稿、动画或配音时，保留模型准备附加材料及指定导出参数的机会。
    if (state.projectPreparation?.customExport || (state.projectPreparation?.requiresNotes || gate.notes)
        && !gate.splitNotes && !Object.values(gate.paths).every(path => gate.noteFiles?.[path.replace('/svg_output/', '/notes/').replace(/\.svg$/iu, '.md')])) return null;
    if (gate.moreWork === undefined && (state.request.inputFiles || []).some(file => /^(?:audio|video)\//u.test(file.kind))) return null;
    const version = currentVersion(state);
    const ready = pages.every((_, index) => {
        const proof = gate.proofs?.[index + 1];
        return proof?.passed && proof.version === version && proof.path === gate.paths[index + 1];
    });
    if (!ready && gate.finalCheck !== deckVersion(state)) return null;
    if (pages.some((_, index) => !gate.paths[index + 1])) return null;
    const project = state.managedProject, quick = state.request.profile === 'quick';
    const actions = [];
    if (gate.finalCheck !== deckVersion(state)) actions.push(finalAction(state));
    if (!quick) actions.push({ action: 'run', tool: 'finalize', args: [project] });
    const native = pages.some(page => page.values?.some(item => item.chart)) || gate.nativeObjects;
    const args = [project, ...(quick ? ['--quick-generate'] : []), gate.notes ? '--with-notes' : '--no-notes',
        ...(native ? ['--native-charts-and-tables'] : []), '-o', project + '/exports/final.pptx'];
    actions.push({ action: 'run', tool: 'export', args });
    return { actions, hostFinish: true };
}

module.exports = { prepareSource, prepareBatch, reuseAction, recordProduction, completionTurn, managed, recoverFinalCheck };
