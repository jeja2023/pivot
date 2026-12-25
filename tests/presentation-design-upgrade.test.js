'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const Zip = require('jszip');
const { listBuiltInTemplates, getBuiltInTemplate } = require('../server/services/presentations/presentation-templates');
const { buildTaskPresentation } = require('../server/services/presentations/presentation-task-content');
const { applyTemplateLayoutLayers } = require('../server/services/presentations/presentation-template-reflow');
const { normalizePresentation } = require('../server/services/presentations/presentation-schema');
const { fitDesignPresentation, createTextMetrics } = require('../server/services/presentations/presentation-text-metrics');
const { runRenderedPresentationQuality } = require('../server/services/presentations/presentation-render-quality');
const { renderPresentation } = require('../server/services/presentations/presentation-renderer');
const { reviewPresentationSlide } = require('../server/services/presentations/presentation-design-review');
const { getPresentationDesignSkill } = require('../server/services/presentations/presentation-design-skill');
const { validateSkillManifest } = require('../server/services/agent-skills');
const { buildSlidesMessages } = require('../server/services/presentations/presentation-ai');

const input = { title: '季度经营复盘', slides: [
    { title: '季度经营复盘', layout: 'cover', points: ['本期经营情况与下期工作安排', '示例数据：收入120万元、成本80万元'] },
    { title: '本次汇报的主要内容', layout: 'agenda', points: ['经营结果与关键指标', '交付与回款问题', '下期工作安排'] },
    { title: '收入120万元，成本80万元', layout: 'key-metrics', metrics: [{ value: '120万元', label: '本期收入' }, { value: '80万元', label: '本期成本' }] },
    { title: '经营情况与执行安排', layout: 'executive-summary', left: ['收入120万元、成本80万元', '交付周期延长'], right: ['每周跟踪交付', '按账龄推进回款'] },
    { title: '识别风险并对应处理', layout: 'risk-actions', left: ['交付周期延长', '应收账款回收偏慢'], right: ['建立每周交付跟踪', '按账龄逐项推进回收'] },
    { title: '下期工作分步推进', layout: 'timeline', points: ['第一步\n核对交付与回款清单', '第二步\n明确责任与时限', '第三步\n每周跟踪处理', '第四步\n复盘执行效果'] },
    { title: '收入与成本口径一致', layout: 'chart', points: ['金额单位：万元', '来源：示例材料'], chart: { type: 'bar', columns: ['指标', '万元'], rows: [['收入', 120], ['成本', 80]] } },
    { title: '把问题落实到交付与回款', layout: 'summary', points: ['建立每周交付跟踪机制', '按账龄推进应收款回收'], speakerNotes: '示例材料，用于检查设计与导出。' }
] };

async function compile(id = 'executive-clean') {
    const template = getBuiltInTemplate(id);
    const content = buildTaskPresentation(input, template);
    return fitDesignPresentation(applyTemplateLayoutLayers(content, template, { reflow: true, normalizePresentation }));
}

test('三套设计模板有不同构图，技能复用既有清单协议与真实工具声明', () => {
    const templates = listBuiltInTemplates().filter(template => ['executive-clean', 'institutional-report', 'learning-studio'].includes(template.id));
    assert.equal(templates.length, 3);
    for (const template of templates) assert.equal(template.layouts.length, 18);
    assert.notDeepEqual(templates[0].layouts[0].placeholders, templates[1].layouts[0].placeholders);
    assert.notDeepEqual(templates[1].layouts[0].placeholders, templates[2].layouts[0].placeholders);
    assert.notDeepEqual(templates[0].layouts.find(layout => layout.id === 'design-process').placeholders, templates[2].layouts.find(layout => layout.id === 'design-process').placeholders);
    const skill = getPresentationDesignSkill();
    const check = validateSkillManifest(skill.manifest, { strictSpec: true });
    assert.equal(check.valid, true, JSON.stringify(check.errors));
    const prompt = JSON.stringify(buildSlidesMessages({ templateId: 'learning-studio' }));
    assert.match(prompt, /中文|18pt/); assert.match(prompt, /design-timeline/); assert.doesNotMatch(prompt, /每页最多 4 个元素/);
});

test('八页完整样稿在三种设计中均可渲染，PPTX保留原生图表与所有页面', { timeout: 90000 }, async () => {
    for (const id of ['executive-clean', 'institutional-report', 'learning-studio']) {
        const content = await compile(id);
        const quality = await runRenderedPresentationQuality(content);
        assert.equal(quality.summary.blocking, 0, JSON.stringify(quality.issues));
        assert.equal(quality.textMeasurement, 'controlled_font');
        assert.equal(quality.visualReview.status, 'not_requested');
        const pptx = await renderPresentation(content, 'pptx');
        const zip = await Zip.loadAsync(pptx.buffer);
        assert.equal(Object.keys(zip.files).filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name)).length, 8);
        assert.equal(Object.keys(zip.files).filter(name => /^ppt\/charts\/chart\d+\.xml$/.test(name)).length, 1);
        const directory = path.resolve('output/ppt-design-upgrade', id);
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, '季度经营复盘.pptx'), pptx.buffer);
        for (let index = 0; index < content.slides.length; index++) await fs.writeFile(path.join(directory, `slide-${index + 1}.png`), (await renderPresentation(content, 'png', { slideIndex: index })).buffer);
    }
});

test('实际字体测量区分中文与拉丁字符，并拒绝超出页面容量的长正文', async () => {
    const metrics = await createTextMetrics();
    assert.ok(metrics.measure('中文正文', 28) > metrics.measure('iiii', 28));
    const content = await compile();
    const body = content.slides[3].elements.find(element => element.id === 'body');
    body.content.text = '不能静默截断的完整中文材料'.repeat(100);
    const quality = await runRenderedPresentationQuality(content);
    assert.ok(quality.issues.some(issue => issue.code === 'MEASURED_TEXT_OVERFLOW' && issue.elementId === 'body'));
});

test('视觉复核使用真实页面图，未配置、非法响应和撤回请求不能冒充通过', async () => {
    const content = await compile(); let called = false;
    const unavailable = await reviewPresentationSlide(content, { id: 1 }, { slideIndex: 0 }, { resolveModel: async () => ({ id: 1, supports_vision: 0 }), callModel: async () => { called = true; } });
    assert.equal(unavailable.status, 'unavailable'); assert.equal(called, false);
    const deps = { resolveModel: async () => ({ id: 1, supports_vision: 1, name: '测试视觉模型' }), callModel: async (_model, messages) => {
        assert.match(messages[1].content[1].image_url.url, /^data:image\/png;base64,/); return { issues: [] };
    } };
    const result = await reviewPresentationSlide(content, { id: 1 }, { slideIndex: 3 }, deps);
    assert.equal(result.status, 'passed'); assert.equal(result.slideId, content.slides[3].id); assert.ok(result.contentDigest);
    await assert.rejects(() => reviewPresentationSlide(content, { id: 1 }, { slideIndex: 0 }, { ...deps, callModel: async () => ({ issues: [{ level: 'warning', elementId: 'forged', message: '问题' }] }) }), /无效问题|元素编号/);
    const controller = new AbortController(); controller.abort();
    await assert.rejects(() => reviewPresentationSlide(content, { id: 1 }, { slideIndex: 0, signal: controller.signal }, deps), /abort/i);

    // 兼容 <think> 思考块、severity 别名及页级 elementId（如 page/none）
    const aliased = await reviewPresentationSlide(content, { id: 1 }, { slideIndex: 0 }, {
        ...deps,
        callModel: async () => '<think>逐元素核对版式</think>\n```json\n{"issues":[{"severity":"medium","elementId":"page","message":"页眉留白略紧","suggestion":"微调页眉位置"}]}\n```'
    });
    assert.equal(aliased.status, 'warning');
    assert.equal(aliased.issues[0].level, 'warning');
    assert.equal(aliased.issues[0].elementId, null);
});

test('标准语义编译兼容 think 标签、别名字段、超8条自动拆页及图表页溢出要点转入备注', async () => {
    const { compilePresentationProposal } = require('../server/services/presentations/presentation-ai');
    const { getBuiltInTemplate } = require('../server/services/presentations/presentation-templates');
    const raw = '<think>整理完整结构</think>\n```json\n' + JSON.stringify({
        title: '容错编译验证',
        slides: [
            { title: '年度概览', layout: 'cover', points: ['季度经营复盘'] },
            {
                title: '十项重点推进举措',
                layout: 'bullets',
                points: Array.from({ length: 10 }, (_, idx) => `第${idx + 1}项推进举措确保核心里程碑按期落地`)
            },
            {
                title: '季度增长趋势',
                layout: 'chart',
                chart: { type: 'column', columns: ['季度', '营收'], rows: [['Q1', '1,200'], ['Q2', '1,560']] },
                points: Array.from({ length: 8 }, (_, idx) => `详细解读要点${idx + 1}：说明跨区域业务协同、交付节奏优化与成本结构持续改善情况`)
            }
        ]
    }) + '\n```';
    const compiled = await compilePresentationProposal(raw, { template: getBuiltInTemplate('executive-clean') });
    assert.ok(compiled.presentation.slides.length >= 4, '超过 8 条要点的页面应自动拆分为多页');
    const chartSlide = compiled.presentation.slides.find(slide => slide.elements.some(el => el.type === 'chart'));
    assert.ok(chartSlide, 'column 图表类型应自动归一化为 bar 并成功编译');
    assert.equal(chartSlide.elements.find(el => el.type === 'chart').chartType, 'bar');
    assert.ok(String(chartSlide.speakerNotes || '').includes('详细解读要点'), '图表页溢出的洞察要点应转入演讲者备注');
});

test('溢出/字号/多条数实战策略：避头尾断行、KPI单行缩放、紧凑卡不强行放大、幽灵卡片隐藏与动态升格拆页', async () => {
    const { wrapByWidth } = require('../server/services/presentations/presentation-text-metrics');
    const { compileDesignPlan } = require('../server/services/presentations/presentation-design-compiler');
    const { buildDesignPresentation } = require('../server/services/presentations/presentation-design-content');
    const { resolveDesignLayout } = require('../server/services/presentations/presentation-design-layout');

    // 1. 非 Office 预览模式同样遵守中文避头尾规则，句号/逗号不落行首
    const wrapped = wrapByWidth('核心里程碑按期交付完成，重点任务达标。', 120, s => Array.from(s).length * 20);
    for (const line of wrapped) {
        assert.ok(!/^[，。！？、；：）】》”’]/.test(line), `行首不应出现闭标点: "${line}"`);
    }

    // 2. Smart Layout 2 项卡片自动隐藏第 3 张幽灵卡片并重新均分宽度；4 格多格卡片重排为 2x2
    const swiss = getBuiltInTemplate('swiss-editorial');
    const threeCard = swiss.layouts.find(l => l.id === 'design-three-card');
    const resolvedTwo = resolveDesignLayout(threeCard, { elements: [{ id: 'card1' }, { id: 'card2' }] });
    assert.equal(resolvedTwo.decorations.some(d => d.id.startsWith('card_bg_3') || d.id === 'card_num_3'), false);
    assert.equal(resolvedTwo.placeholders.filter(p => /^card\d+$/.test(p.role)).length, 2);
    const gridCards = swiss.layouts.find(l => l.id === 'design-grid-cards');
    const resolvedFour = resolveDesignLayout(gridCards, { elements: [{ id: 'card1' }, { id: 'card2' }, { id: 'card3' }, { id: 'card4' }] });
    assert.equal(resolvedFour.decorations.some(d => d.id.startsWith('gcard_bg_5') || d.id.startsWith('gcard_bg_6')), false);
    const c1 = resolvedFour.placeholders.find(p => p.role === 'card1');
    const c4 = resolvedFour.placeholders.find(p => p.role === 'card4');
    assert.ok(c4.x > c1.x && c4.y > c1.y, '4 格多格卡片应重排为 2×2');

    // 3. 均衡分配：4 条要点填入 3 张卡片时为 [2,1,1]，不会留空第 3 张卡片
    const built4 = buildDesignPresentation({
        title: '均衡测试',
        slides: [{ title: '三卡四要点', layout: 'three-card', points: ['一', '二', '三', '四'] }]
    }, swiss);
    assert.equal(built4.slides[0].elements.filter(e => /^card\d+$/.test(e.id)).length, 3);
    assert.ok(built4.slides[0].elements.find(e => e.id === 'card1').content.text.includes('二'));
    assert.equal(built4.slides[0].elements.find(e => e.id === 'card3').content.text, '四');

    // 4. 编译器智能升格 + 紧凑字号保持 + KPI 长数字单行缩字 + 左/右超8条自动拆页 + 政企正式 4 指标保留
    const formal = getBuiltInTemplate('institutional-report');
    const compiled = await compileDesignPlan({
        title: '实战压力测试',
        slides: [
            { title: '封面', layout: 'cover', points: ['副标题'] },
            { title: '五项重点自动升格', layout: 'three-card', points: ['举措一：统一规范', '举措二：流程闭环', '举措三：数据治理', '举措四：风险预警', '举措五：季度复盘'] },
            { title: '四个核心指标全部保留', layout: 'key-metrics', metrics: [
                { value: '+128.4万元', label: '季度新增营收' },
                { value: '96.5%', label: '按期交付率' },
                { value: '14.2天', label: '平均周期' },
                { value: '98.8分', label: '客户满意度' }
            ] },
            { title: '超长双栏自动拆分', layout: 'two-column',
                left: Array.from({ length: 10 }, (_, i) => `左栏现状问题第${i + 1}条`),
                right: Array.from({ length: 10 }, (_, i) => `右栏整改措施第${i + 1}条`)
            }
        ]
    }, swiss);
    const upgraded = compiled.presentation.slides.find(s => s.elements.some(e => e.content?.text === '五项重点自动升格'));
    assert.equal(upgraded.layoutId, 'design-grid-cards', 'three-card 5 条要点应自动升格为 grid-cards');
    const cardText = upgraded.elements.find(e => e.id === 'card1');
    assert.ok(cardText.style.fontSize <= 20, `grid-cards 紧凑槽位不应被强行放大至 24px，当前: ${cardText.style.fontSize}`);
    const kpiSlide = compiled.presentation.slides.find(s => s.elements.some(e => e.id === 'value4'));
    assert.ok(kpiSlide, '4 个 KPI 指标应全部保留');
    const longKpi = kpiSlide.elements.find(e => e.id === 'value1');
    const m = await createTextMetrics(compiled.presentation);
    assert.equal(m.lines(longKpi).length, 1, 'KPI 大数字应自动缩字保持单行显示');
    const splitTwoCol = compiled.presentation.slides.filter(s => s.elements.some(e => e.content?.text === '超长双栏自动拆分'));
    assert.ok(splitTwoCol.length >= 2, '左/右超 8 条的双栏页应自动拆分');
    assert.ok(JSON.stringify(splitTwoCol).includes('左栏现状问题第10条') && JSON.stringify(splitTwoCol).includes('右栏整改措施第10条'));

    // 政企正式 4 指标不丢失第 4 项
    const formalKpi = await compileDesignPlan({
        title: '政企四指标',
        slides: [{ title: '年度核心成效', layout: 'key-metrics', metrics: [
            { value: '120项', label: '任务完成' }, { value: '98.2%', label: '按期办结' },
            { value: '36个', label: '试点单位' }, { value: '4.9分', label: '综合评估' }
        ] }]
    }, formal);
    assert.ok(formalKpi.presentation.slides[0].elements.some(e => e.id === 'value4' && e.content.text === '4.9分'));

    // Smart Layout 主题的 design-title-content 不应把正文要点错分配进 32px 高的 caption 脚注槽
    const denseFivePoints = [
        '三大能力版图全面构建，一体化体系贯通全链条',
        '四项核心主责功能已投入实战使用并平稳运行',
        '其余业务应用及人工智能功能已完成建设',
        '平台在安全可控前提下支撑数据与智能双驱动升级',
        '下一步将持续完善数据治理机制与闭环评估指标'
    ];
    for (const id of ['consulting-slate', 'dark-tech', 'swiss-editorial', 'data-journalism', 'emerald-esg', 'warm-narrative', 'cobalt-pitch']) {
        const res = await compileDesignPlan({
            title: '正文槽回归',
            slides: [
                { title: '五条要点', layout: 'content', points: denseFivePoints },
                { title: '章节过渡', layout: 'section', points: ['子主题一：现状与问题分析说明文字较长', '子主题二：下一阶段落地措施与闭环目标'] }
            ]
        }, getBuiltInTemplate(id), [], { preserveVisible: true, allowSplit: false });
        assert.equal(res.presentation.slides[0].elements.some(e => e.id === 'caption'), false, `${id} 不应将正文写入 caption 槽`);
        assert.equal(res.presentation.slides[1].elements.some(e => e.id === 'body'), true, `${id} section 副标题应写入 body 槽`);
        assert.equal(res.presentation.slides[1].elements.some(e => e.id === 'section'), false, `${id} section 说明不应挤入 section 眉标槽`);
    }
    const splitDense = await compileDesignPlan({
        title: '超密自动拆页',
        slides: [{ title: '八条长要点', layout: 'content', points: Array.from({ length: 8 }, (_, i) => `第${i + 1}条：`.padEnd(80, '业务推进持续深化落实')) }]
    }, getBuiltInTemplate('executive-clean'), [], { preserveVisible: true, allowSplit: true });
    assert.ok(splitDense.presentation.slides.length >= 2, '超密 8×80 字在 allowSplit: true 下应自动拆页');
    assert.ok(splitDense.warnings.length > 0);
});
