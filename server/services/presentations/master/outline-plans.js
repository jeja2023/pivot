'use strict';

const { canonicalJson } = require('../../canonical-json');
const { assertTenantContext } = require('../../agent-tenant-context');
const { getRunnableModelForUserAsync } = require('../../models');
const { createToolTaskStore } = require('../../tool-tasks');
const repo = require('../../../repositories/presentation-outline-plans');
const { runtimeTemplate } = require('../presentation-template-catalog');
const { confirmedRoster, validateGenerationMaterials } = require('../presentation-generation-coverage');
const { normalizeMaterials, sha256 } = require('../presentation-evidence');
const { fromRequest } = require('../presentation-production-profile');
const { clauseBoundary, quantitativeClauses } = require('./title-evidence');
const { matchesDisplayedValue } = require('./citation-repair');
const { error } = require('./runtime');

const DEFAULT_TEMPLATE = 'master-style-consulting-decision';
const MAX_POINTS = 8;
const MAX_POINT_CHARS = 120;
const evidenceMarker = /待核对/u;
const materialClauseBoundary = new RegExp(clauseBoundary.source + '|，(?![0-9０-９]{3}(?:\\D|$))', 'u');
const resultStatement = /(?:已经?|业已|均已|全部已)(?:顺利|成功)?(?:完成|通过|达标|上线|部署|验收|安装|导入|修复|交付|实现|验证|消除)|(?:全部|均|顺利|成功)(?:完成|通过|达标|上线|部署|交付|验收)|(?:运行稳定|验证通过|验收通过|检查通过|性能达标|故障已排除)/u;
const actionOrCondition = /^(?:请|需(?:要)?|须|应(?:当)?|先|将|拟|待|若|如(?:果)?|当|计划|建议|必须|下一步|(?:确认|核验|核对|检查|验证|测试|安排|评估|记录|查看|复查)(?!通过|达标|完成))/u;

function isOutcomeClaim(clause) {
    return resultStatement.test(clause) && !actionOrCondition.test(clause)
        && !/(?:是否|(?:完成|通过|达标|修复|验收|上线)后)/u.test(clause);
}

function requiresOutlineReconfirmation(plan) {
    return [plan.title, ...plan.pages.flatMap(page => [page.title, ...page.points])].some(text => evidenceMarker.test(text));
}

function clean(value, maximum, name, required = false) {
    const cleaned = typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ').normalize('NFC') : '';
    if (cleaned.length > maximum || required && !cleaned || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(cleaned)) {
        throw error(name + '为空、过长或含无效字符，请修改后重试。', 'PPT_MASTER_OUTLINE_INVALID', 422);
    }
    return cleaned;
}

function findEvidence(materials, claim, { wholeClause = false } = {}) {
    const matches = wholeClause
        ? text => text.normalize('NFKC').split(materialClauseBoundary).some(part => part.trim() === claim)
        : text => matchesDisplayedValue(text, claim);
    for (const material of materials) {
        const line = material.lines.find(item => matches(item.text));
        if (!line) continue;
        const quote = line.text.length <= 350 ? line.text : line.text.includes(claim) ? claim : '';
        if (quote) return { sourceId: material.id, title: material.title, locator: material.locator,
            line: line.line, sourceDigest: material.digest, quote };
    }
    return null;
}

function indexEvidenceMaterials(materials) {
    // 逐行匹配连续原文，保留文件、行号与快照摘要。很长的单行可用原文精确定位。
    return materials.map(material => ({ ...material, lines: material.text.split(/\r?\n/u)
        .map((text, index) => ({ text: text.trim(), line: index + 1 })).filter(item => item.text) }));
}

function compileOutlineEvidence(input) {
    validateGenerationMaterials(input.materials);
    const materials = normalizeMaterials(input.materials);
    const indexed = indexEvidenceMaterials(materials);
    const title = clean(input.outline?.title, 120, '文稿名称', true);
    const roster = confirmedRoster(input.outline);
    const issues = [], evidence = [], ids = new Set();
    const getEvidence = (text, page, field, replacement, pageId) => {
        const claims = new Set(quantitativeClauses(text));
        const outcomes = new Set();
        if (evidenceMarker.test(text) || input.availableMaterials === true) {
            const normalized = text.normalize('NFKC');
            for (const part of normalized.split(materialClauseBoundary).map(piece => piece.trim())) {
                if (evidenceMarker.test(part)) claims.add(part);
                if (input.availableMaterials === true && isOutcomeClaim(part)) outcomes.add(part);
            }
        }
        for (const outcome of outcomes) claims.add(outcome);
        for (const claim of claims) {
            const pendingMarker = evidenceMarker.test(claim);
            const proof = pendingMarker ? null : findEvidence(indexed, claim, { wholeClause: outcomes.has(claim) });
            if (proof) evidence.push({ page, field, claim, ...proof });
            else issues.push({ page, ...(pageId ? { pageId } : {}), field, text: claim, original: text, replacement,
                reason: pendingMarker ? '这段文字是制作核对提示，请改为实际内容。'
                    : outcomes.has(claim) ? '现有材料中没有找到能支持这项结果的表述。'
                        : field === 'title' ? '标题中的业务数字需要对应的指标、单位和原文。' : '关键数据未完整出现在材料中，请核对数字、单位及原文范围。' });
        }
        return !issues.some(issue => issue.page === page && issue.field === field);
    };
    const documentTitle = getEvidence(title, 0, 'title', '演示文稿') ? title : '演示文稿';
    const pages = roster.map((slide, index) => {
        const page = index + 1;
        const id = /^[A-Za-z][\w-]{0,63}$/u.test(slide.id || '') ? slide.id : slide.outlinePageId;
        if (ids.has(id)) throw error('页面标识重复，请重新生成或调整大纲。', 'PPT_MASTER_OUTLINE_INVALID', 422);
        ids.add(id);
        const originalTitle = clean(slide.title, 180, '第 ' + page + ' 页标题', true);
        const fallbackTitle = '第 ' + page + ' 页内容';
        const displayTitle = getEvidence(originalTitle, page, 'title', fallbackTitle, id) ? originalTitle : fallbackTitle;
        if (slide.keyPoints !== undefined && (!Array.isArray(slide.keyPoints) || slide.keyPoints.length > MAX_POINTS)) {
            throw error('第 ' + page + ' 页最多填写八条要点。', 'PPT_MASTER_OUTLINE_INVALID', 422);
        }
        const originalPoints = (slide.keyPoints || []).map(point => clean(point, MAX_POINT_CHARS, '第 ' + page + ' 页要点', true));
        const points = originalPoints.filter((point, index) => getEvidence(point, page, 'point-' + (index + 1), '不写入 PPTX', id));
        const sourceRefs = materials.filter(item => Array.isArray(slide.sourceRefs) && slide.sourceRefs.includes(item.id)).map(item => item.id);
        return {
            id, page, originalTitle, title: displayTitle, originalPoints, points, sourceRefs,
            purpose: clean(slide.purpose, 1000, '页面目的'), section: clean(slide.section, 120, '章节名称'),
            layoutHint: clean(slide.layoutHint, 96, '建议版式')
        };
    });
    const visualIssues = pages.filter(page => /(?:^|[-_])(?:chart|table|image)(?:$|[-_])|图表|表格|配图/iu.test(page.layoutHint))
        .map(page => ({ page: page.page, pageId: page.id, field: 'visual', text: page.title, replacement: '以可编辑的文字要点制作初稿',
            reason: '此版式含图表、表格或图片需求。当前按大纲制作只提供文字与基础图形。' }));
    if (input.needsCharts === true && !visualIssues.length) {
        visualIssues.push({ page: 0, field: 'visual', text: '图表需求', replacement: '以可编辑的文字要点制作初稿',
            reason: '当前按大纲制作只提供文字与基础图形。' });
    }
    return { title: documentTitle, originalTitle: title, pages, issues: [...issues, ...visualIssues], evidence, materials,
        needsCharts: input.needsCharts === true };
}

function templateSnapshot(id = DEFAULT_TEMPLATE) {
    const selected = runtimeTemplate(id);
    if (!selected || selected.kind !== 'style') throw error('请选择支持智能制作的模板。', 'PPT_MASTER_OUTLINE_TEMPLATE_INVALID', 422);
    return { id: selected.id, version: selected.version, name: selected.name };
}

function templates() {
    const list = require('../../../../config/ppt-master-templates.json').templates;
    return { defaultId: DEFAULT_TEMPLATE, templates: list.filter(item => runtimeTemplate(item.id)?.kind === 'style')
        .map(({ id, name, version }) => ({ id, name, version })) };
}

async function confirm(user, body) {
    const { tenantId } = await assertTenantContext(user);
    const prepared = compileOutlineEvidence(body);
    if (body.availableMaterials === true && prepared.issues.some(item => item.field !== 'visual')) {
        throw error('改写后仍有内容缺少依据，请重新核对并改写后再确认。', 'PPT_MASTER_OUTLINE_EVIDENCE_REQUIRED', 422);
    }
    if (prepared.issues.length && (body.acceptPlaceholders !== true || body.evidenceDigest !== evidenceDigest(prepared))) {
        const failure = error('请核对大纲依据，或确认按所示处理方式制作初稿。', 'PPT_MASTER_OUTLINE_EVIDENCE_REQUIRED', 422);
        throw failure;
    }
    const modelId = clean(body.model, 160, '大纲模型', true);
    const model = await getRunnableModelForUserAsync(modelId, user);
    if (!model || model.secret_error) throw error('大纲模型已不可用，请重新选择。', 'PPT_MASTER_MODEL_UNAVAILABLE', 403);
    const template = templateSnapshot(body.masterTemplateId);
    const payload = { ...prepared, ...(body.availableMaterials === true ? { availableMaterials: true } : {}), template, revision: 1, modelId, productionProfile: fromRequest(body),
        topic: clean(body.topic || prepared.originalTitle, 300, '演示主题', true),
        standardTemplateId: clean(body.templateId, 96, '初稿模板'),
        mustInclude: clean(body.mustInclude, 1000, '必须保留的内容'),
        prohibitedContent: clean(body.prohibitedContent, 1000, '禁止出现的内容'),
        materialDigest: sha256(canonicalJson(prepared.materials.map(({ id, digest }) => [id, digest]))) };
    const digest = sha256(canonicalJson(payload));
    const record = await repo.save(user, tenantId, digest, async (client, toolName) => {
        const store = createToolTaskStore({ queryOne: client.queryOne, execute: client.execute });
        const { id } = await store.create({ user, tenantId, toolName, ttlMs: 60 * 60 * 1000 });
        await store.complete(id, user, { ...payload, digest, approvedBy: user.id, approvedAt: new Date().toISOString() });
        return { id };
    });
    return { id: record.id, revision: 1, digest, title: prepared.title };
}

function evidenceDigest(prepared) {
    return sha256(canonicalJson([prepared.title, prepared.pages, prepared.issues, prepared.materials.map(item => item.digest)]));
}

async function readOutlinePlan(user, id, revision, digest) {
    const { tenantId } = await assertTenantContext(user);
    const record = typeof id === 'string' && /^tooltask_[\w-]{32}$/u.test(id) && await repo.read(user, tenantId, id);
    const plan = record?.result_json;
    if (!plan) throw error('已确认大纲不存在或无权访问。', 'PPT_MASTER_OUTLINE_NOT_FOUND', 404);
    if (revision !== undefined && (revision !== plan.revision || digest !== plan.digest)) {
        throw error('大纲版本或摘要已变化，请重新打开已确认大纲。', 'PPT_MASTER_OUTLINE_CHANGED', 409);
    }
    return { id, ...plan };
}

async function recent(user) {
    const { tenantId } = await assertTenantContext(user);
    return repo.recent(user, tenantId);
}

function preview(input) {
    const prepared = compileOutlineEvidence(input);
    const { title, pages, issues, evidence } = prepared;
    return { title, pages, issues, evidence, evidenceDigest: evidenceDigest(prepared) };
}

function standardOutline(plan) {
    return { title: plan.title, slides: plan.pages.map(page => ({ id: page.id, title: page.title,
        purpose: page.purpose, keyPoints: page.points, sourceRefs: page.sourceRefs, layoutHint: page.layoutHint })) };
}

module.exports = { confirm, read: readOutlinePlan, recent, preview, standardOutline, templateSnapshot, templates,
    requiresOutlineReconfirmation, indexEvidenceMaterials, findEvidence, evidenceMarker, materialClauseBoundary,
    resultStatement, isOutcomeClaim };
