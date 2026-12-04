'use strict';

const { createTextMetrics, wrapByWidth } = require('../presentation-text-metrics');
const { error } = require('./runtime');
const { minimumBodyPx, compositionFor } = require('./outline-visual-contract');

const FONT = 'Noto Sans CJK SC';
const OUTLINE_LAYOUT_REVISION = 'ai-template-v7';
const { outlineChartSvg } = require('./outline-chart');
const DECLARED_TYPOGRAPHY = {
    caption: 14,
    footer: 16,
    label: 18,
    card_body: 20,
    card_title: 22,
    subtitle: 24,
    body: 28,
    section_title: 36,
    title: 44,
    split_title: 48,
    statement_title: 56,
    hero_stat: 64
};
const skins = {
    'swiss-minimal': ['#FFFFFF', '#17324D', '#17614A'],
    'data-journalism': ['#FFFFFF', '#15374A', '#176971'],
    'editorial': ['#FFF8EC', '#29221D', '#9A3D2A'],
    'photo-editorial': ['#F8F6F1', '#262A35', '#9C4228'],
    'dark-tech': ['#101C31', '#FFFFFF', '#63DACA'],
    'blueprint': ['#EEF5FF', '#192F5D', '#2159A9'],
    'paper-cut': ['#FFF9EF', '#243B3A', '#24735C'],
    'soft-rounded': ['#F5F4FC', '#28254B', '#5B459B'],
    'sketch-notes': ['#FFFCEE', '#23354F', '#336C61'],
    custom: ['#FFFFFF', '#20324B', '#365E88']
};

function designFromSpec(spec) {
    const readStylePreference = name => new RegExp('\\*\\*' + name + '\\*\\*:[ \\t]*([^\\r\\n]+)', 'u').exec(spec)?.[1]?.trim();
    const visualStyle = readStylePreference('Preferred Visual Style') || 'swiss-minimal';
    const mode = readStylePreference('Preferred Mode') || 'briefing';
    const [defaultBg, defaultText, defaultAccent] = skins[visualStyle] || skins.custom;
    const palette = spec.split(/^### Fallback Color Scheme[ \t]*\r?\n/mu)[1]?.split(/^#{1,6} /mu)[0] || '';
    const colors = Object.fromEntries([...palette.matchAll(/^\|\s*([a-z_]+)\s*\|\s*(#[0-9a-f]{6})\s*\|/gimu)]
        .map(([, role, color]) => [role.toLowerCase(), color.toUpperCase()]));
    const templateColors = colors.background && colors.body_text ? [colors.background, colors.body_text, colors.accent || colors.primary]
        : [colors.field, colors.ink, colors.focus];
    const [bg, text, accent] = templateColors.every(Boolean) ? templateColors : [defaultBg, defaultText, defaultAccent];
    return { visualStyle, mode, bg, text, accent, palette: colors, revision: OUTLINE_LAYOUT_REVISION, modeBehavior: readStylePreference('Mode Behavior'),
        visualStyleBehavior: readStylePreference('Visual Style Behavior') };
}

const escapeXml = value => String(value).replace(/[&<>"']/gu, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'
})[character]);
const specValue = value => String(value || '').replace(/[|<>`\[\]]/gu, ' ').replace(/\s+/gu, ' ').trim();
const number = page => String(page).padStart(2, '0');
const slidePath = (project, page) => project + '/svg_output/P' + number(page) + '.svg';

function composition(page, design, variant) {
    const hint = page.layoutHint || '';
    const mode = design.revision ? design.mode : '';
    const keynote = mode === 'narrative' && design.visualStyle === 'editorial';
    const opening = page.page === 1 || /cover|section|封面|章节/iu.test(hint);
    const sparse = page.points.length <= 2;
    const role = compositionFor(page, design.totalPages);
    if (role === 'comparison' && page.points.length >= 2) {
        return { kind: 'grid', titleX: 92, titleY: 68, titleWidth: 1094, titleSize: 44, x: 92, width: 1094, keynote };
    }
    if (['process', 'grid'].includes(role) && page.points.length >= 2 && page.points.length <= 3) {
        return { kind: 'sequence', titleX: 92, titleY: 72, titleWidth: 1094, titleSize: 44, x: 92, width: 1094, keynote: false };
    }
    if (role === 'ending' || role === 'cover' && design.totalPages && !['narrative', 'showcase'].includes(mode)) {
        return { kind: 'statement', titleX: 124, titleY: role === 'ending' ? 204 : 144, titleWidth: 970, titleSize: 56,
            x: 124, width: 970, keynote };
    }
    if (variant < 2 && opening && sparse && ['narrative', 'showcase'].includes(mode)) {
        return { kind: 'statement', titleX: 124, titleY: 171, titleWidth: 970, titleSize: 56, x: 124, width: 970, keynote };
    }
    if (variant === 0 && page.points.length && page.points.length <= 4 && (role === 'statement' || keynote || mode === 'showcase')) {
        return { kind: 'split', titleX: 96, titleY: 155, titleWidth: 425, titleSize: 48, x: 575, width: 609, keynote };
    }
    const comparison = /compar|column|two|对比|双栏/iu.test(hint);
    const columns = variant === 0 && (comparison && page.points.length >= 2
        || page.points.length >= 3 && (/card|卡片/iu.test(hint) || Boolean(mode) && page.points.length >= 4));
    return { kind: columns ? 'grid' : mode === 'instructional' ? 'steps' : 'linear', titleX: 92, titleY: 54,
        titleWidth: 1094, titleSize: variant ? 42 : 44, x: 92, width: 1094, keynote };
}

function projectFiles(plan, design) {
    const title = specValue(plan.title);
    const audience = specValue(plan.productionProfile?.audience) || '文稿受众';
    const objective = specValue(plan.productionProfile?.purpose) || title;
    const outline = plan.pages.map(page => {
        const heading = specValue(page.title);
        const content = specValue(page.points.join('。')) || heading;
        return [
            '#### Slide ' + number(page.page) + ' - ' + heading,
            '- **Audience move**: ' + (specValue(page.purpose) || '了解本页内容'),
            '- **Relationships**: none',
            '- **Title**: ' + heading,
            '- **Core message**: ' + heading,
            '- **Content**: ' + content
        ].join('\n');
    }).join('\n\n');
    const spec = [
        '<!-- ppt-master-schema: design-spec/v1 -->', '# ' + title + ' - Design Spec',
        '## I. Project Information', '| Item | Value |', '| --- | --- |',
        '| Page Count | ' + plan.pages.length + ' |', '| Project Name | ' + title + ' |',
        '| Speaker Notes | enabled |', '| Custom Animations | disabled |', '| Narration Audio | disabled |',
        '## II. Canvas Specification', '| Property | Value |', '| --- | --- |',
        '| Format | PPT 16:9 |', '| Dimensions | 1280x720 |', '| viewBox | 0 0 1280 720 |',
        '## III. Visual Theme', [specValue(plan.template.name), design.visualStyle, specValue(design.themeName), specValue(plan.productionProfile?.style)].filter(Boolean).join('，'),
        '## IV. Typography System', FONT + '，正文最低 ' + minimumBodyPx(plan.productionProfile) + ' px，页脚与标注 14 / 16 px。',
        '## V. Layout Principles', '按所选风格的沟通方式组织封面、重点陈述、分栏或步骤页，按确认页序保留可编辑文字。',
        '## VI. Icon Usage Specification', '无。', '## VIII. Image Resource List', '无。',
        '## IX. Content Outline', '### Part 1 - 确认大纲', outline, '## X. Speaker Notes Requirements', '按页保存确认过的要点、讲解提示和材料出处。'
    ].join('\n') + '\n';
    const lock = [
        '<!-- ppt-master-schema: spec-lock/v1 -->', '# 执行锁',
        '## canvas', '- viewBox: 0 0 1280 720', '- format: PPT 16:9',
        '## communication', '- primary_language: zh-CN', '- audience: ' + audience, '- objective: ' + objective,
        '- core_message: ' + title, '- consumption_mode: presentation',
        '## mode', '- mode: ' + design.mode,
        ...(design.mode === 'custom' ? ['- mode_behavior: ' + (specValue(design.modeBehavior) || '保持已确认的演示页序和标题。')] : []),
        '## visual_style', '- visual_style: ' + design.visualStyle,
        ...(design.visualStyle === 'custom' ? ['- visual_style_behavior: ' + (specValue(design.visualStyleBehavior) || '使用固定标题区和正文区。')] : []),
        '## colors', '- bg: ' + design.bg, '- primary: ' + (design.primary || design.text), '- accent: ' + design.accent, '- text: ' + design.text,
        '## typography', '- font_family: ' + FONT, '- title_family: ' + FONT, '- body_family: ' + FONT,
        ...Object.entries(DECLARED_TYPOGRAPHY).map(([role, size]) => `- ${role}: ${size}`),
        '## icons', '- library: none', '- inventory: none',
        '## page_rhythm', ...plan.pages.map(page => '- P' + number(page.page) + ': anchor'),
        '## pptx_structure', '- mode: flat', '## forbidden',
        '- `mask`, `<style>`, `class`, external CSS, `<foreignObject>`, `textPath`, `@font-face`, `<animate*>`, `<set>`, `<script>` / event attributes, `<iframe>`',
        '- HTML named entities in text'
    ].join('\n') + '\n';
    return { 'design_spec.md': spec, 'spec_lock.md': lock };
}

async function createPageRenderer(design) {
    const metrics = await createTextMetrics();
    function lines(text, width, size) {
        return wrapByWidth(text, width * 0.95, value => metrics.measure(value, size, FONT));
    }
    function textObject(textLines, x, y, width, height, size, bold = false) {
        // 定位 tspan 会在导出阶段展开降级；单行文本可直接保留固定的 PowerPoint 文本框。
        const content = textLines.length === 1 ? escapeXml(textLines[0]) : textLines.map((line, index) =>
            `<tspan x="${x}" dy="${index ? Math.ceil(size * 1.25) : 0}">${escapeXml(line)}</tspan>`).join('');
        return `<text x="${x}" y="${y + size}" fill="${design.text}" font-size="${size}" data-pptx-frame="${x} ${y} ${width} ${height}" data-pptx-text-baseline="metrics-v1"${bold ? ' font-weight="bold"' : ''}>${content}</text>`;
    }
    const isDarkBg = /^#[0-9A-F]{6}$/iu.test(design.bg || '')
        && parseInt(design.bg.slice(1, 3), 16) * 0.299 + parseInt(design.bg.slice(3, 5), 16) * 0.587 + parseInt(design.bg.slice(5, 7), 16) * 0.114 < 96;
    const cardFill = design.palette?.surface || (isDarkBg ? '#16243D' : '#F8FAFC');
    const cardStroke = design.palette?.border || (isDarkBg ? '#263B5E' : '#E2E8F0');
    return function render(page, variant) {
        const layout = page.chart
            ? { kind: 'evidence', titleX: 92, titleY: 56, titleWidth: 1094, titleSize: 44, x: 92, width: 1094, keynote: true }
            : composition(page, design, variant);
        const { titleX, titleY, titleWidth, x, width, keynote } = layout;
        const fontAtLeast = value => Object.values(DECLARED_TYPOGRAPHY).find(size => size >= value);
        const minimum = minimumBodyPx(design.productionProfile);
        const titleSize = fontAtLeast(Math.max(layout.titleSize, minimum + 4));
        const bodySize = fontAtLeast(Math.max(minimum, (page.chart ? [24, 22, 20] : [28, 24, 22])[variant]));
        const title = lines(page.title, titleWidth - 4, titleSize);
        const titleHeight = Math.ceil(title.length * titleSize * 1.25) + 12;
        const top = layout.kind === 'split' ? titleY : titleY + titleHeight + 34;
        const horizontal = layout.kind === 'sequence';
        const useColumns = layout.kind === 'grid' || horizontal;
        const count = horizontal ? page.points.length : 2;
        const gap = horizontal ? 24 : 50;
        const columnWidth = useColumns ? Math.floor((width - gap * (count - 1)) / count) : width;
        const split = horizontal ? 1 : useColumns ? Math.ceil(page.points.length / 2) : page.points.length;
        const offsets = Array(count).fill(top);
        const points = page.points.map((point, index) => {
            const column = useColumns ? Math.floor(index / split) : 0;
            const marker = useColumns ? 24 : keynote ? 0 : 24;
            const body = lines(point, columnWidth - marker - 12, bodySize);
            const boxHeight = Math.ceil(body.length * bodySize * 1.25) + (useColumns ? 14 : 8);
            const y = offsets[column], left = x + column * (columnWidth + gap);
            offsets[column] += boxHeight + (variant ? 7 : 12);
            const cardRect = keynote ? '' : `<rect id="point-card-${index + 1}" x="${left}" y="${y}" width="${columnWidth}" height="${boxHeight}" rx="8" fill="${cardFill}" stroke="${cardStroke}" stroke-width="1" data-pptx-role="decoration"/>`;
            const mark = marker ? `<rect id="point-mark-${index + 1}" x="${left}" y="${y + (useColumns ? 4 : 6)}" width="5" height="${Math.max(12, boxHeight - (useColumns ? 8 : 12))}" rx="2" fill="${design.accent}" data-pptx-role="decoration"/>` : '';
            return `<g id="point-${index + 1}" data-pptx-bounds="${left} ${y} ${columnWidth} ${boxHeight}">${cardRect}${mark}${textObject(body, left + marker, y, columnWidth - marker, boxHeight, bodySize)}</g>`;
        });
        if (top > 600 || titleY + titleHeight > 640 || offsets.some(y => y > 652)) {
            throw error('本页内容超出可读版式容量，请调整大纲或拆页。', 'PPT_MASTER_OUTLINE_LAYOUT_OVERFLOW', 422);
        }
        const chartTop = Math.max(216, offsets[0] + 10);
        const chart = page.chart ? outlineChartSvg(page, design, { x: 92, y: chartTop, width: 1094, height: 660 - chartTop }) : '';
        const header = `<g id="heading" data-pptx-bounds="${titleX} ${titleY} ${titleWidth} ${titleHeight}">${textObject(title, titleX, titleY, titleWidth, titleHeight, titleSize, true)}</g>`;
        const splitRule = layout.kind === 'split' ? `<rect id="split-rule" x="548" y="${titleY}" width="2" height="${Math.max(44, offsets[0] - top - 12)}" fill="${design.accent}" data-pptx-role="decoration"/>` : '';
        const footer = keynote ? '' : `<rect id="footer-rule" x="92" y="668" width="1094" height="1" fill="${design.accent}" data-pptx-role="decoration"/>
<g id="page-number" data-pptx-bounds="1148 680 38 28">${textObject([number(page.page)], 1148, 680, 38, 28, 16)}</g>`;
        return `<svg xmlns="http://www.w3.org/2000/svg" id="${escapeXml(page.id)}" width="1280" height="720" viewBox="0 0 1280 720" lang="zh-CN" font-family="${FONT}" data-pptx-page-role="content" data-outline-composition="${layout.kind}">
<rect id="background" x="0" y="0" width="1280" height="720" fill="${design.bg}" data-pptx-role="background"/>
<rect id="header-rule" x="${titleX}" y="${titleY - 20}" width="${layout.kind === 'statement' ? 120 : 60}" height="5" fill="${design.accent}" data-pptx-role="decoration"/>
${header}
${splitRule}
${points.join('\n')}
${chart}
${footer}
</svg>`;
    };
}

module.exports = { OUTLINE_LAYOUT_REVISION, DECLARED_TYPOGRAPHY, designFromSpec, projectFiles, createPageRenderer, slidePath };
