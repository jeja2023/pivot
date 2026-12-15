'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Zip = require('jszip');
const sample = require('./fixtures/presentation-design-acceptance.json');
const { getBuiltInTemplate } = require('../server/services/presentations/presentation-templates');
const { compileDesignPlan } = require('../server/services/presentations/presentation-design-compiler');
const { createTextMetrics } = require('../server/services/presentations/presentation-text-metrics');
const { renderPresentation } = require('../server/services/presentations/presentation-renderer');
const { applyTemplateLayoutLayers, normalizeTemplateDefinition } = require('../server/services/presentations/presentation-service');
const { normalizePresentation } = require('../server/services/presentations/presentation-schema');

test('新版目录与结论保留完整标题，问题和安排按相同的行对齐，原版本仍可读取', async () => {
    const template = getBuiltInTemplate('learning-studio');
    assert.equal(template.version, 3); assert.equal(getBuiltInTemplate('learning-studio', 1).version, 1); assert.equal(getBuiltInTemplate('learning-studio', 2).version, 2);
    assert.equal(getBuiltInTemplate('learning-studio', 99), null);
    const content = (await compileDesignPlan(sample, template)).presentation;
    const metrics = await createTextMetrics(content);
    for (const index of [1, 3]) {
        const title = content.slides[index].elements.find(element => element.id === 'title');
        assert.ok(title.width >= 1000);
        assert.equal(metrics.lines(title).length, 1);
    }
    const conclusion = content.slides[3];
    assert.equal(conclusion.elements.find(element => element.id === 'body').y, conclusion.elements.find(element => element.id === 'evidence').y);
    assert.equal(conclusion.elements.find(element => element.id === 'body_2').y, conclusion.elements.find(element => element.id === 'evidence_2').y);
    for (const fact of sample.facts) assert.ok(JSON.stringify(content).includes(fact));
    assert.doesNotThrow(() => normalizeTemplateDefinition({ definition: template, aspectRatio: '16:9' }));
});

test('PPTX文本使用与预览相同的显式断行与行距，不再由Office重新自动换行或缩字', async () => {
    const content = (await compileDesignPlan(sample, getBuiltInTemplate('learning-studio'))).presentation;
    const zip = await Zip.loadAsync((await renderPresentation(content, 'pptx')).buffer);
    for (const file of Object.keys(zip.files).filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name))) {
        const xml = await zip.file(file).async('string');
        assert.match(xml, /wrap="none"/); assert.doesNotMatch(xml, /<a:normAutofit/);
        assert.match(xml, /<a:spcPct val="132000"|<a:spcPct val="115000"/);
    }
    const chart = await zip.file(Object.keys(zip.files).find(name => /^ppt\/charts\/chart\d+\.xml$/.test(name))).async('string');
    assert.match(chart, /sz="1800"/);
});

test('旧稿主动重套新版可拆出原有段落，内容和来源保留，标题不进入窄栏', async () => {
    const previous = (await compileDesignPlan(sample, getBuiltInTemplate('learning-studio', 1))).presentation;
    const before = previous.slides[3].elements.filter(element => !element.locked && element.type === 'text').map(element => element.content.text).join('\n\n');
    const template = getBuiltInTemplate('learning-studio');
    const updated = applyTemplateLayoutLayers({ ...previous, template: { id: template.id, version: template.version, snapshotDigest: template.snapshotDigest } }, template, { reflow: true, normalizePresentation });
    const after = updated.slides[3].elements.filter(element => !element.locked && element.type === 'text').map(element => element.content.text).join('\n\n');
    assert.equal(before, after);
    assert.ok(updated.slides[3].elements.find(element => element.id === 'title').width >= 1000);
});

test('双栏重排将多个正文均衡分配到左右两栏并按文本行数权重分配高度，避免左侧堆叠截断', () => {
    const { reflowDesignElements, resolveDesignLayout } = require('../server/services/presentations/presentation-design-layout');
    const { listEditorialTemplates } = require('../server/services/presentations/presentation-editorial-templates');
    const template = listEditorialTemplates().find(item => item.id === 'institutional-report');
    const twoColumn = template.layouts.find(item => item.id === 'design-two-column');
    const elements = [
        { id: 'title', type: 'text', x: 80, y: 68, width: 1110, height: 112, content: { text: '核心业务：全流程在线化与标准化' }, style: { fontSize: 44 } },
        { id: 'item_1', type: 'text', x: 80, y: 200, width: 450, height: 100, content: { text: '案件中心与涉案人员' }, style: { fontSize: 24 } },
        { id: 'item_2', type: 'text', x: 80, y: 310, width: 450, height: 140, content: { text: '案件中心：警情录入、处置补充、嫌疑人关联、闭环状态管理全流程线上化\n涉案人员与现场勘查：档案联动、结构化录入、地图选点与批量导入校验' }, style: { fontSize: 22 } },
        { id: 'item_3', type: 'text', x: 640, y: 200, width: 450, height: 100, content: { text: '措施监管与图侦研判' }, style: { fontSize: 24 } },
        { id: 'item_4', type: 'text', x: 640, y: 310, width: 450, height: 140, content: { text: '措施监管：全链路展示、自动时效计算、风险标记与多口径统计\n图侦研判：任务制管理、轨迹回放、报告导出，支持全屏研判与轨迹点解析' }, style: { fontSize: 22 } }
    ];
    const resolved = resolveDesignLayout(twoColumn, { elements });
    const placed = reflowDesignElements(elements, resolved, { width: 1280, height: 720 });
    const leftItems = placed.filter(el => el.id !== 'title' && el.x < 500);
    const rightItems = placed.filter(el => el.id !== 'title' && el.x >= 500);
    assert.equal(leftItems.length, 2, '四段正文应均衡分到左右两栏，不能堆叠到左栏');
    assert.equal(rightItems.length, 2, '右栏应承接两段正文');
    // 多行正文框高度应显著大于单行小标题框，且同栏上下框不重叠
    const [leftFirst, leftSecond] = leftItems.sort((a, b) => a.y - b.y);
    assert.ok(leftFirst.y + leftFirst.height <= leftSecond.y, '左栏相邻文本框不应重叠');
    const shortBox = placed.find(el => el.id === 'item_1');
    const longBox = placed.find(el => el.id === 'item_2');
    assert.ok(longBox.height > shortBox.height, '长文本段应分配比单行短标题更大的高度');
});

test('三套内置模板具备独立色板、场景标签、差异化骨架及深浅色对比度达标', () => {
    const { contrast, textBackground } = require('../client/chat/presentation-colors');
    const { adaptEditorialTemplateForTone } = require('../server/services/presentations/presentation-editorial-templates');
    const templates = ['executive-clean', 'institutional-report', 'learning-studio'].map(id => getBuiltInTemplate(id));

    // 独立 secondary、独立图表色板、独立场景标签与克制切页动效
    const palettes = new Set(templates.map(t => JSON.stringify(t.theme.chartPalette)));
    const tags = new Set(templates.map(t => JSON.stringify(t.tags)));
    assert.equal(palettes.size, 3, '三套模板应有各自独立的图表色板');
    assert.equal(tags.size, 3, '三套模板应有各自场景化标签');
    for (const template of templates) {
        assert.notEqual(template.theme.colors.primary, template.theme.colors.secondary, `${template.id} 的 secondary 不应与 primary 重复`);
        assert.equal(template.layouts[0].defaultTransition.type, 'fade');
    }

    // 封面、图表页与总结页结构差异化（不仅是换色）
    const [exec, formal, training] = templates;
    assert.equal(formal.layouts[0].placeholders[0].style.align, 'center');
    assert.ok(training.layouts[0].placeholders[0].width < 700 && training.layouts[0].placeholders[1].x > 700);
    assert.equal(exec.layouts[0].placeholders[0].style.align, 'left');
    // 图表页：咨询式左图右文、政企正式上图下文、培训讲解左文右图
    const execChart = exec.layouts.find(l => l.id === 'design-chart');
    const formalChart = formal.layouts.find(l => l.id === 'design-chart');
    const trainChart = training.layouts.find(l => l.id === 'design-chart');
    assert.ok(execChart.placeholders.find(p => p.role === 'chart').x < execChart.placeholders.find(p => p.role === 'insight').x);
    assert.ok(formalChart.placeholders.find(p => p.role === 'chart').y < formalChart.placeholders.find(p => p.role === 'insight').y && formalChart.placeholders.find(p => p.role === 'chart').width > 1000);
    assert.ok(trainChart.placeholders.find(p => p.role === 'insight').x < trainChart.placeholders.find(p => p.role === 'chart').x);
    // 总结页：咨询式双栏深色、政企正式居中双层深色、培训讲解浅底双圆角卡
    assert.equal(training.layouts.find(l => l.id === 'design-summary').masterId, 'editorial_light');
    assert.ok(exec.layouts.find(l => l.id === 'design-summary').placeholders.find(p => p.role === 'nextSteps').x > 600);
    assert.equal(formal.layouts.find(l => l.id === 'design-summary').placeholders.find(p => p.role === 'title').style.align, 'center');

    // 总结页锁定标签按模板定位区分，不再全量写死“执行责任”
    const summaryLabels = templates.map(t => t.layouts.find(l => l.id === 'design-summary').decorations.find(d => d.id === 'summary_label').content.text);
    assert.equal(new Set(summaryLabels).size, 3);

    // 深色模式下各模板保留独立色相底色且对比度 >= 4.5
    const darkRightGrounds = new Set();
    for (const template of templates) {
        const dark = adaptEditorialTemplateForTone(template, 'dark');
        const twoCol = dark.layouts.find(l => l.id === 'design-two-column');
        darkRightGrounds.add(twoCol.decorations.find(d => d.id === 'right_ground').style.fill);
        for (const layout of dark.layouts) {
            const master = dark.masters.find(m => m.id === layout.masterId);
            const slide = { background: master.background, elements: [...(master.decorations || []), ...(layout.decorations || [])] };
            const texts = [...slide.elements.filter(e => e.type === 'text'), ...layout.placeholders.filter(p => p.kind === 'text').map(p => ({ ...p, zIndex: 10 }))];
            for (const item of texts) assert.ok(contrast(item.style.color, textBackground(slide, item)) >= 4.5, `dark:${template.id}:${layout.id}:${item.id}`);
        }
    }
    assert.equal(darkRightGrounds.size, 3, '深色模式三套模板右栏底色应各自协调，而非共用偏蓝硬编码');
});

test('双栏动态底色、单条正文去01编号、4:3装饰缩放、母版页码与深色页品牌页脚反白', async () => {
    const { resolveDesignLayout } = require('../server/services/presentations/presentation-design-layout');
    const { applyTemplateBrandControls } = require('../server/services/presentations/presentation-template-reflow');
    const { contrast } = require('../client/chat/presentation-colors');
    const template = getBuiltInTemplate('executive-clean');

    // 双栏：2x2 使用横向成对底带；1x1 或 3x1 切换为左右分栏卡片避免文字跨缝
    const twoCol = template.layouts.find(l => l.id === 'design-two-column');
    const paired = resolveDesignLayout(twoCol, { elements: [
        { id: 'left', type: 'text', content: { text: '左一\n\n左二' } },
        { id: 'right', type: 'text', content: { text: '右一\n\n右二' } }
    ] });
    assert.equal(paired.decorations.find(d => d.id === 'left_ground').width, 1120);
    const singleSide = resolveDesignLayout(twoCol, { elements: [
        { id: 'left', type: 'text', content: { text: '左栏单段综述' } },
        { id: 'right', type: 'text', content: { text: '右栏单段综述' } }
    ] });
    assert.equal(singleSide.decorations.find(d => d.id === 'left_ground').width, 536);
    assert.equal(singleSide.decorations.find(d => d.id === 'right_ground').x, 664);

    // 单条正文不再添加冗余 01 编号；多条要点保留 01/02
    const titleContent = template.layouts.find(l => l.id === 'design-title-content');
    const oneBody = resolveDesignLayout(titleContent, { elements: [{ id: 'body', type: 'text', content: { text: '单段总结说明' } }] });
    assert.ok(!oneBody.decorations.some(d => d.id.startsWith('body_number_')));
    const twoBody = resolveDesignLayout(titleContent, { elements: [{ id: 'body', type: 'text', content: { text: '要点一\n\n要点二' } }] });
    assert.equal(twoBody.decorations.filter(d => d.id.startsWith('body_number_')).length, 2);

    // 4:3 画幅下装饰线同步水平缩放且多页页码连续
    const compiled43 = (await compileDesignPlan({
        title: '四比三验收',
        slides: [
            { title: '四比三验收', layout: 'cover', points: ['副标题'] },
            { title: '双栏对比', layout: 'two-column', left: ['左侧内容'], right: ['右侧内容'] }
        ]
    }, template, [], { aspectRatio: '4:3' })).presentation;
    const secondSlide = compiled43.slides[1];
    const divider = secondSlide.elements.find(el => el.type === 'shape' && el.locked && el.width === 1 && el.height >= 200);
    assert.ok(divider && Math.abs(divider.x - 638 * (960 / 1280)) < 2, '4:3 竖分隔线应按比例缩放');
    const pageNum = secondSlide.elements.find(el => el.type === 'text' && el.locked && el.content?.text === '2');
    assert.ok(pageNum, '内容页母版应渲染真实页码 2');

    // 品牌页脚与页码在深色封面页上自动反白达到 4.5 对比度
    const withBrand = applyTemplateBrandControls(compiled43, {
        ...template,
        brandControls: { footerText: '内部汇报材料', showPageNumber: true, lockBrandElements: true }
    }, { normalizePresentation });
    const coverBrandFooter = withBrand.slides[0].elements.find(el => el.id === 'pivotBrand_footer');
    assert.ok(contrast(coverBrandFooter.style.color, withBrand.slides[0].background.fill) >= 4.5);
});

test('AI 选版式结合模板风格偏好，且前端编辑器支持 design-* 布局切换与占位符', () => {
    const fs = require('node:fs');
    const vm = require('node:vm');
    const { pageLayout } = require('../server/services/presentations/presentation-outline-layout');
    assert.equal(pageLayout({ title: '季度经营结论与建议', purpose: '管理决策', points: ['结论一', '结论二'] }, 1, 'executive-clean'), 'executive-summary');
    assert.equal(pageLayout({ title: '核心实操方法指南', purpose: '培训讲解', points: ['准备环境', '执行配置', '校验结果'] }, 1, 'learning-studio'), 'process');

    const modules = {};
    const context = {
        window: { Pivot: { moduleApi: name => modules[name], exposeModule: (name, api) => { modules[name] = api; } } },
        document: { getElementById: () => null, createElement: () => ({ classList: { toggle() {}, add() {} }, setAttribute() {}, style: { setProperty() {} }, append() {}, appendChild() {}, replaceChildren() {} }) }
    };
    vm.runInNewContext(fs.readFileSync('client/chat/apps-workbench-presentations-templates.js', 'utf8'), context);
    const tplApi = modules['apps.presentations.templates'];
    const execTpl = getBuiltInTemplate('executive-clean');
    const state = {
        active: { template: { id: 'executive-clean' }, templateDefinition: execTpl, content: { title: '季度复盘', width: 1280, height: 720, theme: execTpl.theme, slides: [] } },
        templates: [{ ...execTpl, definition: execTpl }]
    };
    const textElement = (id, x, y, width, height, text, style) => ({ id, type: 'text', x, y, width, height, content: { text }, style });
    const chartSlide = tplApi.buildEmptySlide(2, 'design-chart', state, { templateById: () => ({ ...execTpl, definition: execTpl }), textElement });
    assert.ok(chartSlide.elements.some(el => el.id.startsWith('placeholder_chart_')), '新建图表页应包含图表占位框');
    assert.ok(chartSlide.elements.some(el => el.locked && el.content?.text === '3'), '新建页面应替换母版页码占位符');

    state.active.content.slides = [{
        id: 's1', layoutId: 'design-title-content', elements: [
            { id: 'title', type: 'text', x: 80, y: 68, width: 1110, height: 112, content: { text: '标题' }, style: { fontSize: 44 } },
            { id: 'left_body', type: 'text', x: 80, y: 200, width: 400, height: 100, content: { text: '左栏' }, style: { fontSize: 20 } },
            { id: 'right_body', type: 'text', x: 600, y: 200, width: 400, height: 100, content: { text: '右栏' }, style: { fontSize: 20 } }
        ]
    }];
    state.selectedSlideId = 's1';
    tplApi.applyLayoutToSlide('design-two-column', state);
    assert.equal(state.active.content.slides[0].layoutId, 'design-two-column');
    assert.ok(state.active.content.slides[0].elements.find(el => el.id === 'right_body').x >= 680, 'design-two-column 应触发双栏重排逻辑');
});
