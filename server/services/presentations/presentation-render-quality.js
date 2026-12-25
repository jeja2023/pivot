'use strict';

const sharp = require('sharp');
const { normalizePresentation } = require('./presentation-schema');
const { renderPresentation } = require('./presentation-renderer');
const { runPresentationValidation, applyIssueAcknowledgements } = require('./presentation-validation');
const { diagramScene } = require('../../../client/chat/presentation-graphics');

function makeIssue(level, code, slideId, message, suggestion = '') {
    return { level, code, slideId, elementId: null, message, suggestion };
}

async function runRenderedPresentationQuality(input, { assetResolver, signal, measureAllText = false, onRendered } = {}) {
    const presentation = normalizePresentation(input);
    const structural = runPresentationValidation(presentation);
    const renderIssues = [];
    const metrics = await require('./presentation-text-metrics').createTextMetrics(presentation, { assetResolver });
    for (const slide of presentation.slides) {
        signal?.throwIfAborted();
        for (const element of slide.elements.filter(element => element.type === 'diagram' && element.visible)) {
            const scene = diagramScene(element);
            for (const node of scene.nodes) {
                const proxy = { width: node.width, content: { text: node.label }, style: { fontSize: element.style.fontSize, fontFamily: presentation.theme.fonts.body, padding: 6 } };
                if (metrics.lines(proxy).length * element.style.fontSize * 1.3 + 12 > node.height + 2) renderIssues.push({ ...makeIssue('blocking', 'DIAGRAM_TEXT_OVERFLOW', slide.id, `图示节点“${node.label}”的文字放不下。`, '扩大图示区域、简化节点标注并将详细说明保留到讲稿，或拆为多页。'), elementId: element.id, nodeId: node.id });
            }
        }
        if (measureAllText || String(slide.layoutId).startsWith('design-')) for (const element of slide.elements.filter(element => element.type === 'text' && element.visible && !element.locked)) {
            const height = metrics.lines(element).length * element.style.fontSize * element.style.lineHeight + element.style.padding * 2;
            if (height > element.height + 2) renderIssues.push({ ...makeIssue('blocking', 'MEASURED_TEXT_OVERFLOW', slide.id, '实际字体测量发现文字放不下。', '请调整布局、拆页或将详细内容放入讲稿，不要继续缩小正文。'), elementId: element.id });
        }
        if (measureAllText) for (const table of slide.elements.filter(element => element.type === 'table' && element.visible)) {
            const rows = [table.columns, ...table.rows];
            const width = table.width / table.columns.length, height = table.height / rows.length;
            const style = { fontFamily: presentation.theme.fonts.body, fontSize: table.style.fontSize, padding: 8 };
            if (rows.some(row => row.some(text => metrics.lines({ width, content: { text }, style }).length * style.fontSize * 1.25 + 5 > height))) {
                renderIssues.push({ ...makeIssue('blocking', 'TABLE_TEXT_OVERFLOW', slide.id, '表格内的文字放不下。', '增大表格面积或减少压缩。'), elementId: table.id });
            }
        }
        try {
            const output = await renderPresentation(presentation, 'png', { slideIndex: slide.index, assetResolver, signal });
            const image = await sharp(output.buffer).metadata();
            if (image.width !== presentation.width || image.height !== presentation.height) {
                renderIssues.push(makeIssue('blocking', 'RENDER_DIMENSION_MISMATCH', slide.id, '渲染页面尺寸与文稿比例不一致。', '请检查页面比例、素材和导出渲染配置。'));
            }
            if (image.format !== 'png' || !Number(image.size || output.buffer.length)) {
                renderIssues.push(makeIssue('blocking', 'RENDER_OUTPUT_INVALID', slide.id, '页面渲染结果无效。', '请检查页面内容和素材后重试。'));
            }
            await onRendered?.(output.buffer);
        } catch (_) {
            renderIssues.push(makeIssue('blocking', 'RENDER_FAILED', slide.id, '页面无法完成渲染。', '请检查受控素材、页面对象和字体后重试。'));
        }
    }
    const combined = [...(structural.issues || []), ...(structural.acknowledgedIssues || []), ...renderIssues];
    const filtered = applyIssueAcknowledgements(presentation, combined);
    return {
        status: filtered.status,
        summary: {
            slides: presentation.slides.length,
            renderedSlides: presentation.slides.length - renderIssues.filter(issue => issue.code === 'RENDER_FAILED').length,
            blocking: filtered.blocking,
            warnings: filtered.warnings,
            info: filtered.info,
            acknowledged: filtered.acknowledged
        },
        issues: filtered.issues,
        acknowledgedIssues: filtered.acknowledgedIssues,
        semantics: structural.semantics,
        textMeasurement: metrics.measured ? 'controlled_font' : 'estimated',
        visualReview: { status: 'not_requested', message: '已完成结构与渲染检查，尚未进行视觉模型复核。' }
    };
}

module.exports = { runRenderedPresentationQuality };
