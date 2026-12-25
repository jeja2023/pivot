'use strict';

const fs = require('node:fs');
const JSZip = require('jszip');
const { defaultPresentation, normalizePresentation } = require('../server/services/presentations/presentation-schema');
const { getBuiltInTemplate } = require('../server/services/presentations/presentation-templates');
const { renderPresentation } = require('../server/services/presentations/presentation-renderer');
const { verifyPptxExport } = require('../server/services/presentations/presentation-pptx-inspector');
const { getTheme, toLegacyEditorialPalette } = require('../server/services/presentations/themes');
const { MVP_LAYOUT_TYPES, buildSmartLayout } = require('../server/services/presentations/smart-layouts');

const MATRIX_THEMES = Object.freeze([
    'executive-clean',
    'institutional-report',
    'learning-studio',
    'consulting-slate',
    'dark-tech',
    'swiss-editorial'
]);
const MATRIX_ASPECT_RATIOS = Object.freeze(['16:9', '4:3']);

const OFFICE_CLIENTS = Object.freeze({
    powerpoint: ['C:/Program Files/Microsoft Office/root/Office16/POWERPNT.EXE', 'C:/Program Files (x86)/Microsoft Office/root/Office16/POWERPNT.EXE'],
    wps: ['C:/Program Files/WPS Office/ksolaunch.exe', 'C:/Program Files (x86)/WPS Office/ksolaunch.exe'],
    libreoffice: ['C:/Program Files/LibreOffice/program/soffice.exe', 'C:/Program Files (x86)/LibreOffice/program/soffice.exe']
});

function firstExisting(candidates) { return candidates.find(file => fs.existsSync(file)) || ''; }
function detectOfficeClients() {
    return Object.fromEntries(Object.entries(OFFICE_CLIENTS).map(([name, paths]) => [name, { installed: Boolean(firstExisting(paths)), executable: firstExisting(paths) }]));
}

function buildMatrixDeck(themeId, aspectRatio) {
    const theme = getTheme(themeId);
    const palette = toLegacyEditorialPalette(theme);
    const width = aspectRatio === '4:3' ? 960 : 1280;
    const height = 720;
    const slides = MVP_LAYOUT_TYPES.map((layoutKind, index) => {
        const built = buildSmartLayout(layoutKind, palette, { aspectRatio, coverVariant: palette.coverVariant });
        const isHero = ['cover', 'section', 'quote', 'summary', 'closing-cta'].includes(layoutKind);
        const elements = [];
        let z = 1;
        for (const dec of built.decorations || []) {
            elements.push({ ...dec, id: `pivotTemplate_m_${index}_${dec.id}`, zIndex: z++, visible: true, locked: true });
        }
        for (const slot of built.slots || []) {
            if (slot.kind === 'chart') {
                elements.push({
                    id: `chart_${index}_${slot.role}`, type: 'chart', chartType: 'bar', title: `${theme.name} 指标趋势`,
                    x: slot.x, y: slot.y, width: slot.width, height: slot.height, zIndex: z++, visible: true, locked: false,
                    data: { columns: ['季度', '增速'], rows: [['Q1', 28], ['Q2', 42], ['Q3', 55]] },
                    options: { showLegend: false, showLabels: true, barOrientation: index % 2 ? 'horizontal' : 'vertical', stacked: false }
                });
            } else if (slot.kind === 'table') {
                elements.push({
                    id: `table_${index}_${slot.role}`, type: 'table',
                    x: slot.x, y: slot.y, width: slot.width, height: slot.height, zIndex: z++, visible: true, locked: false,
                    columns: ['模块', '目标', '状态'], rows: [['视觉', '6主题', '已完成'], ['版式', '12版式', '已完成']],
                    style: { headerFill: palette.primary, headerColor: palette.onPrimary, cellFill: palette.surface, cellColor: palette.ink, borderColor: palette.rule, fontSize: 13 }
                });
            } else if (slot.kind === 'diagram') {
                elements.push({
                    id: `diagram_${index}_${slot.role}`, type: 'diagram', diagramType: 'process',
                    x: slot.x, y: slot.y, width: slot.width, height: slot.height, zIndex: z++, visible: true, locked: false,
                    items: ['策划', '排版', '交付'],
                    style: { fill: palette.tint, stroke: palette.primary, textColor: palette.ink, fontSize: 15 }
                });
            } else {
                elements.push({
                    id: `txt_${index}_${slot.role}`, type: 'text',
                    x: slot.x, y: slot.y, width: slot.width, height: slot.height, zIndex: z++, visible: true, locked: false,
                    ...(index === 1 && slot.role === 'title' ? { iconId: 'trending-up' } : {}),
                    content: { text: `${theme.name} · ${layoutKind} · ${slot.role}` },
                    style: slot.style || { fontFamily: 'Noto Sans SC', fontSize: 18, fontWeight: 400, color: isHero ? palette.heroInk : palette.ink }
                });
            }
        }
        return {
            id: `slide_${index + 1}`,
            index,
            layoutId: `design-${layoutKind}`,
            background: { fill: built.background?.fill || (isHero ? palette.heroBg : palette.surface), pattern: built.background?.pattern || palette.backgroundPattern || 'none' },
            speakerNotes: `${theme.name} ${aspectRatio} ${layoutKind}`,
            transition: { type: 'fade', durationMs: 320, direction: '' },
            elements
        };
    });
    return normalizePresentation({
        title: `Office 矩阵验证 · ${theme.name} (${aspectRatio})`,
        aspectRatio,
        width,
        height,
        template: { id: theme.id, name: theme.name, version: 1 },
        theme: {
            name: theme.name,
            fonts: { heading: theme.typography.headingFont, body: theme.typography.bodyFont },
            colors: { primary: palette.primary, secondary: palette.secondary, accent: palette.accent, text: palette.ink, background: palette.surface },
            chartPalette: palette.chartPalette
        },
        slides
    });
}

async function verifyOfficePackage() {
    const presentation = defaultPresentation({ title: 'Office 兼容性矩阵', template: getBuiltInTemplate('executive-clean') });
    presentation.slides[0].speakerNotes = 'Office 验证备注';
    presentation.slides[0].transition = { type: 'fade', durationMs: 500 };
    presentation.slides[0].elements[0].animation = { type: 'fade', durationMs: 500, delayMs: 0, direction: '' };
    const rendered = await renderPresentation(presentation, 'pptx');
    const zip = await JSZip.loadAsync(rendered.buffer);
    const files = Object.keys(zip.files);
    const required = ['[Content_Types].xml', 'ppt/presentation.xml', 'ppt/slides/slide1.xml', 'ppt/notesSlides/notesSlide1.xml'];
    const missing = required.filter(item => !files.includes(item));
    const slide = await zip.file('ppt/slides/slide1.xml')?.async('string') || '';
    return {
        validZip: rendered.buffer.subarray(0, 2).toString() === 'PK',
        missing,
        hasNotes: files.includes('ppt/notesSlides/notesSlide1.xml'),
        hasTransition: /<p:transition\b/.test(slide),
        hasElementAnimation: /<p:timing>/.test(slide) && /name="pivotAnim_title"/.test(slide) && /filter="fade"/.test(slide),
        fileCount: files.length,
        byteSize: rendered.buffer.length
    };
}

async function verifyOfficeMatrix() {
    const results = [];
    for (const themeId of MATRIX_THEMES) {
        for (const aspectRatio of MATRIX_ASPECT_RATIOS) {
            const deck = buildMatrixDeck(themeId, aspectRatio);
            const rendered = await renderPresentation(deck, 'pptx');
            const inspection = await verifyPptxExport(rendered.buffer, deck);
            results.push({
                themeId,
                aspectRatio,
                slideCount: deck.slides.length,
                byteSize: rendered.buffer.length,
                status: inspection.status,
                issueCount: inspection.issues.length,
                issues: inspection.issues.slice(0, 5)
            });
        }
    }
    const failed = results.filter(item => item.status !== 'passed');
    return {
        totalCombinations: MATRIX_THEMES.length * MATRIX_ASPECT_RATIOS.length * MVP_LAYOUT_TYPES.length,
        decksChecked: results.length,
        passedDecks: results.length - failed.length,
        failedDecks: failed.length,
        results
    };
}

async function main() {
    const packageCheck = await verifyOfficePackage();
    const matrixCheck = await verifyOfficeMatrix();
    const clients = detectOfficeClients();
    const result = {
        packageCheck,
        matrixCheck,
        clients,
        manualChecklist: Object.fromEntries(Object.keys(clients).map(client => [client, ['打开导出的 PPTX', '检查中文文字/主题/图表/备注/转场', '编辑后另存并重新打开', '导出 PDF 检查版式']]))
    };
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    if (!packageCheck.validZip || packageCheck.missing.length || !packageCheck.hasElementAnimation || matrixCheck.failedDecks > 0) {
        process.exitCode = 1;
    }
}

if (require.main === module) main().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
module.exports = { detectOfficeClients, verifyOfficePackage, verifyOfficeMatrix, MATRIX_THEMES, MATRIX_ASPECT_RATIOS };
