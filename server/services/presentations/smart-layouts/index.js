'use strict';

/**
 * 相对网格 Smart Layout 统一路由（MVP 12 核心版式 + 兼容既有全部版式，支持 16:9 / 4:3）。
 */
const { createGrid } = require('./grid');
const { buildHeroLayout } = require('./hero');
const { buildCardLayout } = require('./cards');
const { buildDataLayout } = require('./data');
const { buildDiagramLayout } = require('./diagrams');

const MVP_LAYOUT_TYPES = Object.freeze([
    'cover', 'agenda', 'section', 'title-content', 'executive-summary',
    'two-column', 'comparison', 'risk-actions', 'three-card', 'grid-cards',
    'numbered-list', 'icon-pillars', 'key-metrics', 'kpi-chart-split',
    'chart', 'table', 'image-focus', 'matrix-2x2', 'pyramid-layers',
    'funnel-cycle', 'timeline', 'process', 'roadmap', 'quote', 'summary', 'closing-cta'
]);

const HERO_TYPES = new Set(['cover', 'section', 'quote', 'summary', 'closing-cta']);
const DATA_TYPES = new Set(['key-metrics', 'kpi-chart-split', 'chart', 'table', 'image-focus']);
const DIAGRAM_TYPES = new Set(['timeline', 'process', 'roadmap', 'matrix-2x2', 'pyramid-layers', 'funnel-cycle']);

function buildSmartLayout(kind, palette, { aspectRatio = '16:9', coverVariant = '' } = {}) {
    const grid = createGrid(aspectRatio);
    const normalized = String(kind || 'title-content').replace(/^design-/, '');
    if (HERO_TYPES.has(normalized)) return buildHeroLayout(normalized, palette, grid, { coverVariant });
    if (DATA_TYPES.has(normalized)) return buildDataLayout(normalized, palette, grid);
    if (DIAGRAM_TYPES.has(normalized)) return buildDiagramLayout(normalized, palette, grid);
    return buildCardLayout(normalized, palette, grid);
}

module.exports = { MVP_LAYOUT_TYPES, buildSmartLayout, createGrid };
