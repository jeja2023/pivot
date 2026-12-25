'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const JSZip = require('jszip');
const sharp = require('sharp');

const { listThemes, getTheme } = require('../server/services/presentations/themes');
const { MVP_LAYOUT_TYPES, buildSmartLayout } = require('../server/services/presentations/smart-layouts');
const { listIconIds, hasIcon, iconSvgMarkup, iconPngBuffer } = require('../server/services/presentations/presentation-icons');
const { PATTERN_TYPES, MAX_PATTERN_OPACITY, patternSvgFragment, renderOpaqueBackgroundPng } = require('../server/services/presentations/presentation-patterns');
const { listBuiltInTemplates } = require('../server/services/presentations/presentation-templates');
const { normalizePresentation } = require('../server/services/presentations/presentation-schema');
const { renderPresentation } = require('../server/services/presentations/presentation-renderer');
const { verifyPptxExport } = require('../server/services/presentations/presentation-pptx-inspector');
const colors = require('../client/chat/presentation-colors');
const graphics = require('../client/chat/presentation-graphics');

test('Phase 2: 6 套精品主题均满足 WCAG 对比度且通过统一门面导出', () => {
    const themes = listThemes();
    assert.ok(themes.length >= 6);
    for (const id of ['executive-clean', 'institutional-report', 'learning-studio', 'consulting-slate', 'dark-tech', 'swiss-editorial']) {
        const theme = getTheme(id);
        assert.ok(theme, `缺少主题 ${id}`);
        assert.ok(colors.contrast(theme.palette.ink, theme.palette.surface) >= 4.5, `${id} 正文对比度不足`);
        assert.ok(colors.contrast(theme.palette.onPrimary, theme.palette.primary) >= 4.5, `${id} onPrimary 对比度不足`);
        assert.ok(colors.contrast(theme.palette.heroInk, theme.palette.heroBg) >= 4.5, `${id} hero 对比度不足`);
    }
    const builtIns = listBuiltInTemplates();
    const ids = new Set(builtIns.map(t => t.id));
    for (const id of ['executive-clean', 'institutional-report', 'learning-studio', 'consulting-slate', 'dark-tech', 'swiss-editorial']) {
        assert.ok(ids.has(id), `presentation-templates 门面应包含 ${id}`);
    }
    assert.equal(ids.has('business-blue'), false, '旧模板 business-blue 不应再出现在内置模板列表中');
    assert.equal(ids.has('forest-green'), false, '旧模板 forest-green 不应再出现在内置模板列表中');
});

test('Phase 2: 120 商业图标白名单加载、内联 SVG 与 4× 高 DPI 透明 PNG 栅格化', async () => {
    const ids = listIconIds();
    assert.ok(ids.length >= 120, `图标数量(${ids.length})应 >= 120`);
    assert.equal(hasIcon('trending-up'), true);
    assert.equal(hasIcon('../etc/passwd'), false);
    const svg = iconSvgMarkup('trending-up', { size: 48, color: '#0F3D5E' });
    assert.ok(svg.includes('<svg') && svg.includes('#0F3D5E'));
    const png = await iconPngBuffer('trending-up', { color: '#0F3D5E', pixelSize: 192 });
    const meta = await sharp(png).metadata();
    assert.equal(meta.width, 192);
    assert.equal(meta.height, 192);
    assert.equal(meta.hasAlpha, true);
});

test('Phase 2: 背景纹样不透明度 <= 0.08，PPTX 不透明预合成 PNG 不丢底色', async () => {
    assert.equal(MAX_PATTERN_OPACITY, 0.08);
    for (const pattern of PATTERN_TYPES) {
        const frag = patternSvgFragment(pattern, 1280, 720, { fill: '#0B1220', accent: '#38BDF8', idPrefix: 'test' });
        if (pattern === 'none') assert.equal(frag, '');
        else assert.ok(frag.includes('<'));
    }
    const bgPng = await renderOpaqueBackgroundPng({ width: 320, height: 180, fill: '#0B1220', pattern: 'aurora-glow', accent: '#38BDF8' });
    const meta = await sharp(bgPng).metadata();
    assert.equal(meta.hasAlpha, false, 'PPTX 背景预合成 PNG 必须是不透明的');
    const { data, info } = await sharp(bgPng).raw().toBuffer({ resolveWithObject: true });
    // 取角落像素确认深色底色没有变成纯白。
    const idx = 0;
    const r = data[idx], g = data[idx + 1], b = data[idx + 2];
    assert.ok(r < 80 && g < 80 && b < 100 && info.channels >= 3, `深色背景被意外刷白: rgb(${r},${g},${b})`);
});

test('Phase 2: Smart Layout 全部版式在 16:9 与 4:3 画幅均不越界', () => {
    const palette = {
        surface: '#FFFFFF', surfaceAlt: '#F4F6F9', tint: '#E8EFF6',
        primary: '#0F3D5E', secondary: '#2B6CB0', accent: '#D97706',
        ink: '#16202A', muted: '#52606D', rule: '#D9E2EC', onPrimary: '#FFFFFF',
        heroBg: '#0B253A', heroInk: '#F8FAFC', heroMuted: '#CBD5E1', heroRule: '#335C7A',
        chartPalette: ['#0F3D5E', '#2B6CB0', '#D97706']
    };
    for (const ratio of ['16:9', '4:3']) {
        const maxW = ratio === '4:3' ? 960 : 1280;
        const maxH = 720;
        for (const kind of MVP_LAYOUT_TYPES) {
            const layout = buildSmartLayout(kind, palette, { aspectRatio: ratio });
            assert.ok(layout.slots.length >= 1);
            for (const s of [...layout.slots, ...layout.decorations]) {
                assert.ok(s.x >= 0 && s.y >= 0, `${ratio}/${kind}/${s.id || s.role} 坐标为负`);
                assert.ok(s.width > 0 && s.height > 0, `${ratio}/${kind}/${s.id || s.role} 宽高无效`);
                assert.ok(s.x + s.width <= maxW + 1, `${ratio}/${kind}/${s.id || s.role} 右边界越界(${s.x + s.width} > ${maxW})`);
                assert.ok(s.y + s.height <= maxH + 1, `${ratio}/${kind}/${s.id || s.role} 下边界越界(${s.y + s.height} > ${maxH})`);
            }
        }
    }
});

test('Phase 2: IR 1.1 环形图、水平堆积柱形图、背景纹样、iconId 与 scrim 导出并通过 verifyPptxExport', async () => {
    const png1x1 = await sharp({ create: { width: 80, height: 60, channels: 4, background: { r: 24, g: 90, b: 160, alpha: 1 } } }).png().toBuffer();
    const doc = normalizePresentation({
        title: 'IR 1.1 全特性导出验证',
        slides: [
            {
                id: 's1', layoutId: 'title-content',
                background: { fill: '#0B1220', pattern: 'aurora-glow' },
                evidenceBadge: { status: 'partial', notes: ['待补充二季度明细'] },
                elements: [
                    { id: 't1', type: 'text', x: 80, y: 40, width: 800, height: 60, iconId: 'trending-up', content: { text: '水平堆积柱形图' }, style: { fontSize: 28, fontWeight: 700, color: '#F8FAFC' } },
                    {
                        id: 'ch1', type: 'chart', x: 80, y: 140, width: 700, height: 420,
                        chartType: 'bar', title: '区域销量',
                        data: { columns: ['区域', '线上', '线下'], rows: [['华东', 120, 80], ['华南', 90, 60]] },
                        options: { showLegend: true, showLabels: true, barOrientation: 'horizontal', stacked: true }
                    },
                    {
                        id: 'img1', type: 'image', x: 820, y: 140, width: 380, height: 280,
                        assetRef: 'artifact-cas://11112222333344441111222233334444',
                        fit: 'cover', cropX: 30, cropY: 70, scrim: 0.45
                    }
                ]
            },
            {
                id: 's2', layoutId: 'title-content',
                background: { fill: '#FFFFFF', pattern: 'dot-matrix' },
                elements: [
                    { id: 't2', type: 'text', x: 80, y: 40, width: 600, height: 60, content: { text: '环形图验证' }, style: { fontSize: 28, fontWeight: 700, color: '#0F3D5E' } },
                    {
                        id: 'ch2', type: 'chart', x: 80, y: 140, width: 520, height: 420,
                        chartType: 'doughnut', title: '占比',
                        data: { columns: ['类别', '数值'], rows: [['核心产品', 65], ['新业务', 35]] },
                        options: { showLabels: true }
                    }
                ]
            }
        ]
    });

    const svgChart = graphics.chartSvg(doc.slides[0].elements[1], 700, 420);
    assert.ok(svgChart.includes('<svg'));
    const assetResolver = async () => ({ buffer: png1x1, mimeType: 'image/png' });
    const pptx = await renderPresentation(doc, 'pptx', { assetResolver });
    const inspected = await verifyPptxExport(pptx.buffer, doc);
    assert.equal(inspected.status, 'passed', JSON.stringify(inspected.issues));

    const zip = await JSZip.loadAsync(pptx.buffer);
    const slide1Xml = await zip.file('ppt/slides/slide1.xml').async('string');
    assert.ok(slide1Xml.includes('pivotTemplate_icon_trending-up__t1'), 'PPTX 应包含独立图标图片装饰对象');

    const chart1Xml = await zip.file('ppt/charts/chart1.xml').async('string');
    assert.ok(chart1Xml.includes('barDir val="bar"'), '水平柱形图 barDir 应为 bar');
    assert.ok(chart1Xml.includes('grouping val="stacked"'), '堆积柱形图 grouping 应为 stacked');

    const html = await renderPresentation(doc, 'html', { assetResolver });
    assert.ok(html.buffer.length < 48 * 1024 * 1024, 'HTML 导出体积应在安全预算内');
});

test('Phase 2: 30 页带纹样离线 HTML 导出体积远低于 48MB', async () => {
    const slides = Array.from({ length: 30 }, (_, idx) => ({
        id: `s_${idx + 1}`,
        layoutId: 'title-content',
        background: { fill: idx % 2 === 0 ? '#FFFFFF' : '#F4F7FA', pattern: PATTERN_TYPES[(idx % (PATTERN_TYPES.length - 1)) + 1] },
        elements: [
            { id: `t_${idx + 1}`, type: 'text', x: 80, y: 60, width: 900, height: 70, content: { text: `第 ${idx + 1} 页：业务进展` }, style: { fontSize: 30, fontWeight: 700, color: '#0F3D5E' } },
            { id: `b_${idx + 1}`, type: 'text', x: 80, y: 160, width: 1080, height: 420, content: { text: '本页展示核心结论与执行指标，复用轻量 SVG 纹样定义以控制离线单文件体积。' }, style: { fontSize: 22, color: '#16202A' } }
        ]
    }));
    const doc = normalizePresentation({ title: '30 页 HTML 体积测试', slides });
    const html = await renderPresentation(doc, 'html');
    assert.ok(html.buffer.length < 5 * 1024 * 1024, `30 页 HTML(${html.buffer.length}) 应远低于 5MB`);
});
