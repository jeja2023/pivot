'use strict';

function intent(purpose, stage = 'content') { return { purpose, takeaway: purpose, bridgeToNext: '根据前页材料安排后续行动', stage, relation: 'sequence', durationSeconds: 40 }; }
function escapeSvgXml(value) {
    return String(value || '').replace(/[&<>"']/gu, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[ch]);
}

function fixturePageSvg({ page, visualSystem, pageBlueprint }) {
    const p = page || {};
    const pal = visualSystem?.palette || { bg: '#0B1220', surface: '#131F36', surfaceAlt: '#1B2A47',
        text: '#F1F5F9', primary: '#38BDF8', accent: '#F5A623', border: '#243B5E' };
    const role = p.role || 'content';
    const layout = pageBlueprint?.archetype || role;
    const points = p.requiredPoints || [];
    const group = (id, x, y, width, height, body) => '<g id="' + id + '" data-pptx-bounds="' + [x, y, width, height].join(' ') + '">' + body + '</g>';
    const shape = (id, x, y, width, height, fill, corner = 0) =>
        '<rect id="' + id + '" x="' + x + '" y="' + y + '" width="' + width + '" height="' + height + '" fill="' + fill + '" rx="' + corner + '"/>';
    const text = (value, x, y, size, color = pal.text, weight = 'normal') =>
        '<text x="' + x + '" y="' + y + '" fill="' + color + '" font-size="' + size + '" font-weight="' + weight + '">' + escapeSvgXml(value) + '</text>';
    const title = (id, x, y, width, size = 44) =>
        group(id, x, y, width, 108, shape(id + '-rule', x + 6, y + 6, 56, 5, pal.accent) + text(p.requiredTitle, x + 6, y + 76, size, pal.text, 'bold'));
    const card = (id, value, x, y, width, height, number = '', color = pal.surface) =>
        group(id, x, y, width, height, shape(id + '-bg', x, y, width, height, color, 10)
            + shape(id + '-accent', x, y, 5, height, pal.accent)
            + (number ? text(number, x + 28, y + 42, 18, pal.primary, 'bold') : '')
            + text(value, x + 28, y + (number ? 92 : 56), 24));
    const blocks = (label, x, y, w, h, horizontal = false) =>
        points.map((value, i) => card(label + '-' + (i + 1), value, x + (horizontal ? (w + 28) * i : 0),
            y + (horizontal ? 0 : (h + 16) * i), w, h, horizontal ? String(i + 1).padStart(2, '0') : '')).join('');
    let content;
    if (layout === 'cover') {
        content = shape('cover-side-panel', 944, 0, 336, 720, pal.surface)
            + title('cover-title', 92, 170, 1052, 56) + blocks('cover-context', 100, 330, 820, 80);
    } else if (layout === 'process' && points.length >= 2 && points.length <= 3) {
        const columnWidth = points.length === 2 ? 546 : 354;
        content = title('process-title', 80, 48, 1120) + shape('process-track', 106, 226, 1020, 6, pal.border)
            + blocks('process-step', 80, 270, columnWidth, 190, true);
    } else if (layout === 'comparison' && points.length === 2) {
        content = title('comparison-title', 80, 48, 1120) + shape('comparison-divider', 637, 232, 4, 270, pal.border)
            + card('comparison-left', points[0], 80, 230, 528, 268)
            + card('comparison-right', points[1], 668, 230, 528, 268, '', pal.surfaceAlt || pal.surface);
    } else if (layout === 'statement' && points.length <= 2) {
        content = title('statement-title', 80, 200, 454, 44) + blocks('statement-body', 575, 218, 625, 100);
    } else if (layout === 'grid' && points.length >= 2 && points.length <= 3) {
        content = title('action-title', 80, 65, 1120) + blocks('action-card', 80, 218, points.length === 2 ? 546 : 354, 255, true);
    } else if (layout === 'ending') {
        content = shape('ending-panel', 0, 0, 1280, 370, pal.surface)
            + title('ending-title', 130, 156, 1000, 56) + blocks('ending-next', 130, 400, 1020, 82);
    } else {
        content = title('content-title', 80, 48, 1120) + blocks('checklist-item', 80, 180, 1120, 84);
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" id="' + escapeSvgXml(p.id || 'slide-' + p.page)
        + '" width="1280" height="720" viewBox="0 0 1280 720" lang="zh-CN" font-family="Noto Sans CJK SC" data-pptx-page-role="'
        + escapeSvgXml(role) + '"><rect id="bg" width="1280" height="720" fill="' + pal.bg
        + '" data-pptx-role="background"/>' + content + '</svg>';
}

function turn(messages, { outlineTextFixture = false } = {}) {
    const system = String(messages.find(message => message.role === 'system')?.content || ''), prompt = String(messages.find(message => message.role === 'user')?.content || '');
    if (system.includes('你负责重排一页可编辑的 PPT')) {
        const movable = new Set(JSON.parse(prompt.match(/^可移动元素 ID：(.*)$/m)[1]));
        const elements = JSON.parse(prompt.match(/^现有元素：(.*)$/m)[1]);
        const title = elements.find(element => movable.has(element.id) && element.type === 'text');
        const { id, x, y, width, height } = title;
        return { variants: [{ slide: { elements: [{ id, x: x > 6 ? x - 6 : x + 6, y, width, height }] } }] };
    }
    if (system.includes('驱动 PPT Master 官方模板的视觉总监')) {
        const data = JSON.parse(prompt);
        return {
            themeName: '深海智算视觉',
            palette: { bg: '#0B1220', surface: '#131F36', surfaceAlt: '#1B2A47', text: '#F1F5F9', muted: '#94A3B8', primary: '#38BDF8', accent: '#F5A623', border: '#243B5E' },
            motifs: { backgroundLayer: '留白和低噪声底色', coverVisual: '侧边色块', cardStyle: '圆角边框卡片', headerStyle: '强调短横线', highlightRule: '首句层次' },
            pageBlueprints: (data.outlinePages || []).map(item => ({
                page: item.page, role: item.role || 'content', archetype: item.expectedComposition || 'content',
                eyebrow: '', visualElement: '圆角卡片与强调色条', emphasisNote: ''
            }))
        };
    }
    if (system.includes('单页视觉精排')) {
        const data = JSON.parse(prompt);
        const svg = fixturePageSvg(data);
        if (outlineTextFixture && data.page.page === 1) {
            return { svg: svg.replace('</svg>', '<text x="110" y="550" font-size="24">模板栏目 · 内部资料</text></svg>') };
        }
        if (outlineTextFixture && (data.page.page === 2 && !data.retryFeedback || data.page.page === 6)) {
            const title = escapeSvgXml(data.page.requiredTitle);
            return { svg: svg.replace('>' + title + '</text>', '>内部候选：' + title + '</text>') };
        }
        return { svg };
    }
    if (system.includes('PPT 大纲现有材料改写助手')) {
        const targets = JSON.parse(prompt);
        const subjects = ['设备在线率', '验收'];
        return { items: targets.map(({ id, source }) => {
            const subject = subjects.find(value => source.includes(value)) || '';
            return { id, kind: subject === '验收' ? 'plan' : 'verify', subject };
        }) };
    }
    if (system.includes('PPT故事线调整规划器')) {
        const data = JSON.parse(prompt), slide = data.editablePages[0], heading = slide.text.find(item => item.elementId === 'title') || slide.text[0];
        return { summary: '先核对材料，再明确后续行动。', slideOrder: data.scope === 'deck' && data.instruction.includes('重排') ? [...data.slideOrder].reverse() : data.slideOrder,
            updates: [{ slideId: slide.id, reason: '明确本页要完成的行动', intent: intent('先核对材料，再落实行动', 'action'), textEdits: [{ elementId: heading.elementId, text: '先核对材料，再落实行动' }] }] };
    }
    if (prompt.includes('outline 总页数')) {
        const count = Number(prompt.match(/目标页数：(\d+)/)?.[1] || 3);
        return { title: '创建目标验收', outline: [{ section: '汇报', slides: Array.from({ length: count }, (_, index) => ({ title: ['说明当前情况', '核对原始材料', '明确后续行动'][index % 3], purpose: '形成可执行的安排', layoutHint: index === 0 ? 'design-cover' : 'design-content', keyPoints: ['根据已提供材料作出安排'], sourceRefs: [] })) }], assumptions: [], warnings: [] };
    }
    const outline = JSON.parse(prompt.match(/^大纲：(.*)$/m)?.[1] || '{}');
    const pages = outline.slides || (outline.outline || []).flatMap(section => section.slides || []);
    const selected = pages.length > 1 && prompt.includes('无独立引擎时继续制作') ? pages.filter((_page, index) => index !== 1) : pages;
    return { title: outline.title || '创建目标验收', slides: selected.map(slide => {
        const cover = slide.layoutHint?.endsWith('cover');
        return { outlinePageId: slide.outlinePageId, title: slide.title, layout: cover ? 'cover' : 'content', points: slide.keyPoints,
            speakerNotes: '需要使用者核对具体材料。', sourceRefs: [], intent: intent(slide.purpose, cover ? 'opening' : 'action') };
    }), assumptions: [], warnings: [] };
}
module.exports = { turn };
