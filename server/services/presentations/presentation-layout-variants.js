'use strict';

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function move(element, x, y, width, height) {
    if (!element || element.locked) return;
    element.x = Math.round(x); element.y = Math.round(y); element.width = Math.round(width); element.height = Math.round(height);
}

function titleElement(elements) {
    return elements.filter(element => !element.locked && element.type === 'text')
        .sort((a, b) => Number(b.style?.fontSize || 0) - Number(a.style?.fontSize || 0))[0] || null;
}

function buildVariant(slide, { id, name, description, arrange, width }) {
    const next = clone(slide);
    const movable = next.elements.filter(element => !element.locked && element.visible !== false);
    const title = titleElement(movable);
    const content = movable.filter(element => element.id !== title?.id);
    const padX = Math.round(width * 0.0625);
    if (title) move(title, padX, 54, width - padX * 2, 72);
    arrange(content, padX);
    return { id, name, description, slide: next };
}

function buildSlideLayoutVariants(slide = {}, { aspectRatio = '16:9' } = {}) {
    const width = aspectRatio === '4:3' ? 960 : 1280;
    const padX = Math.round(width * 0.0625);
    const contentW = width - padX * 2;
    const heroTypes = new Set(['chart', 'table', 'image', 'diagram', 'media']);
    return [
        buildVariant(slide, {
            id: 'executive-summary', name: '高管摘要', description: '左侧结论，右侧关键图表或证据，适合决策汇报。', width,
            arrange: (content) => {
                const hero = content.find(element => heroTypes.has(element.type));
                const text = content.filter(element => element !== hero);
                const rightX = Math.round(width * 0.52);
                const rightW = Math.max(120, width - padX - rightX);
                const leftW = hero ? Math.max(120, rightX - padX - 28) : contentW;
                if (hero) move(hero, rightX, 160, rightW, 360);
                text.forEach((element, index) => move(element, padX, 165 + index * 128, leftW, Math.max(60, Math.min(108, 470 - index * 20))));
            }
        }),
        buildVariant(slide, {
            id: 'evidence-focus', name: '证据聚焦', description: '放大一个核心图表、图片或表格，文字作为简短结论。', width,
            arrange: (content) => {
                const hero = content.find(element => heroTypes.has(element.type)) || content[0];
                const rest = content.filter(element => element !== hero);
                if (hero) move(hero, padX, 155, contentW, 365);
                if (rest.length) {
                    const gap = 20;
                    const count = Math.min(4, rest.length);
                    const cellW = Math.max(80, Math.floor((contentW - (count - 1) * gap) / count));
                    rest.forEach((element, index) => {
                        const col = index % count;
                        const row = Math.floor(index / count);
                        move(element, padX + col * (cellW + gap), Math.min(620, 548 + row * 72), cellW, Math.max(48, Math.min(85, 650 - (548 + row * 72))));
                    });
                }
            }
        }),
        buildVariant(slide, {
            id: 'balanced-comparison', name: '平衡对比', description: '将两个主要对象并列，适合方案、指标或前后对比。', width,
            arrange: (content) => {
                const columns = Math.min(2, Math.max(1, content.length));
                const gap = 28;
                const columnWidth = columns === 2 ? Math.floor((contentW - gap) / 2) : contentW;
                content.forEach((element, index) => {
                    const column = index % columns;
                    const row = Math.floor(index / columns);
                    move(element, padX + column * (columnWidth + gap), 165 + row * 215, columnWidth, 175);
                });
            }
        })
    ];
}

module.exports = { buildSlideLayoutVariants };
