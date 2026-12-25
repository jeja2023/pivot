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
const { pptError: error } = require('../presentation-errors');
const { matchesDisplayedValue } = require('./value-match');
const { confirmedOutlineChart } = require('./outline-chart');
const { evidenceScopes, compatibleEvidence, needsQualitativeEvidence, sourceLineContexts } = require('./outline-evidence-context');

const { listBuiltInTemplates, getBuiltInTemplate } = require('../presentation-templates');
const DEFAULT_TEMPLATE = 'executive-clean';
const LEGACY_TEMPLATE_MAP = Object.freeze({
    'master-style-consulting-decision': 'executive-clean',
    'master-style-government-formal': 'institutional-report',
    'master-style-training-explain': 'learning-studio'
});
const MAX_POINTS = 8;
const MAX_POINT_CHARS = 120;
const MAX_NOTES_CHARS = 600;
const evidenceMarker = /待核对/u;
const materialClauseBoundary = new RegExp(clauseBoundary.source + '|，(?![0-9０-９]{3}(?:\\D|$))', 'u');
const resultStatement = /(?:已经?|业已|均已|全部已)(?:顺利|成功)?(?:完成|通过|达标|上线|部署|验收|安装|导入|修复|交付|实现|验证|消除)|(?:全部|均|顺利|成功)(?:完成|通过|达标|上线|部署|交付|验收)|(?:运行稳定|验证通过|验收通过|检查通过|性能达标|故障已排除)/u;
const actionOrCondition = /^(?:请|需(?:要)?|须|应(?:当)?|先|将|拟|待|若|如(?:果)?|当|计划|建议|必须|下一步|(?:确认|核验|核对|检查|验证|测试|安排|评估|记录|查看|复查)(?!通过|达标|完成))/u;

function isOutcomeClaim(clause) {
    return needsQualitativeEvidence(clause) || resultStatement.test(clause) && !actionOrCondition.test(clause)
        && !/(?:是否|(?:完成|通过|达标|修复|验收|上线)后)/u.test(clause);
}

function requiresOutlineReconfirmation(plan) {
    return [plan.title, ...plan.pages.flatMap(page => [page.title, ...page.points, page.speakerNotes])].some(text => evidenceMarker.test(text));
}

function clean(value, maximum, name, required = false) {
    const cleaned = typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ').normalize('NFC') : '';
    if (cleaned.length > maximum || required && !cleaned || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(cleaned)) {
        throw error(name + '为空、过长或含无效字符，请修改后重试。', 'PPT_MASTER_OUTLINE_INVALID', 422);
    }
    return cleaned;
}

function qualitativeTextSupported(sentence, claim) {
    const cleanText = text => String(text || '').normalize('NFKC')
        .replace(/[\s，。、；：！？（）()【】《》“”"'·—–-]+/gu, '');
    const target = cleanText(claim);
    const source = cleanText(sentence);
    if (!target || !source) return false;
    if (source.includes(target)) return true;
    // 对常规定性总结按二字词组核对原文覆盖度，避免合理精简措辞被逐字相等规则误杀。
    if (target.length < 4) return false;
    const grams = [];
    for (let i = 0; i + 1 < target.length; i++) grams.push(target.slice(i, i + 2));
    const unique = [...new Set(grams)];
    const matched = unique.filter(gram => source.includes(gram)).length;
    return matched >= 3 && (matched / unique.length) >= 0.65;
}

function findEvidence(materials, claim, { wholeClause = false, strictQualitative = false } = {}) {
    const matches = ({ text, contextStatus }) => evidenceScopes(text).some(sentence => compatibleEvidence(claim, sentence, contextStatus)
        && (wholeClause
            ? (sentence.split(materialClauseBoundary).some(part => part.trim() === claim)
                || (!strictQualitative && qualitativeTextSupported(sentence, claim)))
            : matchesDisplayedValue(sentence, claim)));
    for (const material of materials) {
        const line = material.lines.find(matches);
        if (!line) continue;
        const quote = line.text.length <= 350 ? line.text : line.text.includes(claim) ? claim : line.text.slice(0, 350);
        if (quote) return { sourceId: material.id, title: material.title, locator: material.locator,
            line: line.line, sourceDigest: material.digest, quote };
    }
    return null;
}

function indexEvidenceMaterials(materials) {
    // 逐行匹配连续原文，保留文件、行号与快照摘要。很长的单行可用原文精确定位。
    return materials.map(material => ({ ...material, lines: sourceLineContexts(material.text) }));
}

function compileOutlineEvidence(input) {
    validateGenerationMaterials(input.materials);
    const evidenceMode = input?.evidenceMode === 'strict' ? 'strict' : 'standard';
    const strictQualitative = evidenceMode === 'strict';
    const materials = normalizeMaterials(input.materials);
    const indexed = indexEvidenceMaterials(materials);
    const title = clean(input.outline?.title, 120, '文稿名称', true);
    const roster = confirmedRoster(input.outline);
    const issues = [], evidence = [], ids = new Set();
    const getEvidence = (text, page, field, replacement, pageId) => {
        const claims = new Set(quantitativeClauses(text));
        const outcomes = new Set();
        const normalized = text.normalize('NFKC');
        for (const part of normalized.split(materialClauseBoundary).map(piece => piece.trim())) {
            if (evidenceMarker.test(part)) claims.add(part);
            if (isOutcomeClaim(part)) outcomes.add(part);
        }
        for (const outcome of outcomes) claims.add(outcome);
        for (const claim of claims) {
            const pendingMarker = evidenceMarker.test(claim);
            const proof = pendingMarker ? null : findEvidence(indexed, claim, { wholeClause: outcomes.has(claim), strictQualitative });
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
        const originalSpeakerNotes = clean(slide.speakerNotes, MAX_NOTES_CHARS, '第 ' + page + ' 页讲稿');
        const speakerNotes = originalSpeakerNotes && getEvidence(originalSpeakerNotes, page, 'notes', '按已确认要点重建讲稿', id) ? originalSpeakerNotes : '';
        const chart = confirmedOutlineChart(slide.chart, indexed);
        if (slide.chart && !chart) issues.push({ page, pageId: id, field: 'visual', text: '图表数据',
            replacement: '以已核对的文字要点制作初稿', reason: '图表需要同一材料中的类别、指标、数值、单位和逐行原文。请修订图表数据。' });
        const proposedChart = slide.chart && typeof slide.chart === 'object' && !Array.isArray(slide.chart) ? {
            type: clean(slide.chart.type, 12, '图表类型'), measure: clean(slide.chart.measure, 24, '图表指标'),
            unit: clean(slide.chart.unit, 12, '图表单位'), sourceId: clean(slide.chart.sourceId, 100, '图表来源'),
            headerQuote: typeof slide.chart.headerQuote === 'string' ? slide.chart.headerQuote.slice(0, 200) : '',
            rows: Array.isArray(slide.chart.rows) ? slide.chart.rows.slice(0, 6).map(row => ({
                label: typeof row?.label === 'string' ? row.label.slice(0, 16) : '',
                value: typeof row?.value === 'string' || typeof row?.value === 'number' ? String(row.value).slice(0, 15) : '',
                quote: typeof row?.quote === 'string' ? row.quote.slice(0, 300) : ''
            })) : []
        } : null;
        const sourceRefs = materials.filter(item => Array.isArray(slide.sourceRefs) && slide.sourceRefs.includes(item.id)).map(item => item.id);
        const rawEmphasis = clean(slide.emphasis, 16, '视觉强调');
        const emphasis = ['light', 'tint', 'dark'].includes(rawEmphasis) ? rawEmphasis : '';
        return {
            id, page, originalTitle, title: displayTitle, originalPoints, points, sourceRefs, ...(chart ? { chart } : {}),
            ...(proposedChart ? { proposedChart } : {}), ...(originalSpeakerNotes ? { originalSpeakerNotes, speakerNotes } : {}),
            purpose: clean(slide.purpose, 1000, '页面目的'), section: clean(slide.section, 120, '章节名称'),
            layoutHint: clean(slide.layoutHint, 96, '建议版式'),
            ...(emphasis ? { emphasis } : {})
        };
    });
    const visualIssues = pages.filter(page => !page.chart && !page.proposedChart && /(?:^|[-_])(?:chart|table|image)(?:$|[-_])|图表|表格|配图/iu.test(page.layoutHint))
        .map(page => ({ page: page.page, pageId: page.id, field: 'visual', text: page.title, replacement: '以可编辑的文字要点制作初稿',
            reason: '此版式含图表、表格或图片需求。当前按大纲制作只提供文字与基础图形。' }));
    if (input.needsCharts === true && !pages.some(page => page.chart) && !visualIssues.length && !issues.some(issue => issue.field === 'visual')) {
        visualIssues.push({ page: 0, field: 'visual', text: '图表需求', replacement: '以可编辑的文字要点制作初稿',
            reason: '当前按大纲制作只提供文字与基础图形。' });
    }
    return { title: documentTitle, originalTitle: title, pages, issues: [...issues, ...visualIssues], evidence, materials,
        sources: materials.map(({ id, title }) => ({ id, title })),
        needsCharts: input.needsCharts === true,
        evidenceMode };
}

function resolveOutlineTemplate(id = DEFAULT_TEMPLATE) {
    const rawId = String(id || DEFAULT_TEMPLATE).trim() || DEFAULT_TEMPLATE;
    const mappedId = LEGACY_TEMPLATE_MAP[rawId] || rawId;
    const builtIn = getBuiltInTemplate(mappedId);
    if (builtIn) return { id: builtIn.id, version: String(builtIn.version || 1), name: builtIn.name, kind: 'style' };
    try {
        const legacy = runtimeTemplate(rawId);
        if (legacy && legacy.kind === 'style') return legacy;
    } catch (_) { /* 无旧版目录时忽略 */ }
    return null;
}

function templateSnapshot(id = DEFAULT_TEMPLATE) {
    const selected = resolveOutlineTemplate(id);
    if (!selected || selected.kind !== 'style') throw error('请选择支持智能制作的模板。', 'PPT_MASTER_OUTLINE_TEMPLATE_INVALID', 422);
    return { id: selected.id, version: selected.version, name: selected.name };
}

function templates() {
    const list = listBuiltInTemplates();
    return {
        defaultId: DEFAULT_TEMPLATE,
        templates: list.map(({ id, name, version }) => ({ id, name, version: String(version || 1) }))
    };
}

function assertBriefText(plan, input) {
    const norm = text => String(text || '').normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
    const terms = text => String(text || '').split(/[\r\n；;]/u).map(item => item.trim()
        .replace(/^(?:必须|请)?(?:写出|写明|写清|包含|保留|列出|禁止出现|不得出现)\s*[:：]?\s*/u, '')
        .replace(/^[“"「『]|[”"」』]$/gu, '')).filter(Boolean);
    const pageText = page => [page.title, ...page.points, page.speakerNotes,
        ...(page.chart ? [page.chart.measure, page.chart.unit, page.chart.sourceTitle, ...page.chart.rows.map(row => row.label)] : [])].map(norm);
    const visible = page => [page.title, ...page.points,
        ...(page.chart ? [page.chart.measure, page.chart.unit, ...page.chart.rows.map(row => row.label)] : [])].map(norm);
    const required = terms(input.mustInclude).find(term => ![norm(plan.title), ...plan.pages.flatMap(visible)].some(value => value.includes(norm(term))));
    if (required) throw error('已确认大纲缺少必保内容「' + required.slice(0, 120) + '」。请先补齐大纲。', 'PPT_MASTER_OUTLINE_BRIEF_REQUIRED', 422);
    for (const [index, entries] of [[0, [norm(plan.title)]], ...plan.pages.map(page => [page.page, pageText(page)])]) {
        const forbidden = terms(input.prohibitedContent).find(term => entries.some(value => value.includes(norm(term))));
        if (forbidden) throw error((index ? '第 ' + index + ' 页或讲稿' : '文稿名称') + '包含禁用内容。请调整后再确认。', 'PPT_MASTER_OUTLINE_BRIEF_REQUIRED', 422);
    }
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
    if (prepared.pages.some(page => !page.points.length && !page.chart && page.title !== page.originalTitle)) {
        throw error('有页面标题待核对且没有可保留的内容，请编辑页面或选择按现有材料制作。', 'PPT_MASTER_OUTLINE_EVIDENCE_REQUIRED', 422);
    }
    const cleanBrief = (value, label) => clean(typeof value === 'string' ? value.replace(/[\r\n]+/gu, '；') : value, 1000, label);
    const mustInclude = cleanBrief(body.mustInclude, '必须保留的内容');
    const prohibitedContent = cleanBrief(body.prohibitedContent, '禁止出现的内容');
    assertBriefText(prepared, { mustInclude, prohibitedContent });
    const modelId = clean(body.model, 160, '大纲模型', true);
    const model = await getRunnableModelForUserAsync(modelId, user);
    if (!model || model.secret_error) throw error('大纲模型已不可用，请重新选择。', 'PPT_MASTER_MODEL_UNAVAILABLE', 403);
    const template = templateSnapshot(body.masterTemplateId);
    const payload = { ...prepared, ...(body.availableMaterials === true ? { availableMaterials: true } : {}), template, revision: 1, modelId, productionProfile: fromRequest(body),
        topic: clean(body.topic || prepared.originalTitle, 300, '演示主题', true),
        standardTemplateId: clean(body.templateId, 96, '初稿模板'),
        ...(/^tooltask_[\w-]{32}$/u.test(body.outlineJobId || '') ? { outlineJobId: body.outlineJobId } : {}),
        ...(body.deliveryMode === 'native' && Number.isSafeInteger(body.templateVersion) && body.templateVersion > 0
            ? { deliveryMode: 'native', standardTemplateVersion: body.templateVersion } : {}),
        mustInclude, prohibitedContent,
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
        purpose: page.purpose, keyPoints: page.points, sourceRefs: page.sourceRefs, layoutHint: page.layoutHint,
        ...(page.emphasis ? { emphasis: page.emphasis } : {}),
        ...(page.speakerNotes ? { speakerNotes: page.speakerNotes } : {}) })) };
}

function assertApprovedOutlineEvidence(plan) {
    const result = compileOutlineEvidence({ outline: standardOutline(plan), materials: plan.materials, evidenceMode: plan.evidenceMode });
    if (requiresOutlineReconfirmation(plan) || result.issues.some(issue => issue.field !== 'visual')) {
        throw error('已确认大纲含有未核证的数字、结果或核对提示，请重新打开大纲核对后制作。', 'PPT_MASTER_OUTLINE_EVIDENCE_REQUIRED', 409);
    }
    assertBriefText(plan, plan);
    const indexed = indexEvidenceMaterials(plan.materials || []);
    if (plan.pages.some(page => page.chart && !confirmedOutlineChart(page.chart, indexed))) {
        throw error('已确认大纲的图表含无法核实的原始数据，请重新确认。', 'PPT_MASTER_OUTLINE_EVIDENCE_REQUIRED', 409);
    }
}

module.exports = { confirm, read: readOutlinePlan, recent, preview, standardOutline, templateSnapshot, templates,
    requiresOutlineReconfirmation, assertApprovedOutlineEvidence, indexEvidenceMaterials, findEvidence, evidenceMarker, materialClauseBoundary,
    resultStatement, isOutcomeClaim };
