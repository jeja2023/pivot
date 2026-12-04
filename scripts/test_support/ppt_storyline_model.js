'use strict';

function intent(purpose, stage = 'content') { return { purpose, takeaway: purpose, bridgeToNext: '根据前页材料安排后续行动', stage, relation: 'sequence', durationSeconds: 40 }; }
function escapeSvgXml(value) {
    return String(value || '').replace(/[&<>"']/gu, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[ch]);
}
function turn(messages) {
    const system = String(messages.find(message => message.role === 'system')?.content || ''), prompt = String(messages.find(message => message.role === 'user')?.content || '');
    if (system.includes('驱动 PPT Master 官方模板的视觉总监')) {
        const data = JSON.parse(prompt);
        return {
            themeName: '深海智算视觉',
            palette: { bg: '#0B1220', surface: '#131F36', surfaceAlt: '#1B2A47', text: '#F1F5F9', muted: '#94A3B8', primary: '#38BDF8', accent: '#F5A623', border: '#243B5E' },
            motifs: { backgroundLayer: '坐标网格', coverVisual: '同心雷达环', cardStyle: '圆角边框卡片', headerStyle: '强调短横线', highlightRule: '首句高亮' },
            pageBlueprints: (data.outlinePages || []).map(item => ({
                page: item.page, role: item.role || 'content', archetype: item.page === 1 ? 'asymmetric-hero-radar' : 'structured-cards',
                eyebrow: '', visualElement: '圆角卡片与强调色条', emphasisNote: ''
            }))
        };
    }
    if (system.includes('单页视觉精排')) {
        const data = JSON.parse(prompt);
        const p = data.page || {};
        const pal = data.visualSystem?.palette || { bg: '#0B1220', surface: '#131F36', text: '#F1F5F9', primary: '#38BDF8', accent: '#F5A623', border: '#243B5E' };
        const cards = (p.requiredPoints || []).map((pt, idx) => {
            const y = 180 + idx * 108;
            const num = String(idx + 1).padStart(2, '0');
            return `<g id="card-${idx + 1}" data-pptx-bounds="80 ${y} 1120 90"><rect id="card-bg-${idx + 1}" x="80" y="${y}" width="1120" height="90" rx="12" fill="${pal.surface}" stroke="${pal.border}" stroke-width="1"/><rect id="card-bar-${idx + 1}" x="80" y="${y}" width="6" height="90" rx="3" fill="${pal.accent}" data-pptx-role="decoration"/><text x="108" y="${y + 54}" fill="${pal.primary}" font-size="18" font-weight="bold">${num}</text><text x="156" y="${y + 54}" fill="${pal.text}" font-size="22">${escapeSvgXml(pt)}</text></g>`;
        }).join('');
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" id="${escapeSvgXml(p.id || 'slide-' + p.page)}" width="1280" height="720" viewBox="0 0 1280 720" lang="zh-CN" font-family="Noto Sans CJK SC" data-pptx-page-role="${escapeSvgXml(p.role || 'content')}"><rect id="bg" x="0" y="0" width="1280" height="720" fill="${pal.bg}" data-pptx-role="background"/><g id="deco" data-pptx-bounds="980 40 240 120" data-pptx-role="decoration"><circle cx="1120" cy="96" r="44" fill="none" stroke="${pal.primary}" stroke-opacity="0.3" stroke-width="2"/></g><g id="header" data-pptx-bounds="80 48 880 96"><rect id="title-rule" x="80" y="48" width="64" height="5" fill="${pal.accent}" data-pptx-role="decoration"/><text x="80" y="112" fill="${pal.text}" font-size="44" font-weight="bold">${escapeSvgXml(p.requiredTitle)}</text></g>${cards}</svg>`;
        return { svg, composition: '双层主题卡片精排' };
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
