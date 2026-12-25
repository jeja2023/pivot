'use strict';

/**
 * 演示文稿 IR 1.0 契约。
 *
 * 该文件是 PPT 编辑器、AI 和导出器之间唯一允许交换的文稿格式。它刻意不
 * 接受 HTML、任意 CSS、外部 URL 或 data URI，以保证文稿可审计、可复现，
 * 并且不会把浏览器输入直接变成服务端渲染指令。
 */
const crypto = require('crypto');
const { canonicalJson } = require('../canonical-json');
const { readTypedEnv } = require('../../config/env-registry');
const { MAX_SOURCE_EXCERPT_CHARS, normalizeEvidenceSlices } = require('./presentation-evidence');
const { normalizeSlideIntent, normalizeClaims, normalizeProductionProfile } = require('./presentation-semantics');
const geometry = require('./presentation-geometry');
const { normalizeXmlText } = require('./presentation-xml-text');

const PRESENTATION_IR_VERSION = '1.0';
const ASPECT_RATIOS = Object.freeze({
    '16:9': Object.freeze({ width: 1280, height: 720 }),
    '4:3': Object.freeze({ width: 960, height: 720 })
});
const ELEMENT_TYPES = Object.freeze(['text', 'image', 'shape', 'table', 'chart', 'media', 'diagram', 'attachment']);
const MEDIA_TYPES = Object.freeze(['audio', 'video']);
const TRANSITION_TYPES = Object.freeze(['none', 'fade', 'push', 'wipe', 'split', 'cover', 'uncover']);
const DIAGRAM_TYPES = Object.freeze(['process', 'cycle', 'hierarchy', 'relationship', 'pyramid', 'funnel', 'matrix']);
const ANIMATION_TYPES = Object.freeze(['none', 'fade', 'zoom', 'wipe', 'fly']);
const CHART_TYPES = Object.freeze(['bar', 'line', 'area', 'pie', 'doughnut', 'radar']);
const PATTERN_TYPES = Object.freeze(['none', 'subtle-grid', 'dot-matrix', 'diagonal-lines', 'aurora-glow', 'corner-arcs']);
const BAR_ORIENTATIONS = Object.freeze(['vertical', 'horizontal']);
const EVIDENCE_BADGE_STATUSES = Object.freeze(['verified', 'partial', 'user_asserted']);
const EMPHASIS_MODES = Object.freeze(['light', 'tint', 'dark']);
const SHAPE_TYPES = Object.freeze(geometry.list());
const ALIGNMENTS = Object.freeze(['left', 'center', 'right', 'justify']);
const V_ALIGNMENTS = Object.freeze(['top', 'middle', 'bottom']);
const SLIDE_REVIEW_STATUSES = Object.freeze(['draft', 'approved']);
const MAX_SLIDES = 100;
const MAX_ELEMENTS_PER_SLIDE = 100;
const MAX_TEXT_LENGTH = 16000;
const MAX_TABLE_ROWS = 100;
const MAX_TABLE_COLUMNS = 20;
const MAX_CHART_ROWS = 500;
const MAX_SOURCES = 500;
const MAX_DOCUMENT_BYTES = readTypedEnv('PIVOT_PRESENTATION_MAX_BYTES');
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
const CAS_REF_PATTERN = /^artifact-cas:\/\/[0-9a-f]{16,64}$/;
const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

function presentationError(message, status = 400, code = 'PRESENTATION_INVALID') {
    const error = new Error(message);
    error.status = status;
    error.statusCode = status;
    error.code = code;
    error.expose = true;
    return error;
}

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeId(value, label = '标识') {
    const id = String(value || '').trim();
    if (!ID_PATTERN.test(id)) throw presentationError(`${label}无效。`, 400, 'PRESENTATION_ID_INVALID');
    return id;
}

function normalizeBoundedText(value, fallback, maxLength, label, { trim = true, allowEmpty = false } = {}) {
    let text = normalizeXmlText(value).replace(/\r\n?/g, '\n');
    if (trim) text = text.trim();
    if (!text && !allowEmpty) text = normalizeXmlText(fallback).trim();
    if (text.length > maxLength) throw presentationError(`${label}超过长度上限。`, 413, 'PRESENTATION_TEXT_TOO_LARGE');
    return text;
}

function normalizeNumber(value, fallback, min, max, label) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') return fallback;
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    if (number < min || number > max) throw presentationError(`${label}超出允许范围。`, 400, 'PRESENTATION_NUMBER_INVALID');
    return Math.round(number * 100) / 100;
}

function normalizeColor(value, fallback = '') {
    const color = String(value ?? fallback).trim();
    if (!color) return '';
    if (!COLOR_PATTERN.test(color)) throw presentationError('颜色必须使用 #RRGGBB 格式。', 400, 'PRESENTATION_COLOR_INVALID');
    return color.toUpperCase();
}

function normalizeBoolean(value, fallback = false) {
    return value === undefined ? fallback : Boolean(value);
}

function normalizeStringArray(value, maxItems, maxLength, label) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw presentationError(`${label}必须是数组。`);
    if (value.length > maxItems) throw presentationError(`${label}数量超过上限。`, 413, 'PRESENTATION_ARRAY_TOO_LARGE');
    return value.map(item => normalizeBoundedText(item, '', maxLength, label, { allowEmpty: false }));
}

function normalizeAnimation(input = {}) {
    const source = isPlainObject(input) ? input : {};
    const type = String(source.type || 'none');
    if (!ANIMATION_TYPES.includes(type)) throw presentationError('不支持的元素动画类型。', 400, 'PRESENTATION_ANIMATION_INVALID');
    return { type, durationMs: type === 'none' ? 0 : normalizeNumber(source.durationMs ?? source.duration_ms, 500, 100, 10000, '动画时长'), delayMs: type === 'none' ? 0 : normalizeNumber(source.delayMs ?? source.delay_ms, 0, 0, 10000, '动画延迟'), direction: normalizeBoundedText(source.direction, '', 24, '动画方向', { allowEmpty: true }) };
}

const MAX_ISSUE_ACKNOWLEDGEMENTS = 200;

function normalizeIssueAcknowledgements(input) {
    if (!Array.isArray(input) || !input.length) return [];
    const seen = new Set();
    const result = [];
    for (const entry of input.slice(0, MAX_ISSUE_ACKNOWLEDGEMENTS)) {
        if (!isPlainObject(entry)) continue;
        const code = normalizeBoundedText(entry.code, '', 64, '检查项编码', { allowEmpty: true });
        if (!code) continue;
        const slideId = normalizeBoundedText(entry.slideId, '', 96, '检查项页码标识', { allowEmpty: true });
        const elementId = normalizeBoundedText(entry.elementId, '', 220, '检查项元素标识', { allowEmpty: true });
        const key = `${code}::${slideId}::${elementId}`;
        if (seen.has(key)) continue;
        const targetDigest = normalizeBoundedText(entry.targetDigest, '', 64, '检查项内容摘要', { allowEmpty: true });
        if (!targetDigest) continue;
        seen.add(key);
        result.push({
            key,
            code,
            slideId,
            elementId,
            targetDigest,
            reason: normalizeBoundedText(entry.reason, '人工核验无误', 300, '人工核验说明'),
            verifiedAt: normalizeBoundedText(entry.verifiedAt, '', 64, '人工核验时间', { allowEmpty: true }),
            verifiedBy: normalizeBoundedText(entry.verifiedBy, '', 96, '人工核验人', { allowEmpty: true })
        });
    }
    return result;
}

function normalizeSlideReview(input = {}) {
    const source = isPlainObject(input) ? input : {};
    const status = String(source.status || 'draft');
    if (!SLIDE_REVIEW_STATUSES.includes(status)) throw presentationError('页面审核状态无效。', 400, 'PRESENTATION_SLIDE_REVIEW_INVALID');
    return {
        status,
        approvedAt: status === 'approved' ? normalizeBoundedText(source.approvedAt, '', 64, '页面批准时间', { allowEmpty: true }) : '',
        approvedBy: status === 'approved' ? normalizeBoundedText(source.approvedBy, '', 96, '页面批准人', { allowEmpty: true }) : ''
    };
}

function normalizeBounds(input = {}, canvas = ASPECT_RATIOS['16:9']) {
    const x = normalizeNumber(input.x, 0, 0, canvas.width, '元素横坐标');
    const y = normalizeNumber(input.y, 0, 0, canvas.height, '元素纵坐标');
    const width = normalizeNumber(input.width, 100, 1, canvas.width, '元素宽度');
    const height = normalizeNumber(input.height, 60, 1, canvas.height, '元素高度');
    if (x + width > canvas.width + 0.01 || y + height > canvas.height + 0.01) {
        throw presentationError('元素不能超出页面边界。', 400, 'PRESENTATION_BOUNDS_INVALID');
    }
    return { x, y, width, height, rotation: normalizeNumber(input.rotation, 0, -360, 360, '元素旋转角度') };
}

function normalizeTextStyle(input = {}) {
    if (!isPlainObject(input)) throw presentationError('文本样式必须是对象。');
    const fontFamily = normalizeBoundedText(input.fontFamily, 'Microsoft YaHei', 120, '字体名称');
    const result = {
        fontFamily,
        fontSize: normalizeNumber(input.fontSize, 18, 6, 96, '字号'),
        fontWeight: normalizeNumber(input.fontWeight, 400, 100, 900, '字重'),
        color: normalizeColor(input.color, '#1F2937'),
        align: ALIGNMENTS.includes(String(input.align || 'left')) ? String(input.align || 'left') : 'left',
        verticalAlign: V_ALIGNMENTS.includes(String(input.verticalAlign || 'top')) ? String(input.verticalAlign || 'top') : 'top',
        lineHeight: normalizeNumber(input.lineHeight, 1.35, 0.8, 3, '行高'),
        italic: normalizeBoolean(input.italic),
        underline: normalizeBoolean(input.underline),
        bullet: normalizeBoolean(input.bullet),
        padding: normalizeNumber(input.padding, 0, 0, 80, '文本内边距')
    };
    return result;
}

function normalizeElement(input, canvas, index, { strictChartCategories = false } = {}) {
    if (!isPlainObject(input)) throw presentationError(`第 ${index + 1} 个元素必须是对象。`);
    const type = String(input.type || '').trim();
    if (!ELEMENT_TYPES.includes(type)) throw presentationError(`不支持的元素类型：${type || '空'}。`, 400, 'PRESENTATION_ELEMENT_TYPE_INVALID');
    const defaultZ = String(input.id || '').startsWith('pivotTemplate_')
        ? 1
        : ['text', 'image', 'chart', 'table', 'diagram', 'media', 'attachment'].includes(type)
            ? 10
            : index + 1;
    const base = {
        id: normalizeId(input.id || `element_${index + 1}`, '元素标识'),
        type,
        ...normalizeBounds(input, canvas),
        zIndex: normalizeNumber(input.zIndex, defaultZ, -1000, 1000, '元素层级'),
        groupId: input.groupId || input.group_id ? normalizeId(input.groupId || input.group_id, '元素组合标识') : '',
        locked: normalizeBoolean(input.locked),
        visible: normalizeBoolean(input.visible, true),
        sourceRefs: normalizeStringArray(input.sourceRefs, 50, 160, '元素来源引用'),
        ...(input.iconId && /^[a-z0-9][a-z0-9-]{0,47}$/.test(String(input.iconId).trim()) ? { iconId: String(input.iconId).trim() } : {}),
        animation: normalizeAnimation(input.animation)
    };
    if (type === 'text') {
        return {
            ...base,
            content: { text: normalizeBoundedText(input.content?.text ?? input.text, '', MAX_TEXT_LENGTH, '文本内容', { allowEmpty: true, trim: false }) },
            style: normalizeTextStyle(input.style || {})
        };
    }
    if (type === 'image') {
        const assetRef = String(input.assetRef ?? input.asset_ref ?? '').trim();
        if (!CAS_REF_PATTERN.test(assetRef)) {
            throw presentationError('图片必须引用当前租户受控的素材对象。', 400, 'PRESENTATION_ASSET_REF_INVALID');
        }
        return {
            ...base,
            assetRef,
            fit: ['cover', 'contain', 'stretch'].includes(String(input.fit || 'cover')) ? String(input.fit || 'cover') : 'cover',
            cropX: normalizeNumber(input.cropX ?? input.crop_x, 50, 0, 100, '图片水平焦点'),
            cropY: normalizeNumber(input.cropY ?? input.crop_y, 50, 0, 100, '图片垂直焦点'),
            scrim: normalizeNumber(input.scrim, 0, 0, 0.85, '图片遮罩强度'),
            opacity: normalizeNumber(input.opacity, 1, 0, 1, '图片透明度'),
            intrinsicWidth: normalizeNumber(input.intrinsicWidth ?? input.intrinsic_width, 0, 0, 100000, '图片像素宽度'),
            intrinsicHeight: normalizeNumber(input.intrinsicHeight ?? input.intrinsic_height, 0, 0, 100000, '图片像素高度'),
            alt: normalizeBoundedText(input.alt, '', 300, '图片替代文本', { allowEmpty: true })
        };
    }
    if (type === 'media') {
        const assetRef = String(input.assetRef ?? input.asset_ref ?? '').trim();
        if (!CAS_REF_PATTERN.test(assetRef)) throw presentationError('音视频必须引用当前租户受控的素材对象。', 400, 'PRESENTATION_ASSET_REF_INVALID');
        const posterAssetRef = String(input.posterAssetRef ?? input.poster_asset_ref ?? '').trim();
        if (posterAssetRef && !CAS_REF_PATTERN.test(posterAssetRef)) throw presentationError('媒体海报必须引用当前租户受控的素材对象。', 400, 'PRESENTATION_ASSET_REF_INVALID');
        const mediaType = String(input.mediaType || input.media_type || 'video');
        if (!MEDIA_TYPES.includes(mediaType)) throw presentationError('仅支持音频或视频媒体。', 400, 'PRESENTATION_MEDIA_TYPE_INVALID');
        return { ...base, mediaType, assetRef, posterAssetRef, autoPlay: normalizeBoolean(input.autoPlay ?? input.auto_play), loop: normalizeBoolean(input.loop), showControls: normalizeBoolean(input.showControls ?? input.show_controls, true), alt: normalizeBoundedText(input.alt, '', 300, '媒体替代文本', { allowEmpty: true }) };
    }
    if (type === 'attachment') {
        const assetRef = String(input.assetRef ?? input.asset_ref ?? '').trim();
        if (!CAS_REF_PATTERN.test(assetRef)) throw presentationError('附件必须引用当前租户受控的素材对象。', 400, 'PRESENTATION_ASSET_REF_INVALID');
        return { ...base, assetRef, filename: normalizeBoundedText(input.filename, '附件', 240, '附件名称'), description: normalizeBoundedText(input.description, '', 500, '附件说明', { allowEmpty: true }) };
    }
    if (type === 'diagram') {
        const diagramType = String(input.diagramType || input.diagram_type || 'process');
        if (!DIAGRAM_TYPES.includes(diagramType)) throw presentationError('不支持的图示类型。', 400, 'PRESENTATION_DIAGRAM_TYPE_INVALID');
        const graph = input.graph === undefined ? undefined : normalizeDiagramGraph(input.graph, diagramType);
        const items = graph ? graph.nodes.map(node => node.label) : normalizeStringArray(input.items, 12, 240, '图示节点');
        if (graph && input.items && JSON.stringify(input.items) !== JSON.stringify(items)) throw presentationError('图示节点文字与图结构不一致。', 400, 'PRESENTATION_DIAGRAM_INVALID');
        if (items.length < 2) throw presentationError('图示至少需要两个节点。', 400, 'PRESENTATION_DIAGRAM_INVALID');
        return { ...base, diagramType, items, ...(graph ? { graph } : {}), style: { fill: normalizeColor(input.style?.fill, '#EFF6FF'), stroke: normalizeColor(input.style?.stroke, '#2563EB'), textColor: normalizeColor(input.style?.textColor, '#1E3A8A'), fontSize: normalizeNumber(input.style?.fontSize, 16, 6, 48, '图示字号') } };
    }
    if (type === 'shape') {
        const shapeType = String(input.shapeType || 'rect');
        if (!SHAPE_TYPES.includes(shapeType)) throw presentationError('不支持的形状类型。', 400, 'PRESENTATION_SHAPE_INVALID');
        let adjustments;
        if (input.adjustments !== undefined) {
            if (!isPlainObject(input.adjustments) || Object.keys(input.adjustments).length > 12) throw presentationError('形状调整参数无效。', 400, 'PRESENTATION_SHAPE_INVALID');
            adjustments = {};
            const allowed = new Set(geometry.definition(shapeType).adjustments.map(item => item[0]));
            for (const [key, value] of Object.entries(input.adjustments)) {
                if (!allowed.has(key) || typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 2147483647) throw presentationError('形状调整参数不存在或数值无效。', 400, 'PRESENTATION_SHAPE_INVALID');
                adjustments[key] = Math.round(value);
            }
            try { geometry.shapeScene(shapeType, base.width, base.height, adjustments); }
            catch (_) { throw presentationError('当前形状参数无法形成有效几何。', 400, 'PRESENTATION_SHAPE_INVALID'); }
        }
        return {
            ...base,
            shapeType,
            ...(adjustments ? { adjustments } : {}),
            style: {
                fill: normalizeColor(input.style?.fill, '#FFFFFF'),
                stroke: normalizeColor(input.style?.stroke, '#CBD5E1'),
                strokeWidth: normalizeNumber(input.style?.strokeWidth, 1, 0, 20, '线条宽度'),
                opacity: normalizeNumber(input.style?.opacity, 1, 0, 1, '形状透明度'),
                radius: normalizeNumber(input.style?.radius, 12, 0, 100, '圆角半径')
            }
        };
    }
    if (type === 'table') {
        const columns = normalizeStringArray(input.columns, MAX_TABLE_COLUMNS, 200, '表格列');
        if (!columns.length) throw presentationError('表格至少需要一列。', 400, 'PRESENTATION_TABLE_INVALID');
        if (!Array.isArray(input.rows) || input.rows.length > MAX_TABLE_ROWS) throw presentationError('表格行数据无效或超过上限。', 400, 'PRESENTATION_TABLE_INVALID');
        const rows = input.rows.map((row, rowIndex) => {
            if (!Array.isArray(row) || row.length !== columns.length) throw presentationError(`表格第 ${rowIndex + 1} 行列数不匹配。`, 400, 'PRESENTATION_TABLE_INVALID');
            return row.map(cell => normalizeBoundedText(cell, '', 2000, '表格单元格', { allowEmpty: true, trim: false }));
        });
        return {
            ...base,
            columns,
            rows,
            style: {
                headerFill: normalizeColor(input.style?.headerFill, '#1769AA'),
                headerColor: normalizeColor(input.style?.headerColor, '#FFFFFF'),
                cellFill: normalizeColor(input.style?.cellFill, '#FFFFFF'),
                cellColor: normalizeColor(input.style?.cellColor, '#1F2937'),
                borderColor: normalizeColor(input.style?.borderColor, '#CBD5E1'),
                fontSize: normalizeNumber(input.style?.fontSize, 14, 6, 48, '表格字号')
            }
        };
    }
    const chartType = String(input.chartType || 'bar');
    if (!CHART_TYPES.includes(chartType)) throw presentationError('不支持的图表类型。', 400, 'PRESENTATION_CHART_INVALID');
    const columns = normalizeStringArray(input.data?.columns, 12, 100, '图表字段');
    if (columns.length < 2) throw presentationError('图表至少需要分类字段和数值字段。', 400, 'PRESENTATION_CHART_INVALID');
    if (!Array.isArray(input.data?.rows) || (strictChartCategories && !input.data.rows.length) || input.data.rows.length > MAX_CHART_ROWS) throw presentationError('图表至少需要一行数据，且不可超过上限。', 400, 'PRESENTATION_CHART_INVALID');
    const rows = input.data.rows.map((row, rowIndex) => {
        if (!Array.isArray(row) || row.length !== columns.length) throw presentationError(`图表第 ${rowIndex + 1} 行字段数不匹配。`, 400, 'PRESENTATION_CHART_INVALID');
        return row.map((value, cellIndex) => {
            if (cellIndex === 0) {
                const category = normalizeBoundedText(value, '', 160, '图表分类');
                if (strictChartCategories && !category) throw presentationError('请为每行图表数据填写分类名称。', 400, 'PRESENTATION_CHART_INVALID');
                return category;
            }
            if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) throw presentationError('图表数值不能为空或使用布尔值，请明确提供有效数值。', 400, 'PRESENTATION_CHART_INVALID');
            const number = Number(value);
            if (!Number.isFinite(number) || Math.abs(number) > 1e15) throw presentationError('图表数值必须是绝对值不超过10的15次方的有限数字，请按合适单位展示。', 400, 'PRESENTATION_CHART_INVALID');
            return number;
        });
    });
    if (['pie', 'doughnut'].includes(chartType) && (columns.length !== 2 || rows.some(row => row[1] < 0) || !rows.some(row => row[1] > 0))) throw presentationError('饼图或环形图需要单个非负数值序列且合计大于零；比较多条序列或负数请使用柱形图或折线图。', 400, 'PRESENTATION_CHART_INVALID');
    let metric;
    if (input.data.metric !== undefined) {
        const measure = normalizeBoundedText(input.data.metric?.measure, '', 24, '图表指标');
        const unit = normalizeBoundedText(input.data.metric?.unit, '', 12, '图表单位');
        if (!measure || !unit || columns.length !== 2 || columns[1] !== measure + '（' + unit + '）') {
            throw presentationError('图表指标、单位与系列名不一致，请核对数据。', 422, 'PRESENTATION_CHART_METRIC');
        }
        metric = { measure, unit, displayName: columns[1] };
    }
    return {
        ...base,
        chartType,
        title: normalizeBoundedText(input.title, '', 240, '图表标题', { allowEmpty: true }),
        data: { columns, rows, ...(metric ? { metric } : {}) },
        options: {
            showLegend: normalizeBoolean(input.options?.showLegend, columns.length > 2),
            showLabels: normalizeBoolean(input.options?.showLabels, false),
            labelFontSize: normalizeNumber(input.options?.labelFontSize, 14, 10, 32, '图表标注字号'),
            colors: normalizeStringArray(input.options?.colors, 12, 7, '图表颜色').map(color => normalizeColor(color)),
            ...(input.options?.barOrientation !== undefined && BAR_ORIENTATIONS.includes(String(input.options.barOrientation)) ? { barOrientation: String(input.options.barOrientation) } : {}),
            ...(input.options?.stacked !== undefined ? { stacked: normalizeBoolean(input.options.stacked, false) } : {}),
            ...(input.options?.background ? { background: normalizeColor(input.options.background, '#FFFFFF') } : {}),
            ...(input.options?.textColor ? { textColor: normalizeColor(input.options.textColor, '#475467') } : {}),
            ...(input.options?.gridColor ? { gridColor: normalizeColor(input.options.gridColor, '#E4E7EC') } : {})
        },
        binding: input.binding && isPlainObject(input.binding) ? {
            datasetId: normalizeBoundedText(input.binding.datasetId, '', 120, '数据集标识', { allowEmpty: true }),
            queryDigest: normalizeBoundedText(input.binding.queryDigest, '', 128, '查询摘要', { allowEmpty: true })
        } : undefined
    };
}

function normalizeAnalysisBinding(input) {
    if (!isPlainObject(input) || !/^art_[A-Za-z0-9_]{1,100}$/.test(String(input.artifactId || ''))
        || !Number.isSafeInteger(input.sourceVersion) || input.sourceVersion < 1) {
        throw presentationError('分析图表来源绑定无效，请从数据分析重新生成。', 400, 'PRESENTATION_ANALYSIS_BINDING_INVALID');
    }
    return { artifactId: input.artifactId, datasetId: normalizeId(input.datasetId, '分析数据集标识'), sourceVersion: input.sourceVersion };
}

function normalizeDiagramGraph(input, diagramType) {
    const invalid = message => presentationError(message, 400, 'PRESENTATION_DIAGRAM_GRAPH_INVALID');
    if (!isPlainObject(input) || !Array.isArray(input.nodes) || input.nodes.length < 2 || input.nodes.length > 30 || !Array.isArray(input.edges) || input.edges.length > 60) throw invalid('图结构须包含二至三十个节点和不超过六十条连接。');
    const ids = new Set(), edgeIds = new Set(), pairs = new Set();
    const nodes = input.nodes.map(node => {
        if (!isPlainObject(node)) throw invalid('图示节点必须是对象。');
        const id = normalizeId(node.id, '图示节点标识');
        if (ids.has(id)) throw invalid('图示节点标识重复。');
        ids.add(id);
        return { id, label: normalizeBoundedText(node.label, '', 240, '图示节点文字') };
    });
    const edges = input.edges.map((edge, index) => {
        if (!isPlainObject(edge)) throw invalid('图示连接必须是对象。');
        const id = normalizeId(edge.id || `edge_${index + 1}`, '图示连接标识'), from = normalizeId(edge.from, '起点'), to = normalizeId(edge.to, '终点');
        if (edgeIds.has(id) || !ids.has(from) || !ids.has(to) || from === to || pairs.has(`${from}:${to}`)) throw invalid('图示连接存在重复、缺失端点或自连接。');
        edgeIds.add(id); pairs.add(`${from}:${to}`);
        return { id, from, to, label: normalizeBoundedText(edge.label, '', 120, '连接文字', { allowEmpty: true }), directed: normalizeBoolean(edge.directed, true) };
    });
    if (diagramType === 'hierarchy') {
        const children = new Map(nodes.map(node => [node.id, []])), incoming = new Map(nodes.map(node => [node.id, 0]));
        edges.forEach(edge => { children.get(edge.from).push(edge.to); incoming.set(edge.to, incoming.get(edge.to) + 1); });
        const queue = nodes.filter(node => !incoming.get(node.id)).map(node => node.id);
        let visited = 0;
        while (queue.length) {
            const id = queue.shift(); visited++;
            children.get(id).forEach(next => { incoming.set(next, incoming.get(next) - 1); if (!incoming.get(next)) queue.push(next); });
        }
        if (visited !== nodes.length) throw invalid('层级图包含循环，请修正连接或改用关系图。');
    }
    return { nodes, edges };
}

function normalizeSlide(input, canvas, index, options) {
    if (!isPlainObject(input)) throw presentationError(`第 ${index + 1} 页必须是对象。`);
    if (!Array.isArray(input.elements)) throw presentationError(`第 ${index + 1} 页元素必须是数组。`);
    if (input.elements.length > MAX_ELEMENTS_PER_SLIDE) throw presentationError(`第 ${index + 1} 页元素数量超过上限。`, 413, 'PRESENTATION_ELEMENTS_TOO_LARGE');
    const ids = new Set();
    const elements = input.elements.map((element, elementIndex) => {
        const normalized = normalizeElement(element, canvas, elementIndex, options);
        if (ids.has(normalized.id)) throw presentationError(`第 ${index + 1} 页存在重复元素标识。`, 400, 'PRESENTATION_ELEMENT_ID_DUPLICATE');
        ids.add(normalized.id);
        return { normalized, elementIndex };
    }).sort((a, b) => a.normalized.zIndex - b.normalized.zIndex || a.elementIndex - b.elementIndex)
      .map(item => item.normalized);
    const transitionInput = input.transition && isPlainObject(input.transition) ? input.transition : {};
    const transitionType = String(transitionInput.type || 'none');
    if (!TRANSITION_TYPES.includes(transitionType)) throw presentationError('不支持的页面转场类型。', 400, 'PRESENTATION_TRANSITION_INVALID');
    const transition = { type: transitionType, durationMs: transitionType === 'none' ? 0 : normalizeNumber(transitionInput.durationMs ?? transitionInput.duration_ms, 500, 100, 10000, '转场时长'), direction: normalizeBoundedText(transitionInput.direction, '', 24, '转场方向', { allowEmpty: true }) };
    return {
        id: normalizeId(input.id || `slide_${index + 1}`, '页面标识'),
        index,
        type: normalizeBoundedText(input.type, 'content', 48, '页面类型'),
        layoutId: normalizeBoundedText(input.layoutId, 'title-content', 96, '布局标识'),
        sectionId: normalizeBoundedText(input.sectionId, '', 96, '章节标识', { allowEmpty: true }),
        background: {
            fill: normalizeColor(input.background?.fill, '#FFFFFF'),
            imageAssetRef: input.background?.imageAssetRef ? (() => {
                const ref = String(input.background.imageAssetRef).trim();
                if (!CAS_REF_PATTERN.test(ref)) throw presentationError('背景图片必须引用受控素材对象。', 400, 'PRESENTATION_ASSET_REF_INVALID');
                return ref;
            })() : '',
            opacity: normalizeNumber(input.background?.opacity, 1, 0, 1, '背景透明度'),
            ...(input.background?.pattern && PATTERN_TYPES.includes(String(input.background.pattern)) ? { pattern: String(input.background.pattern) } : {})
        },
        ...(input.evidenceBadge && isPlainObject(input.evidenceBadge) && EVIDENCE_BADGE_STATUSES.includes(String(input.evidenceBadge.status))
            ? { evidenceBadge: { status: String(input.evidenceBadge.status), notes: normalizeStringArray(input.evidenceBadge.notes, 12, 240, '证据提示') } }
            : {}),
        ...(EMPHASIS_MODES.includes(String(input.emphasis || '')) ? { emphasis: String(input.emphasis) } : {}),
        elements,
        speakerNotes: normalizeBoundedText(input.speakerNotes, '', 12000, '演讲者备注', { allowEmpty: true, trim: false }),
        sourceRefs: normalizeStringArray(input.sourceRefs, 100, 160, '页面来源引用'),
        ...(input.intent === undefined ? {} : { intent: normalizeSlideIntent(input.intent) }),
        ...(input.claims === undefined ? {} : { claims: normalizeClaims(input.claims) }),
        review: normalizeSlideReview(input.review || { status: input.reviewStatus, approvedAt: input.approvedAt, approvedBy: input.approvedBy }),
        transition
    };
}

function normalizeTheme(input = {}) {
    if (!isPlainObject(input)) throw presentationError('主题必须是对象。');
    return {
        name: normalizeBoundedText(input.name, '默认主题', 120, '主题名称'),
        colors: {
            primary: normalizeColor(input.colors?.primary, '#1769AA'),
            secondary: normalizeColor(input.colors?.secondary, '#5B8FF9'),
            accent: normalizeColor(input.colors?.accent, '#61DDAA'),
            text: normalizeColor(input.colors?.text, '#1F2937'),
            background: normalizeColor(input.colors?.background, '#F7F9FC')
        },
        fonts: {
            heading: normalizeBoundedText(input.fonts?.heading, 'Microsoft YaHei', 120, '标题字体'),
            body: normalizeBoundedText(input.fonts?.body, 'Microsoft YaHei', 120, '正文字体')
        },
        fontAssets: {
            heading: input.fontAssets?.heading ? (() => { const ref = String(input.fontAssets.heading).trim(); if (!CAS_REF_PATTERN.test(ref)) throw presentationError('标题字体必须引用受控字体素材。', 400, 'PRESENTATION_ASSET_REF_INVALID'); return ref; })() : '',
            body: input.fontAssets?.body ? (() => { const ref = String(input.fontAssets.body).trim(); if (!CAS_REF_PATTERN.test(ref)) throw presentationError('正文字体必须引用受控字体素材。', 400, 'PRESENTATION_ASSET_REF_INVALID'); return ref; })() : ''
        },
        chartPalette: normalizeStringArray(input.chartPalette, 12, 7, '图表色板').map(color => normalizeColor(color))
    };
}

function normalizeApprovedOutline(input = {}) {
    if (!isPlainObject(input)) return null;
    const outlineSource = isPlainObject(input.outline) ? input.outline : {};
    const rawSections = Array.isArray(outlineSource.outline)
        ? outlineSource.outline
        : (Array.isArray(outlineSource.sections) ? outlineSource.sections
            : Array.isArray(outlineSource.slides) ? [{ slides: outlineSource.slides }] : []);
    const sections = rawSections.slice(0, 30).map((section, sectionIndex) => {
        const rawSlides = Array.isArray(section?.slides) ? section.slides : [];
        return {
            section: normalizeBoundedText(section?.section, `第 ${sectionIndex + 1} 部分`, 120, '大纲章节'),
            slides: rawSlides.slice(0, MAX_SLIDES).map((slide, slideIndex) => ({
                title: normalizeBoundedText(slide?.title, `第 ${slideIndex + 1} 页`, 180, '大纲页面标题'),
                purpose: normalizeBoundedText(slide?.purpose, '', 1000, '大纲页面目的', { allowEmpty: true }),
                layoutHint: normalizeBoundedText(slide?.layoutHint, 'title-content', 96, '大纲布局提示'),
                keyPoints: normalizeStringArray(slide?.keyPoints, 12, 500, '大纲关键要点'),
                sourceRefs: normalizeStringArray(slide?.sourceRefs, 50, 160, '大纲来源引用')
            }))
        };
    }).filter(section => section.slides.length);
    const slideCount = sections.reduce((total, section) => total + section.slides.length, 0);
    if (!sections.length || slideCount > MAX_SLIDES) throw presentationError('已确认大纲必须包含 1 至 100 页。', 400, 'PRESENTATION_OUTLINE_INVALID');
    return {
        status: 'approved',
        approvalMethod: normalizeBoundedText(input.approvalMethod, 'interactive_outline_review', 64, '大纲确认方式'),
        approvedAt: normalizeBoundedText(input.approvedAt, '', 64, '大纲确认时间', { allowEmpty: true }),
        approvedBy: normalizeBoundedText(input.approvedBy, '', 96, '大纲确认人', { allowEmpty: true }),
        outlineDigest: normalizeBoundedText(input.outlineDigest, '', 160, '大纲摘要', { allowEmpty: true }),
        outline: {
            title: normalizeBoundedText(outlineSource.title, '未命名演示文稿', 160, '大纲标题'),
            sections
        }
    };
}

function normalizePresentation(input, options = {}) {
    if (!isPlainObject(input)) throw presentationError('演示文稿内容必须是对象。');
    const aspectRatio = String(input.aspectRatio || options.aspectRatio || '16:9');
    const canvas = ASPECT_RATIOS[aspectRatio];
    if (!canvas) throw presentationError('页面比例只支持 16:9 或 4:3。', 400, 'PRESENTATION_RATIO_INVALID');
    if (!Array.isArray(input.slides) || !input.slides.length) throw presentationError('演示文稿至少需要一页。');
    if (input.slides.length > MAX_SLIDES) throw presentationError(`演示文稿页数不能超过 ${MAX_SLIDES} 页。`, 413, 'PRESENTATION_SLIDES_TOO_LARGE');
    const slideIds = new Set();
    const slides = input.slides.map((slide, index) => {
        const normalized = normalizeSlide(slide, canvas, index, options);
        if (slideIds.has(normalized.id)) throw presentationError('演示文稿存在重复页面标识。', 400, 'PRESENTATION_SLIDE_ID_DUPLICATE');
        slideIds.add(normalized.id);
        return normalized;
    });
    const result = {
        schemaVersion: PRESENTATION_IR_VERSION,
        presentationId: input.presentationId ? normalizeId(input.presentationId, '演示文稿标识') : undefined,
        title: normalizeBoundedText(input.title, '未命名演示文稿', 160, '演示文稿名称'),
        aspectRatio,
        width: canvas.width,
        height: canvas.height,
        template: {
            id: normalizeBoundedText(input.template?.id, 'executive-clean', 96, '模板标识'),
            version: normalizeNumber(input.template?.version, 1, 1, 1000000, '模板版本'),
            snapshotDigest: normalizeBoundedText(input.template?.snapshotDigest, '', 160, '模板摘要', { allowEmpty: true })
        },
        theme: normalizeTheme(input.theme || {}),
        slides,
        sources: Array.isArray(input.sources) ? input.sources.slice(0, MAX_SOURCES).map((source, index) => {
            if (!isPlainObject(source)) throw presentationError(`第 ${index + 1} 个来源必须是对象。`);
            return {
                id: normalizeId(source.id || `source_${index + 1}`, '来源标识'),
                title: normalizeBoundedText(source.title, '未命名来源', 240, '来源标题'),
                type: normalizeBoundedText(source.type, 'material', 48, '来源类型'),
                locator: normalizeBoundedText(source.locator, '', 500, '来源定位', { allowEmpty: true }),
                digest: normalizeBoundedText(source.digest, '', 160, '来源摘要', { allowEmpty: true }),
                excerpt: normalizeBoundedText(source.excerpt, '', MAX_SOURCE_EXCERPT_CHARS, '来源证据摘录', { allowEmpty: true, trim: false }),
                excerptTruncated: normalizeBoolean(source.excerptTruncated ?? source.excerpt_truncated),
                ...(source.analysisBinding === undefined ? {} : { analysisBinding: normalizeAnalysisBinding(source.analysisBinding) }),
                ...(source.evidenceSlices === undefined ? {} : { evidenceSlices: normalizeEvidenceSlices(source.evidenceSlices, source.digest) })
            };
        }) : [],
        metadata: {
            aiGenerated: normalizeBoolean(input.metadata?.aiGenerated),
            designSkillVersion: normalizeBoundedText(input.metadata?.designSkillVersion, '', 32, '设计技能版本', { allowEmpty: true }),
            coverAssetRef: input.metadata?.coverAssetRef ? (() => { const ref = String(input.metadata.coverAssetRef).trim(); if (!CAS_REF_PATTERN.test(ref)) throw presentationError('封面图片必须引用受控素材对象。', 400, 'PRESENTATION_ASSET_REF_INVALID'); return ref; })() : '',
            ...(input.metadata?.creationMode === 'blank_canvas' ? { creationMode: 'blank_canvas' } : {}),
            language: normalizeBoundedText(input.metadata?.language, 'zh-CN', 24, '语言'),
            ...(input.metadata?.productionProfile === undefined ? {} : { productionProfile: normalizeProductionProfile(input.metadata.productionProfile) }),
            ...((() => {
                const acks = normalizeIssueAcknowledgements(input.metadata?.issueAcknowledgements);
                return acks.length ? { issueAcknowledgements: acks } : {};
            })()),
            updatedAt: normalizeBoundedText(input.metadata?.updatedAt, '', 64, '更新时间', { allowEmpty: true }),
            planApproval: input.metadata?.planApproval ? normalizeApprovedOutline(input.metadata.planApproval) : null
        }
    };
    const sourceIds = new Set();
    result.sources.forEach(source => {
        if (sourceIds.has(source.id)) throw presentationError('演示文稿存在重复来源标识。', 400, 'PRESENTATION_SOURCE_ID_DUPLICATE');
        sourceIds.add(source.id);
    });
    result.metadata.planApproval?.outline.sections.forEach(section => section.slides.forEach(slide => {
        slide.sourceRefs.forEach(ref => {
            if (ref && !sourceIds.has(ref)) throw presentationError(`大纲引用了不存在的来源：${ref}。`, 400, 'PRESENTATION_OUTLINE_SOURCE_REF_INVALID');
        });
    }));
    result.slides.forEach(slide => {
        [...slide.sourceRefs, ...slide.elements.flatMap(element => element.sourceRefs || []), ...(slide.claims || []).flatMap(claim => [...claim.sourceRefs, ...claim.evidence.map(item => item.sourceId)])].forEach(ref => {
            if (ref && !sourceIds.has(ref)) throw presentationError(`页面引用了不存在的来源：${ref}。`, 400, 'PRESENTATION_SOURCE_REF_INVALID');
        });
    });
    const serialized = JSON.stringify(result);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_DOCUMENT_BYTES) {
        throw presentationError('演示文稿内容超过大小上限，请减少页面、文字或内嵌数据。', 413, 'PRESENTATION_DOCUMENT_TOO_LARGE');
    }
    return result;
}

function defaultPresentation({ presentationId = '', title = '未命名演示文稿', template, aspectRatio = '16:9' } = {}) {
    const ratio = ASPECT_RATIOS[aspectRatio] ? aspectRatio : '16:9';
    const canvas = ASPECT_RATIOS[ratio];
    const theme = template?.theme || template?.definition?.theme || {};
    return normalizePresentation({
        presentationId: presentationId || undefined,
        title,
        aspectRatio: ratio,
        template: { id: template?.id || 'executive-clean', version: template?.version || 1, snapshotDigest: template?.snapshotDigest || '' },
        theme,
        slides: [{
            id: 'slide_1',
            type: 'cover',
            layoutId: 'cover',
            background: { fill: theme?.colors?.background || '#F7F9FC' },
            elements: [
                {
                    id: 'title', type: 'text', x: 88, y: Math.round(canvas.height * 0.28), width: canvas.width - 176, height: 96,
                    content: { text: title },
                    style: { fontFamily: theme?.fonts?.heading || 'Microsoft YaHei', fontSize: 40, fontWeight: 700, color: theme?.colors?.text || '#1F2937', align: 'center', verticalAlign: 'middle' }
                },
                {
                    id: 'subtitle', type: 'text', x: 160, y: Math.round(canvas.height * 0.48), width: canvas.width - 320, height: 48,
                    content: { text: '点击编辑副标题' },
                    style: { fontFamily: theme?.fonts?.body || 'Microsoft YaHei', fontSize: 20, color: theme?.colors?.primary || '#1769AA', align: 'center', verticalAlign: 'middle' }
                }
            ]
        }]
    });
}

function blankCanvasPresentation({ presentationId = '', title = '未命名演示文稿', template, aspectRatio = '16:9' } = {}) {
    const initial = defaultPresentation({ presentationId, title, template, aspectRatio });
    const slide = initial.slides[0];
    return normalizePresentation({
        ...initial,
        metadata: { ...(initial.metadata || {}), creationMode: 'blank_canvas' },
        slides: [{
            ...slide,
            type: 'content',
            layoutId: 'custom',
            background: { fill: initial.theme.colors.background },
            elements: []
        }]
    });
}

function validatePresentation(input, options = {}) {
    try {
        return { valid: true, errors: [], presentation: normalizePresentation(input, options) };
    } catch (error) {
        return { valid: false, errors: [error.message], presentation: null, code: error.code || 'PRESENTATION_INVALID' };
    }
}

function computePresentationDigest(presentation) {
    const canonical = normalizePresentation(presentation);
    return crypto.createHash('sha256').update(canonicalJson(canonical)).digest('hex');
}

function collectPresentationAssetRefs(presentation) {
    const checked = normalizePresentation(presentation);
    const refs = new Set();
    checked.slides.forEach(slide => {
        if (slide.background.imageAssetRef) refs.add(slide.background.imageAssetRef);
        if (checked.theme.fontAssets?.heading) refs.add(checked.theme.fontAssets.heading);
        if (checked.theme.fontAssets?.body) refs.add(checked.theme.fontAssets.body);
        if (checked.metadata?.coverAssetRef) refs.add(checked.metadata.coverAssetRef);
        slide.elements.forEach(element => {
            if (['image', 'media', 'attachment'].includes(element.type) && element.assetRef) refs.add(element.assetRef);
            if (element.type === 'media' && element.posterAssetRef) refs.add(element.posterAssetRef);
        });
    });
    return [...refs].sort();
}

module.exports = {
    CAS_REF_PATTERN,
    MAX_SLIDES,
    collectPresentationAssetRefs,
    computePresentationDigest,
    blankCanvasPresentation,
    defaultPresentation,
    normalizePresentation,
    presentationError,
    validatePresentation
};
