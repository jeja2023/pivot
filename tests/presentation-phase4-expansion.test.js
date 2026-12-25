'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');

const { listThemes } = require('../server/services/presentations/themes');
const { MVP_LAYOUT_TYPES, buildSmartLayout } = require('../server/services/presentations/smart-layouts');
const { listIconIds } = require('../server/services/presentations/presentation-icons');
const { normalizePresentation } = require('../server/services/presentations/presentation-schema');
const { renderPresentation } = require('../server/services/presentations/presentation-renderer');
const { verifyPptxExport } = require('../server/services/presentations/presentation-pptx-inspector');
const { verifyPdfExport } = require('../server/services/presentations/presentation-pdf-review');
const { buildContactSheet, applyVisualReviewPatches, recompileContactSheetContent, reviewContactSheetWithModel, ALLOWED_PATCH_ACTIONS } = require('../server/services/presentations/presentation-contact-sheet');
const { compileDesignPlan } = require('../server/services/presentations/presentation-design-compiler');
const { getBuiltInTemplate, listBuiltInTemplates } = require('../server/services/presentations/presentation-templates');
const { applyBlueprintRhythmToOutline } = require('../server/services/presentations/presentation-ai');
const { presentationToolDefinitions, executePresentationTool } = require('../server/services/agent-tools-presentations');
const { preflightCapabilityWorkers } = require('../scripts/preflight_capability_workers');
const graphics = require('../client/chat/presentation-graphics');

test('Phase 4: 扩展至 10 套主题、26 套相对网格版式与 400 商业图标', () => {
    const themes = listThemes();
    assert.equal(themes.length, 10, '应包含 10 套精品主题');
    for (const id of ['data-journalism', 'emerald-esg', 'warm-narrative', 'cobalt-pitch']) {
        assert.ok(themes.some(t => t.id === id), `缺少扩展主题 ${id}`);
    }

    assert.equal(MVP_LAYOUT_TYPES.length, 26, '应包含 26 套相对网格版式');
    const palette = themes[0].palette;
    for (const ratio of ['16:9', '4:3']) {
        const maxW = ratio === '4:3' ? 960 : 1280;
        for (const kind of ['numbered-list', 'icon-pillars', 'kpi-chart-split', 'matrix-2x2', 'pyramid-layers', 'funnel-cycle']) {
            const layout = buildSmartLayout(kind, palette, { aspectRatio: ratio });
            for (const s of [...layout.slots, ...layout.decorations]) {
                assert.ok(s.x >= 0 && s.y >= 0 && s.x + s.width <= maxW + 1 && s.y + s.height <= 721, `${ratio}/${kind} 存在越界`);
            }
        }
    }

    assert.ok(listIconIds().length >= 400, '图标数量应达到 400');
});

test('Phase 4: radar 雷达图 Schema 校验与 SVG/PPTX 导出', async () => {
    const doc = normalizePresentation({
        title: '雷达图能力评估',
        slides: [{
            id: 's1', layoutId: 'title-content',
            elements: [
                { id: 't1', type: 'text', x: 80, y: 40, width: 600, height: 60, content: { text: '多维评估' }, style: { fontSize: 28, fontWeight: 700, color: '#0F3D5E' } },
                {
                    id: 'r1', type: 'chart', x: 100, y: 140, width: 520, height: 420,
                    chartType: 'radar', title: '能力雷达',
                    data: { columns: ['维度', '当前', '目标'], rows: [['性能', 80, 95], ['安全', 90, 95], ['易用', 72, 90], ['稳定', 88, 96], ['成本', 75, 85]] },
                    options: { showLegend: true }
                }
            ]
        }]
    });
    const svg = graphics.chartSvg(doc.slides[0].elements[1], 520, 420);
    assert.ok(svg.includes('<polygon'));
    const pptx = await renderPresentation(doc, 'pptx');
    const check = await verifyPptxExport(pptx.buffer, doc);
    assert.equal(check.status, 'passed', JSON.stringify(check.issues));
    assert.equal(check.charts, 1);
});

test('Phase 4: pyramid/funnel/matrix 三类新图示通过 SVG、PDF 与原生 PPTX 回读核验', async () => {
    for (const diagramType of ['pyramid', 'funnel', 'matrix']) {
        const doc = normalizePresentation({
            title: `图示测试-${diagramType}`,
            slides: [{
                id: 's1', layoutId: 'title-content',
                elements: [
                    { id: 't1', type: 'text', x: 80, y: 40, width: 600, height: 60, iconId: 'layers', content: { text: `图示 ${diagramType}` }, style: { fontSize: 28, fontWeight: 700, color: '#0F3D5E' } },
                    {
                        id: `d_${diagramType}`, type: 'diagram', diagramType, x: 80, y: 150, width: 960, height: 420,
                        items: ['战略层', '管理层', '执行层', '基础层'],
                        style: { fill: '#E8EFF6', stroke: '#0F3D5E', textColor: '#16202A', fontSize: 16 }
                    }
                ]
            }]
        });
        const pptx = await renderPresentation(doc, 'pptx');
        const check = await verifyPptxExport(pptx.buffer, doc);
        assert.equal(check.status, 'passed', `${diagramType}: ${JSON.stringify(check.issues)}`);
        assert.equal(check.diagrams, 1);
        const pdf = await renderPresentation(doc, 'pdf');
        const pdfCheck = await verifyPdfExport(pdf.buffer, doc);
        assert.equal(pdfCheck.status, 'passed', `${diagramType} PDF: ${JSON.stringify(pdfCheck.issues)}`);
    }
});

test('Phase 3/4 主链路接线: 大纲接入蓝图节奏、下线 presentation.master 工具并物理清理旧容器目录', async () => {
    const outline = {
        title: '战略复盘',
        outline: [{
            section: '正文',
            slides: [
                { title: '封面', layoutHint: 'cover', keyPoints: ['汇报'] },
                { title: '问题一', layoutHint: 'title-content', keyPoints: ['要点'] },
                { title: '问题二', layoutHint: 'title-content', keyPoints: ['要点'] },
                { title: '问题三', layoutHint: 'title-content', keyPoints: ['要点'] },
                { title: '总结', layoutHint: 'summary', keyPoints: ['行动'] }
            ]
        }]
    };
    const paced = applyBlueprintRhythmToOutline(outline, { communicationMode: 'pyramid', templateId: 'executive-clean', materials: [] });
    assert.equal(paced.communicationMode, 'pyramid');
    assert.ok(paced.outline[0].slides.every(s => s.evidenceBadge && s.evidenceBadge.status === 'user_asserted'));
    const layouts = paced.outline[0].slides.map(s => s.layoutHint);
    assert.ok(!(layouts[1] === layouts[2] && layouts[2] === layouts[3]), `连续三页不应同版式: ${layouts.join(',')}`);

    const toolNames = presentationToolDefinitions().map(t => t.name);
    assert.equal(toolNames.includes('presentation.master'), false, 'presentation.master 工具应已正式下线');
    assert.equal(toolNames.includes('presentation.create'), true);
    await assert.rejects(executePresentationTool('presentation.master', { action: 'start' }, { id: 1 }), { code: 'PRESENTATION_MASTER_DISABLED' });

    const root = path.resolve(__dirname, '..');
    for (const rel of ['docker/ppt-master', 'docker-compose.ppt-master.yml', 'config/ppt-master-engine.json', 'config/ppt-master-templates.json', 'server/services/presentations/master', 'server/routes/presentation-master-settings.js', 'client/chat/ppt-master-settings.js']) {
        assert.equal(fs.existsSync(path.join(root, rel)), false, `旧组件应已物理删除: ${rel}`);
    }
});

test('Phase 4: Contact Sheet 拼图生成与结构化补丁安全应用', async () => {
    assert.deepEqual([...ALLOWED_PATCH_ACTIONS].sort(), ['shorten_copy', 'split_page', 'switch_layout', 'toggle_emphasis']);
    const frame = await sharp({ create: { width: 160, height: 90, channels: 4, background: { r: 15, g: 61, b: 94, alpha: 1 } } }).png().toBuffer();
    const sheet = await buildContactSheet([frame, frame, frame, frame], { columns: 2, thumbWidth: 160, thumbHeight: 90, gap: 8 });
    const meta = await sharp(sheet).metadata();
    assert.equal(meta.width, 160 * 2 + 8 * 3);
    assert.equal(meta.height, 90 * 2 + 8 * 3);

    const { slides, applied } = applyVisualReviewPatches(
        [
            { id: 's1', layoutId: 'design-title-content', elements: [{ id: 'b1', type: 'text', content: { text: '这是一段非常非常长的测试文案内容用于验证精简动作' } }] },
            { id: 's2', layoutId: 'design-two-column', points: ['一', '二', '三', '四'] }
        ],
        [
            { action: 'switch_layout', slideIndex: 0, targetLayout: 'matrix-2x2' },
            { action: 'shorten_copy', slideIndex: 0, maxChars: 10 },
            { action: 'split_page', slideIndex: 1 }
        ]
    );
    assert.equal(applied.length, 3);
    assert.equal(slides[0].layoutId, 'design-matrix-2x2');
    assert.ok(slides[0].elements[0].content.text.endsWith('…'));
    assert.equal(slides.length, 3);

    assert.throws(() => applyVisualReviewPatches([], [{ action: 'delete_everything', slideIndex: 0 }]), /不支持的审稿补丁动作/);
});

test('Phase 4: preflight_capability_workers 已解绑 ppt_master', () => {
    const res = preflightCapabilityWorkers({
        PIVOT_CAPABILITY_WORKER_ENABLED: 'true',
        PIVOT_PPT_MASTER_IMAGE: 'sha256:0000000000000000000000000000000000000000000000000000000000000000'
    });
    assert.equal(res.workers.some(w => w.name === 'ppt_master'), false, '通用 Worker 预检不应再包含 ppt_master');
});

test('Phase 4: 编译器支持超密先降级版式再拆页，且透传 IR 1.1 字段与 3.0.0 版本', async () => {
    const template = getBuiltInTemplate('consulting-slate');
    const densePoints = [
        '第一条重点：华东区域本季度完成重点客户签约增长百分之三十五，交付周期缩短两周并同步达成续约目标与回款预算要求，团队协同效率明显提升。',
        '第二条重点：华南区域完成渠道重构并新增十二家核心合作伙伴，毛利率较上季度提升四点二个百分点，重点行业标杆项目已全部进入复购扩张阶段。',
        '第三条重点：华北区域推进存量系统升级改造，缺陷率下降四成且运维自动化覆盖率提升至九成以上，核心告警平均恢复时长压降至十分钟以内。',
        '第四条重点：西南区域试点本地化交付中心，人均产出提高两成，客户满意度调研结果维持在九十五分，并在政企客户群形成可复制的标准化模板。',
        '第五条重点：研发平台统一底层设计令牌与版式校验引擎，显著降低跨端渲染差异与导出回读返工成本，实现桌面端与容器端完全一致的渲染质量。',
        '第六条重点：财务运营条线完成月度经营复盘口径对齐，现金流预测准确度与回款周转天数均优于年度预算，为下阶段战略投入留出充足安全边际。'
    ];
    const compiled = await compileDesignPlan({
        title: '季度经营复盘',
        slides: [
            {
                layout: 'three-card',
                title: '六大核心经营进展',
                points: densePoints,
                iconHints: ['trending-up', 'shield-check'],
                emphasis: 'tint',
                background: { fill: '#FFFFFF', pattern: 'subtle-grid' },
                evidenceBadge: { status: 'partial', notes: ['待补充三季度财务审计底稿'] }
            }
        ]
    }, template, [], { aspectRatio: '4:3' });
    assert.equal(compiled.presentation.metadata.designSkillVersion, '3.0.0');
    assert.ok(compiled.presentation.slides.length >= 1);
    const firstSlide = compiled.presentation.slides[0];
    assert.equal(firstSlide.evidenceBadge?.status, 'partial');
    assert.equal(firstSlide.background?.pattern, 'subtle-grid');
    assert.ok(firstSlide.elements.some(el => el.iconId === 'trending-up'));
    assert.equal(firstSlide.layoutId, 'design-title-content');
    assert.ok(compiled.warnings.some(w => /降级为标准正文版式/.test(w)));
});

test('Phase 4: Contact Sheet 支持可选 1 次 AI 视觉审稿与结构化补丁重编译', async () => {
    const template = getBuiltInTemplate('consulting-slate');
    const compiled = await compileDesignPlan({
        title: '拼图审稿闭环测试',
        slides: [
            { layout: 'title-content', title: '经营概况', points: ['第一项经营结论与推进计划', '第二项重点客户突破与留存进展'] },
            { layout: 'title-content', title: '风险与对策', points: ['风险一：供应链交付周期波动', '风险二：区域渠道拓展节奏偏慢'] }
        ]
    }, template, []);

    const review = await reviewContactSheetWithModel(compiled.presentation, { id: 1 }, { modelId: 'mock-vision' }, {
        resolveModel: async () => ({ id: 'mock-vision', name: 'MockVision', supports_vision: true, daily_token_limit: 0 }),
        callModel: async () => JSON.stringify({
            summary: '两页版式重复且第2页缺少视觉强调。',
            patches: [
                { action: 'switch_layout', slideIndex: 0, targetLayout: 'two-column', reason: '双栏更清晰' },
                { action: 'toggle_emphasis', slideIndex: 1, emphasis: 'dark', reason: '增加节奏锚点' },
                { action: 'invalid_action', slideIndex: 0 }
            ]
        })
    });
    assert.equal(review.status, 'reviewed');
    assert.equal(review.patches.length, 2);
    assert.equal(review.patches[0].action, 'switch_layout');
    assert.equal(review.patches[1].action, 'toggle_emphasis');

    const { content: recompiled, applied } = recompileContactSheetContent(compiled.presentation, [
        ...review.patches,
        { action: 'split_page', slideIndex: 0 }
    ], template);
    assert.equal(applied.length, 3);
    assert.equal(recompiled.slides.length, 3);
    assert.equal(recompiled.slides[0].layoutId, 'design-two-column');
    assert.equal(recompiled.slides[2].background.fill, template.theme.colors.heroBg || template.theme.colors.primary);
});

test('Phase 4: 所有内置模板页面名称、母版名称与分类标签均全面中文化', () => {
    const templates = listBuiltInTemplates();
    assert.equal(templates.length, 12);
    for (const tpl of templates) {
        assert.match(tpl.name, /[\u4e00-\u9fa5]/u, `模板名称需为中文: ${tpl.id} -> ${tpl.name}`);
        for (const tag of (tpl.tags || [])) {
            assert.match(tag, /[\u4e00-\u9fa5]/u, `模板标签需为中文: ${tpl.id} -> ${tag}`);
            assert.equal(/Node/i.test(tag), false, `模板标签不应含技术词: ${tag}`);
        }
        for (const master of (tpl.masters || [])) {
            assert.match(master.name, /[\u4e00-\u9fa5]/u, `母版名称需为中文: ${tpl.id}/${master.id} -> ${master.name}`);
        }
        for (const layout of (tpl.layouts || [])) {
            assert.match(layout.name, /[\u4e00-\u9fa5]/u, `页面版式名称需为中文: ${tpl.id}/${layout.id} -> ${layout.name}`);
            assert.match(layout.category, /[\u4e00-\u9fa5]/u, `页面版式分类需为中文: ${tpl.id}/${layout.id} -> ${layout.category}`);
        }
    }
});
