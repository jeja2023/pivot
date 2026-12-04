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
