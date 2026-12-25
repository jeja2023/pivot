'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const JSZip = require('jszip');
const { PDFDocument } = require('pdf-lib');

const { normalizePresentation } = require('../server/services/presentations/presentation-schema');
const { createTextMetrics, createSyncTextMetrics } = require('../server/services/presentations/presentation-text-metrics');
const { runPresentationValidation } = require('../server/services/presentations/presentation-validation');
const { applyTemplateLayoutLayers } = require('../server/services/presentations/presentation-template-reflow');
const { renderPresentation } = require('../server/services/presentations/presentation-renderer');
const { verifyPptxExport } = require('../server/services/presentations/presentation-pptx-inspector');
const { buildSlideLayoutVariants } = require('../server/services/presentations/presentation-layout-variants');
const colors = require('../client/chat/presentation-colors');
const { registerPresentationMasterRoutes } = require('../server/routes/apps/presentation-master');
const { registerPresentationNativeRoutes } = require('../server/routes/apps/presentation-native');

test('Phase 1: normalizeNumber 正确保留 null/空串/boolean 的默认值，image.cropX/Y 默认居中 50', () => {
    const doc = normalizePresentation({
        title: '数值边界测试',
        slides: [{
            id: 's1',
            layoutId: 'title-content',
            background: { fill: '#FFFFFF', opacity: null },
            elements: [
                {
                    id: 'img1',
                    type: 'image',
                    x: 100, y: 100, width: 400, height: 300,
                    assetRef: 'artifact-cas://0123456789abcdef0123456789abcdef',
                    opacity: '',
                    cropX: undefined,
                    cropY: false
                }
            ]
        }]
    });
    assert.equal(doc.slides[0].background.opacity, 1);
    const img = doc.slides[0].elements[0];
    assert.equal(img.opacity, 1);
    assert.equal(img.cropX, 50);
    assert.equal(img.cropY, 50);
});

test('Phase 1: fontkit 可变字体粗体精确测量与同步校验兼容', async () => {
    const metrics = await createTextMetrics({});
    assert.equal(metrics.measured, true);
    const regular = metrics.measure('Pivot 2026年Q4经营复盘', 24, 'Noto Sans SC', 400);
    const bold = metrics.measure('Pivot 2026年Q4经营复盘', 24, 'Noto Sans SC', 700);
    assert.ok(bold > regular, `粗体宽度(${bold})应大于常规字重宽度(${regular})`);

    const syncMetrics = createSyncTextMetrics({});
    assert.equal(syncMetrics.measured, true);

    const validation = runPresentationValidation({
        title: '字体白名单测试',
        slides: [{
            id: 's1',
            layoutId: 'title-content',
            elements: [{
                id: 't1', type: 'text', x: 80, y: 80, width: 600, height: 80,
                content: { text: '苹方与思源黑体校验' },
                style: { fontFamily: 'PingFang SC', fontSize: 24, color: '#1F2937' }
            }]
        }]
    });
    assert.equal(validation.issues.some(i => i.code === 'FONT_FALLBACK_RISK'), false);
});

test('Phase 1: presentation-template-reflow 普通保存不覆盖用户自定义背景', () => {
    const template = {
        definition: {
            theme: { colors: { background: '#FFFFFF', text: '#1F2937', primary: '#0F3D5E' }, fonts: { heading: 'Noto Sans SC', body: 'Noto Sans SC' } },
            masters: [{ id: 'm1', name: '默认', background: { fill: '#FFFFFF', imageAssetRef: '', opacity: 1 }, decorations: [] }],
            layouts: [{ id: 'title-content', name: '内容页', masterId: 'm1', placeholders: [], decorations: [] }]
        }
    };
    const content = normalizePresentation({
        title: '自定义背景保留测试',
        slides: [{
            id: 's1', layoutId: 'title-content',
            background: { fill: '#0F172A', imageAssetRef: '', opacity: 1 },
            elements: [{ id: 't1', type: 'text', x: 80, y: 80, width: 400, height: 60, content: { text: '深色背景文字' }, style: { fontSize: 24, color: '#F8FAFC' } }]
        }]
    });
    const saved = applyTemplateLayoutLayers(content, template, { reflow: false, recolor: false, templateChanged: false });
    assert.equal(saved.slides[0].background.fill, '#0F172A');

    const switched = applyTemplateLayoutLayers(content, template, { reflow: false, recolor: false, templateChanged: true });
    assert.equal(switched.slides[0].background.fill, '#FFFFFF');
});

test('Phase 1: PDF 长文本表格渲染保留完整内容不抛错，PPTX 动画节点位于 extLst 之前', async () => {
    const longCell = '这是一段用于验证PDF表格裁剪不会丢失文字流的长文本记录_KEEP_ME_END';
    const doc = normalizePresentation({
        title: '导出回归测试',
        slides: [{
            id: 's1', layoutId: 'title-content',
            transition: { type: 'fade', durationMs: 500 },
            elements: [
                {
                    id: 'title1', type: 'text', x: 80, y: 40, width: 800, height: 60,
                    content: { text: '表格与动画验证' },
                    style: { fontSize: 28, fontWeight: 700, color: '#0F3D5E' },
                    animation: { type: 'fade', durationMs: 400, delayMs: 0 }
                },
                {
                    id: 'tbl1', type: 'table', x: 80, y: 140, width: 700, height: 220,
                    columns: ['字段', '说明'],
                    rows: [['A', longCell], ['B', '第二行正常内容']],
                    style: { fontSize: 16, headerFill: '#0F3D5E', headerColor: '#FFFFFF', cellFill: '#FFFFFF', cellColor: '#1F2937', borderColor: '#CBD5E1' }
                }
            ]
        }]
    });

    const pdfResult = await renderPresentation(doc, 'pdf');
    assert.ok(pdfResult.buffer.length > 500);
    const loadedPdf = await PDFDocument.load(pdfResult.buffer);
    assert.equal(loadedPdf.getPageCount(), 1);

    const pptxResult = await renderPresentation(doc, 'pptx');
    const zip = await JSZip.loadAsync(pptxResult.buffer);
    const slideXml = await zip.file('ppt/slides/slide1.xml').async('string');
    const { DOMParser } = require('@xmldom/xmldom');
    const docXml = new DOMParser().parseFromString(slideXml, 'application/xml');
    const rootChildren = [...docXml.documentElement.childNodes].filter(n => n.nodeType === 1).map(n => n.nodeName);
    const transIdx = rootChildren.indexOf('p:transition');
    const timingIdx = rootChildren.indexOf('p:timing');
    const extIdx = rootChildren.indexOf('p:extLst');
    assert.ok(transIdx >= 0, '应存在 p:transition');
    assert.ok(timingIdx > transIdx, 'p:timing 应在 p:transition 之后');
    if (extIdx >= 0) {
        assert.ok(timingIdx < extIdx, 'p:timing 必须在顶层 p:extLst 之前');
    }
    const inspected = await verifyPptxExport(pptxResult.buffer, doc);
    assert.equal(inspected.status, 'passed');
});

test('Phase 1: presentation-colors 安全处理非法/短 hex，layout-variants 在 4:3 画幅无越界或负宽度', () => {
    const ratio = colors.contrast('#fff', 'not-a-color');
    assert.ok(Number.isFinite(ratio) && ratio >= 1);

    const slide = {
        id: 's1',
        elements: [
            { id: 't0', type: 'text', x: 80, y: 50, width: 800, height: 60, style: { fontSize: 32 }, locked: false, visible: true },
            { id: 'c1', type: 'text', x: 80, y: 150, width: 300, height: 100, style: { fontSize: 18 }, locked: false, visible: true },
            { id: 'c2', type: 'text', x: 400, y: 150, width: 300, height: 100, style: { fontSize: 18 }, locked: false, visible: true },
            { id: 'c3', type: 'text', x: 80, y: 300, width: 300, height: 100, style: { fontSize: 18 }, locked: false, visible: true },
            { id: 'c4', type: 'text', x: 400, y: 300, width: 300, height: 100, style: { fontSize: 18 }, locked: false, visible: true }
        ]
    };
    const variants = buildSlideLayoutVariants(slide, { aspectRatio: '4:3' });
    for (const variant of variants) {
        for (const el of variant.slide.elements) {
            assert.ok(el.width > 0, `${variant.id}:${el.id} 宽度必须大于 0`);
            assert.ok(el.x + el.width <= 960, `${variant.id}:${el.id} 右边界超出 4:3 画幅`);
        }
    }
});

test('Phase 1: outline/ 与 legacy/ 独立加载，零 master/runtime 依赖', () => {
    const dirs = ['outline', 'legacy'];
    for (const dir of dirs) {
        const fullDir = path.join(__dirname, '..', 'server', 'services', 'presentations', dir);
        for (const file of fs.readdirSync(fullDir).filter(name => name.endsWith('.js'))) {
            const content = fs.readFileSync(path.join(fullDir, file), 'utf8');
            assert.equal(/require\(['"][^'"]*master\/runtime['"]\)/.test(content), false, `${dir}/${file} 不应引用 master/runtime`);
        }
    }
});

test('Phase 1: 旧版写入口全部返回 410，Zip Bomb 防护生效', async () => {
    const routes = new Map();
    const fakeRouter = {
        get: () => {},
        post: (routePath, ...handlers) => routes.set(`POST ${routePath}`, handlers.at(-1)),
        put: () => {},
        patch: () => {},
        delete: () => {}
    };
    const passthrough = { authMiddleware: (_r, _s, n) => n(), asyncHandler: fn => fn, writeLog: () => {}, runAiRequest: () => {}, requestAbortSignal: () => ({ signal: new AbortController().signal, cleanup: () => {} }) };
    registerPresentationMasterRoutes(fakeRouter, passthrough);
    registerPresentationNativeRoutes(fakeRouter, passthrough);

    for (const key of [
        'POST /apps/presentations/master/tasks',
        'POST /apps/presentations/master/outlines/:planId/produce',
        'POST /apps/presentations/native/jobs',
        'POST /apps/presentations/native/documents/:id/remote-sessions'
    ]) {
        let statusCode = 0;
        let payload = null;
        const res = { status: code => { statusCode = code; return res; }, json: data => { payload = data; return res; } };
        routes.get(key)({}, res);
        assert.equal(statusCode, 410, `${key} 应返回 410`);
        assert.ok(payload?.code);
    }

    const zip = new JSZip();
    for (let i = 0; i < 2005; i++) zip.file(`f_${i}.txt`, 'x');
    const bombBuffer = await zip.generateAsync({ type: 'nodebuffer' });
    const inspected = await verifyPptxExport(bombBuffer, { slides: [] });
    assert.equal(inspected.status, 'blocked');
    assert.ok(inspected.issues.some(i => i.code === 'EXPORT_PACKAGE_INVALID'));
});
