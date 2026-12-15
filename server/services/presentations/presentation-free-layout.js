'use strict';

const { isDeepStrictEqual } = require('node:util');
const sharp = require('sharp');
const { buildLayoutVariantsMessages, parseAiJsonObject } = require('./presentation-ai');
const { presentationError } = require('./presentation-schema');
const { runRenderedPresentationQuality } = require('./presentation-render-quality');

const movableTypes = new Set(['text', 'image', 'shape', 'diagram', 'table', 'chart']);
const alignments = new Set(['left', 'center', 'right', 'justify']);
const geometry = ['x', 'y', 'width', 'height'];
const renderFailureCodes = new Set(['RENDER_FAILED', 'RENDER_DIMENSION_MISMATCH', 'RENDER_OUTPUT_INVALID']);
const geometricWarningCodes = new Set(['ELEMENT_OVERLAP', 'TEXT_TOO_SMALL']);
const nonGeometricWarningCodes = new Set(['LOW_CONTRAST', 'IMAGE_LOW_RESOLUTION']);
const toleratedEchoKeys = new Set(['type', 'locked', 'visible', 'zIndex', 'rotation', 'sourceRefs', 'name', 'label']);
const EDGE_CLAMP_TOLERANCE_PX = 8;
const IMAGE_ASPECT_TOLERANCE_RATIO = 0.05;
const candidacyCode = 'PRESENTATION_FREE_LAYOUT_CANDIDATE_INVALID';

function canMove(element) {
    return !element.locked && element.visible !== false && movableTypes.has(element.type);
}

function invalid(message) {
    return presentationError(message, 422, candidacyCode);
}

function applyGeometry(element, patch, canvas) {
    if (!geometry.every(key => Number.isFinite(patch[key]))) throw invalid('元素坐标或尺寸无效');
    let { x, y, width, height } = patch;
    // 对 1-8px 的细微边缘舍入越界做温和收敛，避免模型像素取整导致整页失败；明显越界仍拒绝。
    if (x < 0 && x >= -EDGE_CLAMP_TOLERANCE_PX) x = 0;
    if (y < 0 && y >= -EDGE_CLAMP_TOLERANCE_PX) y = 0;
    if (x + width > canvas.width && x + width <= canvas.width + EDGE_CLAMP_TOLERANCE_PX) {
        x = Math.max(0, canvas.width - width);
    }
    if (y + height > canvas.height && y + height <= canvas.height + EDGE_CLAMP_TOLERANCE_PX) {
        y = Math.max(0, canvas.height - height);
    }
    if (element.type === 'image' && element.height > 0 && height > 0) {
        const ratio = element.width / element.height;
        const expectedWidth = height * ratio;
        if (Math.abs(width - expectedWidth) > 1) {
            const relDiff = Math.abs((width / height) - ratio) / Math.max(0.001, ratio);
            if (relDiff <= IMAGE_ASPECT_TOLERANCE_RATIO) {
                const adjustedHeight = Math.round((width / ratio) * 10) / 10;
                if (adjustedHeight >= Math.min(element.height, 20) && y + adjustedHeight <= canvas.height) {
                    height = adjustedHeight;
                }
            }
        }
    }
    const radians = (element.rotation || 0) * Math.PI / 180;
    const halfWidth = (Math.abs(Math.cos(radians)) * width + Math.abs(Math.sin(radians)) * height) / 2;
    const halfHeight = (Math.abs(Math.sin(radians)) * width + Math.abs(Math.cos(radians)) * height) / 2;
    const centerX = x + width / 2, centerY = y + height / 2;
    if (width < Math.min(element.width, 20) || height < Math.min(element.height, 20) || x < 0 || y < 0 || x + width > canvas.width || y + height > canvas.height
        || centerX - halfWidth < -0.01 || centerX + halfWidth > canvas.width + 0.01
        || centerY - halfHeight < -0.01 || centerY + halfHeight > canvas.height + 0.01) throw invalid('元素越出页面或尺寸过小');
    if (element.type === 'image' && Math.abs(width - height * element.width / element.height) > 1) throw invalid('图片需要等比例缩放');
    if (element.type === 'chart' && (width < Math.min(element.width, 280) || height < Math.min(element.height, 180))) throw invalid('图表空间不足');
    Object.assign(element, { x, y, width, height });
}

function applyTextStyle(element, style, minimumBodyFontSize) {
    if (element.type !== 'text' || !style || typeof style !== 'object' || Array.isArray(style)) throw invalid('排版候选的文字样式无效');
    for (const [key, value] of Object.entries(style)) {
        const editable = key === 'align' && alignments.has(value)
            || key === 'fontSize' && Number.isFinite(value) && value >= Math.min(element.style.fontSize, minimumBodyFontSize) && value <= 96
            || key === 'lineHeight' && Number.isFinite(value) && value >= 1 && value <= 2;
        if (editable) {
            element.style[key] = value;
            continue;
        }
        // 模型原样回显未改动的既有样式字段时忽略，若试图修改非白名单样式则拒绝。
        if (Object.prototype.hasOwnProperty.call(element.style || {}, key) && isDeepStrictEqual(element.style[key], value)) continue;
        throw invalid('文字样式超出允许范围');
    }
}

function applyProposal(content, slide, canvas) {
    const proposal = parseAiJsonObject(content, '排版建议的数据格式无效', candidacyCode);
    const variant = Array.isArray(proposal.variants) ? proposal.variants[0] : null;
    const patches = variant?.slide?.elements;
    if (!Array.isArray(proposal.variants) || !proposal.variants.length || !Array.isArray(patches) || !patches.length || patches.length > slide.elements.length) throw invalid('模型未返回一页有效的排版建议');
    const candidate = globalThis.structuredClone(slide);
    const elements = new Map(candidate.elements.map(element => [element.id, element]));
    const changedIds = new Set();
    for (const patch of patches) {
        const element = elements.get(patch?.id);
        if (!element || changedIds.has(element.id) || !canMove(element)) throw invalid('排版建议包含未知、重复或受保护的元素');
        if (Object.keys(patch).some(key => !['id', ...geometry, 'style'].includes(key) && !toleratedEchoKeys.has(key))) throw invalid('排版建议包含非排版字段');
        applyGeometry(element, patch, canvas);
        if (patch.style !== undefined && element.type === 'text') applyTextStyle(element, patch.style, (canvas.metadata?.productionProfile?.minimumBodyFontPt || 18) / 0.75);
        changedIds.add(element.id);
    }
    if (isDeepStrictEqual(candidate, slide)) throw invalid('排版与原页相同');
    return { candidate: { id: 'free-layout', slide: candidate }, changedIds };
}

async function verifyPage(canvas, slide, assetResolver, signal) {
    let preview;
    const result = await runRenderedPresentationQuality({ ...canvas, slides: [{ ...slide, index: 0 }] }, {
        assetResolver, signal, measureAllText: true,
        onRendered: async buffer => {
            const image = await sharp(buffer).resize({ width: 720, withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
            preview = `data:image/webp;base64,${image.toString('base64')}`;
        }
    });
    signal.throwIfAborted();
    return { preview, issues: result.issues };
}

async function generateFreeLayout({ canvas, slide, instruction, assetResolver, invoke, signal }) {
    const movableIds = slide.elements.filter(canMove).map(element => element.id);
    if (!movableIds.length) return { variants: [], reason: '本页没有可调整的元素' };
    const original = await verifyPage(canvas, slide, assetResolver, signal);
    if (!original.preview || original.issues.some(issue => renderFailureCodes.has(issue.code))) return { variants: [], reason: '原页无法生成预览' };
    const issueKey = issue => JSON.stringify([issue.code, issue.elementId, issue.nodeId]);
    const existingIssues = new Set(original.issues.map(issueKey));
    let feedback;
    for (let attempt = 0; attempt < 2; attempt += 1) {
        signal.throwIfAborted();
        const modelReply = await invoke(buildLayoutVariantsMessages({ slide, instruction, aspectRatio: canvas.aspectRatio, freeLayout: true, movableIds, feedback }));
        try {
            const { candidate, changedIds } = applyProposal(modelReply.content, slide, canvas);
            const checked = await verifyPage(canvas, candidate.slide, assetResolver, signal);
            const issue = checked.issues.find(item => {
                if (renderFailureCodes.has(item.code)) return true;
                const isExisting = existingIssues.has(issueKey(item));
                if (item.level === 'blocking' || geometricWarningCodes.has(item.code)) {
                    return !isExisting || String(item.elementId || '').split(',').some(id => changedIds.has(id));
                }
                // 既有非几何类告警（如低分辨率素材或原低对比度）不因移动元素而被阻断，仅拦截新引入的问题。
                if (nonGeometricWarningCodes.has(item.code)) return !isExisting;
                return false;
            });
            if (issue || !checked.preview) throw invalid(issue?.message || '候选无法生成预览');
            return { aiGenerated: true, variants: [candidate], previews: { original: original.preview, candidate: checked.preview } };
        } catch (error) {
            if (error.code !== candidacyCode || signal.aborted) throw error;
            feedback = error.message;
        }
    }
    return { variants: [], reason: feedback };
}

module.exports = { generateFreeLayout, verifyPage, applyProposal };
