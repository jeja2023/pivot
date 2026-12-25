'use strict';

const STANDARD_LAYOUTS = Object.freeze([
    { id: 'cover', name: '封面页', category: '封面', slots: ['title', 'subtitle'] },
    { id: 'section', name: '章节过渡页', category: '章节', slots: ['section', 'title'] },
    { id: 'title-content', name: '标题与正文', category: '内容', slots: ['title', 'body'] },
    { id: 'two-column', name: '双栏图文', category: '内容', slots: ['title', 'left', 'right'] },
    { id: 'three-card', name: '三栏卡片', category: '内容', slots: ['title', 'card1', 'card2', 'card3'] },
    { id: 'image-focus', name: '大图重点页', category: '内容', slots: ['title', 'image', 'caption'] },
    { id: 'chart', name: '数据图表页', category: '数据', slots: ['title', 'chart', 'insight'] },
    { id: 'table', name: '数据表格页', category: '数据', slots: ['title', 'table', 'insight'] },
    { id: 'quote', name: '引用重点页', category: '内容', slots: ['quote', 'attribution'] },
    { id: 'summary', name: '总结行动页', category: '总结', slots: ['title', 'summary', 'nextSteps'] }
]);

const DEFAULT_TEMPLATE_ID = 'executive-clean';
const LEGACY_TEMPLATE_ID_MAP = Object.freeze({
    'business-blue': 'executive-clean',
    'forest-green': 'emerald-esg'
});

function resolveBuiltInTemplateId(id) {
    const raw = String(id || '').trim();
    return LEGACY_TEMPLATE_ID_MAP[raw] || raw;
}

const registry = require('./presentation-template-readability').registry(
    require('./presentation-editorial-templates').listEditorialTemplates(),
    { resolveTemplateId: resolveBuiltInTemplateId, legacyIds: Object.keys(LEGACY_TEMPLATE_ID_MAP) }
);

module.exports = { STANDARD_LAYOUTS, DEFAULT_TEMPLATE_ID, LEGACY_TEMPLATE_ID_MAP, resolveBuiltInTemplateId, ...registry };
