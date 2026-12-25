'use strict';

const crypto = require('node:crypto');
const { canonicalJson } = require('../canonical-json');
const { normalizePresentation } = require('./presentation-schema');
const { createSyncTextMetrics } = require('./presentation-text-metrics');
const { analyzePresentationSemantics } = require('./presentation-semantics');
const { hasSensitiveContent } = require('../long-term-memory/memory-utils');
const { contrast: contrastRatio, textBackground } = require('../../../client/chat/presentation-colors');

// 真正缺失素材、渲染损坏或涉密风险的检查项不允许人工核验忽略；其余版式、测量、
// 可读性、提示及视觉复核误报项允许用户在人工核验无误后标记处理（绑定目标内容摘要，
// 目标对象修改后自动失效并重新提示）。
const NON_DISMISSABLE_ISSUE_CODES = new Set([
    'IMAGE_MISSING',
    'MEDIA_MISSING',
    'ATTACHMENT_MISSING',
    'DIAGRAM_INVALID',
    'RENDER_FAILED',
    'RENDER_DIMENSION_MISMATCH',
    'RENDER_OUTPUT_INVALID',
    'PRODUCTION_ASSET_MISSING',
    'PRODUCTION_NATIVE_EXPORT_FAILED',
    'PRODUCTION_VISUAL_PENDING',
    'PRODUCTION_OFFICE_PENDING',
    'SENSITIVE_CONTENT',
    'SENSITIVE_NOTES'
]);

function makeIssueKey(issue = {}) {
    return `${String(issue.code || '')}::${String(issue.slideId || '')}::${String(issue.elementId || '')}`;
}

function isIssueDismissable(issue = {}) {
    const code = String(issue.code || '');
    return Boolean(code) && !NON_DISMISSABLE_ISSUE_CODES.has(code);
}

function elementFingerprint(element = {}) {
    return {
        id: element.id,
        type: element.type,
        x: element.x,
        y: element.y,
        width: element.width,
        height: element.height,
        rotation: element.rotation,
        visible: element.visible,
        locked: element.locked,
        content: element.content,
        style: element.style,
        items: element.items,
        columns: element.columns,
        rows: element.rows,
        title: element.title,
        data: element.data,
        options: element.options,
        transition: element.transition,
        animation: element.animation,
        sourceRefs: element.sourceRefs,
        assetRef: element.assetRef
    };
}

function issueTargetDigest(presentation, issue = {}) {
    const slide = issue.slideId ? presentation.slides.find(item => item.id === issue.slideId) : null;
    let payload;
    if (slide && issue.elementId) {
        const targetIds = String(issue.elementId).split(',').map(id => id.trim()).filter(Boolean);
        const targets = slide.elements.filter(element => targetIds.includes(element.id)).map(elementFingerprint);
        payload = { slideId: slide.id, background: slide.background, elements: targets };
    } else if (slide) {
        payload = {
            slideId: slide.id,
            background: slide.background,
            transition: slide.transition,
            sourceRefs: slide.sourceRefs,
            elements: slide.elements.map(elementFingerprint)
        };
    } else {
        payload = { title: presentation.title, aspectRatio: presentation.aspectRatio, slides: presentation.slides.length };
    }
    return crypto.createHash('sha256').update(canonicalJson(payload)).digest('hex').slice(0, 16);
}

function applyIssueAcknowledgements(presentationInput, rawIssues = []) {
    const presentation = normalizePresentation(presentationInput);
    const acks = new Map((presentation.metadata?.issueAcknowledgements || []).map(item => [item.key, item]));
    const active = [];
    const acknowledged = [];
    for (const issue of rawIssues) {
        const key = makeIssueKey(issue);
        const targetDigest = issue.targetDigest || issueTargetDigest(presentation, issue);
        const dismissable = isIssueDismissable(issue);
        const enriched = { ...issue, key, targetDigest, dismissable };
        const ack = dismissable ? acks.get(key) : null;
        if (ack && ack.targetDigest === targetDigest) {
            acknowledged.push({
                ...enriched,
                acknowledgement: {
                    reason: ack.reason || '人工核验无误',
                    verifiedAt: ack.verifiedAt || '',
                    verifiedBy: ack.verifiedBy || '',
                    targetDigest: ack.targetDigest
                }
            });
        } else {
            active.push(enriched);
        }
    }
    const blocking = active.filter(issue => issue.level === 'blocking').length;
    const warnings = active.filter(issue => issue.level === 'warning').length;
    const info = active.length - blocking - warnings;
    return {
        issues: active,
        acknowledgedIssues: acknowledged,
        blocking,
        warnings,
        info,
        acknowledged: acknowledged.length,
        status: blocking ? 'blocked' : warnings ? 'warning' : 'passed'
    };
}

// 记忆治理规则覆盖常见凭据与证件格式；演示场景再补充中文字段标签，
// 避免“密码：***”这类面向展示的文本因 Unicode 单词边界而漏报。
const PRESENTATION_SENSITIVE_LABEL_RE = /(?:密码|密钥|令牌|访问令牌|授权码|API\s*(?:密钥|Key)|身份证(?:号)?|银行卡(?:号)?|手机号|手机号码)\s*[:：=]/i;
const SYSTEM_FONT_FAMILIES = new Set([
    'microsoft yahei', '微软雅黑', 'noto sans sc', 'noto sans cjk sc', 'source han sans sc', '思源黑体',
    'source han serif sc', '思源宋体', 'pingfang sc', '苹方', 'hiragino sans gb', 'simhei', '黑体',
    'simsun', '宋体', 'kaiti', '楷体', 'fangsong', '仿宋', 'dengxian', '等线', 'wenquanyi micro hei',
    'arial', 'helvetica', 'times new roman', 'calibri', 'cambria', 'georgia', 'inter', 'sans-serif', 'serif'
]);
const PLACEHOLDER_RE = /\b(?:xxx|todo|tbd)\b|请填写|待补充|待完善|示例文本|(?:[\[【]\s*(?:xxx|todo|tbd|请填写|待补充|待完善|占位|此处填写|填入|输入)[^\]】]{0,24}[\]】])/i;

function hasKnownFont(element, presentation) {
    const family = String(element.style?.fontFamily || '').trim().toLowerCase();
    if (!family || SYSTEM_FONT_FAMILIES.has(family)) return true;
    const fontAssets = presentation.theme?.fontAssets || {};
    return Object.values(fontAssets).some(Boolean) && [presentation.theme?.fonts?.heading, presentation.theme?.fonts?.body].map(value => String(value || '').trim().toLowerCase()).includes(family);
}

function hasPresentationSensitiveContent(value) {
    const text = String(value || '');
    return hasSensitiveContent(text) || PRESENTATION_SENSITIVE_LABEL_RE.test(text);
}

function sourceHasEvidence(source) {
    return Boolean(String(source?.digest || '').trim() || String(source?.locator || '').trim() || String(source?.excerpt || '').trim());
}

function makeIssue(level, code, slideId, elementId, message, suggestion) {
    return { level, code, slideId, elementId: elementId || null, message, suggestion: suggestion || '' };
}

function overlapArea(a, b) {
    const width = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
    const height = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
    return width * height;
}

function estimatedTextLines(element, metrics) {
    if (metrics?.lines) {
        return Math.max(1, metrics.lines(element).length);
    }
    const text = String(element.content?.text || '');
    const charsPerLine = Math.max(4, Math.floor(element.width / Math.max(1, element.style.fontSize * 0.58)));
    return text.split('\n').reduce((total, line) => total + Math.max(1, Math.ceil(line.length / charsPerLine)), 0);
}

function runPresentationValidation(input, options = {}) {
    const presentation = normalizePresentation(input);
    const metrics = options.metrics || createSyncTextMetrics(presentation);
    const issues = [];
    const sourcesById = new Map(presentation.sources.map(source => [source.id, source]));
    presentation.slides.forEach(slide => {
        if (!slide.elements.length) {
            issues.push(makeIssue('warning', 'EMPTY_SLIDE', slide.id, null, '页面为空。', '请添加内容或删除该页面。'));
        }
        const visible = slide.elements.filter(element => element.visible);
        const textElements = visible.filter(element => element.type === 'text');
        const hasTitle = textElements.some(element => element.style.fontSize >= 24 && String(element.content.text || '').trim());
        if (slide.type !== 'cover' && !hasTitle) {
            issues.push(makeIssue('info', 'TITLE_MISSING', slide.id, null, '页面缺少明显标题。', '建议添加标题以便观众理解当前页面重点。'));
        }
        const slideSourceRefs = new Set([...slide.sourceRefs, ...visible.flatMap(element => element.sourceRefs || [])]);
        if (presentation.sources.length && !slideSourceRefs.size) {
            issues.push(makeIssue('warning', 'SOURCE_ATTRIBUTION_MISSING', slide.id, null, '页面使用了材料来源但没有保留页面或元素级来源引用。', '请将关键结论、数字或摘录关联到对应来源。'));
        }
        slideSourceRefs.forEach(sourceId => {
            const source = sourcesById.get(sourceId);
            if (source && !sourceHasEvidence(source)) {
                issues.push(makeIssue('info', 'SOURCE_EVIDENCE_MISSING', slide.id, null, `来源“${source.title}”缺少定位、内容摘要或证据摘录。`, '请补充来源定位或重新从原始材料生成，以便后续核验和 AI 改写继续使用该证据。'));
            }
        });
        if (slide.transition?.type && slide.transition.type !== 'none' && slide.transition.durationMs > 5000) {
            issues.push(makeIssue('warning', 'TRANSITION_TOO_LONG', slide.id, null, '页面转场时间过长。', '建议将转场控制在 5 秒以内。'));
        }
        visible.forEach(element => {
            if (element.type === 'text') {
                const lines = estimatedTextLines(element, metrics);
                const requiredHeight = lines * element.style.fontSize * element.style.lineHeight + element.style.padding * 2;
                if (requiredHeight > element.height + 2) {
                    issues.push(makeIssue('blocking', 'TEXT_OVERFLOW', slide.id, element.id, '文本可能超出文本框边界。', '请缩短文本、增加文本框高度或减小字号。'));
                }
                if (element.style.fontSize < 12) {
                    issues.push(makeIssue('warning', 'TEXT_TOO_SMALL', slide.id, element.id, '字号低于 12px，可读性较弱。', '建议将正文字号调整到 16px 以上。'));
                }
                if (PLACEHOLDER_RE.test(String(element.content.text || ''))) {
                    issues.push(makeIssue('warning', 'PLACEHOLDER_REMAINS', slide.id, element.id, '页面仍包含待替换占位内容。', '请在导出前补全占位内容。'));
                }
                if (!slide.background.imageAssetRef && contrastRatio(element.style.color, textBackground(slide, element)) < (element.style.fontSize >= 24 ? 3 : 4.5)) {
                    issues.push(makeIssue('warning', 'LOW_CONTRAST', slide.id, element.id, '文字与背景对比度不足。', '请调整文字颜色或背景色以增强可读性。'));
                }
                if (!hasKnownFont(element, presentation)) {
                    issues.push(makeIssue('warning', 'FONT_FALLBACK_RISK', slide.id, element.id, '当前字体没有受控字体素材或已知系统回退，导出后可能发生版式变化。', '请改用主题字体，或将该字体作为受控字体素材上传并绑定到主题。'));
                }
            }
            if (element.type === 'image' && !element.assetRef) {
                issues.push(makeIssue('blocking', 'IMAGE_MISSING', slide.id, element.id, '图片素材缺失。', '请重新上传或替换图片。'));
            }
            if (element.type === 'image' && element.intrinsicWidth && element.intrinsicHeight && (element.intrinsicWidth < 800 || element.intrinsicHeight < 450)) {
                issues.push(makeIssue('warning', 'IMAGE_LOW_RESOLUTION', slide.id, element.id, '图片分辨率偏低，可能影响投屏或导出清晰度。', '建议替换为至少 800×450 像素的原图。'));
            }
            if (['chart', 'table'].includes(element.type) && presentation.sources.length && !((element.sourceRefs || []).length || (slide.sourceRefs || []).length)) {
                issues.push(makeIssue('warning', 'DATA_SOURCE_MISSING', slide.id, element.id, '数据表或图表未关联来源，无法核对数据结论。', '请关联数据集或材料来源后再导出。'));
            }
            if (element.type === 'media' && !element.assetRef) {
                issues.push(makeIssue('blocking', 'MEDIA_MISSING', slide.id, element.id, '音视频素材缺失。', '请重新上传或替换媒体。'));
            }
            if (element.type === 'attachment' && !element.assetRef) {
                issues.push(makeIssue('blocking', 'ATTACHMENT_MISSING', slide.id, element.id, '附件素材缺失。', '请重新上传或替换附件。'));
            }
            if (element.type === 'diagram' && (element.items || []).length < 2) {
                issues.push(makeIssue('blocking', 'DIAGRAM_INVALID', slide.id, element.id, '图示节点不足。', '请至少保留两个图示节点。'));
            }
            if (element.animation?.type !== 'none' && element.animation.durationMs > 5000) {
                issues.push(makeIssue('warning', 'ANIMATION_TOO_LONG', slide.id, element.id, '元素动画时间过长，可能影响演示节奏。', '建议将单个元素动画控制在 5 秒以内。'));
            }
            const contentText = element.type === 'text'
                ? element.content?.text
                : element.type === 'table' ? [element.columns, ...element.rows].flat().join('\n') : '';
            if (contentText && hasPresentationSensitiveContent(contentText)) {
                issues.push(makeIssue('warning', 'SENSITIVE_CONTENT', slide.id, element.id, '页面可能包含敏感信息。', '请在导出或共享前人工核对并删除不应展示的内容。'));
            }
        });
        if (slide.speakerNotes && hasPresentationSensitiveContent(slide.speakerNotes)) {
            issues.push(makeIssue('warning', 'SENSITIVE_NOTES', slide.id, null, '演讲者备注可能包含敏感信息。', '请在导出含备注的文件前人工核对。'));
        }
        for (let first = 0; first < visible.length; first += 1) {
            for (let second = first + 1; second < visible.length; second += 1) {
                const a = visible[first];
                const b = visible[second];
                if (a.type === 'shape' && a.zIndex < b.zIndex) continue;
                const area = overlapArea(a, b);
                const smaller = Math.min(a.width * a.height, b.width * b.height);
                if (smaller > 0 && area / smaller > 0.45) {
                    issues.push(makeIssue('warning', 'ELEMENT_OVERLAP', slide.id, `${a.id},${b.id}`, '两个页面元素存在大面积重叠。', '请检查是否需要调整元素位置或层级。'));
                }
            }
        }
        if (textElements.reduce((count, element) => count + String(element.content.text || '').length, 0) > 1800) {
            issues.push(makeIssue('warning', 'CONTENT_DENSE', slide.id, null, '页面文字较多，可能不适合现场演示。', '建议提炼为要点或拆分为两页。'));
        }
    });
    const semantics = analyzePresentationSemantics(presentation);
    issues.push(...semantics.issues);
    const filtered = applyIssueAcknowledgements(presentation, issues);
    return {
        status: filtered.status,
        summary: { slides: presentation.slides.length, blocking: filtered.blocking, warnings: filtered.warnings, info: filtered.info, acknowledged: filtered.acknowledged },
        issues: filtered.issues,
        acknowledgedIssues: filtered.acknowledgedIssues,
        semantics
    };
}

module.exports = {
    NON_DISMISSABLE_ISSUE_CODES,
    makeIssueKey,
    isIssueDismissable,
    issueTargetDigest,
    applyIssueAcknowledgements,
    runPresentationValidation
};
