'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Zip = require('jszip');
const { compilePage, pageLayout } = require('../server/services/presentations/presentation-outline-layout');
const { renderPresentation } = require('../server/services/presentations/presentation-renderer');
const { verifyPptxExport } = require('../server/services/presentations/presentation-pptx-inspector');
const { verifyHtml } = require('../server/services/presentations/presentation-html');
const { checkContent } = require('../server/services/presentations/presentation-approved-delivery');
const { normalizeMaterials, sha256 } = require('../server/services/presentations/presentation-evidence');
const { getBuiltInTemplate } = require('../server/services/presentations/presentation-templates');
const plans = require('../server/services/presentations/master/outline-plans');
const { normalizeRequest, deliver } = require('../server/services/presentations/presentation-delivery-jobs');
const { applyTemplateLayoutLayers } = require('../server/services/presentations/presentation-template-reflow');
const { normalizePresentation } = require('../server/services/presentations/presentation-schema');

const definition = getBuiltInTemplate('executive-clean');
const template = { definition, id: definition.id, version: definition.version, snapshotDigest: definition.snapshotDigest };
function sample(count, dense = false) {
    const materials = normalizeMaterials([{ id: 'report', title: '经营季报', text: '春季净利润-25万元。\n夏季净利润80万元。\n未公开原始材料' }]);
    const slides = [
        { title: '经营汇报', keyPoints: ['本期工作'] },
        { title: '议程', keyPoints: ['经营环境', '行动安排'] },
        { title: '利润', keyPoints: ['对比变化'], chart: { type: 'column', measure: '净利润', unit: '万元', sourceId: 'report',
            rows: [{ label: '春季', value: '-25', quote: '春季净利润-25万元。' }, { label: '夏季', value: '80', quote: '夏季净利润80万元。' }] } },
        { title: '对比', keyPoints: ['现状仍有积压', '目标是及时处理'] },
        { title: '整改流程', keyPoints: ['登记', '分析', '复核'] },
        { title: '时间线', keyPoints: ['筹备', '试用', '复盘'] },
        { title: '风险措施', keyPoints: ['主要风险', '应对措施'] },
        { title: '任务分工', keyPoints: dense ? Array.from({ length: 8 }, () => '跟进落实并定期复核'.repeat(10)) : ['明确职责', '回顾进度'] }
    ];
    while (slides.length < count) slides.push({ title: '复盘与安排', keyPoints: ['收集意见', '后续安排'] });
    const data = plans.preview({ outline: { title: '经营汇报', slides }, materials });
    assert.deepEqual(data.issues, []);
    return { ...data, materials, digest: sha256(JSON.stringify(data)), revision: 1, approvedAt: new Date().toISOString(),
        template: plans.templateSnapshot(), standardTemplateId: template.id, sources: materials.map(({ id, title }) => ({ id, title })) };
}

async function assemble(plan) {
    const pages = {}, parts = {}, slides = [];
    let content;
    for (let i = 0; i < plan.pages.length; i++) {
        const page = await compilePage(plan, i, template);
        content = page.content;
        pages[page.id] = content.slides.map(item => item.id);
        parts[page.id] = content.slides.map(item => require('../server/services/presentations/presentation-outline-layout').approvedParagraphs(item).length);
        slides.push(...content.slides);
    }
    return { content: normalizePresentation(applyTemplateLayoutLayers({ ...content, slides }, template)),
        generation: { pages, native: { parts, digest: plan.digest, pagination: sha256(JSON.stringify(pages)) }, templateDigest: template.snapshotDigest } };
}

for (const count of [8, 16, 30]) test(count + ' 页中文可编辑汇报按放映顺序核对标题、图表工作簿与讲稿', async () => {
    const plan = sample(count);
    const { content, generation } = await assemble(plan);
    assert.equal(content.slides.length, count);
    assert.equal(new Set(content.slides.slice(0, 8).map(page => page.layoutId)).size, 8);
    checkContent(content, generation, plan, template);
    const { buffer } = await renderPresentation(content, 'pptx');
    const result = await verifyPptxExport(buffer, content, { approved: true });
    assert.deepEqual(result.issues, []);
    if (count !== 8) return;
    const zip = await Zip.loadAsync(buffer);
    const path = 'ppt/presentation.xml';
    const xml = await zip.file(path).async('string');
    zip.file(path, xml.replace(/(<p:sldId [^>]*\/>)(<p:sldId [^>]*\/>)/u, '$2$1'));
    const swapped = await verifyPptxExport(await zip.generateAsync({ type: 'nodebuffer' }), content);
    assert(swapped.issues.some(issue => issue.code === 'EXPORT_SLIDE_ORDER'));
    const bad = change => {
        const draft = globalThis.structuredClone(content);
        change(draft.slides, draft);
        assert.throws(() => checkContent(draft, generation, plan, template), { code: 'PRESENTATION_APPROVAL_MISMATCH' });
    };
    bad(slides => { slides[2].elements.find(item => item.locked && item.type === 'text' && /核心洞察|说明与依据|重点解析/.test(item.content?.text || '')).content.text = '业绩已达标'; });
    bad(slides => {
        const chart = slides[2].elements.find(item => item.type === 'chart');
        chart.data.metric = { measure: '净利润', unit: '元', displayName: '净利润（元）' };
        chart.title = chart.data.columns[1] = chart.data.metric.displayName;
    });
    bad(slides => { slides[2].elements.find(item => item.type === 'chart').data.rows[0][1] = 25; });
    bad(slides => { slides[2].elements.find(item => item.type === 'chart').data.rows.reverse(); });
    bad(slides => { slides[1].speakerNotes = '错误口径'; });
    bad(slides => { [slides[0], slides[1]] = [slides[1], slides[0]]; });
    const repeated = globalThis.structuredClone(content);
    repeated.slides[1] = repeated.slides[0];
    assert.throws(() => checkContent(repeated, generation, plan, template), { code: 'PRESENTATION_SLIDE_ID_DUPLICATE' });
    bad(slides => slides.pop());
    bad((_slides, draft) => { draft.sources[0].digest = 'changed'; });
});

test('并列事项不推断流程，超量正文有确认映射，网页不携带备注、素材原文和隐藏对象', async () => {
    assert.equal(pageLayout({ title: '近期安排', points: ['复盘', '走访'] }, 1), 'title-content');
    const plan = sample(8, true);
    const { content, generation } = await assemble(plan);
    assert(content.slides.length > 8);
    checkContent(content, generation, plan, template);
    const copy = globalThis.structuredClone(generation);
    delete copy.native.pagination;
    assert.throws(() => checkContent(content, copy, plan, template), /拆分未确认/u);
    copy.native.pagination = generation.native.pagination;
    copy.pages.outline_page_8.pop();
    assert.throws(() => checkContent(content, copy, plan, template));
    content.slides[0].speakerNotes = '讲稿保密字段';
    const title = content.slides[0].elements.find(element => element.id === 'title');
    title.content.text = '</script><script>不可信输入</script>';
    content.slides[0].elements.push({ ...title, visible: false, id: 'hidden', content: { text: '隐藏的数值' } });
    const { buffer } = await renderPresentation(content, 'html');
    assert.deepEqual(verifyHtml(buffer, content).issues, []);
    assert.doesNotMatch(buffer.toString(), /未公开原始材料|讲稿保密字段|隐藏的数值|<script>不可信输入/u);
    assert.match(buffer.toString(), /净利润（万元）/u);
});

test('限制格式和版本，一种格式失败仍交付其他格式', async t => {
    const service = require('../server/services/presentations/presentation-service');
    const input = { draftId: 'deck', formats: ['pptx', 'html', 'pdf'], baseVersion: 1, baseDigest: 'a'.repeat(64) };
    for (const formats of [[], ['pptx', 'pptx'], ['zip'], [null]]) assert.throws(() => normalizeRequest({ ...input, formats }));
    t.mock.method(service, 'createPresentationExport', async (_user, _id, format, options) => {
        assert.equal(options.baseDigest, input.baseDigest);
        if (format === 'html') throw new Error('失败');
        return { rendition: { id: 1 } };
    });
    const result = await deliver({}, input, { signal: new AbortController().signal, progress: async () => {} });
    assert.deepEqual(result.files.map(file => file.status), ['ready', 'failed', 'ready']);
});

test('单位模板使用原占位符和图表，专用风格与缺槽位模板无法直接冒充原生模板', async () => {
    const { templateCapabilities, diagramKind } = require('../server/services/presentations/presentation-outline-layout');
    assert.equal(templateCapabilities({}).supported, false);
    const mapped = globalThis.structuredClone(template);
    mapped.id = 'organization-template';
    mapped.definition.layouts = mapped.definition.layouts.filter(item => ['design-chart', 'design-title-content'].includes(item.id))
        .map(item => ({ ...item, id: item.id.replace('design-', 'unit-'), editorial: undefined }));
    const capabilities = templateCapabilities(mapped.definition);
    assert(capabilities.supported && capabilities.charts);
    const content = (await compilePage(sample(8), 2, mapped)).content;
    assert.equal(content.slides[0].layoutId, 'unit-chart');
    assert.equal(content.slides[0].elements.find(item => item.type === 'chart').data.metric.unit, '万元');
    for (const [title, type] of [['循环图', 'cycle'], ['组织层级', 'hierarchy'], ['关系图', 'relationship']]) {
        assert.equal(diagramKind({ title, points: ['负责人', '执行人'] }, 1), type);
    }
});

test('单页高级设计仅映射可核对的原生形状，拒绝未确认文本', async () => {
    const { singlePage, mappedSlide } = require('../server/services/presentations/presentation-page-candidates');
    const plan = sample(8);
    const page = singlePage(plan, 4);
    assert.equal(page.pages.length, 1);
    assert.equal(page.pages[0].page, 1);
    assert.equal(page.sources.length, 0);
    const { content } = await compilePage(plan, 4, template);
    const slide = content.slides[0];
    const candidate = globalThis.structuredClone(content);
    candidate.slides[0].elements = candidate.slides[0].elements.filter(item => !item.locked);
    candidate.slides[0].elements[0].x += 12;
    const mapped = await mappedSlide((await renderPresentation(candidate, 'pptx')).buffer, content, slide);
    assert.notEqual(mapped.elements.find(item => item.id === 'title').x, slide.elements.find(item => item.id === 'title').x);
    candidate.slides[0].elements[0].content.text = '未经确认的经营结论';
    await assert.rejects(mappedSlide((await renderPresentation(candidate, 'pptx')).buffer, content, slide), { code: 'PRESENTATION_CANDIDATE_PREVIEW_ONLY' });
});

test('服务未启用时从已确认大纲异步制稿，拒绝跨账号访问及旧版写回', { skip: !process.env.DATABASE_URL, timeout: 90000 }, async t => {
    const db = require('../server/db/client');
    const tasks = require('../server/services/tool-tasks');
    const jobs = require('../server/services/presentations/presentation-delivery-jobs');
    const service = require('../server/services/presentations/presentation-service');
    const suffix = require('node:crypto').randomUUID();
    const tenant = await db.queryOne("INSERT INTO organizations (name,slug,status) VALUES (?,?,'active') RETURNING id", ['演示验证', suffix]);
    const member = await db.queryOne("INSERT INTO users (username,password_hash,nickname,unit,role,status) VALUES (?,'hash','验证','QA','user','active') RETURNING id", [suffix]);
    const user = { id: Number(member.id), tenant_id: Number(tenant.id), role: 'user' };
    const task = await tasks.create({ user, tenantId: tenant.id, toolName: 'presentation.outline_plan' });
    const plan = sample(8);
    await tasks.complete(task.id, user, plan);
    const input = { planId: task.id, revision: 1, digest: plan.digest, templateId: template.id, templateVersion: template.version, formats: ['pptx', 'html', 'pdf'] };
    const wait = async input => {
        let job = await jobs.start(user, input);
        for (let i = 0; i < 300 && job.status === 'working'; i++) {
            await require('node:timers/promises').setTimeout(150);
            job = await jobs.get(user, job.id);
        }
        assert.equal(job.status, 'completed', JSON.stringify(job.error));
        return job;
    };
    const job = await wait(input);
    await assert.rejects(jobs.get({ ...user, id: user.id + 1 }, job.id));
    const { draftId, files, baseVersion, baseDigest } = job.result;
    const recent = await jobs.get(user, 'latest');
    assert.equal(recent.result.title, plan.title);
    assert.equal(recent.result.draftId, draftId);
    assert.equal(recent.result.content, undefined);
    assert.equal(recent.result.materials, undefined);
    assert.equal(job.result.status, 'complete');
    assert.deepEqual(files.map(item => item.error || item.status), ['ready', 'ready', 'ready']);
    let current = await service.getPresentation(user, draftId);
    assert.equal(current.version, 2);
    const retry = await wait({ draftId, formats: ['html'], baseVersion, baseDigest });
    assert.equal(retry.result.files[0].reused, true, JSON.stringify(retry.result.files));
    const { pageCandidate } = require('../server/services/presentations/presentation-page-candidates');
    const request = { slideId: current.content.slides[4].id, variant: 'diagram', baseDigest, baseVersion };
    const master = require('../server/services/presentations/master/tasks');
    const start = t.mock.method(master, 'startOutline', async () => { throw new Error('美化超时'); });
    await assert.rejects(pageCandidate(user, draftId, { ...request, action: 'start' }), /美化超时/u);
    start.mock.restore();
    const cancelled = AbortSignal.abort();
    await assert.rejects(pageCandidate(user, draftId, { ...request, action: 'preview' }, cancelled));
    assert.equal((await service.getPresentation(user, draftId)).contentDigest, baseDigest);
    const preview = await pageCandidate(user, draftId, { ...request, action: 'preview' });
    const applied = await pageCandidate(user, draftId, { ...request, signature: preview.signature, action: 'apply' });
    await assert.rejects(pageCandidate(user, draftId, { ...request, signature: preview.signature, action: 'apply' }), { code: 'PRESENTATION_CANDIDATE_STALE' });
    const diagram = await service.createPresentationExport(user, draftId, 'pptx');
    assert.equal(diagram.exportChecks.diagrams, 1);
    await pageCandidate(user, draftId, { ...request, action: 'undo', baseVersion: applied.version, baseDigest: applied.digest });
    current = await service.getPresentation(user, draftId);
    assert.equal(current.content.slides[4].elements.some(item => item.type === 'diagram'), false);
    current.content.slides[0].speakerNotes = '修改后需要重新确认';
    const changed = await service.savePresentationContent(user, draftId, { content: current.content, baseVersion: current.version, baseDigest: current.contentDigest, autoSave: true });
    const recheck = await pageCandidate(user, draftId, { ...request, action: 'recheck', baseVersion: changed.version, baseDigest: changed.contentDigest });
    assert.equal(recheck.outline.slides[0].speakerNotes, '修改后需要重新确认');
    await assert.rejects(service.createPresentationExport(user, draftId, 'pptx', { baseVersion, baseDigest }), { code: 'PRESENTATION_EXPORT_VERSION_CHANGED' });
    await assert.rejects(service.createPresentationExport(user, draftId, 'pptx'), { code: 'PRESENTATION_APPROVAL_MISMATCH' });
    assert.equal((await service.listPresentationExports(user, draftId)).length, 4);
    const downloads = require('../server/services/agent-artifact-renditions');
    assert((await downloads.getRenditionForUser(files[0].renditionId, user)).id);
    const summary = await require('../server/services/presentations/presentation-production-trials').summary(user);
    assert.equal(Number(summary[0].deliveries), 1);
    assert.equal(Number(summary[0].samples), 1);
    assert.equal(Number(summary[0].mean_edited_pages), 1);
    const dense = sample(8, true);
    const another = await tasks.create({ user, tenantId: tenant.id, toolName: 'presentation.outline_plan' });
    await tasks.complete(another.id, user, dense);
    const longInput = { ...input, planId: another.id, digest: dense.digest, formats: [] };
    const prompt = (await wait(longInput)).result;
    assert.equal(prompt.status, 'confirm');
    assert.equal(prompt.draftId, undefined);
    const split = (await wait({ ...longInput, pagination: prompt.pagination })).result;
    assert.equal(split.status, 'complete');
    const splitDeck = await service.getPresentation(user, split.draftId);
    assert.equal(splitDeck.content.slides.length, prompt.total);
    assert.equal((await service.createPresentationExport(user, split.draftId, 'pptx')).exportChecks.status, 'passed');
    const pending = await tasks.create({ user, tenantId: tenant.id, toolName: 'presentation.outline_plan' });
    const incomplete = sample(8);
    incomplete.issues = [{ page: 3, field: 'visual', text: '图表数据' }];
    await tasks.complete(pending.id, user, incomplete);
    const review = (await wait({ ...input, planId: pending.id })).result;
    assert.equal(review.status, 'review');
    assert.deepEqual(review.files, []);
    await assert.rejects(service.createPresentationExport(user, review.draftId, 'html'), /待核对/u);
    await service.deletePresentation(user, draftId);
    await assert.rejects(jobs.get(user, job.id), { code: 'PRESENTATION_NOT_FOUND' });
    assert.equal(await downloads.getRenditionForUser(files[0].renditionId, user), null);
});
