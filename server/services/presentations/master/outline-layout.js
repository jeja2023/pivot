'use strict';

const { createTextMetrics, wrapByWidth } = require('../presentation-text-metrics');
const { error } = require('./runtime');

const FONT = 'Noto Sans CJK SC';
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
    return { visualStyle, mode, bg, text, accent, modeBehavior: readStylePreference('Mode Behavior'),
        visualStyleBehavior: readStylePreference('Visual Style Behavior') };
}

const escapeXml = value => String(value).replace(/[&<>"']/gu, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'
})[character]);
const specValue = value => String(value || '').replace(/[|<>`\[\]]/gu, ' ').replace(/\s+/gu, ' ').trim();
const number = page => String(page).padStart(2, '0');
const slidePath = (project, page) => project + '/svg_output/P' + number(page) + '.svg';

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
        '| Speaker Notes | disabled |', '| Custom Animations | disabled |', '| Narration Audio | disabled |',
        '## II. Canvas Specification', '| Property | Value |', '| --- | --- |',
        '| Format | PPT 16:9 |', '| Dimensions | 1280x720 |', '| viewBox | 0 0 1280 720 |',
        '## III. Visual Theme', specValue(plan.template.name) + '，' + design.visualStyle,
        '## IV. Typography System', FONT + '，标题 44 px，正文 28 px，页码 16 px。',
        '## V. Layout Principles', '按确认的页序使用标题区和正文区，保留可编辑文字。',
        '## VI. Icon Usage Specification', '无。', '## VIII. Image Resource List', '无。',
        '## IX. Content Outline', '### Part 1 - 确认大纲', outline, '## X. Speaker Notes Requirements', '无。'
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
        '## colors', '- bg: ' + design.bg, '- primary: ' + design.text, '- accent: ' + design.accent, '- text: ' + design.text,
        '## typography', '- font_family: ' + FONT, '- title_family: ' + FONT, '- body_family: ' + FONT,
        '- body: 28', '- title: 44', '- footer: 16',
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
    return function render(page, variant) {
        const titleSize = variant ? 42 : 44;
        const bodySize = [28, 27, 26][variant];
        const title = lines(page.title, 1090, titleSize);
        const titleHeight = Math.ceil(title.length * titleSize * 1.25) + 12;
        const top = 54 + titleHeight + 34;
        const width = 1094;
        const useColumns = variant === 0 && page.points.length >= 4 && /compar|column|two|card|对比/iu.test(page.layoutHint);
        const columnWidth = useColumns ? 520 : width;
        const split = useColumns ? Math.ceil(page.points.length / 2) : page.points.length;
        const offsets = [top, top];
        const points = page.points.map((point, index) => {
            const column = useColumns && index >= split ? 1 : 0;
            const body = lines(point, columnWidth - 36, bodySize);
            const boxHeight = Math.ceil(body.length * bodySize * 1.25) + 8;
            const y = offsets[column], x = 92 + column * 570;
            offsets[column] += boxHeight + (variant ? 7 : 12);
            return `<g id="point-${index + 1}" data-pptx-bounds="${x} ${y} ${columnWidth} ${boxHeight}"><rect x="${x}" y="${y + 16}" width="7" height="7" fill="${design.accent}"/>${textObject(body, x + 24, y, columnWidth - 24, boxHeight, bodySize)}</g>`;
        });
        if (top > 600 || offsets.some(y => y > 652)) {
            throw error('本页内容超出可读版式容量，请调整大纲或拆页。', 'PPT_MASTER_OUTLINE_LAYOUT_OVERFLOW', 422);
        }
        const header = `<g id="heading" data-pptx-bounds="92 54 1094 ${titleHeight}">${textObject(title, 92, 54, 1094, titleHeight, titleSize, true)}</g>`;
        return `<svg xmlns="http://www.w3.org/2000/svg" id="${escapeXml(page.id)}" width="1280" height="720" viewBox="0 0 1280 720" lang="zh-CN" font-family="${FONT}" data-pptx-page-role="content">
<rect id="background" x="0" y="0" width="1280" height="720" fill="${design.bg}" data-pptx-role="background"/>
<rect id="header-rule" x="92" y="35" width="${page.page === 1 ? 120 : 60}" height="5" fill="${design.accent}" data-pptx-role="decoration"/>
${header}
${points.join('\n')}
<rect id="footer-rule" x="92" y="668" width="1094" height="1" fill="${design.accent}" data-pptx-role="decoration"/>
<g id="page-number" data-pptx-bounds="1148 680 38 28">${textObject([number(page.page)], 1148, 680, 38, 28, 16)}</g>
</svg>`;
    };
}

module.exports = { designFromSpec, projectFiles, createPageRenderer, slidePath };
