'use strict';

const { createTextMetrics, wrapByWidth } = require('../presentation-text-metrics');
const { contrast } = require('../../../../client/chat/presentation-colors');
const { error } = require('./runtime');
const { stylePalette } = require('../presentation-style-examples');
const { minimumBodyPx, compositionFor, toneFor } = require('./outline-visual-contract');

const FONT = 'Noto Sans CJK SC';
const OUTLINE_LAYOUT_REVISION = 'ai-template-v13';
const { outlineChartSvg } = require('./outline-chart');
const DECLARED_TYPOGRAPHY = {
    caption: 14,
    footer: 16,
    label: 18,
    card_body: 20,
    card_title: 22,
    subtitle: 24,
    body: 28,
    body_large: 32,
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

function designFromSpec(spec, templateId, profile) {
    const readStylePreference = name => new RegExp('\\*\\*' + name + '\\*\\*:[ \\t]*([^\\r\\n]+)', 'u').exec(spec)?.[1]?.trim();
    const visualStyle = readStylePreference('Preferred Visual Style') || 'swiss-minimal';
    const mode = readStylePreference('Preferred Mode') || 'briefing';
    const [defaultBg, defaultText, defaultAccent] = skins[visualStyle] || skins.custom;
    const palette = spec.split(/^### Fallback Color Scheme[ \t]*\r?\n/mu)[1]?.split(/^#{1,6} /mu)[0] || '';
    const colors = Object.fromEntries([...palette.matchAll(/^\|\s*([a-z_]+)\s*\|\s*(#[0-9a-f]{6})\s*\|/gimu)]
        .map(([, role, color]) => [role.toLowerCase(), color.toUpperCase()]));
    // 不同模板的色表角色名不同。逐项取值，避免缺一个强调色时连背景和正文也退回默认值。
    const style = !Object.keys(colors).length && stylePalette(templateId, toneFor(profile));
    const resolved = style || {
        bg: colors.bg || colors.background || colors.field || defaultBg,
        text: colors.text || colors.body_text || colors.ink || colors.body || defaultText,
        primary: colors.primary || colors.dominant || colors.ink,
        accent: colors.accent || colors.focus || colors.primary || defaultAccent,
        surface: colors.surface || colors.secondary_bg,
        surfaceAlt: colors.surface_alt,
        muted: colors.muted || colors.secondary_text,
        border: colors.border || colors.divider || colors.hairline || colors.structure
    };
    const { bg, text, primary, accent } = resolved;
    return { visualStyle, mode, bg, text, primary, accent, palette: resolved, revision: OUTLINE_LAYOUT_REVISION, modeBehavior: readStylePreference('Mode Behavior'),
        visualStyleBehavior: readStylePreference('Visual Style Behavior') };
}

const escapeXml = value => String(value).replace(/[&<>"']/gu, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'
})[character]);
const specValue = value => String(value || '').replace(/[|<>`\[\]]/gu, ' ').replace(/\s+/gu, ' ').trim();
const number = page => String(page).padStart(2, '0');
const slidePath = (project, page) => project + '/svg_output/P' + number(page) + '.svg';

function composition(page, design, variant, chosen) {
    const hint = page.layoutHint || '';
    const mode = design.revision ? design.mode : '';
    const keynote = mode === 'narrative' && design.visualStyle === 'editorial';
    const opening = page.page === 1 || /cover|section|封面|章节/iu.test(hint);
    const sparse = page.points.length <= 2;
    const role = compositionFor(page, design.totalPages);
    // 方案只选择已知组件；文字、颜色、位置和字号仍由宿主使用已核准的内容计算。
    if (!variant && page.points.length && role === 'content') {
        if (chosen === 'split' && page.points.length <= 4) {
            return { kind: 'split', titleX: 84, titleY: 96, titleWidth: 420, titleSize: 44, x: 536, width: 656, keynote };
        }
        if (chosen === 'sequence' && page.points.length >= 2 && page.points.length <= 4) {
            return { kind: 'sequence', titleX: 84, titleY: 86, titleWidth: 1112, titleSize: 44, x: 84, width: 1112, keynote: false };
        }
        if (chosen === 'grid' && page.points.length >= 2 || chosen === 'steps' || chosen === 'linear') {
            return { kind: chosen, titleX: 92, titleY: 54, titleWidth: 1094, titleSize: 44, x: 92, width: 1094, keynote: false };
        }
    }
    // 为不同页面用途分配互不重叠的几何构图桶，避免保底版式在终稿构图核验中跨用途碰撞。
    if (role === 'comparison' && page.points.length >= 2) {
        return { kind: 'grid', titleX: 92, titleY: 68, titleWidth: 1094, titleSize: 44, x: 92, width: 1094, keynote };
    }
    if (role === 'process') {
        if (page.points.length >= 2 && page.points.length <= (variant === 0 ? 4 : 3)) {
            return { kind: 'sequence', titleX: 128, titleY: 64, titleWidth: 1024, titleSize: 44, x: 76, width: 1128, keynote: false };
        }
        return {
            kind: page.points.length >= 5 || variant >= 1 ? 'grid' : 'steps',
            titleX: 128, titleY: 64, titleWidth: 1024, titleSize: variant ? 36 : 44, x: 156, width: 1030, keynote: false
        };
    }
    if (role === 'grid' && page.points.length >= 2) {
        const useHorizontal = page.points.length <= 3 && variant === 0;
        return { kind: useHorizontal ? 'sequence' : 'grid', titleX: 68, titleY: 46, titleWidth: 1144, titleSize: variant ? 36 : 44, x: 68, width: 1144, keynote: false };
    }
    if (role === 'toc') {
        const multiCol = page.points.length >= 6 || (variant >= 1 && page.points.length >= 4);
        return { kind: multiCol ? 'grid' : 'linear', titleX: 92, titleY: 54, titleWidth: 1094, titleSize: variant ? 36 : 44, x: 184, width: 1002, keynote: false };
    }
    if (role === 'section') {
        if (variant === 0 && page.points.length >= 1 && page.points.length <= 4) {
            return { kind: 'split', titleX: 96, titleY: 220, titleWidth: 425, titleSize: 48, x: 575, width: 609, keynote };
        }
        return { kind: 'statement', titleX: 124, titleY: 112, titleWidth: 970, titleSize: variant ? 44 : 56, x: 124, width: 970, keynote };
    }
    if (role === 'ending' || role === 'cover' && design.totalPages && !['narrative', 'showcase'].includes(mode)) {
        return { kind: 'statement', titleX: 124, titleY: role === 'ending' ? 204 : 144, titleWidth: 970, titleSize: variant ? 44 : 56,
            x: 124, width: 970, keynote };
    }
    if (variant < 2 && opening && (sparse || role === 'cover') && ['narrative', 'showcase'].includes(mode)) {
        return { kind: 'statement', titleX: 124, titleY: 171, titleWidth: 970, titleSize: variant ? 44 : 56, x: 124, width: 970, keynote };
    }
    if (variant === 0 && page.points.length && page.points.length <= 4 && (role === 'statement' || keynote || mode === 'showcase')) {
        // 区分 statement 与 narrative/showcase 下的 content 分栏位置，避免同稿跨用途构图碰撞。
        if (role !== 'statement') {
            return { kind: 'split', titleX: 84, titleY: 96, titleWidth: 420, titleSize: 44, x: 536, width: 656, keynote };
        }
        return { kind: 'split', titleX: 96, titleY: 155, titleWidth: 425, titleSize: 48, x: 575, width: 609, keynote };
    }
    const comparison = /compar|column|two|对比|双栏/iu.test(hint);
    const columns = (variant === 0 && (comparison && page.points.length >= 2
        || page.points.length >= 3 && (/card|卡片/iu.test(hint) || Boolean(mode) && page.points.length >= 4)))
        || (variant >= 1 && page.points.length >= 5);
    return {
        kind: columns ? 'grid' : mode === 'instructional' ? 'steps' : 'linear',
        titleX: 92,
        titleY: 54,
        titleWidth: 1094,
        titleSize: variant >= 2 ? 36 : variant ? 40 : 44,
        x: columns ? 124 : 92,
        width: columns ? 1032 : 1094,
        keynote
    };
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
        ...['surface', 'surfaceAlt', 'muted', 'border'].filter(role => design.palette?.[role])
            .map(role => '- ' + (role === 'surfaceAlt' ? 'surface_alt' : role) + ': ' + design.palette[role]),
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
    function lines(text, width, size, bold = false) {
        return wrapByWidth(text, width * (bold ? 0.90 : 0.95), value => metrics.measure(value, size, FONT));
    }
    function textObject(textLines, x, y, width, height, size, bold = false, color = design.text) {
        // 定位 tspan 会在导出阶段展开降级；单行文本可直接保留固定的 PowerPoint 文本框。
        const content = textLines.length === 1 ? escapeXml(textLines[0]) : textLines.map((line, index) =>
            `<tspan x="${x}" dy="${index ? Math.ceil(size * 1.25) : 0}">${escapeXml(line)}</tspan>`).join('');
        return `<text x="${x}" y="${y + size}" fill="${color}" font-size="${size}" data-pptx-frame="${x} ${y} ${width} ${height}" data-pptx-text-baseline="metrics-v1"${bold ? ' font-weight="bold"' : ''}>${content}</text>`;
    }
    const isDarkBg = /^#[0-9A-F]{6}$/iu.test(design.bg || '')
        && parseInt(design.bg.slice(1, 3), 16) * 0.299 + parseInt(design.bg.slice(3, 5), 16) * 0.587 + parseInt(design.bg.slice(5, 7), 16) * 0.114 < 96;
    const cardFill = design.palette?.surface || (isDarkBg ? '#16243D' : '#F8FAFC');
    const cardAltFill = design.palette?.surfaceAlt || cardFill;
    const cardStroke = design.palette?.border || (isDarkBg ? '#263B5E' : '#E2E8F0');
    const primaryColor = design.primary || design.accent || design.text;
    const badgeFill = primaryColor;
    const badgeText = contrast(badgeFill, cardFill) >= 4.5 ? cardFill : (contrast(badgeFill, design.bg) >= 4.5 ? design.bg : design.text);

    function labelledText(lead, rest, x, y, width, height, size) {
        const step = Math.ceil(size * 1.25);
        const content = [...lead, ...rest].map((line, i) =>
            `<tspan x="${x}" dy="${i ? step : 0}" fill="${i < lead.length ? primaryColor : design.text}"${i < lead.length ? ' font-weight="bold"' : ''}>${escapeXml(line)}</tspan>`
        ).join('');
        return `<text x="${x}" y="${y + size}" fill="${design.text}" font-size="${size}" data-pptx-frame="${x} ${y} ${width} ${height}" data-pptx-text-baseline="metrics-v1">${content}</text>`;
    }

    function styledPointObject(pointText, x, y, width, height, size, emphasizeLead) {
        const leadMatch = emphasizeLead && /^([^：:]{2,14}[：:])(.+)$/u.exec(pointText);
        if (leadMatch) return labelledText(lines(leadMatch[1], width, size, true),
            lines(leadMatch[2].trim(), width, size, false), x, y, width, height, size);
        return textObject(lines(pointText, width, size, false), x, y, width, height, size);
    }

    function measurePointLines(pointText, width, size, emphasizeLead) {
        const leadMatch = emphasizeLead && /^([^：:]{2,14}[：:])(.+)$/u.exec(pointText);
        if (leadMatch) return lines(leadMatch[1], width, size, true).length + lines(leadMatch[2].trim(), width, size, false).length;
        return lines(pointText, width, size, false).length;
    }

    function minTextBoxHeight(lineCount, size, topPadding) {
        const safeLines = Math.max(1, lineCount);
        return topPadding + size + (safeLines - 1) * Math.ceil(size * 1.25) + Math.ceil(size * 0.45) + 4;
    }

    if ([1, 2].includes(design.componentLayoutVersion)) {
        return require('./component-layout').createComponentRenderer(design, {
            metrics, font: FONT, sizes: Object.values(DECLARED_TYPOGRAPHY), textObject, labelledText, minTextBoxHeight, escapeXml
        });
    }

    return function render(page, variant, chosen) {
        const layout = page.chart
            ? { kind: 'evidence', titleX: 84, titleY: 54, titleWidth: 1112, titleSize: 44, x: 84, width: 1112, keynote: false }
            : composition(page, design, variant, chosen);
        const { titleX, titleY, titleWidth, x, width, keynote } = layout;
        const fontAtLeast = value => Object.values(DECLARED_TYPOGRAPHY).find(size => size >= value);
        const minimum = minimumBodyPx(design.productionProfile);
        const targetTitleSize = variant >= 2 ? Math.min(layout.titleSize, 36) : variant === 1 ? Math.min(layout.titleSize, 40) : layout.titleSize;
        const titleSize = fontAtLeast(Math.max(targetTitleSize, minimum + 4));
        const bodySize = fontAtLeast(Math.max(minimum, (page.chart ? [24, 20, 18] : [28, 24, 20])[variant] || minimum));
        const title = lines(page.title, titleWidth - 4, titleSize, true);
        const titleHeight = Math.max(Math.ceil(title.length * titleSize * 1.25) + 12, minTextBoxHeight(title.length, titleSize, 0));
        const top = layout.kind === 'split' ? titleY : titleY + titleHeight + (variant >= 2 ? 18 : 30);
        const role = compositionFor(page, design.totalPages);

        // 图表页优先采用左图右文双栏卡片（要点较多时避免压扁图表区），无要点时图表全宽居中。
        if (page.chart) {
            const hasPoints = page.points.length > 0;
            const sideBySide = hasPoints && (page.points.length >= 2 || page.points.some(p => p.length > 36));
            const chartRegion = sideBySide
                ? { x: 84, y: top, width: variant >= 1 ? 620 : 676, height: Math.max(288, 652 - top) }
                : null;
            const points = [];
            let stackedBottom = top;
            if (sideBySide) {
                const colX = variant >= 1 ? 724 : 784, colW = variant >= 1 ? 472 : 412;
                const leadBold = variant === 0;
                const padV = variant >= 2 ? 12 : variant === 1 ? 18 : 28;
                const gapV = variant >= 2 ? 8 : variant === 1 ? 10 : 14;
                let curY = top;
                page.points.forEach((point, index) => {
                    const lineCount = measurePointLines(point, colW - 36, bodySize, leadBold);
                    const boxH = Math.max(Math.ceil(lineCount * bodySize * 1.25) + padV, minTextBoxHeight(lineCount, bodySize, Math.floor(padV / 2)));
                    const cardRect = `<rect id="point-card-${index + 1}" x="${colX}" y="${curY}" width="${colW}" height="${boxH}" rx="10" fill="${cardFill}" stroke="${cardStroke}" stroke-width="1" data-pptx-role="decoration"/>`;
                    const mark = `<rect id="point-mark-${index + 1}" x="${colX}" y="${curY + 8}" width="5" height="${Math.max(16, boxH - 16)}" rx="2" fill="${design.accent}" data-pptx-role="decoration"/>`;
                    points.push(`<g id="point-${index + 1}" data-pptx-bounds="${colX} ${curY} ${colW} ${boxH}">${cardRect}${mark}${styledPointObject(point, colX + 20, curY + Math.floor(padV / 2), colW - 32, boxH - Math.floor(padV / 2) - 4, bodySize, leadBold)}</g>`);
                    curY += boxH + gapV;
                });
                stackedBottom = curY;
            } else {
                let curY = top;
                page.points.forEach((point, index) => {
                    const lineCount = measurePointLines(point, width - 44, bodySize, true);
                    const boxH = Math.max(Math.ceil(lineCount * bodySize * 1.25) + 18, minTextBoxHeight(lineCount, bodySize, 8));
                    const cardRect = `<rect id="point-card-${index + 1}" x="${x}" y="${curY}" width="${width}" height="${boxH}" rx="8" fill="${cardFill}" stroke="${cardStroke}" stroke-width="1" data-pptx-role="decoration"/>`;
                    const mark = `<rect id="point-mark-${index + 1}" x="${x}" y="${curY + 6}" width="5" height="${Math.max(12, boxH - 12)}" rx="2" fill="${design.accent}" data-pptx-role="decoration"/>`;
                    points.push(`<g id="point-${index + 1}" data-pptx-bounds="${x} ${curY} ${width} ${boxH}">${cardRect}${mark}${styledPointObject(point, x + 22, curY + 8, width - 36, boxH - 12, bodySize, true)}</g>`);
                    curY += boxH + 12;
                });
                stackedBottom = curY;
            }
            if (top > 600 || titleY + titleHeight > 640 || stackedBottom > 656) {
                throw error('本页内容超出可读版式容量，请调整大纲或拆页。', 'PPT_MASTER_OUTLINE_LAYOUT_OVERFLOW', 422);
            }
            const finalChartRegion = chartRegion || { x, y: Math.max(204, stackedBottom + 8), width, height: 656 - Math.max(204, stackedBottom + 8) };
            const chart = outlineChartSvg(page, design, finalChartRegion);
            const header = `<g id="heading" data-pptx-bounds="${titleX} ${titleY} ${titleWidth} ${titleHeight}">${textObject(title, titleX, titleY, titleWidth, titleHeight, titleSize, true)}</g>`;
            const footer = `<rect id="footer-rule" x="84" y="668" width="1112" height="1" fill="${cardStroke}" data-pptx-role="decoration"/>
<g id="page-number" data-pptx-bounds="1158 680 38 28">${textObject([number(page.page)], 1158, 680, 38, 28, 16)}</g>`;
            return `<svg xmlns="http://www.w3.org/2000/svg" id="${escapeXml(page.id)}" width="1280" height="720" viewBox="0 0 1280 720" lang="zh-CN" font-family="${FONT}" data-pptx-page-role="content" data-outline-composition="evidence">
<rect id="background" x="0" y="0" width="1280" height="720" fill="${design.bg}" data-pptx-role="background"/>
<rect id="header-rule" x="${titleX}" y="${titleY - 18}" width="64" height="5" rx="2" fill="${design.accent}" data-pptx-role="decoration"/>
${header}
${chart}
${points.join('\n')}
${footer}
</svg>`;
        }

        const horizontal = layout.kind === 'sequence';
        const useColumns = layout.kind === 'grid' || horizontal;
        const count = horizontal ? page.points.length : 2;
        const gap = horizontal ? 24 : 44;
        const columnWidth = useColumns ? Math.floor((width - gap * (count - 1)) / count) : width;
        const split = horizontal ? 1 : useColumns ? Math.ceil(page.points.length / 2) : page.points.length;
        const offsets = Array(count).fill(top);
        const showBadge = !keynote && variant < 2 && (horizontal || useColumns || layout.kind === 'steps') && page.points.length >= 2;
        const points = page.points.map((point, index) => {
            const column = useColumns ? Math.floor(index / split) : 0;
            const padX = keynote ? 0 : (showBadge ? 20 : 24);
            const badgeBand = showBadge ? 34 : 0;
            const lineCount = measurePointLines(point, columnWidth - padX - 18, bodySize, !keynote && variant < 2);
            const padV = keynote ? 8 : (variant >= 2 ? 12 : useColumns ? 22 : 16);
            const textTopOffset = showBadge ? 44 : Math.floor(padV / 2);
            const boxHeight = Math.max(Math.ceil(lineCount * bodySize * 1.25) + padV + badgeBand, minTextBoxHeight(lineCount, bodySize, textTopOffset));
            const y = offsets[column], left = x + column * (columnWidth + gap);
            offsets[column] += boxHeight + (variant >= 2 ? 8 : variant ? 10 : 14);
            const cardRect = keynote ? '' : `<rect id="point-card-${index + 1}" x="${left}" y="${y}" width="${columnWidth}" height="${boxHeight}" rx="10" fill="${role === 'ending' && index === 0 ? cardAltFill : cardFill}" stroke="${cardStroke}" stroke-width="1" data-pptx-role="decoration"/>`;
            const mark = keynote ? ''
                : horizontal
                    ? `<rect id="point-mark-${index + 1}" x="${left}" y="${y}" width="${columnWidth}" height="5" rx="2" fill="${index % 2 === 0 ? primaryColor : design.accent}" data-pptx-role="decoration"/>`
                    : `<rect id="point-mark-${index + 1}" x="${left}" y="${y + 8}" width="5" height="${Math.max(14, boxHeight - 16)}" rx="2" fill="${index % 2 === 0 ? primaryColor : design.accent}" data-pptx-role="decoration"/>`;
            const badge = showBadge
                ? `<rect id="point-badge-bg-${index + 1}" x="${left + padX}" y="${y + 12}" width="38" height="24" rx="12" fill="${badgeFill}" data-pptx-role="decoration"/><text id="point-badge-${index + 1}" x="${left + padX + 19}" y="${y + 30}" text-anchor="middle" fill="${badgeText}" font-size="16" font-weight="bold">${number(index + 1)}</text>`
                : '';
            const textTop = y + (showBadge ? 44 : Math.floor(padV / 2));
            return `<g id="point-${index + 1}" data-pptx-bounds="${left} ${y} ${columnWidth} ${boxHeight}">${cardRect}${mark}${badge}${styledPointObject(point, left + padX, textTop, columnWidth - padX - 16, boxHeight - (textTop - y) - 4, bodySize, !keynote && variant < 2)}</g>`;
        });
        if (top > 600 || titleY + titleHeight > 640 || offsets.some(y => y > 652)) {
            throw error('本页内容超出可读版式容量，请调整大纲或拆页。', 'PPT_MASTER_OUTLINE_LAYOUT_OVERFLOW', 422);
        }
        const header = `<g id="heading" data-pptx-bounds="${titleX} ${titleY} ${titleWidth} ${titleHeight}">${textObject(title, titleX, titleY, titleWidth, titleHeight, titleSize, true)}</g>`;
        const heroAccent = !keynote && (role === 'cover' || role === 'ending')
            ? `<rect id="hero-band" x="0" y="0" width="18" height="720" fill="${primaryColor}" data-pptx-role="decoration"/><rect id="hero-panel" x="84" y="${Math.max(54, titleY - 36)}" width="1112" height="${Math.min(580, Math.max(titleHeight + 60, (offsets[0] || top) - titleY + 64))}" rx="16" fill="${cardAltFill}" fill-opacity="0.45" stroke="${cardStroke}" stroke-width="1" data-pptx-role="decoration"/>`
            : '';
        const splitRule = layout.kind === 'split' ? `<rect id="split-rule" x="548" y="${titleY}" width="2" height="${Math.max(44, offsets[0] - top - 12)}" fill="${design.accent}" data-pptx-role="decoration"/>` : '';
        const footer = keynote ? '' : `<rect id="footer-rule" x="92" y="668" width="1094" height="1" fill="${cardStroke}" data-pptx-role="decoration"/>
<g id="page-number" data-pptx-bounds="1148 680 38 28">${textObject([number(page.page)], 1148, 680, 38, 28, 16)}</g>`;
        const pageRoleAttr = role === 'cover' || role === 'ending' || role === 'toc' || role === 'section' ? role : 'content';
        return `<svg xmlns="http://www.w3.org/2000/svg" id="${escapeXml(page.id)}" width="1280" height="720" viewBox="0 0 1280 720" lang="zh-CN" font-family="${FONT}" data-pptx-page-role="${pageRoleAttr}" data-outline-composition="${layout.kind}">
<rect id="background" x="0" y="0" width="1280" height="720" fill="${design.bg}" data-pptx-role="background"/>
${heroAccent}
<rect id="header-rule" x="${titleX}" y="${titleY - 20}" width="${layout.kind === 'statement' ? 120 : 60}" height="5" rx="2" fill="${design.accent}" data-pptx-role="decoration"/>
${header}
${splitRule}
${points.join('\n')}
${footer}
</svg>`;
    };
}

module.exports = { OUTLINE_LAYOUT_REVISION, DECLARED_TYPOGRAPHY, designFromSpec, projectFiles, createPageRenderer, slidePath };
