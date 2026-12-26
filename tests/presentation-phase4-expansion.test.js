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
    assert.equal(templates.length, 10);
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

test('Phase 4: 十套精品主题具备独立底色/深色主舞台、WCAG 对比度及卡片/页脚完整结构', () => {
    const colors = require('../client/chat/presentation-colors');
    const themes = listThemes();
    assert.equal(themes.length, 10);
    const surfaces = new Set();
    const heroBgs = new Set();
    let fullDarkCount = 0;
    for (const theme of themes) {
        const p = theme.palette;
        surfaces.add(p.surface.toUpperCase());
        heroBgs.add(p.heroBg.toUpperCase());
        if (colors.contrast(p.surface, '#FFFFFF') >= 4.5) fullDarkCount++;
        assert.ok(colors.contrast(p.ink, p.surface) >= 4.5, `${theme.id} ink/surface 对比度不足`);
        assert.ok(colors.contrast(p.muted, p.surface) >= 4.5, `${theme.id} muted/surface 对比度不足`);
        assert.ok(colors.contrast(p.ink, p.surfaceAlt) >= 4.5, `${theme.id} ink/surfaceAlt 对比度不足`);
        assert.ok(colors.contrast(p.onPrimary, p.primary) >= 4.5, `${theme.id} onPrimary/primary 对比度不足`);
        assert.ok(colors.contrast(p.heroInk, p.heroBg) >= 4.5, `${theme.id} heroInk/heroBg 对比度不足`);
    }
    assert.ok(surfaces.size >= 9, `十套主题应具备明显区分的画布底色，当前去重仅 ${surfaces.size}`);
    assert.equal(heroBgs.size, 10, '十套主题应各有独立的深色封面主舞台');
    assert.ok(fullDarkCount >= 2, `至少应包含 2 套全深色主题，当前 ${fullDarkCount}`);

    for (const id of ['consulting-slate', 'dark-tech', 'swiss-editorial', 'data-journalism', 'emerald-esg', 'warm-narrative', 'cobalt-pitch']) {
        const tpl = getBuiltInTemplate(id);
        const contentMaster = tpl.masters.find(m => m.id === 'master_content');
        assert.ok(contentMaster.decorations.some(d => d.id === 'master_footer_title'), `${id} 内容母版应包含标题页脚`);
        assert.ok(contentMaster.decorations.some(d => d.id === 'master_footer_page'), `${id} 内容母版应包含页码页脚`);
        for (const kind of ['cover', 'section', 'quote', 'summary', 'closing-cta']) {
            const layout = tpl.layouts.find(l => l.id === `design-${kind}`);
            assert.equal(layout.masterId, 'master_hero', `${id}/${kind} 应使用深色主舞台母版`);
        }
        const titleContent = tpl.layouts.find(l => l.id === 'design-title-content');
        assert.ok(titleContent.decorations.some(d => d.id === 'body_panel'), `${id} 标题与正文版式应包含卡片承托底板`);
    }
});

test('Phase 4: 大纲原生编译支持多行副标题深色封面、结构化内容版式与深浅视觉节奏', async () => {
    const colors = require('../client/chat/presentation-colors');
    const { pageLayout, compilePage } = require('../server/services/presentations/presentation-outline-layout');
    const { runRenderedPresentationQuality } = require('../server/services/presentations/presentation-render-quality');

    const outlinePlan = {
        title: '集宿区智能治理汇报',
        materials: [],
        evidence: [],
        pages: [
            {
                id: 'p1',
                title: '寓瞳：把集宿区视频资源转化为治理能力',
                purpose: '开篇定位',
                points: [
                    '主题定位：面向开放式集宿区、公寓楼与宿舍园区的智能视觉研判平台',
                    '汇报形式：聚焦建设背景、核心方案与落地安排'
                ]
            },
            { id: 'p2', title: '汇报目录', purpose: '议程', layoutHint: 'agenda', points: ['痛点分析', '目标体系', '接入路线', '落地保障'] },
            { id: 'p3', title: '四类核心治理痛点', purpose: '现状问题', points: ['底数难摸清', '监控只存不看', '夜间预警滞后', '多方协同缺闭环'] },
            { id: 'p4', title: '五大建设目标', purpose: '目标拆解', points: ['底数清', '态势明', '预警快', '处置闭环', '可复制'] },
            { id: 'p5', title: '两条接入路线二选一', purpose: '方案对比', points: ['利旧汇聚路线：快速对接既有节点', '边缘增强路线：部署算力盒提升精度'] },
            { id: 'p6', title: '下阶段实施与责任落实', purpose: '收尾行动', points: ['两周完成标杆试点上线', '建立周复盘与月考核机制'] }
        ]
    };

    assert.equal(pageLayout(outlinePlan.pages[0], 0, 'data-journalism', 6), 'cover');
    assert.equal(pageLayout(outlinePlan.pages[2], 2, 'data-journalism', 6), 'grid-cards');
    assert.equal(pageLayout(outlinePlan.pages[4], 4, 'data-journalism', 6), 'comparison');
    assert.equal(pageLayout(outlinePlan.pages[5], 5, 'data-journalism', 6), 'summary');

    const djTpl = getBuiltInTemplate('data-journalism');
    const wrappedTpl = { ...djTpl, definition: djTpl };
    const coverCompiled = await compilePage(outlinePlan, 0, wrappedTpl);
    assert.equal(coverCompiled.content.slides[0].layoutId, 'design-cover');
    assert.equal(coverCompiled.content.slides[0].background.fill, '#ECE7DC');

    const midCompiled = await compilePage(outlinePlan, 3, wrappedTpl);
    assert.equal(midCompiled.content.slides[0].background.fill, '#ECE7DC', '默认不强制跳色，保持与封面一致的浅纸背景');

    const explicitDarkPlan = { ...outlinePlan, pages: outlinePlan.pages.map((p, i) => i === 3 ? { ...p, emphasis: 'dark' } : p) };
    const midDarkCompiled = await compilePage(explicitDarkPlan, 3, wrappedTpl);
    assert.equal(midDarkCompiled.content.slides[0].emphasis, 'dark');
    assert.equal(midDarkCompiled.content.slides[0].background.fill, '#071E27');

    // 验证深色强调在编辑模板与智能版式下均保持全页文本 WCAG >= 4.5 且无阻断问题
    for (const id of ['executive-clean', 'data-journalism', 'warm-narrative']) {
        const tpl = getBuiltInTemplate(id);
        const compiled = await compileDesignPlan({
            title: '深浅节奏核验',
            slides: [
                { layout: 'two-column', emphasis: 'dark', title: '深色重点双栏', left: ['左侧核心论点与数据依据'], right: ['右侧执行路径与保障措施'] },
                { layout: 'title-content', emphasis: 'tint', title: '柔色节奏正文', points: ['要点一：建立统一数据底座', '要点二：完善分级预警机制'] }
            ]
        }, tpl, []);
        const darkSlide = compiled.presentation.slides[0];
        const tintSlide = compiled.presentation.slides[1];
        assert.equal(darkSlide.emphasis, 'dark');
        assert.equal(tintSlide.emphasis, 'tint');
        assert.ok(colors.contrast(darkSlide.background.fill, '#FFFFFF') >= 4.5, `${id} emphasis=dark 背景应为深色`);
        if (colors.contrast(tpl.theme.colors.background, '#FFFFFF') < 4.5) {
            assert.notEqual(darkSlide.background.fill, tpl.theme.colors.background);
        }
        for (const el of darkSlide.elements.filter(item => item.type === 'text' && item.visible !== false)) {
            const bg = colors.textBackground(darkSlide, el);
            assert.ok(colors.contrast(el.style.color, bg) >= 4.5, `${id} dark emphasis contrast failed on ${el.id}: ${el.style.color} on ${bg}`);
        }
        const quality = await runRenderedPresentationQuality(compiled.presentation);
        assert.equal(quality.summary.blocking, 0, `${id} quality issues: ${JSON.stringify(quality.issues)}`);
    }

    // applyBlueprintRhythmToOutline 应透传显式 emphasis，且不对未指定页强制跳色
    const pacedOutline = applyBlueprintRhythmToOutline({
        title: '节奏透传验证',
        outline: [{
            section: '主线',
            slides: [
                { title: '封面', layoutHint: 'cover', keyPoints: ['副标题'] },
                { title: '内容一', layoutHint: 'title-content', emphasis: 'dark', keyPoints: ['要点一'] },
                { title: '总结', layoutHint: 'summary', keyPoints: ['行动一'] }
            ]
        }]
    }, { communicationMode: 'showcase', templateId: 'executive-clean', materials: [] });
    assert.equal(pacedOutline.outline[0].slides[0].emphasis, undefined);
    assert.equal(pacedOutline.outline[0].slides[1].emphasis, 'dark');
    assert.equal(pacedOutline.outline[0].slides[2].emphasis, undefined);
});

test('Phase 4: 瑞士网格封面移除左下黑块，且换模板时未匹配版式的内容页不误退回封面', () => {
    const { applyTemplateLayoutLayers } = require('../server/services/presentations/presentation-template-reflow');
    const swiss = getBuiltInTemplate('swiss-editorial');
    const coverLayout = swiss.layouts.find(l => l.id === 'design-cover');
    assert.equal(coverLayout.decorations.some(d => d.id === 'cover_sw_sq'), false, '瑞士网格封面不应在左下角绘制黑色方块');

    const doc = normalizePresentation({
        title: '换肤回退检查',
        slides: [
            {
                id: 's1', type: 'cover', layoutId: 'cover',
                elements: [{ id: 'title', type: 'text', x: 80, y: 180, width: 800, height: 90, content: { text: '封面标题' }, style: { fontSize: 44, color: '#111827' } }]
            },
            {
                id: 's2', type: 'content', layoutId: 'custom',
                elements: [
                    { id: 'title', type: 'text', x: 80, y: 60, width: 900, height: 60, content: { text: '发送前的管理检查清单' }, style: { fontSize: 32, color: '#111827' } },
                    { id: 'body', type: 'text', x: 80, y: 160, width: 900, height: 320, content: { text: '01. 确认发送对象与发布时间' }, style: { fontSize: 20, color: '#111827' } }
                ]
            }
        ]
    });
    const applied = applyTemplateLayoutLayers(doc, swiss, { templateChanged: true, reflow: true, normalizePresentation });
    assert.equal(applied.slides[0].layoutId, 'design-cover');
    assert.equal(applied.slides[1].layoutId, 'design-title-content', '内容页 layoutId 未匹配时应回退到正文版式，而非封面版式');
    assert.equal(applied.slides[1].elements.some(el => String(el.id || '').includes('cover_sw')), false, '内容页不应混入封面装饰');
});

test('Phase 4: 十套主题名称统一优化，且套用任意模板均不会给内容页误加封面装饰（含历史损坏稿自愈）', () => {
    const fs = require('node:fs');
    const { applyTemplateLayoutLayers } = require('../server/services/presentations/presentation-template-reflow');
    const themes = listThemes();
    const expectedNames = {
        'executive-clean': '曜石决策',
        'institutional-report': '政务蓝金',
        'learning-studio': '青屿研习',
        'consulting-slate': '石板智库',
        'dark-tech': '极夜科技',
        'swiss-editorial': '瑞士红黑',
        'data-journalism': '油青研报',
        'emerald-esg': '森翠永续',
        'warm-narrative': '陶金叙事',
        'cobalt-pitch': '星蓝路演'
    };
    const renderSource = fs.readFileSync(path.resolve(__dirname, '../client/chat/render-presentation.js'), 'utf8');
    const builtIns = listBuiltInTemplates();
    assert.equal(themes.length, 10);
    for (const [id, name] of Object.entries(expectedNames)) {
        assert.equal(themes.find(t => t.id === id)?.name, name, `themes/index.js 名称不一致: ${id}`);
        assert.equal(builtIns.find(t => t.id === id)?.name, name, `built-in 名称不一致: ${id}`);
        assert.ok(renderSource.includes(`id: '${id}', name: '${name}'`), `render-presentation.js 名称不一致: ${id}`);
    }

    // 所有 Smart Layout 主题只有 cover 版式属于「封面」分类，section/quote/summary/closing-cta 不得误标为「封面」
    for (const id of ['consulting-slate', 'dark-tech', 'swiss-editorial', 'data-journalism', 'emerald-esg', 'warm-narrative', 'cobalt-pitch']) {
        const tpl = getBuiltInTemplate(id);
        for (const layout of tpl.layouts) {
            if (layout.legacyLayoutId !== 'cover') {
                assert.notEqual(layout.category, '封面', `${id}/${layout.id} 不应标为封面分类`);
            }
        }
        assert.equal(tpl.layouts.find(l => l.legacyLayoutId === 'section').category, '章节');
        assert.equal(tpl.layouts.find(l => l.legacyLayoutId === 'summary').category, '总结');
        assert.equal(tpl.layouts.find(l => l.legacyLayoutId === 'closing-cta').category, '总结');
    }

    // 模拟已被旧版本误污染的文稿（第 2、3 页已被错存成 type: 'cover', layoutId: 'design-cover'，但含正文内容）
    const corrupted = normalizePresentation({
        title: '历史污染文稿自愈测试',
        slides: [
            {
                id: 's1', type: 'cover', layoutId: 'design-cover',
                elements: [
                    { id: 'title', type: 'text', x: 88, y: 200, width: 700, height: 100, content: { text: '主标题封面' }, style: { fontSize: 48, color: '#111827' } },
                    { id: 'subtitle', type: 'text', x: 88, y: 360, width: 640, height: 60, content: { text: '汇报副标题' }, style: { fontSize: 22, color: '#475569' } }
                ]
            },
            {
                id: 's2', type: 'cover', layoutId: 'design-cover',
                elements: [
                    { id: 'title', type: 'text', x: 88, y: 60, width: 900, height: 60, content: { text: '发送前的管理检查清单' }, style: { fontSize: 32, color: '#111827' } },
                    { id: 'body', type: 'text', x: 88, y: 200, width: 900, height: 300, content: { text: '01. 确认祝福对象、发送渠道和发布时间' }, style: { fontSize: 20, color: '#111827' } }
                ]
            },
            {
                id: 's3', type: 'cover', layoutId: 'design-closing-cta',
                elements: [
                    { id: 'title', type: 'text', x: 88, y: 60, width: 900, height: 60, content: { text: '下阶段落地行动' }, style: { fontSize: 32, color: '#111827' } },
                    { id: 'body', type: 'text', x: 88, y: 200, width: 900, height: 220, content: { text: '两周内完成试点上线与复盘' }, style: { fontSize: 20, color: '#111827' } }
                ]
            }
        ]
    });

    for (const tpl of builtIns) {
        const applied = applyTemplateLayoutLayers(corrupted, tpl, { templateChanged: true, reflow: true, normalizePresentation });
        assert.equal(applied.slides[0].layoutId, 'design-cover', `${tpl.id} 第 1 页应保持封面`);
        assert.equal(applied.slides[0].type, 'cover');
        assert.equal(applied.slides[1].layoutId, 'design-title-content', `${tpl.id} 第 2 页应从污染封面自愈为正文`);
        assert.equal(applied.slides[1].type, 'content');
        assert.notEqual(applied.slides[2].layoutId, 'design-cover', `${tpl.id} 第 3 页 closing-cta 不应退回封面`);
        assert.equal(applied.slides[2].type, 'content');
        const coverDecs = new Set((tpl.layouts.find(l => l.id === 'design-cover')?.decorations || [])
            .filter(d => d.type === 'text' && d.content?.text)
            .map(d => d.content.text));
        for (const textEl of applied.slides[1].elements.filter(el => el.locked && el.type === 'text' && el.content?.text)) {
            assert.equal(coverDecs.has(textEl.content.text), false, `${tpl.id} 第 2 页不应混入封面文案: ${textEl.content.text}`);
        }
    }
});

test('模板提质回归：8套全深同底贯通、2套浅底无缝过渡、10套封面内页同色同纹样且明暗切换全量通过 WCAG >= 4.5', async () => {
    const colors = require('../client/chat/presentation-colors');
    const { adaptEditorialTemplateForTone } = require('../server/services/presentations/presentation-editorial-templates');
    const { applyTemplateLayoutLayers } = require('../server/services/presentations/presentation-template-reflow');
    const builtIns = listBuiltInTemplates();
    const isDark = hex => colors.contrast(hex || '#FFFFFF', '#FFFFFF') >= 4.5;

    for (const id of ['executive-clean', 'institutional-report', 'learning-studio', 'consulting-slate', 'dark-tech', 'emerald-esg', 'warm-narrative', 'cobalt-pitch']) {
        const tpl = builtIns.find(item => item.id === id);
        const contentBg = tpl.masters.find(m => m.id === 'master_content' || m.id === 'editorial_light').background.fill;
        const heroBg = tpl.masters.find(m => m.id === 'master_hero' || m.id === 'editorial_dark').background.fill;
        assert.equal(isDark(contentBg), true, `${id} 内页应为深色贯通底板`);
        assert.equal(isDark(heroBg), true, `${id} 封面应为深色底板`);
    }
    for (const id of ['swiss-editorial', 'data-journalism']) {
        const tpl = builtIns.find(item => item.id === id);
        const contentBg = tpl.masters.find(m => m.id === 'master_content' || m.id === 'editorial_light').background.fill;
        assert.equal(isDark(contentBg), false, `${id} 内页应保留浅色底板`);
    }
    for (const tpl of builtIns) {
        const heroMaster = tpl.masters.find(m => m.id === 'master_hero' || m.id === 'editorial_dark');
        const contentMaster = tpl.masters.find(m => m.id === 'master_content' || m.id === 'editorial_light');
        assert.equal(contentMaster.background.fill.toUpperCase(), heroMaster.background.fill.toUpperCase(), `${tpl.id} 内页底色应与封面完全一致`);
        assert.equal(contentMaster.background.pattern || 'none', heroMaster.background.pattern || 'none', `${tpl.id} 内页纹样应与封面完全一致`);
    }
    for (const id of ['swiss-editorial', 'data-journalism']) {
        const tpl = builtIns.find(item => item.id === id);
        const heroBg = tpl.masters.find(m => m.id === 'master_hero').background.fill;
        const contentBg = tpl.masters.find(m => m.id === 'master_content').background.fill;
        assert.equal(heroBg, contentBg, `${id} 封面与内页应共享同色系浅纸底板`);
        const base = normalizePresentation({
            title: '深色锚点页校验',
            slides: [{
                id: 's1', type: 'content', layoutId: 'design-title-content', emphasis: 'dark',
                elements: [
                    { id: 'title', type: 'text', x: 80, y: 60, width: 900, height: 60, content: { text: '强调页' }, style: { fontSize: 32, color: '#141417' } },
                    { id: 'body', type: 'text', x: 80, y: 200, width: 900, height: 200, content: { text: '要点一\n\n要点二' }, style: { fontSize: 22, color: '#141417' } }
                ]
            }]
        });
        const emphasized = applyTemplateLayoutLayers(base, tpl, { reflow: true, normalizePresentation });
        assert.equal(isDark(emphasized.slides[0].background.fill), true, `${id} emphasis=dark 仍应切为真实深色背景`);
    }

    for (const tpl of builtIns) {
        for (const tone of ['light', 'dark']) {
            const adapted = adaptEditorialTemplateForTone(tpl, tone);
            assert.equal(isDark(adapted.theme.colors.background), tone === 'dark', `${tpl.id} 切换 tone=${tone} 失败`);
            for (const layout of adapted.layouts) {
                const master = adapted.masters.find(m => m.id === layout.masterId);
                const slide = { background: master.background, elements: [...(master.decorations || []), ...(layout.decorations || [])] };
                const texts = [...slide.elements.filter(e => e.type === 'text'), ...(layout.placeholders || []).filter(p => p.kind === 'text').map(p => ({ ...p, zIndex: 10 }))];
                for (const item of texts) {
                    const ratio = colors.contrast(item.style?.color, colors.textBackground(slide, item));
                    assert.ok(ratio >= 4.5, `${tpl.id}:${tone}:${layout.id}:${item.id || item.role} 对比度不足 ${ratio.toFixed(2)}`);
                }
            }
        }
    }

    const esg = builtIns.find(item => item.id === 'emerald-esg');
    const esgCover = esg.layouts.find(l => l.id === 'design-cover');
    assert.equal(esgCover.decorations.find(d => d.id === 'cover_og_badge').width, esgCover.decorations.find(d => d.id === 'cover_og_badge_t').width);
    const esgTitleDecs = esg.layouts.find(l => l.id === 'design-title-content').decorations;
    assert.equal(esgTitleDecs.some(d => /^hdr_esg_dot/.test(d.id)), false, '森翠永续标题前不应保留像冒号的双圆点');
    assert.ok(esg.layouts.find(l => l.id === 'design-key-metrics').decorations.some(d => d.id === 'kpi_div_1'), '关键指标卡应含分隔细线');

    const compiled = await compileDesignPlan({
        title: '正文多卡测试',
        slides: [{ layout: 'title-content', title: '三条关键进展', points: ['进展一：完成架构升级', '进展二：优化性能指标', '进展三：通过验收评审'] }]
    }, getBuiltInTemplate('consulting-slate'), []);
    const tcShapes = compiled.presentation.slides[0].elements.filter(el => el.locked && el.type === 'shape');
    assert.equal(tcShapes.filter(el => el.height >= 80 && el.width >= 1000).length, 3, 'Smart Layout 多条正文页应生成 3 张独立卡片');
});

test('第二轮视觉提质回归：引用页无残留页眉、Smart quote无溢出、图表卡片与稀疏版式装饰齐备且动态缩放安全', async () => {
    const { runRenderedPresentationQuality } = require('../server/services/presentations/presentation-render-quality');
    const { resolveDesignLayout } = require('../server/services/presentations/presentation-design-layout');
    const builtIns = listBuiltInTemplates();

    // 1. 三套编辑模板 quote 页无残留标题区页眉装饰，且含独立引号字形
    for (const id of ['executive-clean', 'institutional-report', 'learning-studio']) {
        const tpl = builtIns.find(item => item.id === id);
        const quote = tpl.layouts.find(l => l.id === 'design-quote');
        const ids = quote.decorations.map(d => d.id);
        for (const orphan of ['top_eyebrow_bar', 'top_pill_bar', 'top_corner_badge', 'heading_seal', 'heading_rule', 'heading_rule_primary']) {
            assert.equal(ids.includes(orphan), false, `${id} quote 页不应残留页眉装饰 ${orphan}`);
        }
        assert.ok(ids.includes('quote_glyph'), `${id} quote 页应包含引号装饰`);
    }

    // 2. 七套 Smart Layout 主题 quote_glyph 不触发 TEXT_OVERFLOW，chart/kpi-chart-split 具备卡片承托，杂志风顶条不压住徽章
    const smartIds = ['consulting-slate', 'dark-tech', 'swiss-editorial', 'data-journalism', 'emerald-esg', 'warm-narrative', 'cobalt-pitch'];
    for (const id of smartIds) {
        const tpl = builtIns.find(item => item.id === id);
        const quoteCompiled = await compileDesignPlan({
            title: '金句验证',
            slides: [{ layout: 'quote', title: '让每一次决策都建立在可信赖的证据之上。', points: ['—— 战略委员会'] }]
        }, tpl, []);
        const quality = await runRenderedPresentationQuality(quoteCompiled.presentation);
        assert.equal(quality.issues.some(i => i.code === 'TEXT_OVERFLOW'), false, `${id} quote 页不应触发 TEXT_OVERFLOW: ${JSON.stringify(quality.issues)}`);

        const chartDecs = tpl.layouts.find(l => l.id === 'design-chart').decorations.map(d => d.id);
        const splitDecs = tpl.layouts.find(l => l.id === 'design-kpi-chart-split').decorations.map(d => d.id);
        assert.ok(chartDecs.includes('visual_stage_bg'), `${id} chart 版式应包含卡片承托底板`);
        assert.ok(splitDecs.includes('kc_chart_bg'), `${id} kpi-chart-split 版式应包含图表卡片承托底板`);

        const gridLayout = tpl.layouts.find(l => l.id === 'design-grid-cards');
        const gridDecs = gridLayout.decorations;
        assert.ok(gridDecs.some(d => d.id === 'gcard_badge_1') && gridDecs.some(d => d.id === 'gcard_num_1') && gridDecs.some(d => d.id === 'gcard_div_1'));
        const resizedGrid = resolveDesignLayout(gridLayout, { elements: [1, 2, 3, 4].map(n => ({ id: `card${n}` })) });
        assert.equal(resizedGrid.decorations.some(d => /_5$|_6$/.test(d.id)), false, `${id} 四格缩放不应残留 5/6 号装饰`);
        const div1 = resizedGrid.decorations.find(d => d.id === 'gcard_div_1');
        const bg1 = resizedGrid.decorations.find(d => d.id === 'gcard_bg_1');
        assert.equal(div1.width, bg1.width - 40, `${id} 四格缩放分隔线宽度应随卡片同步`);

        const pillarDecs = tpl.layouts.find(l => l.id === 'design-icon-pillars').decorations;
        assert.ok(pillarDecs.some(d => d.id === 'pillar_div_1') && pillarDecs.some(d => d.id === 'pillar_foot_1'));

        const matrixDecs = tpl.layouts.find(l => l.id === 'design-matrix-2x2').decorations;
        assert.ok(matrixDecs.some(d => d.id === 'quad_badge_1') && matrixDecs.some(d => d.id === 'quad_num_1'));
        if (id === 'warm-narrative') {
            const bar = matrixDecs.find(d => d.id === 'quad_bg_1_bar');
            const badge = matrixDecs.find(d => d.id === 'quad_badge_1');
            assert.ok(bar.y + bar.height <= badge.y, '陶金叙事卡片顶条不应压住 Q1 象限徽章');
        }
    }

    // 3. 深色森翠主题图表 SVG 默认底色随主题色相生成，浅色未传 template.id 时不误套深色底板，表格含隔行浅纹
    const esg = builtIns.find(item => item.id === 'emerald-esg');
    const esgDoc = normalizePresentation({
        title: '深色图表色调检查',
        theme: esg.theme,
        template: { id: 'emerald-esg', version: esg.version, snapshotDigest: esg.snapshotDigest },
        slides: [{
            id: 's1', layoutId: 'design-chart',
            background: { fill: '#072113' },
            elements: [{
                id: 'c1', type: 'chart', chartType: 'bar', x: 80, y: 180, width: 700, height: 360,
                data: { columns: ['季度', '值'], rows: [['Q1', 10], ['Q2', 20]] }, options: {}
            }]
        }]
    });
    const svgOut = (await renderPresentation(esgDoc, 'svg', { slideIndex: 0 })).buffer.toString('utf8');
    assert.equal(svgOut.includes('#131F36'), false, '森翠永续图表底色不应硬编码海军蓝 #131F36');
    assert.ok(svgOut.includes('#0E331F'), '森翠永续图表底色应精准匹配主题 surfaceAlt');
    assert.ok(svgOut.includes('stroke-dasharray="3 3"'), '图表网格线应使用现代虚线风格');

    const lightDefaultDoc = normalizePresentation({
        title: '浅底默认模板回退检查',
        slides: [{
            id: 's1', layoutId: 'design-kpi-chart-split',
            background: { fill: '#EDE8DF' },
            elements: [{
                id: 'c1', type: 'chart', chartType: 'bar', x: 500, y: 200, width: 650, height: 400,
                data: { columns: ['季度', '值'], rows: [['Q1', 10], ['Q2', 20]] }, options: {}
            }]
        }]
    });
    const lightSvg = (await renderPresentation(lightDefaultDoc, 'svg', { slideIndex: 0 })).buffer.toString('utf8');
    assert.ok(lightSvg.includes('fill="#FFFFFF"'), '浅色页面即使未指定模板ID也不得误用深色图表底板');
    assert.equal(lightSvg.includes('#0F2233'), false, '浅色页面图表不应回退到深色 surfaceAlt');

    const { resolveThemePaletteForTone } = require('../server/services/presentations/themes/tones');
    const { getTheme } = require('../server/services/presentations/themes');
    for (const id of ['executive-clean', 'institutional-report', 'learning-studio']) {
        assert.equal(resolveThemePaletteForTone(getTheme(id), 'light')?.surfaceAlt, '#FFFFFF', `${id} 切浅色应返回浅底 surfaceAlt`);
    }

    const tableDoc = normalizePresentation({
        title: '表格斑马纹校验',
        slides: [{
            id: 's1', layoutId: 'design-table',
            background: { fill: '#07131D' },
            elements: [{
                id: 't1', type: 'table', x: 80, y: 200, width: 700, height: 280,
                columns: ['项', '值'], rows: [['A', '1'], ['B', '2'], ['C', '3']],
                style: { headerFill: '#52C1EE', headerColor: '#07131D', cellFill: '#0F2233', cellColor: '#F1F6FA', borderColor: '#254159', fontSize: 20 }
            }]
        }]
    });
    const tableSvg = (await renderPresentation(tableDoc, 'svg', { slideIndex: 0 })).buffer.toString('utf8');
    const bodyFills = new Set((tableSvg.match(/<rect x="80"[^>]*fill="([^"]+)"/g) || []).map(m => m.match(/fill="([^"]+)"/)[1]));
    assert.ok(bodyFills.size >= 3, '表格应渲染表头与交替斑马纹底色');
});
