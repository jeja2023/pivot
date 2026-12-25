'use strict';

const { runtimeTemplate } = require('./presentation-template-catalog');
const { buildStyleExample } = require('./presentation-style-examples');
const { defaultPresentation, normalizePresentation, presentationError } = require('./presentation-schema');
const { applyTemplateLayoutLayers, applyTemplateBrandControls } = require('./presentation-template-reflow');
const { renderPresentation } = require('./presentation-renderer');

const labels = {
    subtitle: '汇报人 · 部门 · 2026年第四季度',
    section: '第一部分 · 项目进展与阶段复盘',
    body: '已完成核心阶段目标，关键流程全部上线并稳定运行。\n下一步将聚焦质量复核与跨部门协同落地。',
    evidence: '交付准时率提升至 92.4%，较上季度增长 8.2 个百分点。\n已完成 3 轮专项复核，核心指标口径全部对齐。',
    insight: '核心指标连续三个季度保持稳步增长，区域交付效率明显改善。',
    left: '现状与关键发现：核心环节已跑通，但局部协同存在等待耗时。',
    right: '目标与应对安排：建立周度跟踪机制，明确责任人与完成时限。',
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
    quote: '「先对齐核心目标与度量口径，再选择最合适的推进路径。」',
    attribution: '—— 项目管理与质量复盘工作组',
    summary: '本期圆满完成既定核心任务，关键指标稳步向好，流程规范性显著提升。',
    nextSteps: '下阶段聚焦重点难点闭环，按月追踪交付质量与协同效率。'
};
const visualLabels = { image: '图片', chart: '图表', table: '表格', diagram: '示意图', media: '媒体' };
const validId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(value);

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
        const resolvedLayout = require('./presentation-design-layout').resolveDesignLayout(layout, { ...slide, elements: sampleStubs }, template.aspectRatio);
        slide.elements = (resolvedLayout.placeholders || []).flatMap((slot, index) => {
            const bounds = { x: slot.x, y: slot.y, width: slot.width, height: slot.height };
            if (slot.kind === 'text') return [{ ...bounds, id: slot.role || ('sample_text_' + index), type: 'text',
                content: { text: slot.role === 'title' ? (layout === cover ? '项目进展汇报' : '阶段目标与进展') : labels[slot.role] || '示例内容' },
                style: slot.style }];
            const label = visualLabels[slot.kind];
            if (!label) return [];
            return [{ ...bounds, id: 'sample_frame_' + index, type: 'shape', shapeType: 'rect',
                style: { fill: '', stroke: content.theme.colors.secondary, strokeWidth: 1 } },
            { ...bounds, id: 'sample_label_' + index, type: 'text', content: { text: label },
                style: { color: content.theme.colors.text, fontSize: 16, align: 'center', verticalAlign: 'middle' } }];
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
