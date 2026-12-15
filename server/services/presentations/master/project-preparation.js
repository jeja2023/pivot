'use strict';

const { confirmedWrite } = require('./observations');
const { error } = require('./runtime');
const { projectErrorBlock, projectValidationDetails, projectErrorKeys } = require('./project-validation-diagnostics');
const { repairSpecText, recoverSavedSpecs } = require('./project-spec-repair');
const { normalizeImageResources } = require('./project-image-resources');
const { pageItems } = require('./checklist-limits');
const { posix } = require('node:path');

const specNames = ['design_spec.md', 'spec_lock.md'];
const MAX_PROJECT_REPAIR_ROUNDS = 4;
const reasons = {
    design: '设计规范的结构、字段或页序需修正',
    lock: '执行锁的结构、字段或取值需修正',
    communication: '需补全设计规范与执行锁的沟通字段',
    layout: '模板版式或资源引用需核对',
    other: '项目结构校验失败，请按执行器回执修正'
};

function isProjectValidation(action, project) {
    return action?.action === 'run' && action.tool === 'project'
        && action.args?.[0] === 'validate' && typeof action.args[1] === 'string'
        && posix.normalize(action.args[1]).replace(/\/$/u, '') === project;
}

function projectIssueKinds(result) {
    if (!Number.isInteger(result?.exitCode) || result.exitCode === 0) return [];
    const { stdout = '', stderr = '' } = result;
    const detail = (projectErrorBlock(stdout) || stderr || '').slice(0, 10000);
    const found = [
        [/design_spec(?:\.md)?|design spec/i, 'design'],
        [/spec_lock(?:\.md)?|execution lock/i, 'lock'],
        [/communication trace|communication section/i, 'communication'],
        [/prototype|layout.*(?:missing|invalid|unknown)|(?:missing|invalid|unknown).* layout/i, 'layout']
    ].flatMap(([pattern, kind]) => pattern.test(detail) ? [kind] : []);
    return found.length ? found : ['other'];
}

function projectIssueText(kinds) {
    return (kinds || []).map(kind => reasons[kind]).filter(Boolean).join('，');
}

function signature(files) {
    return specNames.every(name => files[name]) ? specNames.map(name => files[name]).join(':') : '';
}

function deterministicSpecFailure(result) {
    if (result?.exitCode !== 1 || result.truncated || result.stderr?.trim()) return false;
    const errors = projectErrorBlock(result.stdout);
    return Boolean(errors) && errors.split(/\r?\n/).every(line =>
        /^\s*-\s+(?:spec_lock|design_spec)\.md schema: (?:unknown section|missing section|duplicate section|section '[\w-]+' (?:appears more than once|is missing field)|missing ppt-master-schema marker)\b/i.test(line));
}

function specName(action, project) {
    return ['write', 'copy'].includes(action?.action) && specNames.find(name => action.path === project + '/' + name);
}

function changesProjectInputs(action, project) {
    return (['write', 'copy', 'copy_template'].includes(action.action) && action.path?.startsWith(project + '/')
        && !action.path.startsWith(project + '/svg_output/')) || (action.action === 'run'
        && (['apply_template', 'import_template', 'import_native', 'icon_sync'].includes(action.tool) || action.tool === 'project' && action.args?.[0] === 'import-sources'));
}

function receiptFor(prep, action, observation, project) {
    const name = specName(action, project);
    const write = name && confirmedWrite(action, observation);
    const copy = name && action.action === 'copy' && observation?.action === 'copy' && !observation.error
        && observation.result?.path === action.path && /^[a-f0-9]{64}$/.test(observation.result.sha256) && observation.result;
    if (write || copy) {
        prep.files[name] = (write || copy).sha256;
        if (name === 'design_spec.md') {
            const fields = action.text || '';
            prep.requiresNotes = /^\s*\|\s*Speaker Notes\s*\|\s*(?:enabled|true|yes)\s*\|/imu.test(fields);
            prep.customExport = !fields || /^\s*\|\s*(?:Custom Animations|Narration Audio)\s*\|\s*(?:enabled|true|yes)\s*\|/imu.test(fields);
        }
        if (name === 'spec_lock.md') {
            const typography = action.text?.match(/^## typography[ \t]*\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/mu)?.[1] || '';
            prep.sizes = [...new Set(Array.from(typography.matchAll(/^\s*[-*]\s+[\w-]+:\s*(\d+(?:\.\d+)?)\s*$/gmu), match => Number(match[1]))
                .filter(size => size >= 14 && size <= 160))].sort((a, b) => a - b);
        }
    } else if (isProjectValidation(action, project) && action.args.length === 2 && observation) {
        const result = observation.result;
        if (!observation.error && result?.exitCode === 0 && specNames.every(file => /^[a-f0-9]{64}$/.test(result.validatedSpecs?.[file] || ''))) {
            prep.files = Object.fromEntries(specNames.map(file => [file, result.validatedSpecs[file]]));
        }
        if (!signature(prep.files)) return;
        const kinds = observation.projectIssues || projectIssueKinds(observation.result);
        const details = observation.result?.cachedSpecFailure ? prep.validation?.details : observation.projectDetails || projectValidationDetails(observation.result);
        const errorKeys = observation.result?.cachedSpecFailure ? prep.validation?.errorKeys
            : observation.projectErrorKeys || projectErrorKeys(observation.result);
        prep.validation = { signature: signature(prep.files), exitCode: observation.result?.exitCode ?? null, kinds, details, errorKeys,
            cacheable: deterministicSpecFailure(observation.result) || observation.result?.cachedSpecFailure === true };
    } else if (observation && changesProjectInputs(action, project) && !action.path?.startsWith(project + '/notes/')) {
        if (name) delete prep.files[name];
        delete prep.validation;
    }
}

function restoreProjectDetails(state, validation) {
    const messages = state.messages || [];
    for (let index = messages.length - 2; index >= (state.workflowPhaseFrom || 0); index--) {
        if (messages[index].role !== 'assistant' || messages[index + 1].role !== 'user') continue;
        try {
            const { actions } = JSON.parse(messages[index].content);
            const position = actions?.findLastIndex(action => isProjectValidation(action, state.managedProject) && action.args.length === 2);
            if (position == null || position < 0) continue;
            const observation = JSON.parse(messages[index + 1].content)?.[position];
            if (!observation || observation.result?.cachedSpecFailure) continue;
            if (observation.result?.exitCode !== validation.exitCode) break;
            return projectValidationDetails(observation.result);
        } catch (_) { continue; }
    }
    return [];
}

function preparationFor(state) {
    const { managedProject: project, request } = state;
    if (request.operation !== 'generate' || request.profile !== 'default' || !request.draftFirst || !project
        || state.review?.approvals?.design?.plan?.project !== project || !state.engine?.tools?.includes('project')
        || state.pageRepair || state.lastExport) return null;
    if (!state.projectPreparation && state.milestones?.firstPageWrite && !state.authoringPages) return null;
    if (state.projectPreparation) {
        const validation = state.projectPreparation.validation;
        if (validation?.exitCode && !Array.isArray(validation.details)) validation.details = restoreProjectDetails(state, validation);
        return state.projectPreparation;
    }
    const prep = { files: {} };
    const messages = state.messages || [];
    for (let index = state.workflowPhaseFrom || 0; index + 1 < messages.length; index++) {
        if (messages[index].role !== 'assistant' || messages[index + 1].role !== 'user') continue;
        try {
            const { actions } = JSON.parse(messages[index].content);
            const observations = JSON.parse(messages[index + 1].content);
            if (Array.isArray(actions) && Array.isArray(observations)) {
                actions.forEach((action, offset) => receiptFor(prep, action, observations[offset], project));
            }
        } catch (_) { continue; }
    }
    state.projectPreparation = prep;
    return prep;
}

function projectValidationAction(project) {
    return { action: 'run', tool: 'project', args: ['validate', project] };
}

function withProjectValidation(state, turn) {
    const prep = turn.actions && preparationFor(state);
    if (!prep) return turn;
    const project = state.managedProject;
    const ready = new Set(specNames.filter(name => prep.files[name]));
    const actions = [];
    let changed = false, dirty = ready.size === specNames.length && signature(prep.files) !== prep.validation?.signature;
    const validatePreparedFiles = () => {
        if (dirty && ready.size === specNames.length) {
            actions.push(projectValidationAction(project));
            changed = true;
            dirty = false;
        }
    };
    for (let action of turn.actions) {
        // 等同批的规范及引用资源落盘，在首次消费前或批次结束处校验。
        if (action.action === 'write' && action.path.startsWith(project + '/svg_output/')
            || action.action === 'run' && ['check_svg', 'finalize', 'export'].includes(action.tool) && action.args[0] === project) {
            validatePreparedFiles();
        }
        const name = specName(action, project);
        if (name && action.action === 'write') {
            const text = repairSpecText(name, action.text, state.review.approvals.design.plan.pages.length);
            if (name === 'design_spec.md' && !state.authoringPages?.lock) normalizeImageResources(text, { preflight: true });
            if (text !== action.text) {
                action = { ...action, text };
                changed = true;
            }
        }
        actions.push(action);
        if (name) ready.add(name);
        if (isProjectValidation(action, project) && action.args.length === 2) dirty = false;
        else if (changesProjectInputs(action, project)) dirty = true;
    }
    validatePreparedFiles();
    return changed ? { ...turn, actions } : turn;
}

function pendingProjectValidation(state) {
    const prep = preparationFor(state);
    const current = prep && signature(prep.files);
    return current && current !== prep.validation?.signature ? { actions: [projectValidationAction(state.managedProject)] } : null;
}

function buildScaffoldSpecsTurn(state, prep, components = false) {
    const plan = state.review?.approvals?.design?.plan;
    const project = state.managedProject;
    if (!plan?.pages?.length || !project || !state.templateSpec?.text) return null;
    if (state.authoringPages?.lock || prep.scaffoldAppliedSignature === signature(prep.files)) return null;
    const { designFromSpec, projectFiles } = require('./outline-layout');
    const { paletteFor } = require('./outline-visual-contract');
    const baseDesign = designFromSpec(state.templateSpec.text, state.templateSpec.id, state.request?.productionProfile);
    const palette = paletteFor(baseDesign, baseDesign.palette, state.request?.productionProfile);
    const outlineLike = {
        title: state.request?.title || plan.summary || '演示文稿',
        template: { name: state.templateSpec?.name || state.request?.template?.id || '默认模板' },
        productionProfile: state.request?.productionProfile,
        pages: plan.pages.map((page, index) => ({
            id: `slide_${String(index + 1).padStart(2, '0')}`,
            page: index + 1,
            title: page.title || `第 ${index + 1} 页`,
            points: pageItems(page).map(v => v.text).filter(Boolean),
            layoutHint: ''
        }))
    };
    const design = {
        ...baseDesign, ...palette, palette,
        ...(components ? { componentLayoutVersion: 2, groupedText: state.engine.checklistGroupedValues === 1 } : {}),
        productionProfile: state.request?.productionProfile,
        totalPages: outlineLike.pages.length
    };
    const generated = projectFiles(outlineLike, design);
    if (components) {
        const { sha256 } = require('../presentation-evidence');
        prep.components = { design, planDigest: state.review.approvals.design.digest,
            signature: signature(Object.fromEntries(Object.entries(generated).map(([name, text]) => [name, sha256(text)]))) };
    }
    const actions = Object.entries(generated).map(([name, text]) => ({ action: 'write', path: project + '/' + name, text }));
    actions.push(projectValidationAction(project));
    prep.scaffoldAppliedSignature = signature(prep.files);
    return { actions, projectRepairSignature: signature(prep.files) };
}

async function recoverProjectSpecs(state, execute) {
    const prep = preparationFor(state);
    if (prep && !Object.keys(prep.files).length && !state.authoringPages?.lock && !prep.components
        && state.request.requireOutlineContent && state.request.template?.type === 'runtime'
        && state.engine?.managedProject === 1 && state.engine?.currentExport === 1 && state.engine?.deliveryChecklist === 1
        && ['check_svg', 'finalize', 'export'].every(tool => state.engine.tools.includes(tool))
        && (state.request.inputFiles || []).every(file => file.kind === 'text')
        && state.review.approvals.design.basis === 'automatic'
        && state.review.approvals.design.plan.pages.every(page => page.layout && page.layout !== 'custom' && !page.values.some(item => item.chart))) {
        return buildScaffoldSpecsTurn(state, prep, true);
    }
    if (!prep || prep.validation?.signature !== signature(prep.files)) return null;
    const repaired = await recoverSavedSpecs(state, prep, state.managedProject, execute);
    if (repaired) return repaired;
    // 当模型连续 2 轮仍未修通设计规范/执行锁且已加载模板规范时，由宿主按确定性脚手架补齐合规规范，避免耗尽首张轮次。
    if (prep.validation?.exitCode && (prep.recoveryRounds || 0) >= 2) {
        return buildScaffoldSpecsTurn(state, prep);
    }
    return null;
}

function blockedProject(prep) {
    if (prep?.validation?.exitCode !== 1 || !prep.validation.signature || prep.validation.signature !== signature(prep.files)) return null;
    const details = prep.validation.details || [];
    return details.length ? details.join('；') : projectIssueText(prep.validation.kinds) || reasons.other;
}

function countProjectRepairRound(state) {
    const prep = preparationFor(state);
    if (!prep) return;
    const blocked = blockedProject(prep);
    if (blocked === null) {
        if (prep.validation?.exitCode === 0) delete prep.recoveryRounds;
        return;
    }
    if ((prep.recoveryRounds || 0) >= MAX_PROJECT_REPAIR_ROUNDS) {
        throw error('项目规范在限定轮次内未通过校验。' + blocked + '。已保存清单与制作检查点。',
            'PPT_MASTER_PROJECT_SPEC_REVIEW_REQUIRED', 409);
    }
    prep.recoveryRounds = (prep.recoveryRounds || 0) + 1;
}

function requireValidatedProject(state, action) {
    const prep = preparationFor(state);
    const project = state.managedProject;
    if (!prep || !(action?.action === 'write' && action.path?.startsWith(project + '/svg_output/')
        || action?.action === 'run' && ['finalize', 'export'].includes(action.tool))) return;
    if (!signature(prep.files) || prep.validation?.signature !== signature(prep.files) || prep.validation.exitCode !== 0) {
        const blocked = blockedProject(prep);
        throw error('页面写入被项目规范拦截。' + (blocked ? blocked + '。' : '请先写入或修正规范文件并通过项目校验。'),
            'PPT_MASTER_PROJECT_SPEC_REVIEW_REQUIRED', 422);
    }
}

function previousProjectFailure(state, action) {
    const prep = preparationFor(state);
    if (!prep || !isProjectValidation(action, state.managedProject) || action.args.length !== 2
        || prep.validation?.signature !== signature(prep.files) || !prep.validation?.cacheable || !prep.validation.exitCode) return null;
    return { exitCode: prep.validation.exitCode, projectIssues: prep.validation.kinds, projectDetails: prep.validation.details || [],
        projectErrorKeys: prep.validation.errorKeys || [], cachedSpecFailure: true,
        message: '规范文件摘要未变化，已沿用上次失败结果。请先写回修正内容，宿主将重新校验。' };
}

function recordProjectPreparation(state, action, observation) {
    const prep = preparationFor(state);
    if (prep) receiptFor(prep, action, observation, state.managedProject);
}

function projectPreparationGuidance(state) {
    const prep = preparationFor(state);
    if (!prep || prep.validation?.exitCode === 0 && prep.validation.signature === signature(prep.files)) return '';
    const { kinds = [], details = [] } = prep.validation || {};
    const detail = projectIssueText(kinds);
    const scaffolds = specNames.filter(name => !kinds.length || kinds.includes(name === specNames[0] ? 'design' : 'lock') || kinds.includes('communication'))
        .map(name => 'templates/scaffolds/' + name).join('、');
    const reference = scaffolds ? '需要核对结构时，用 read_runtime 读取 ' + scaffolds + '。' : '';
    return detail
        ? '上次项目校验：' + detail + '。' + (details.length ? '具体问题：' + details.join('；') + '。' : '') + reference
            + '按诊断直接修正对应文件。已有文件正文可复用，无需重复读取。规范修正写入后由宿主重新校验；引用文件或临时执行问题解决后可复检。'
        : signature(prep.files) && prep.validation?.exitCode === null
            ? '上次项目校验没有取得执行器结果。按工具回执排查连接或参数，使用 project validate 和当前项目目录重试。'
            : '先写入完整 design_spec.md 和 spec_lock.md。' + reference
                + '沿用脚手架的 schema 首行、标题和字段，填入实际内容。执行锁需填写 ## communication，设计规范 §IX 每个 Slide 需填写 Audience move 和 Relationships。两份规范可用后宿主校验，通过后再写 SVG。';
}

function missingValidationRead(state, action, failure) {
    const project = state.managedProject;
    return action.action === 'read' && project && (action.path?.startsWith(project + '/validation/')
        || action.path === project + '/analysis/image_analysis.csv' && !(state.request.inputFiles || []).some(file => /\.(?:png|jpe?g|webp)$/i.test(file.path)))
        && failure.code === 'PPT_MASTER_OPERATION_FAILED' && /^任务文件不存在[。.]?$/.test(failure.message);
}

module.exports = { withProjectValidation, pendingProjectValidation, requireValidatedProject, previousProjectFailure, recoverProjectSpecs, blockedProject, countProjectRepairRound,
    recordProjectPreparation, isProjectValidation, projectPreparationGuidance, projectIssueKinds, projectIssueText, missingValidationRead,
    changesProjectInputs, specName, signature };
