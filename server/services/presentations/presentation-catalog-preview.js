'use strict';

const { runtimeTemplate } = require('./presentation-template-catalog');
const { buildStyleExample } = require('./presentation-style-examples');
const { defaultPresentation, normalizePresentation, presentationError } = require('./presentation-schema');
const { applyTemplateLayoutLayers, applyTemplateBrandControls } = require('./presentation-template-reflow');
const { renderPresentation } = require('./presentation-renderer');
const colors = require('../../../client/chat/presentation-colors');
const { getTheme } = require('./themes');
const { resolveThemePaletteForTone } = require('./themes/tones');

const labels = {
    subtitle: '汇报人 · 部门 · 2026年第四季度',
    section: '第一部分 · 进展复盘',
    body: '已完成核心阶段目标，关键流程全部上线并稳定运行。\n下一步将聚焦质量复核与跨部门协同落地。',
    evidence: '交付准时率达 92.4%，环比提升 8.2%。\n已完成 3 轮复核，核心口径全面对齐。',
    insight: '核心指标连续三个季度保持稳步增长，区域交付效率明显改善。',
    conclusion: '核心结论：本期关键目标全面达成，交付质量与协同效率实现同步跃升。',
    caption: '数据来源：项目进度与质量复盘台账（示例）',
    left: '现状与关键发现：核心环节已跑通，但局部协同存在等待耗时。',
    right: '目标与应对安排：建立周度跟踪机制，明确责任人与完成时限。',
    item1: '聚焦核心目标，统一跨部门度量口径与验收标准',
    item2: '打通关键堵点，压缩审批等待与数据回传周期',
    item3: '强化过程复核，以周度节奏追踪风险并及时闭环',
    item4: '沉淀标准方法，将试点经验固化为可复用流程规范',
    pillar1: '目标清晰\n围绕经营重点拆解季度指标与里程碑',
    pillar2: '协同高效\n建立跨团队同步机制与责任清单',
    pillar3: '质量可控\n内建结构、对比度与数值一致性校验',
    pillar4: '持续演进\n定期复盘并迭代高价值业务模板',
    quad1: '高价值 · 低难度\n优先规模推广，快速兑现收益',
    quad2: '高价值 · 高难度\n设立专项攻坚，分阶段推进突破',
    quad3: '低价值 · 低难度\n纳入日常优化，保持轻量迭代',
    quad4: '低价值 · 高难度\n暂缓资源投入，动态评估时机',
    layer1: '决策层：战略洞察与目标对齐',
    layer2: '应用层：专业工作台与协同交付',
    layer3: '引擎层：统一渲染与质量校验',
    layer4: '底座层：数据安全与受控资产管理',
    card1: '阶段成果概览\n核心里程碑按期交付，重点任务完成率达 96%。',
    card2: '重点问题识别\n跨部门审批与数据回传环节仍有优化空间。',
    card3: '下阶段推进措施\n细化责任分工，按周复盘关键堵点并闭环。',
    card4: '资源协同保障\n统一跨团队沟通节拍，确保关键依赖前置对齐。',
    card5: '质量门禁守卫\n自动校验排版密度、对比度与图表数值一致性。',
    card6: '持续迭代机制\n按月沉淀优秀案例模板，复用高频表达结构。',
    value1: '92.4%', label1: '项目按期交付率\n较上期提升 8.2%',
    value2: '+18.6%', label2: '整体运营效率\n自动化流程覆盖率提高',
    value3: '98.5分', label3: '内部满意度评分\n累计回收有效反馈 240 份',
    value4: '14天', label4: '平均交付周期\n较上季度缩短 3.5 天',
    cta: '立即确认下阶段重点目标与责任分工',
    step1: '明确目标与口径范围',
    step2: '梳理现状与核心堵点',
    step3: '制定分阶段落地方案',
    step4: '组织试点验证与复盘',
    step5: '全面推广与机制固化',
    step6: '季度评估与持续优化',
    step7: '风险预警与动态纠偏',
    step8: '年度总结与经验沉淀',
    quote: '先对齐核心目标与度量口径，再选择最合适的推进路径。',
    attribution: '—— 项目管理与质量复盘工作组',
    summary: '本期圆满完成既定核心任务，关键指标稳步向好，流程规范性显著提升。',
    nextSteps: '下阶段聚焦重点难点闭环，按月追踪交付质量与协同效率。'
};
const visualLabels = { image: '图片', chart: '图表', table: '表格', diagram: '示意图', media: '媒体' };
const validId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(value);

function buildSampleVisual(bounds, kind, index, { isDark, theme, cardSurface, cardTint, cardBorder, textColor, radius }) {
    if (kind === 'image') {
        const { x, y, width, height } = bounds;
        const primary = theme.colors.primary || (isDark ? '#52C1EE' : '#14366B');
        const secondary = theme.colors.secondary || primary;
        const accent = theme.colors.accent || primary;
        const badgeW = Math.min(206, Math.max(120, width - 48));
        const badgeH = 34;
        const badgeX = x + 22;
        const badgeY = y + height - badgeH - 22;
        const orbSize = Math.round(Math.min(width, height) * 0.16);
        const orbX = x + Math.round(width * 0.72);
        const orbY = y + Math.round(height * 0.16);
        const baseBandH = Math.round(height * 0.34);
        const midBandH = Math.round(height * 0.24);
        const cardW = Math.round(width * 0.34);
        const cardH = Math.round(height * 0.42);
        const barX = x + Math.round(width * 0.1);
        const barY = y + Math.round(height * 0.18);
        const frameR = Math.min(18, Math.max(0, radius));
        const pillR = frameR === 0 ? 0 : Math.min(17, frameR + 4);
        const labelBg = isDark ? cardSurface : '#FFFFFF';
        const labelFg = colors.readable(labelBg, textColor);
        return [
            { id: `sample_image_bg_${index}`, type: 'shape', shapeType: frameR > 0 ? 'roundRect' : 'rect', x, y, width, height, zIndex: 2,
                style: { fill: cardTint, stroke: cardBorder, strokeWidth: 1, radius: frameR, opacity: 1 } },
            { id: `sample_image_sky_${index}`, type: 'shape', shapeType: 'rect', x: x + 1, y: y + height - baseBandH, width: width - 2, height: baseBandH - 1, zIndex: 3,
                style: { fill: primary, stroke: primary, strokeWidth: 0, opacity: isDark ? 0.22 : 0.14 } },
            { id: `sample_image_mid_${index}`, type: 'shape', shapeType: 'rect', x: x + Math.round(width * 0.38), y: y + height - midBandH, width: Math.round(width * 0.62) - 1, height: midBandH - 1, zIndex: 4,
                style: { fill: secondary, stroke: secondary, strokeWidth: 0, opacity: isDark ? 0.24 : 0.16 } },
            { id: `sample_image_orb_${index}`, type: 'shape', shapeType: 'ellipse', x: orbX, y: orbY, width: orbSize, height: orbSize, zIndex: 4,
                style: { fill: accent, stroke: accent, strokeWidth: 0, opacity: isDark ? 0.78 : 0.85 } },
            { id: `sample_image_panel_${index}`, type: 'shape', shapeType: frameR > 0 ? 'roundRect' : 'rect', x: barX, y: barY, width: cardW, height: cardH, zIndex: 5,
                style: { fill: cardSurface, stroke: cardBorder, strokeWidth: 1, radius: Math.max(0, frameR - 2), opacity: 0.96 } },
            { id: `sample_image_bar1_${index}`, type: 'shape', shapeType: frameR > 0 ? 'roundRect' : 'rect', x: barX + 20, y: barY + 24, width: Math.round(cardW * 0.44), height: 8, zIndex: 6,
                style: { fill: primary, stroke: primary, strokeWidth: 0, radius: frameR > 0 ? 4 : 0, opacity: 1 } },
            { id: `sample_image_bar2_${index}`, type: 'shape', shapeType: frameR > 0 ? 'roundRect' : 'rect', x: barX + 20, y: barY + 48, width: Math.round(cardW * 0.72), height: 6, zIndex: 6,
                style: { fill: cardBorder, stroke: cardBorder, strokeWidth: 0, radius: frameR > 0 ? 3 : 0, opacity: 0.9 } },
            { id: `sample_image_bar3_${index}`, type: 'shape', shapeType: frameR > 0 ? 'roundRect' : 'rect', x: barX + 20, y: barY + 66, width: Math.round(cardW * 0.56), height: 6, zIndex: 6,
                style: { fill: accent, stroke: accent, strokeWidth: 0, radius: frameR > 0 ? 3 : 0, opacity: 0.85 } },
            { id: `sample_image_badge_${index}`, type: 'shape', shapeType: pillR > 0 ? 'roundRect' : 'rect', x: badgeX, y: badgeY, width: badgeW, height: badgeH, zIndex: 6,
                style: { fill: labelBg, stroke: cardBorder, strokeWidth: 1, radius: pillR, opacity: 0.95 } },
            { id: `sample_image_lbl_${index}`, type: 'text', x: badgeX, y: badgeY, width: badgeW, height: badgeH, zIndex: 7,
                content: { text: '配图展示区 · 示例画面' },
                style: { color: labelFg, fontSize: 13, fontWeight: 500, align: 'center', verticalAlign: 'middle' } }
        ];
    }
    const label = visualLabels[kind];
    if (!label) return [];
    const r = Math.min(14, Math.max(0, radius));
    return [
        { ...bounds, id: 'sample_frame_' + index, type: 'shape', shapeType: r > 0 ? 'roundRect' : 'rect', zIndex: 2,
            style: { fill: cardTint, stroke: cardBorder, strokeWidth: 1, radius: r } },
        { ...bounds, id: 'sample_label_' + index, type: 'text', zIndex: 3, content: { text: `${label}展示区` },
            style: { color: textColor, fontSize: 18, fontWeight: 500, align: 'center', verticalAlign: 'middle' } }
    ];
}

function buildLayoutExample(template, requestedLayout) {
    const layouts = template.definition?.layouts || [];
    const cover = layouts.find(layout => layout.legacyLayoutId === 'cover' || /封面|cover/i.test(layout.name)) || layouts[0];
    const layout = requestedLayout ? layouts.find(item => item.id === requestedLayout) : cover;
    if (requestedLayout && !layout) throw presentationError('当前模板版本没有此版式。', 404, 'PRESENTATION_LAYOUT_NOT_FOUND');

    let content = defaultPresentation({ title: '项目进展汇报', template, aspectRatio: template.aspectRatio });
    const slide = content.slides[0];
    if (layout) {
        slide.type = layout === cover ? 'cover' : 'content';
        slide.layoutId = layout.id;
        const sampleStubs = (layout.placeholders || []).filter(s => s.kind === 'text')
            .map(s => ({ id: s.role, type: 'text', content: { text: labels[s.role] || '示例内容' } }));
        const resolvedLayout = require('./presentation-design-layout').resolveDesignLayout(layout, { ...slide, elements: sampleStubs });
        const master = (template.definition?.masters || []).find(item => item.id === layout.masterId);
        const slideBg = master?.background?.fill || content.theme.colors.background || '#FFFFFF';
        const isDark = colors.contrast(slideBg, '#FFFFFF') >= 4.5;
        const baseTheme = getTheme(template.id);
        const palette = baseTheme ? resolveThemePaletteForTone(baseTheme, isDark ? 'dark' : 'light') : null;
        const stageDec = (resolvedLayout.decorations || []).find(d => d.id === 'visual_stage_bg' || d.id === 'kc_chart_bg');
        const cardSurface = stageDec?.style?.fill || palette?.surfaceAlt || (isDark ? '#0F2233' : '#FFFFFF');
        const cardTint = palette?.tint || (isDark ? '#163046' : '#E2E8F0');
        const cardBorder = stageDec?.style?.stroke || palette?.rule || (isDark ? '#254159' : '#CBD5E1');
        const radius = Number.isFinite(Number(baseTheme?.shape?.radius?.card)) ? Number(baseTheme.shape.radius.card) : 6;
        const textColor = colors.readable(cardSurface, content.theme.colors.text || (isDark ? '#F1F5F9' : '#16202A'));
        const scaleX = String(layout.id || '').startsWith('design-') && content.width !== 1280 ? content.width / 1280 : 1;
        const scaleBounds = slot => {
            const rawX = Number(slot.x) || 0;
            const rawW = Number(slot.width) || 1;
            const width = Math.max(1, Math.min(Math.round(rawW * scaleX), content.width));
            const x = Math.max(0, Math.min(Math.round(rawX * scaleX), content.width - width));
            return { x, y: slot.y, width, height: slot.height };
        };
        slide.elements = (resolvedLayout.placeholders || []).flatMap((slot, index) => {
            const bounds = scaleBounds(slot);
            if (slot.kind === 'text') {
                const sampleText = slot.role === 'title'
                    ? (layout === cover ? '项目进展汇报' : '阶段目标与进展')
                    : (layout.legacyLayoutId === 'agenda' && slot.role === 'left')
                        ? '01 项目背景与核心目标\n02 关键指标达成复盘\n03 现存问题与根因分析'
                        : (layout.legacyLayoutId === 'agenda' && slot.role === 'right')
                            ? '04 重点方案与实施路径\n05 风险识别与应对措施\n06 下阶段责任与里程碑'
                            : (slot.role === 'caption' && layout.legacyLayoutId === 'image-focus')
                                ? '核心业务场景示意\n支持上传产品图、架构图或现场照片，自动按比例居中裁剪并保持视觉协调。'
                                : labels[slot.role] || '示例要点说明';
                const rawFs = Number(slot.style?.fontSize);
                const scaledStyle = scaleX < 1 && Number.isFinite(rawFs) && rawFs >= 36
                    ? { ...slot.style, fontSize: Math.max(24, Math.round(rawFs * Math.min(1, scaleX + 0.12))) }
                    : slot.style;
                return [{ ...bounds, id: slot.role || ('sample_text_' + index), type: 'text',
                    content: { text: sampleText },
                    style: scaledStyle }];
            }
            if (slot.kind === 'chart') return [{
                ...bounds, id: 'sample_chart_' + index, type: 'chart', chartType: 'bar', title: '季度示例趋势',
                data: { columns: ['季度', '目标', '达成'], rows: [['Q1', 68, 72], ['Q2', 76, 81], ['Q3', 84, 90], ['Q4', 92, 96]] },
                options: { showLegend: true, showLabels: true, labelFontSize: 16, colors: content.theme.chartPalette, background: cardSurface, textColor, gridColor: cardBorder }
            }];
            if (slot.kind === 'table') return [{
                ...bounds, id: 'sample_table_' + index, type: 'table',
                columns: ['阶段', '关键指标', '达成值', '状态'],
                rows: [['Q1', '交付准时率', '88.2%', '已达成'], ['Q2', '交付准时率', '90.5%', '已达成'], ['Q3', '交付准时率', '92.4%', '超预期']],
                style: { fontSize: 18, headerFill: content.theme.colors.primary, headerColor: colors.readable(content.theme.colors.primary, '#FFFFFF'), cellFill: cardSurface, cellColor: textColor, borderColor: cardBorder }
            }];
            if (slot.kind === 'diagram') {
                const isRoadmap = layout.legacyLayoutId === 'roadmap';
                const isTimeline = layout.legacyLayoutId === 'timeline';
                return [{
                    ...bounds, id: 'sample_diagram_' + index, type: 'diagram',
                    diagramType: isRoadmap ? 'cycle' : 'process',
                    items: isRoadmap
                        ? ['2026 夯基', '2027 跃升', '2028 生态']
                        : isTimeline
                            ? ['Q1 规划启动', 'Q2 试点上线', 'Q3 规模复制', 'Q4 验收固化']
                            : ['明确目标', '拆解方案', '试点验证', '复盘固化'],
                    style: { fill: slideBg, stroke: content.theme.colors.primary, textColor: content.theme.colors.text, fontSize: 20 }
                }];
            }
            return buildSampleVisual(bounds, slot.kind, index, { isDark, theme: content.theme, cardSurface, cardTint, cardBorder, textColor, radius });
        });
    }
    content = applyTemplateLayoutLayers(content, template, { templateChanged: true });
    return normalizePresentation(applyTemplateBrandControls(content, template));
}

async function preview(user, id, { version, layout } = {}) {
    if (!validId(id) || typeof version !== 'string' || !/^\d{1,9}(?:\.\d{1,5}\.\d{1,5})?$/.test(version)
        || (layout !== undefined && !validId(layout))) {
        throw presentationError('模板预览参数无效。', 400, 'PRESENTATION_TEMPLATE_PREVIEW_INVALID');
    }
    const style = runtimeTemplate(id);
    if (style && style.version === version) {
        const example = !layout && buildStyleExample(id);
        if (example) return renderPresentation(example, 'png');
    }
    const service = require('./presentation-service');
    const template = /^\d+$/.test(version) && await service.resolveTemplateForUser(user, id);
    if (!template || template.id !== id || String(template.version) !== version) {
        throw presentationError('该模板版本不可预览。请重新打开模板库。', 404, 'PRESENTATION_TEMPLATE_NOT_FOUND');
    }
    const content = buildLayoutExample(template, layout);
    let remainingBytes = 12 * 1024 * 1024;
    const images = new Map();
    return renderPresentation(content, 'png', {
        async assetResolver(ref) {
            if (!images.has(ref)) {
                if (images.size >= 12 || remainingBytes <= 0) return null;
                const result = await service.getPresentationAssetByRef(user, ref);
                const asset = result && /^image\/(?:png|jpeg|webp|gif)$/.test(result.asset.mimeType) && result.buffer.length <= remainingBytes
                    ? { buffer: result.buffer, mimeType: result.asset.mimeType } : null;
                if (asset) remainingBytes -= asset.buffer.length;
                images.set(ref, asset);
            }
            return images.get(ref);
        }
    });
}

module.exports = { preview, buildLayoutExample };
