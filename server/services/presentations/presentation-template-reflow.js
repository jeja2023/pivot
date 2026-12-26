'use strict';
const colors = require('../../../client/chat/presentation-colors');

/**
 * 演示文稿模板母版、布局图层叠加与智能排版（Smart Reflow）
 * 依据 PPTX/NotebookLM/GPT/Opus 规范进行多色卡片与结构化对齐
 */

function hasContentStructure(slide = {}) {
    const editable = (slide.elements || []).filter(el => el && !el.locked && !String(el.id || '').startsWith('pivotTemplate_') && !String(el.id || '').startsWith('pivotBrand_'));
    if (editable.some(el => ['chart', 'table', 'diagram'].includes(el.type))) return true;
    if (editable.some(el => /^(?:body|left|right|evidence|summary|nextSteps|insight|card\d+|step\d+|item\d+|value\d+|label\d+|pillar\d+|quad\d+|layer\d+)(?:_\d+)?$/i.test(String(el.id || '')))) return true;
    const textEls = editable.filter(el => el.type === 'text' && el.visible !== false);
    if (textEls.length >= 3) return true;
    const bodyChars = textEls.filter(el => el.id !== 'title' && el.role !== 'title')
        .reduce((sum, el) => sum + Array.from(String(el.content?.text || '').trim()).length, 0);
    return bodyChars >= 100;
}

function layoutForSlide(template, slide, slideIndex = 0) {
    const layouts = Array.isArray(template?.definition?.layouts) ? template.definition.layouts : (Array.isArray(template?.layouts) ? template.layouts : []);
    const requested = String(slide?.layoutId || '').trim();
    const stripped = requested.replace(/^design-/, '');
    const corruptedNonFirstCover = slideIndex > 0 && stripped === 'cover' && (slide?.type !== 'cover' || hasContentStructure(slide));
    const isSection = slide?.type === 'section' || stripped === 'section';
    const isSummary = stripped === 'summary' || stripped === 'closing-cta';
    const isQuote = stripped === 'quote';
    const isExplicitCover = !corruptedNonFirstCover && (stripped === 'cover' || (slideIndex === 0 && !stripped && slide?.type === 'cover'));
    const findKind = kind => layouts.find(layout => layout.id === kind || layout.id === `design-${kind}` || layout.legacyLayoutId === kind);
    const contentFallback = findKind('title-content')
        || layouts.find(layout => layout.legacyLayoutId !== 'cover' && !/封面|cover/i.test(String(layout.name || '')))
        || layouts[0];
    if (corruptedNonFirstCover) {
        const hasTwoCol = (slide?.elements || []).some(el => !el.locked && /^(?:left|right)(?:_\d+)?$/i.test(String(el.id || '')));
        return require('./presentation-design-layout').resolveDesignLayout(
            (hasTwoCol && findKind('two-column')) || contentFallback || null,
            slide
        );
    }
    const selected = layouts.find(layout => layout.id === requested)
        || (stripped && !isExplicitCover ? findKind(stripped) : null)
        || (isSection ? findKind('section') : null)
        || (isSummary ? findKind('summary') : null)
        || (isQuote ? findKind('quote') : null)
        || (isExplicitCover ? (findKind('cover') || layouts.find(layout => /封面|cover/i.test(String(layout.name || '')))) : null)
        || (['grid-cards', 'icon-pillars', 'matrix-2x2', 'numbered-list'].includes(stripped) ? findKind('two-column') : null)
        || (slideIndex === 0 && slide?.type === 'cover' ? findKind('cover') : null)
        || contentFallback
        || null;
    return require('./presentation-design-layout').resolveDesignLayout(selected, slide);
}

function coverNavigationModel(presentation = {}) {
    const coverSlide = presentation.slides?.[0];
    const sections = (presentation.slides || []).slice(1, 6).map((slide, index) => {
        const title = (slide.elements || []).filter(element => element.type === 'text' && element.content?.text)
            .sort((left, right) => Number(right.style?.fontSize || 0) - Number(left.style?.fontSize || 0))[0]?.content?.text;
        const section = String(slide.sectionTitle || slide.section || title || `章节 ${index + 1}`)
            .split(/[\r\n|｜]/)[0].replace(/^\s*(?:第\s*)?[一二三四五六七八九十\d]+[、.．）)]\s*/, '').trim();
        const chars = Array.from(section);
        return chars.length > 9 ? `${chars.slice(0, 8).join('')}…` : section;
    });
    const canvas = presentationCanvas(presentation);
    const visuals = (coverSlide?.elements || []).filter(element => element.visible !== false
        && element.type !== 'text' && Number(element.y) < Math.round(canvas.height * 0.7) && Number(element.y) + Number(element.height) > Math.round(canvas.height * 0.533)
        && Number(element.x) < Math.round(canvas.width * 0.945) && Number(element.x) + Number(element.width) > Math.round(canvas.width * 0.056));
    const existingNavigation = visuals.some(element => ['diagram', 'table', 'chart'].includes(element.type)
        || (element.type === 'shape' && Number(element.width) > Math.round(canvas.width * 0.468)))
        || visuals.filter(element => element.type === 'shape' && Number(element.width) >= 120 && Number(element.width) <= 260 && Number(element.height) >= 20 && Number(element.height) <= 90).length >= 4;
    return { sections, existingNavigation, visible: Boolean(sections.length || existingNavigation), generated: Boolean(sections.length && !existingNavigation) };
}

function presentationCanvas(presentation = {}) {
    const width = Number(presentation?.width);
    const height = Number(presentation?.height);
    if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
        return { width, height };
    }
    const aspectRatio = String(presentation?.aspectRatio || '16:9');
    return aspectRatio === '4:3' ? { width: 960, height: 720 } : { width: 1280, height: 720 };
}

function templateLayerElements(template, layout, slideIndex, presentation = {}) {
    const masters = Array.isArray(template?.definition?.masters) ? template.definition.masters : (Array.isArray(template?.masters) ? template.masters : []);
    const master = masters.find(item => item.id === layout?.masterId) || null;
    const source = [...(master?.decorations || []), ...(layout?.decorations || [])];
    const coverNavigation = layout?.id === 'cover' ? coverNavigationModel(presentation) : { sections: [], visible: false, generated: false };

    const canvas = presentationCanvas(presentation);
    const scaleX = String(layout?.id || '').startsWith('design-') && canvas.width !== 1280 ? canvas.width / 1280 : 1;
    const clampIntoCanvas = element => {
        const rawX = Number(element.x) || 0;
        const rawW = Number(element.width) || 1;
        const scaledX = scaleX === 1 ? rawX : rawX * scaleX;
        const scaledW = scaleX === 1 ? rawW : (rawW <= 6 ? rawW : rawW * scaleX);
        const width = Math.max(1, Math.min(scaledW, canvas.width));
        const height = Math.max(1, Math.min(Number(element.height) || 1, canvas.height));
        const rawFs = Number(element.style?.fontSize);
        const scaledStyle = scaleX < 1 && element.type === 'text' && Number.isFinite(rawFs) && rawFs > 12
            ? { ...element.style, fontSize: Math.max(11, Math.round(rawFs * Math.min(1, scaleX + 0.1))) }
            : element.style;
        return {
            ...element,
            ...(scaledStyle ? { style: scaledStyle } : {}),
            x: Math.round(Math.max(0, Math.min(scaledX, canvas.width - width)) * 100) / 100,
            y: Math.round(Math.max(0, Math.min(Number(element.y) || 0, canvas.height - height)) * 100) / 100,
            width: Math.round(width * 100) / 100,
            height: Math.round(height * 100) / 100
        };
    };
    const totalSlides = Array.isArray(presentation.slides) && presentation.slides.length ? presentation.slides.length : slideIndex + 1;
    return source.filter(element => {
        if (element.id === 'cover_nav_panel' && !coverNavigation.generated) return false;
        const navIndex = String(element.id || '').match(/^cover_nav_(?:pill|label)_(\d+)$/);
        return !navIndex || (coverNavigation.generated && Number(navIndex[1]) <= coverNavigation.sections.length);
    }).map((element, index) => {
        const cloned = JSON.parse(JSON.stringify(element));
        if (cloned.content?.text) {
            cloned.content.text = cloned.content.text.replace(/^[★✦]\s*/, '');
            cloned.content.text = cloned.content.text.replace(/\{\{presentationTitle\}\}/g, String(presentation.title || '演示文稿').slice(0, 40));
            cloned.content.text = cloned.content.text.replace(/\{\{slideNumber\}\}/g, String(slideIndex + 1));
            cloned.content.text = cloned.content.text.replace(/\{\{slideCount\}\}/g, String(totalSlides));
            cloned.content.text = cloned.content.text.replace(/\{\{coverSection(\d+)\}\}/g, (_match, number) => coverNavigation.sections[Number(number) - 1] || '');
        }
        return {
            ...cloned,
            ...clampIntoCanvas(cloned),
            id: `pivotTemplate_${String(master?.id || 'default').replace(/[^A-Za-z0-9_-]/g, '_')}_${String(layout?.id || 'layout').replace(/[^A-Za-z0-9_-]/g, '_')}_${slideIndex + 1}_${index + 1}`,
            locked: element.locked !== false,
            visible: element.visible !== false,
            sourceRefs: []
        };
    });
}

function slotForTextElement(element, placeholders, used) {
    const text = String(element?.content?.text || '');
    const isTitle = element?.id === 'title' || element?.role === 'title';
    const role = isTitle ? 'title' : /副标题|subtitle/i.test(text) ? 'subtitle' : 'body';
    return placeholders.find(slot => slot.kind === 'text' && !used.has(slot.id) && slot.role === role)
        || placeholders.find(slot => slot.kind === 'text' && !used.has(slot.id) && (isTitle ? slot.role === 'title' : !['title', 'date', 'footer', 'pageNumber'].includes(slot.role)));
}

function reflowCoverAgendaGroups(elements, placed, layout, template, subSlot) {
    const titleSlot = (layout.placeholders || []).find(s => s.role === 'title');
    const contentLeft = titleSlot ? Number(titleSlot.x) : 80;
    const contentWidth = titleSlot ? Number(titleSlot.width) : 1120;

    const agendaPattern = /(?:agenda|nav|pill|tab|step)[_-]?(?:bg|bar|line|text|label|item)?[_-]?(\d+)/i;
    const candidates = elements.filter(el => !placed.has(el) && agendaPattern.test(String(el.id || '')));
    if (candidates.length) {
        const columnMap = new Map();
        candidates.forEach(el => {
            const match = String(el.id || '').match(agendaPattern);
            if (!match) return;
            const colIndex = Number(match[1]);
            if (!columnMap.has(colIndex)) columnMap.set(colIndex, []);
            columnMap.get(colIndex).push(el);
        });

        const sortedCols = [...columnMap.keys()].sort((a, b) => a - b);
        const count = sortedCols.length;
        if (count >= 2) {
            const minX = Math.min(...candidates.map(el => Number(el.x) || 0));
            const maxX = Math.max(...candidates.map(el => (Number(el.x) || 0) + (Number(el.width) || 0)));
            const needsReflow = minX < contentLeft - 10 || maxX > contentLeft + contentWidth + 10;

            if (needsReflow) {
                const gap = count > 4 ? 14 : count > 3 ? 16 : 20;
                const itemWidth = Math.floor((contentWidth - (count - 1) * gap) / count);
                const startY = subSlot ? Math.max(340, Number(subSlot.y) + Number(subSlot.height) + 16) : 340;

                sortedCols.forEach((colNum, i) => {
                    const colX = contentLeft + i * (itemWidth + gap);
                    const colElements = columnMap.get(colNum);

                    const bgEl = colElements.find(el => el.type === 'shape' && !/bar|line/i.test(el.id))
                        || colElements.find(el => el.type === 'shape');
                    const barEl = colElements.find(el => el.type === 'shape' && /bar|line/i.test(el.id) && el !== bgEl);
                    const textEl = colElements.find(el => el.type === 'text');

                    const itemHeight = bgEl ? Math.max(36, Number(bgEl.height) || 42) : 42;

                    if (bgEl) {
                        bgEl.x = colX;
                        bgEl.y = startY;
                        bgEl.width = itemWidth;
                        bgEl.height = itemHeight;
                        bgEl.zIndex = 10;
                        if (bgEl.style) {
                            bgEl.style.radius = Math.round(itemHeight / 2);
                        }
                        placed.add(bgEl);
                    }
                    if (barEl) {
                        barEl.x = colX;
                        barEl.y = startY;
                        barEl.width = itemWidth;
                        barEl.height = Math.min(4, Number(barEl.height) || 3.5);
                        barEl.zIndex = 11;
                        placed.add(barEl);
                    }
                    if (textEl) {
                        textEl.x = colX;
                        textEl.y = startY + (barEl ? 6 : 4);
                        textEl.width = itemWidth;
                        textEl.height = itemHeight - (barEl ? 10 : 8);
                        textEl.zIndex = 12;
                        textEl.style = {
                            ...textEl.style,
                            fontSize: count > 4 ? 13 : 14,
                            fontWeight: 700,
                            color: textEl.style?.color || '#1F2937',
                            align: 'center',
                            verticalAlign: 'middle',
                            lineHeight: 1.2
                        };
                        placed.add(textEl);
                    }
                    colElements.forEach(el => {
                        if (!placed.has(el)) {
                            el.x = colX;
                            el.width = itemWidth;
                            placed.add(el);
                        }
                    });
                });
            }
        }
    }

    const panels = elements.filter(el => !placed.has(el) && (
        (el.type === 'shape' && Number(el.width) > 400 && /panel|steps|box|wrap|frame/i.test(el.id)) ||
        (el.type === 'diagram' && el.diagramType === 'process')
    ));
    panels.forEach(panel => {
        if (Number(panel.x) < contentLeft || Number(panel.x) + Number(panel.width) > contentLeft + contentWidth) {
            panel.x = contentLeft;
            panel.width = contentWidth;
            placed.add(panel);
        }
    });
}

function reflowCoverDescriptions(elements, placed, layout, template, subtitleSlot, presentation) {
    const isNavigationOrCardText = el => {
        const id = String(el.id || '').toLowerCase();
        if (/agenda|nav|step|pill|badge|tab|menu|card_text|col_text|grid_text|item_text/i.test(id)) return true;
        if (el.role && !['subtitle', 'description', 'body', 'summary', 'closing'].includes(el.role)) return true;
        const shapes = elements.filter(s => s.type === 'shape' && Number(s.width) > 0 && Number(s.height) > 0 && Number(s.width) < 500);
        return shapes.some(s => el.x >= s.x - 15 && el.x + el.width <= s.x + s.width + 15 && el.y >= s.y - 15 && el.y + el.height <= s.y + s.height + 15);
    };
    const descriptions = elements.filter(element => element.type === 'text' && !placed.has(element) && !isNavigationOrCardText(element));
    if (!descriptions.length || !subtitleSlot) return;

    const width = subtitleSlot.width;
    const left = subtitleSlot.x;
    const aspectRatio = String(template.aspectRatio || '16:9');
    const canvas = aspectRatio === '4:3' ? { width: 960, height: 720 } : { width: 1280, height: 720 };
    const footerLine = (layout.decorations || []).find(element => element.type === 'shape'
        && element.shapeType === 'line' && Number(element.y) > subtitleSlot.y + subtitleSlot.height);
    const footerMeta = (layout.decorations || []).find(element => element.id === 'cover_footer_meta');
    const bottomLimit = Math.min(Number(footerLine?.y || canvas.height), Number(footerMeta?.y || canvas.height));
    const end = Math.min(bottomLimit - 8, canvas.height - 48);
    const agendaPills = elements.filter(el => placed.has(el) && /(?:agenda|nav|pill|tab|step)[_-]?(?:bg|bar|line|text|label|item)?[_-]?(\d+)/i.test(el.id || ''));
    const maxAgendaY = agendaPills.length ? Math.max(...agendaPills.map(el => (Number(el.y) || 0) + (Number(el.height) || 0))) : 0;
    const start = Math.max(subtitleSlot.y + subtitleSlot.height + 4, maxAgendaY ? maxAgendaY + 16 : 0);
    const pageArea = canvas.width * canvas.height;
    const coverNavigation = coverNavigationModel(presentation);
    const master = (template.definition?.masters || template.masters || []).find(item => item.id === layout.masterId);
    const decorations = (layout.decorations || []).filter(element => element.id !== 'cover_nav_panel' || coverNavigation.generated)
        .filter(element => !/^cover_nav_(?:pill|label)_\d+$/.test(element.id || ''));
    const occupied = [...elements, ...decorations, ...(master?.decorations || [])]
        .filter(element => element.visible !== false)
        .filter(element => {
            if (element.type !== 'text') return true;
            if (element.locked && element.id === 'cover_footer_meta') return true;
            return false;
        })
        .filter(element => Number(element.width) > 0 && Number(element.height) > 0)
        .filter(element => Number(element.width) * Number(element.height) < pageArea * 0.35)
        .map(element => ({ x: Number(element.x), y: Number(element.y), width: Number(element.width), height: Number(element.height) }));

    const textLines = (value, fontSize) => String(value || '').split('\n').reduce((count, line) => {
        const charsPerLine = Math.max(8, Math.floor(width / Math.max(1, fontSize * 0.58)));
        return count + Math.max(1, Math.ceil(line.length / charsPerLine));
    }, 0);
    const findY = height => {
        const obstacles = occupied.filter(box => left < box.x + box.width && left + width > box.x)
            .map(box => [box.y, box.y + box.height]).sort((a, b) => a[0] - b[0]);
        let y = start;
        while (y + height <= end) {
            const collision = obstacles.find(([top, bottom]) => y < bottom && y + height > top);
            if (!collision) return y;
            y = Math.max(y + 2, collision[1] + 16);
        }
        return null;
    };

    descriptions.forEach((element, index) => {
        const preferredFontSize = Math.min(18, Math.max(14, Number(element.style?.fontSize) || 18));
        let placement = null;
        for (const fontSize of [preferredFontSize, 16, 14, 12]) {
            const lines = textLines(element.content?.text, fontSize);
            const height = Math.max(22, Math.ceil(lines * fontSize * 1.3));
            const y = findY(height);
            if (y !== null) {
                placement = { y, height, fontSize };
                break;
            }
        }
        if (!placement) {
            const fontSize = 12;
            const height = 22;
            placement = { y: Math.max(start, end - height), height, fontSize };
        }

        element.x = left;
        element.y = placement.y;
        element.width = width;
        element.height = placement.height;
        element.style = {
            ...element.style,
            fontSize: placement.fontSize,
            fontWeight: 400,
            color: element.style?.color || template.definition?.theme?.colors?.text || template.theme?.colors?.text || '#344054',
            align: 'left',
            verticalAlign: 'middle',
            lineHeight: 1.3
        };
        if (layout.slotAnimations?.subtitle) {
            element.animation = { ...layout.slotAnimations.subtitle, delayMs: (layout.slotAnimations.subtitle.delayMs || 220) + 100 + index * 80 };
        }
        occupied.push({ x: left, y: placement.y, width, height: placement.height });
        placed.add(element);
    });
}

function reflowSlideElements(elements, layout, template, presentation) {
    if (String(layout.id).startsWith('design-')) return require('./presentation-design-layout').reflowDesignElements(elements, layout, presentation);
    const theme = template.definition?.theme || template.theme || {};
    const colors = theme.colors || {};
    const placeholders = layout.placeholders || [];
    const used = new Set();
    const placed = new Set();

    const hasDecorations = (layout.decorations || []).some(d => d.type === 'shape');
    let editable = elements.filter(el => {
        if (!hasDecorations) return true;
        if (el.type !== 'shape') return true;
        const id = String(el.id || '').toLowerCase();
        return !/^(?:card_\d+|card\d+|left_box|right_box|focus_box|summary_box|content_box|backdrop|box_\d+|line|cover_accent|accent_.*|header_.*|title_.*|divider.*|border_.*|rect_.*|bg_.*)$/i.test(id);
    });

    editable.forEach(el => {
        el.zIndex = Math.max(Number(el.zIndex) || 10, 10);
    });

    // 1. 识别并放置主标题元素
    const titleSlot = placeholders.find(s => s.role === 'title' && s.kind === 'text');
    let titleEl = editable.find(el => el.type === 'text' && (el.id === 'title' || el.role === 'title'));
    if (!titleEl && titleSlot) {
        const texts = editable.filter(el => el.type === 'text').sort((a, b) => (b.style?.fontSize || 0) - (a.style?.fontSize || 0));
        if (texts.length && (texts[0].style?.fontSize || 0) >= 26) {
            titleEl = texts[0];
        }
    }

    if (titleEl && titleSlot) {
        used.add(titleSlot.id);
        placed.add(titleEl);
        titleEl.x = titleSlot.x;
        titleEl.y = titleSlot.y;
        titleEl.width = titleSlot.width;
        titleEl.height = titleSlot.height;
        titleEl.rotation = titleSlot.rotation || 0;
        if (titleSlot.style && Object.keys(titleSlot.style).length) {
            titleEl.style = { ...titleEl.style, ...titleSlot.style };
        }
        if (layout.slotAnimations?.[titleSlot.role]) {
            titleEl.animation = { ...layout.slotAnimations[titleSlot.role] };
        }
    }

    // 2. 专用版式插槽映射
    const layoutId = layout.id || layout.legacyLayoutId;
    const remaining = editable.filter(el => !placed.has(el));

    if (layoutId === 'cover') {
        const subSlot = placeholders.find(s => s.role === 'subtitle');
        const subEl = remaining.find(el => /sub|message|desc/i.test(el.id)) || remaining.find(el => el.type === 'text');
        if (subEl && subSlot) {
            placed.add(subEl);
            used.add(subSlot.id);
            subEl.x = subSlot.x;
            subEl.y = subSlot.y;
            subEl.width = subSlot.width;
            subEl.height = subSlot.height;
            if (subSlot.style) subEl.style = { ...subEl.style, ...subSlot.style };
            if (layout.slotAnimations?.subtitle) subEl.animation = { ...layout.slotAnimations.subtitle };
        }
        reflowCoverAgendaGroups(editable, placed, layout, template, subSlot);
        reflowCoverDescriptions(editable, placed, layout, template, subSlot, presentation);
    } else if (layoutId === 'three-card') {
        const cardSlots = [
            placeholders.find(s => s.role === 'card1'),
            placeholders.find(s => s.role === 'card2'),
            placeholders.find(s => s.role === 'card3')
        ];
        const cardPalette = colors.cardPalette || [
            colors.primary || '#1769AA',
            colors.secondary || '#5B8FF9',
            colors.accent || '#61DDAA',
            '#D8A23A',
            '#7A5AF8',
            '#C84A4A'
        ];

        for (let i = 0; i < 3; i++) {
            const slot = cardSlots[i];
            if (!slot) continue;
            used.add(slot.id);
            const num = i + 1;
            const cardRegex = new RegExp(`card[_-]?${num}`, 'i');
            const cardElements = remaining.filter(el => cardRegex.test(el.id) || el.cardIndex === i);
            const title = cardElements.find(el => /title|heading|header/i.test(el.id));
            const body = cardElements.find(el => /body|content|text|desc/i.test(el.id)) || cardElements.find(el => el !== title);

            const anim = layout.slotAnimations?.[slot.role];
            if (title && body && title !== body) {
                placed.add(title);
                placed.add(body);
                const cColor = cardPalette[i % cardPalette.length];
                title.x = slot.x;
                title.y = slot.y;
                title.width = slot.width;
                title.height = 38;
                title.style = { ...title.style, fontSize: 24, fontWeight: 700, color: cColor, align: 'left', lineHeight: 1.3 };
                body.x = slot.x;
                body.y = slot.y + 46;
                body.width = slot.width;
                body.height = slot.height - 46;
                body.style = { ...body.style, fontSize: 18, fontWeight: 400, color: colors.text || '#344054', align: 'left', lineHeight: 1.6 };
                if (anim) {
                    title.animation = { ...anim };
                    body.animation = { ...anim, delayMs: (anim.delayMs || 0) + 60 };
                }
            } else if (cardElements.length) {
                const single = cardElements[0];
                placed.add(single);
                single.x = slot.x;
                single.y = slot.y;
                single.width = slot.width;
                single.height = slot.height;
                if (slot.style) single.style = { ...single.style, ...slot.style };
                if (anim) single.animation = { ...anim };
            }
        }
    } else if (layoutId === 'two-column') {
        const leftSlot = placeholders.find(s => s.role === 'left');
        const rightSlot = placeholders.find(s => s.role === 'right');
        const cardPalette = colors.cardPalette || [
            colors.primary || '#1769AA',
            colors.secondary || '#5B8FF9',
            colors.accent || '#61DDAA',
            '#D8A23A',
            '#7A5AF8',
            '#C84A4A'
        ];

        const layoutCol = (slot, regex) => {
            if (!slot) return;
            used.add(slot.id);
            const colElements = remaining.filter(el => regex.test(el.id));
            const title = colElements.find(el => /title|heading|header/i.test(el.id));
            const body = colElements.find(el => /body|content|text|desc/i.test(el.id)) || colElements.find(el => el !== title);
            const anim = layout.slotAnimations?.[slot.role];

            if (title && body && title !== body) {
                placed.add(title);
                placed.add(body);
                const colColor = slot.role === 'left' ? cardPalette[0] : cardPalette[1];
                title.x = slot.x;
                title.y = slot.y;
                title.width = slot.width;
                title.height = 40;
                title.style = { ...title.style, fontSize: 24, fontWeight: 700, color: colColor, align: 'left', lineHeight: 1.3 };
                body.x = slot.x;
                body.y = slot.y + 48;
                body.width = slot.width;
                body.height = slot.height - 48;
                body.style = { ...body.style, fontSize: 18, fontWeight: 400, color: colors.text || '#344054', align: 'left', lineHeight: 1.6 };
                if (anim) {
                    title.animation = { ...anim };
                    body.animation = { ...anim, delayMs: (anim.delayMs || 0) + 60 };
                }
            } else if (colElements.length) {
                const single = colElements[0];
                placed.add(single);
                single.x = slot.x;
                single.y = slot.y;
                single.width = slot.width;
                single.height = slot.height;
                if (slot.style) single.style = { ...single.style, ...slot.style };
                if (anim) single.animation = { ...anim };
            }
        };

        layoutCol(leftSlot, /left|col_?1/i);
        layoutCol(rightSlot, /right|col_?2/i);
    } else if (layoutId === 'title-content') {
        const bodySlot = placeholders.find(s => s.role === 'body' && s.kind === 'text');
        if (bodySlot) {
            used.add(bodySlot.id);
            const textElements = remaining.filter(el => el.type === 'text');
            const points = textElements.filter(el => /point|bullet|item/i.test(el.id));
            const notes = textElements.filter(el => /note|hint|source/i.test(el.id));
            const regular = textElements.filter(el => !points.includes(el) && !notes.includes(el));
            const ordered = [...points, ...regular, ...notes];

            if (ordered.length === 1) {
                const el = ordered[0];
                placed.add(el);
                el.x = bodySlot.x;
                el.y = bodySlot.y;
                el.width = bodySlot.width;
                el.height = bodySlot.height;
                if (bodySlot.style) el.style = { ...el.style, ...bodySlot.style };
                if (layout.slotAnimations?.body) el.animation = { ...layout.slotAnimations.body };
            } else if (ordered.length > 1) {
                const count = ordered.length;
                const spacing = Math.min(105, Math.max(68, Math.floor((bodySlot.height - (notes.length ? 50 : 20)) / count)));
                ordered.forEach((el, idx) => {
                    placed.add(el);
                    const isNote = notes.includes(el);
                    el.x = bodySlot.x;
                    el.y = isNote ? (bodySlot.y + bodySlot.height - 40) : (bodySlot.y + idx * spacing);
                    el.width = bodySlot.width;
                    el.height = isNote ? 36 : Math.min(80, spacing - 8);
                    el.style = {
                        ...el.style,
                        fontSize: isNote ? 14 : count <= 3 ? 22 : count <= 5 ? 19 : 17,
                        fontWeight: isNote ? 400 : 500,
                        lineHeight: 1.6,
                        color: isNote ? '#64748B' : (colors.text || '#1F2937'),
                        align: 'left'
                    };
                    if (layout.slotAnimations?.body) {
                        el.animation = { ...layout.slotAnimations.body, delayMs: (layout.slotAnimations.body.delayMs || 150) + idx * 90 };
                    }
                });
            }
        }
    } else if (layoutId === 'summary') {
        const sumSlot = placeholders.find(s => s.role === 'summary');
        const nextSlot = placeholders.find(s => s.role === 'nextSteps');

        const sumEl = remaining.find(el => /summary|recap/i.test(el.id)) || remaining.find(el => el.type === 'text' && !placed.has(el));
        if (sumEl && sumSlot) {
            placed.add(sumEl);
            used.add(sumSlot.id);
            sumEl.x = sumSlot.x; sumEl.y = sumSlot.y; sumEl.width = sumSlot.width; sumEl.height = sumSlot.height;
            if (sumSlot.style) sumEl.style = { ...sumEl.style, ...sumSlot.style };
            if (layout.slotAnimations?.summary) sumEl.animation = { ...layout.slotAnimations.summary };
        }
        const nextEl = remaining.find(el => /next|closing|action|step/i.test(el.id) && !placed.has(el)) || remaining.find(el => el.type === 'text' && !placed.has(el));
        if (nextEl && nextSlot) {
            placed.add(nextEl);
            used.add(nextSlot.id);
            nextEl.x = nextSlot.x; nextEl.y = nextSlot.y; nextEl.width = nextSlot.width; nextEl.height = nextSlot.height;
            if (nextSlot.style) nextEl.style = { ...nextEl.style, ...nextSlot.style };
            if (layout.slotAnimations?.nextSteps) nextEl.animation = { ...layout.slotAnimations.nextSteps };
        }
    } else if (layoutId === 'image-focus') {
        const capSlot = placeholders.find(s => s.role === 'caption');
        const imgSlot = placeholders.find(s => s.role === 'image');
        const imgEl = remaining.find(el => el.type === 'image' && !placed.has(el));
        if (imgEl && imgSlot) {
            placed.add(imgEl);
            used.add(imgSlot.id);
            imgEl.x = imgSlot.x; imgEl.y = imgSlot.y; imgEl.width = imgSlot.width; imgEl.height = imgSlot.height;
            if (layout.slotAnimations?.image) imgEl.animation = { ...layout.slotAnimations.image };
        }
        const capEl = remaining.find(el => /cap|text|desc/i.test(el.id) && !placed.has(el)) || remaining.find(el => el.type === 'text' && !placed.has(el));
        if (capEl && capSlot) {
            placed.add(capEl);
            used.add(capSlot.id);
            capEl.x = capSlot.x; capEl.y = capSlot.y; capEl.width = capSlot.width; capEl.height = capSlot.height;
            if (capSlot.style) capEl.style = { ...capEl.style, ...capSlot.style };
            if (layout.slotAnimations?.caption) capEl.animation = { ...layout.slotAnimations.caption };
        }
    } else if (layoutId === 'quote') {
        const quoteSlot = placeholders.find(s => s.role === 'quote');
        const attrSlot = placeholders.find(s => s.role === 'attribution');
        const quoteEl = remaining.find(el => /quote|golden|statement/i.test(el.id) && !placed.has(el)) || remaining.find(el => el.type === 'text' && !placed.has(el));
        if (quoteEl && quoteSlot) {
            placed.add(quoteEl);
            used.add(quoteSlot.id);
            quoteEl.x = quoteSlot.x; quoteEl.y = quoteSlot.y; quoteEl.width = quoteSlot.width; quoteEl.height = quoteSlot.height;
            if (quoteSlot.style) quoteEl.style = { ...quoteEl.style, ...quoteSlot.style };
            if (layout.slotAnimations?.quote) quoteEl.animation = { ...layout.slotAnimations.quote };
        }
        const attrEl = remaining.find(el => /attr|author|source|note/i.test(el.id) && !placed.has(el)) || remaining.find(el => el.type === 'text' && !placed.has(el));
        if (attrEl && attrSlot) {
            placed.add(attrEl);
            used.add(attrSlot.id);
            attrEl.x = attrSlot.x; attrEl.y = attrSlot.y; attrEl.width = attrSlot.width; attrEl.height = attrSlot.height;
            if (attrSlot.style) attrEl.style = { ...attrEl.style, ...attrSlot.style };
            if (layout.slotAnimations?.attribution) attrEl.animation = { ...layout.slotAnimations.attribution };
        }
    }

    // 3. 兜底处理未放置的元素
    editable.forEach(el => {
        if (!placed.has(el)) {
            const slot = el.type === 'text' ? slotForTextElement(el, placeholders, used)
                : placeholders.find(item => item.kind === el.type && !used.has(item.id));
            if (slot) {
                used.add(slot.id);
                el.x = slot.x; el.y = slot.y; el.width = slot.width; el.height = slot.height;
                if (slot.style) el.style = { ...el.style, ...slot.style };
                if (layout.slotAnimations?.[slot.role]) el.animation = { ...layout.slotAnimations[slot.role] };
            }
        }
    });

    return editable;
}

function mixHex(hexA, hexB, ratio) {
    const parseHex = (hex) => {
        const raw = String(hex || '#0D1F2D').trim().replace(/^#/, '');
        const norm = raw.length === 3 ? raw.split('').map(ch => ch + ch).join('') : raw.padEnd(6, '0').slice(0, 6);
        return [0, 2, 4].map(offset => Number.parseInt(norm.slice(offset, offset + 2), 16) || 0);
    };
    const a = parseHex(hexA);
    const b = parseHex(hexB);
    const t = Math.max(0, Math.min(1, Number(ratio) || 0));
    return '#' + [0, 1, 2].map(i => Math.round(a[i] + (b[i] - a[i]) * t).toString(16).padStart(2, '0')).join('').toUpperCase();
}

function applySlideEmphasis(slide, { background, templateLayers, elements, definition, template, layout, master, theme }) {
    const emphasis = String(slide.emphasis || '');
    if (!['dark', 'tint'].includes(emphasis)) return background;
    if (master?.id === 'editorial_dark' || master?.id === 'master_hero') return background;
    if (background?.imageAssetRef) return background;
    const themeSpec = require('./themes').getTheme(template?.id);
    const heroMaster = (definition.masters || []).find(item => item.id === 'editorial_dark' || item.id === 'master_hero');
    const masterFill = background?.fill || theme.colors?.background || '#FFFFFF';
    const isAlreadyDark = colors.contrast(masterFill, '#FFFFFF') >= 4.5;
    const tintFill = layout.editorial?.tint || themeSpec?.palette?.tint || masterFill;
    const candidateHero = heroMaster?.background?.fill || themeSpec?.palette?.heroBg;
    const resolveDarkFill = () => {
        if (candidateHero && colors.contrast(candidateHero, '#FFFFFF') >= 4.5) return candidateHero;
        const darkVariant = require('./presentation-editorial-templates').adaptEditorialTemplateForTone(template, 'dark');
        const darkMasters = darkVariant?.definition?.masters || darkVariant?.masters || [];
        const darkHero = darkMasters.find(item => item.id === 'editorial_dark' || item.id === 'master_hero')?.background?.fill;
        if (darkHero && colors.contrast(darkHero, '#FFFFFF') >= 4.5) return darkHero;
        return '#121820';
    };
    const darkFill = emphasis === 'dark' ? resolveDarkFill() : (candidateHero || '#0D1F2D');
    const heroInk = themeSpec?.palette?.heroInk || '#F8FAFC';
    const heroMuted = themeSpec?.palette?.heroMuted || '#CBD5E1';
    const darkRule = themeSpec?.palette?.heroRule || mixHex(darkFill, '#FFFFFF', 0.24);
    const accentColor = themeSpec?.palette?.accent || theme.colors?.accent || '#D99B43';

    if (emphasis === 'tint') {
        const nextFill = isAlreadyDark ? mixHex(masterFill, tintFill, 0.35) : tintFill;
        const nextBg = { ...background, fill: nextFill };
        if (isAlreadyDark) {
            const liftedCard = mixHex(nextFill, '#FFFFFF', 0.08);
            const cardOrig = String(themeSpec?.palette?.surfaceAlt || '').toUpperCase();
            for (const el of templateLayers) {
                if (el.type !== 'shape' || !el.style) continue;
                const fill = String(el.style.fill || '').toUpperCase();
                if (cardOrig && fill === cardOrig) {
                    el.style = { ...el.style, fill: liftedCard };
                }
            }
        }
        const combined = [...templateLayers, ...elements];
        for (const el of combined) {
            if (el.type !== 'text' || !el.style) continue;
            const bg = colors.textBackground({ ...slide, background: nextBg, elements: combined }, el);
            if (colors.contrast(el.style.color, bg) < 4.5) {
                el.style = { ...el.style, color: colors.readable(bg, el.style.color) };
            }
        }
        return nextBg;
    }

    // 深色强调模式（emphasis === 'dark'）
    const nextBg = { ...background, fill: darkFill };
    const darkCardFill = isAlreadyDark ? (themeSpec?.palette?.surfaceAlt || mixHex(darkFill, '#FFFFFF', 0.11)) : mixHex(darkFill, '#FFFFFF', 0.11);
    const darkCardAlt = mixHex(darkFill, '#FFFFFF', 0.16);
    const isLightFill = (hex) => colors.contrast(hex || '#FFFFFF', '#000000') >= 9.0;

    if (!isAlreadyDark) {
        for (const el of templateLayers) {
            if (el.type !== 'shape' || !el.style) continue;
            const opacity = el.style.opacity === undefined ? 1 : Number(el.style.opacity);
            if (opacity <= 0) continue;
            const fill = el.style.fill || '#FFFFFF';
            const thinRule = Number(el.height) <= 4 || Number(el.width) <= 4;
            const thinAccent = !thinRule && (Number(el.height) <= 12 || Number(el.width) <= 12);
            if (thinRule) {
                if (isLightFill(fill) || colors.contrast(fill, darkFill) < 1.8) {
                    el.style = { ...el.style, fill: darkRule, stroke: darkRule };
                }
            } else if (isLightFill(fill)) {
                const useAlt = /right_ground|badge|num_bg|pill|tag/i.test(String(el.id || ''));
                el.style = {
                    ...el.style,
                    fill: useAlt ? darkCardAlt : darkCardFill,
                    stroke: darkRule,
                    strokeWidth: Math.max(1, Number(el.style.strokeWidth || 1))
                };
            } else if (thinAccent && colors.contrast(fill, darkFill) < 2.2) {
                const lift = colors.contrast(accentColor, darkFill) >= 3.0 ? accentColor : darkRule;
                el.style = { ...el.style, fill: lift, stroke: lift };
            } else if (colors.contrast(fill, darkFill) < 1.6) {
                el.style = { ...el.style, fill: darkCardAlt, stroke: darkRule, strokeWidth: Math.max(1, Number(el.style.strokeWidth || 1)) };
            }
        }
    }

    for (const el of elements) {
        if (el.type === 'chart' && el.options) {
            el.options = { ...el.options, background: darkCardFill, textColor: heroInk, gridColor: darkRule };
        } else if (el.type === 'table' && el.style) {
            el.style = { ...el.style, cellFill: darkCardFill, cellColor: heroInk, borderColor: darkRule };
        } else if (el.type === 'diagram' && el.style) {
            el.style = { ...el.style, fill: darkCardFill, textColor: heroInk, stroke: colors.contrast(accentColor, darkCardFill) >= 3 ? accentColor : heroInk };
        }
    }

    const combined = [...templateLayers, ...elements];
    for (const el of combined) {
        if (el.type !== 'text' || !el.style) continue;
        const bg = colors.textBackground({ ...slide, background: nextBg, elements: combined }, el);
        if (colors.contrast(el.style.color, bg) >= 4.5) continue;
        const isMutedRole = Number(el.style.fontSize || 20) <= 15 || /footer|caption|muted|label/i.test(String(el.id || ''));
        const isAccentRole = (el.locked && /num|number|badge|chip|tag|label/i.test(String(el.id || ''))) || /^value\d+$/.test(String(el.id || ''));
        let preferred = heroInk;
        if (isAccentRole && colors.contrast(accentColor, bg) >= 4.5) preferred = accentColor;
        else if (isMutedRole && colors.contrast(heroMuted, bg) >= 4.5) preferred = heroMuted;
        el.style = { ...el.style, color: colors.readable(bg, preferred) };
    }
    return nextBg;
}

function rethemeVisualElements(elements, { background, templateLayers, template, theme, forcePalette = false }) {
    const slideBg = background?.fill || theme?.colors?.background || '#FFFFFF';
    const isDark = colors.contrast(slideBg, '#FFFFFF') >= 4.5;
    const baseTheme = require('./themes').getTheme(template?.id);
    const tonedPalette = baseTheme ? require('./themes/tones').resolveThemePaletteForTone(baseTheme, isDark ? 'dark' : 'light') : null;
    const stageDec = (templateLayers || []).find(item => item.type === 'shape' && /(?:visual_stage_bg|kc_chart_bg)$/i.test(String(item.id || '')));
    const cardSurface = stageDec?.style?.fill || tonedPalette?.surfaceAlt || (isDark ? mixHex(slideBg, '#FFFFFF', 0.08) : '#FFFFFF');
    const cardBorder = stageDec?.style?.stroke || tonedPalette?.rule || (isDark ? mixHex(slideBg, '#FFFFFF', 0.22) : '#CBD5E1');
    const primary = theme?.colors?.primary || tonedPalette?.primary || '#1769AA';
    const headerText = colors.readable(primary, tonedPalette?.onPrimary || '#FFFFFF');
    const cellText = colors.readable(cardSurface, theme?.colors?.text || tonedPalette?.ink || (isDark ? '#F1F5F9' : '#16202A'));
    const diagText = colors.readable(slideBg, theme?.colors?.text || tonedPalette?.ink || (isDark ? '#F1F5F9' : '#16202A'));
    const chartColors = Array.isArray(theme?.chartPalette) && theme.chartPalette.length
        ? theme.chartPalette
        : (Array.isArray(tonedPalette?.chartPalette) && tonedPalette.chartPalette.length ? tonedPalette.chartPalette : null);

    for (const element of elements) {
        if (element.type === 'chart') {
            const curBg = element.options?.background;
            const wrongPolarity = !curBg || (colors.contrast(curBg, '#FFFFFF') >= 4.5) !== isDark;
            const hasColors = Array.isArray(element.options?.colors) && element.options.colors.length > 0;
            element.options = {
                ...(element.options || {}),
                ...(forcePalette || wrongPolarity ? { background: cardSurface, textColor: cellText, gridColor: cardBorder } : {}),
                ...(chartColors && (forcePalette || !hasColors) ? { colors: chartColors } : {})
            };
        } else if (element.type === 'table') {
            const curFill = element.style?.cellFill;
            const wrongPolarity = !curFill || (colors.contrast(curFill, '#FFFFFF') >= 4.5) !== isDark;
            if (forcePalette || wrongPolarity) {
                element.style = {
                    ...(element.style || {}),
                    headerFill: primary,
                    headerColor: headerText,
                    cellFill: cardSurface,
                    cellColor: cellText,
                    borderColor: cardBorder
                };
            }
        } else if (element.type === 'diagram') {
            const curFill = element.style?.fill;
            const wrongPolarity = !curFill || (colors.contrast(curFill, '#FFFFFF') >= 4.5) !== isDark;
            if (forcePalette || wrongPolarity) {
                element.style = {
                    ...(element.style || {}),
                    fill: slideBg,
                    stroke: primary,
                    textColor: diagText
                };
            }
        }
    }
}

function applyTemplateLayoutLayers(content, template, { reflow = false, recolor = false, templateChanged = false, slideNumberOffset = 0, normalizePresentation } = {}) {
    const definition = template?.definition || template || {};
    if (!Array.isArray(definition.masters) || !definition.masters.length) return content;
    const theme = definition.theme || content.theme || {};
    const controls = definition.brandControls || template?.brandControls || {};
    const reservedBrandSlots = controls.lockBrandElements
        ? (controls.footerText ? 1 : 0) + (controls.showPageNumber ? 1 : 0) + (controls.logoAssetRef ? 1 : 0)
        : 0;
    const maxSlideElements = Math.max(1, 100 - reservedBrandSlots);
    const shouldOverrideBackground = Boolean(reflow || recolor || templateChanged);
    const slides = (content.slides || []).map((slide, slideIndex) => {
        const layout = layoutForSlide(template, slide, slideIndex + slideNumberOffset);
        if (!layout) return slide;
        const resolvedKind = String(layout.legacyLayoutId || layout.id || '').replace(/^design-/, '');
        const nextType = resolvedKind === 'cover' ? 'cover' : resolvedKind === 'section' ? 'section' : 'content';
        const master = definition.masters.find(item => item.id === layout.masterId) || null;
        let elements = (slide.elements || []).filter(element => !String(element.id || '').startsWith('pivotTemplate_')).map(element => JSON.parse(JSON.stringify(element)));
        if (reflow) {
            elements = reflowSlideElements(elements, layout, template, content);
        } else {
            elements.forEach(element => {
                element.zIndex = Math.max(Number(element.zIndex) || 10, 10);
            });
        }
        let background = shouldOverrideBackground && master?.background ? {
            fill: master.background.fill || slide.background?.fill || theme.colors?.background || '#FFFFFF',
            imageAssetRef: master.background.imageAssetRef || '',
            opacity: master.background.opacity === undefined || master.background.opacity === null ? 1 : master.background.opacity,
            ...(master.background.pattern ? { pattern: master.background.pattern } : {})
        } : slide.background;
        const templateLayers = templateLayerElements(template, layout, slideIndex + slideNumberOffset, content);
        if (shouldOverrideBackground && !background?.imageAssetRef) {
            rethemeVisualElements(elements, { background, templateLayers, template, theme, forcePalette: Boolean(recolor || templateChanged) });
        }
        if ((shouldOverrideBackground || (slide.emphasis === 'dark' && colors.contrast(background?.fill || '#FFFFFF', '#FFFFFF') >= 4.5)) && slide.emphasis) {
            background = applySlideEmphasis(slide, { background, templateLayers, elements, definition, template, layout, master, theme });
        }
        if (!reflow && recolor && !background?.imageAssetRef) {
            const used = new Set();
            for (const element of elements.filter(item => item.type === 'text')) {
                const slot = slotForTextElement(element, layout.placeholders || [], used);
                if (slot) used.add(slot.id);
                const surface = colors.textBackground({ ...slide, background, elements: [...templateLayers, ...elements] }, element);
                const previousPalette = [content.theme?.colors?.text, content.theme?.colors?.primary, content.theme?.colors?.secondary, content.theme?.colors?.accent].filter(Boolean).map(color => color.toUpperCase());
                const current = String(element.style?.color || '').toUpperCase();
                const inherited = previousPalette.includes(current) || (slot && ['title', 'subtitle'].includes(slot.role));
                const preferred = inherited ? slot?.style?.color || theme.colors?.text : element.style?.color;
                element.style = { ...element.style, fontFamily: theme.fonts?.[Number(element.style?.fontSize) >= 24 ? 'heading' : 'body'] || element.style?.fontFamily,
                    color: colors.readable(surface, preferred || theme.colors?.text) };
            }
        }
        const allowedDecorations = templateLayers.slice(0, Math.max(0, maxSlideElements - elements.length));
        return { ...slide, type: nextType, layoutId: layout.id, background, transition: layout.defaultTransition?.type !== 'none' ? { ...layout.defaultTransition } : slide.transition, elements: [...allowedDecorations, ...elements] };
    });
    const result = { ...content, theme: { ...content.theme, ...theme, colors: { ...(content.theme?.colors || {}), ...(theme.colors || {}) }, fonts: { ...(content.theme?.fonts || {}), ...(theme.fonts || {}) } }, slides };
    return typeof normalizePresentation === 'function' ? normalizePresentation(result) : result;
}

function applyTemplateBrandControls(content, template, { slideNumberOffset = 0, normalizePresentation } = {}) {
    const controls = template?.definition?.brandControls || template?.brandControls || {};
    const hasExistingBrandElements = (content.slides || []).some(slide => (slide.elements || []).some(element => String(element.id || '').startsWith('pivotBrand_')));
    if (!controls.lockBrandElements && !controls.lockFonts && !hasExistingBrandElements) return content;
    const theme = template?.definition?.theme || content.theme || {};
    const slides = (content.slides || []).map((slide, slideIndex) => {
        let elements = (slide.elements || []).filter(element => !String(element.id || '').startsWith('pivotBrand_')).map(element => ({ ...element, style: element.style ? { ...element.style } : element.style }));
        if (controls.lockFonts) {
            elements = elements.map(element => element.type === 'text' ? { ...element, style: { ...element.style, fontFamily: Number(element.style?.fontSize || 0) >= 24 ? theme.fonts?.heading || element.style?.fontFamily : theme.fonts?.body || element.style?.fontFamily } } : element);
        }
        if (controls.lockBrandElements) {
            const slideBg = slide.background?.fill || theme.colors?.background || '#FFFFFF';
            const textColor = colors.readable(slideBg, theme.colors?.text || '#1F2937');
            const width = content.width || 1280;
            const footerY = Math.max(48, Number(content.height || 720) - 48);
            if (controls.footerText) elements.push({ id: 'pivotBrand_footer', type: 'text', x: 64, y: footerY, width: Math.min(900, width - 200), height: 24, rotation: 0, zIndex: 990, locked: true, visible: true, sourceRefs: [], content: { text: controls.footerText }, style: { fontFamily: theme.fonts?.body || 'Microsoft YaHei', fontSize: 10, fontWeight: 400, color: textColor, align: 'left', verticalAlign: 'middle', lineHeight: 1.2, italic: false, underline: false, bullet: false, padding: 0 } });
            if (controls.showPageNumber) elements.push({ id: 'pivotBrand_page', type: 'text', x: width - 120, y: footerY, width: 56, height: 24, rotation: 0, zIndex: 991, locked: true, visible: true, sourceRefs: [], content: { text: String(slideIndex + slideNumberOffset + 1) }, style: { fontFamily: theme.fonts?.body || 'Microsoft YaHei', fontSize: 10, fontWeight: 400, color: textColor, align: 'right', verticalAlign: 'middle', lineHeight: 1.2, italic: false, underline: false, bullet: false, padding: 0 } });
            if (controls.logoAssetRef) elements.push({ id: 'pivotBrand_logo', type: 'image', x: width - 200, y: 28, width: 120, height: 48, rotation: 0, zIndex: 992, locked: true, visible: true, sourceRefs: [], assetRef: controls.logoAssetRef, fit: 'contain', opacity: 1, alt: '组织品牌 Logo' });
        }
        return { ...slide, elements };
    });
    const result = { ...content, theme: { ...content.theme, ...theme, colors: { ...(content.theme?.colors || {}), ...(theme.colors || {}) }, fonts: { ...(content.theme?.fonts || {}), ...(theme.fonts || {}) } }, slides };
    return typeof normalizePresentation === 'function' ? normalizePresentation(result) : result;
}

module.exports = {
    applyTemplateLayoutLayers,
    applyTemplateBrandControls
};
