'use strict';

const { shape, label } = require('./presentation-editorial-templates');

function roleOf(id, roles) { return roles.find(role => id === role || new RegExp(`^${role}_[2-9]$`).test(id)); }
function grouped(slide, roles) {
    return (slide.elements || []).filter(element => !element.locked && element.type === 'text' && roleOf(element.id, roles))
        .flatMap(element => String(element.content?.text || '').split('\n\n').map(text => ({ ...element, content: { text } })));
}

function resolveEditorialLayout(layout, slide) {
    const next = JSON.parse(JSON.stringify(layout));
    const { kind, templateId, tint, surfaceAlt, rule, primary, secondary, onPrimary, accent, ink } = layout.editorial;
    const isTraining = templateId === 'learning-studio';
    const isFormal = templateId === 'institutional-report';
    const badgeInk = onPrimary || '#FFFFFF';
    const cardFillLeft = tint || '#E8EFF4';
    const cardFillRight = surfaceAlt || '#FFFFFF';
    const slots = next.placeholders;
    const groups = ['executive-summary', 'comparison', 'risk-actions', 'two-column'].includes(kind)
        ? kind === 'executive-summary' ? ['body', 'evidence'] : ['left', 'right'] : [];
    const groupCounts = [];
    for (const role of groups) {
        const original = slots.find(slot => slot.role === role);
        const items = grouped(slide, [role]);
        const count = Math.max(1, items.length), gap = count > 2 ? 14 : 24;
        groupCounts.push(count);
        if (count === 2) {
            original.y = 286; original.height = 112;
            slots.push({ ...original, id: `slot_${role}_2`, role: `${role}_2`, y: 458, height: 112 });
        } else if (count >= 3) {
            // 多段内容按字数估算行权重分配槽位高度，避免长段落被均分压扁截断。
            const weights = items.map(item => Math.max(1, Math.ceil(Array.from(String(item.content?.text || '').trim()).length / 18)));
            const totalWeight = weights.reduce((sum, w) => sum + w, 0) || count;
            const avail = Math.max(120, 300 - gap * (count - 1));
            let curY = original.y;
            weights.forEach((weight, index) => {
                const h = index === count - 1
                    ? Math.max(44, original.y + 300 - curY)
                    : Math.max(44, Math.floor(avail * weight / totalWeight));
                if (index === 0) {
                    original.height = h;
                } else {
                    slots.push({ ...original, id: `slot_${role}_${index + 1}`, role: `${role}_${index + 1}`, y: curY, height: h });
                }
                curY += h + gap;
            });
        } else {
            original.height = 300;
        }
    }
    if (groups.length === 2) {
        const pairedTwoRows = groupCounts[0] === 2 && groupCounts[1] === 2;
        next.decorations = (next.decorations || []).filter(dec => !['left_ground', 'right_ground', 'pair_bridge', 'pair_bridge_second'].includes(dec.id));
        if (isTraining) {
            // 培训讲解：左右独立圆角大卡片（2x2 时在两卡内部加横向细分割线，保持行对齐）
            next.decorations.unshift(
                shape('left_ground', 80, 214, 540, 396, cardFillRight, 1, 16, 0, { stroke: rule, strokeWidth: 1 }),
                shape('right_ground', 660, 214, 540, 396, cardFillLeft, 1, 16, 0, { stroke: rule, strokeWidth: 1 })
            );
            if (pairedTwoRows) {
                next.decorations.push(
                    shape('pair_bridge', 108, 426, 484, 1, rule),
                    shape('pair_bridge_second', 688, 426, 484, 1, rule)
                );
            }
        } else if (isFormal) {
            // 政企正式：双栏表头下的正式公文对照表体
            if (pairedTwoRows) {
                next.decorations.unshift(
                    shape('left_ground', 80, 266, 1120, 152, cardFillRight, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                    shape('right_ground', 80, 424, 1120, 174, cardFillLeft, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                    shape('pair_bridge', 639, 266, 2, 332, rule)
                );
            } else {
                next.decorations.unshift(
                    shape('left_ground', 80, 266, 558, 336, cardFillRight, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                    shape('right_ground', 642, 266, 558, 336, cardFillLeft, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                    shape('pair_bridge', 639, 266, 2, 336, rule)
                );
            }
        } else {
            // 咨询式简报：2x2 成对横带或左右锐利分栏
            if (pairedTwoRows) {
                next.decorations.unshift(
                    shape('left_ground', 80, 266, 1120, 146, cardFillLeft, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                    shape('right_ground', 80, 438, 1120, 146, cardFillRight, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                    shape('pair_bridge', 638, 282, 1, 98, rule),
                    shape('pair_bridge_second', 638, 458, 1, 98, rule)
                );
            } else {
                next.decorations.unshift(
                    shape('left_ground', 80, 266, 536, 332, cardFillLeft, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                    shape('right_ground', 664, 266, 536, 332, cardFillRight, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                    shape('pair_bridge', 638, 266, 1, 332, rule)
                );
            }
        }
    }
    if (kind === 'agenda') {
        const count = Math.max(1, grouped(slide, Array.from({ length: 8 }, (_, i) => `step${i + 1}`)).length);
        if (isTraining) {
            // 培训讲解：独立纯白大圆角议程卡 + 深绿圆角序号徽章
            const gap = count > 5 ? 10 : 14;
            const rowHeight = Math.min(108, Math.floor((396 - gap * (count - 1)) / count));
            const top = 214;
            next.placeholders = slots.filter(slot => !/^step/.test(slot.role) || Number(slot.role.slice(4)) <= count).map(slot => {
                if (!/^step/.test(slot.role)) return slot;
                const idx = Number(slot.role.slice(4)) - 1;
                return { ...slot, x: 184, y: top + idx * (rowHeight + gap), height: rowHeight, width: 984, style: { ...slot.style, fontSize: count > 5 ? 23 : 28, fontWeight: 500, verticalAlign: 'middle' } };
            });
            for (let index = 0; index < count; index++) {
                const y = top + index * (rowHeight + gap);
                const badgeH = Math.min(34, rowHeight - 10);
                const badgeY = y + Math.round((rowHeight - badgeH) / 2);
                next.decorations.push(
                    shape(`agenda_card_${index}`, 80, y, 1120, rowHeight, cardFillRight, 1, 12, 0, { stroke: rule, strokeWidth: 1 }),
                    shape(`agenda_badge_${index}`, 98, badgeY, 64, badgeH, primary, 1, Math.round(badgeH / 2), 1),
                    label(`agenda_number_${index}`, String(index + 1).padStart(2, '0'), 98, badgeY, 64, badgeInk, count > 5 ? 16 : 19, 'center', badgeH)
                );
            }
        } else if (isFormal) {
            // 政企正式：双栏对称正式目录框（>=4项分左右两列，<=3项通栏方框序号）
            const twoCols = count >= 4;
            const perCol = twoCols ? Math.ceil(count / 2) : count;
            const top = 216;
            const rowHeight = Math.min(110, Math.floor(392 / perCol));
            next.placeholders = slots.filter(slot => !/^step/.test(slot.role) || Number(slot.role.slice(4)) <= count).map(slot => {
                if (!/^step/.test(slot.role)) return slot;
                const idx = Number(slot.role.slice(4)) - 1;
                const col = twoCols && idx >= perCol ? 1 : 0;
                const row = twoCols ? (idx % perCol) : idx;
                const baseX = col === 0 ? 80 : 656;
                const colW = twoCols ? 544 : 1120;
                return { ...slot, x: baseX + 86, y: top + row * rowHeight + 6, height: Math.max(38, rowHeight - 14), width: colW - 104, style: { ...slot.style, fontSize: twoCols ? 24 : 28, fontWeight: 500, verticalAlign: 'middle' } };
            });
            for (let index = 0; index < count; index++) {
                const col = twoCols && index >= perCol ? 1 : 0;
                const row = twoCols ? (index % perCol) : index;
                const baseX = col === 0 ? 80 : 656;
                const colW = twoCols ? 544 : 1120;
                const y = top + row * rowHeight;
                const boxH = rowHeight - 14;
                next.decorations.push(
                    shape(`agenda_box_${index}`, baseX, y + 6, colW, boxH, cardFillRight, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                    shape(`agenda_num_bg_${index}`, baseX, y + 6, 68, boxH, primary, 1, 0, 1),
                    label(`agenda_number_${index}`, String(index + 1).padStart(2, '0'), baseX, y + 6, 68, badgeInk, 22, 'center', boxH)
                );
            }
        } else {
            // 咨询式简报：极简编号 + 细分割线，序号、文字与分隔线严格居中对齐
            const rowHeight = Math.min(96, Math.floor(408 / count));
            const top = 216;
            const numSize = count > 5 ? 24 : 30;
            next.placeholders = slots.filter(slot => !/^step/.test(slot.role) || Number(slot.role.slice(4)) <= count).map(slot => /^step/.test(slot.role)
                ? { ...slot, x: 184, y: top + (Number(slot.role.slice(4)) - 1) * rowHeight, height: rowHeight, width: 996, style: { ...slot.style, fontSize: count > 5 ? 24 : 28, fontWeight: 500, verticalAlign: 'middle' } } : slot);
            for (let index = 0; index < count; index++) {
                const y = top + index * rowHeight;
                next.decorations.push(
                    label(`agenda_number_${index}`, String(index + 1).padStart(2, '0'), 90, y, 72, primary, numSize, 'left', rowHeight),
                    shape(`agenda_rule_${index}`, 80, y + rowHeight - 1, 1120, 1, rule)
                );
            }
        }
    }
    if (['process', 'timeline', 'three-card', 'roadmap', 'key-metrics'].includes(kind)) {
        const prefix = kind === 'key-metrics' ? 'value' : ['process', 'timeline'].includes(kind) ? 'step' : 'card';
        const count = Math.max(1, (slide.elements || []).filter(element => new RegExp(`^${prefix}\\d+$`).test(element.id)).length);
        const gap = isFormal ? 24 : count >= 4 ? 22 : 34;
        const width = (1120 - gap * (count - 1)) / count;
        if (kind === 'key-metrics' && count >= 4 && !slots.some(slot => slot.role === 'value4')) {
            const val3 = slots.find(slot => slot.role === 'value3');
            const lbl3 = slots.find(slot => slot.role === 'label3');
            if (val3) slots.push({ ...val3, id: 'slot_value4', role: 'value4' });
            if (lbl3) slots.push({ ...lbl3, id: 'slot_label4', role: 'label4' });
        }
        next.placeholders = slots.filter(slot => !/\d+$/.test(slot.role) || Number(slot.role.match(/\d+$/)[0]) <= count).map(slot => {
            const number = slot.role.match(/\d+$/);
            if (!number) return slot;
            const shrinkStyle = count >= 4 && kind === 'key-metrics' && slot.role.startsWith('value')
                ? { ...slot.style, fontSize: Math.min(Number(slot.style?.fontSize || 52), 48) }
                : slot.style;
            return { ...slot, x: 96 + (Number(number[0]) - 1) * (width + gap), width: width - 32, style: shrinkStyle };
        });
        if (!isTraining && !isFormal && ['process', 'timeline'].includes(kind)) {
            // 咨询式时间线：顶部贯通横向轴线（严格对齐左右卡片边界）
            next.decorations.push(shape('timeline_axis', 80, 252, 1120, 2, rule));
        }
        for (let index = 0; index < count; index++) {
            const x = 80 + index * (width + gap);
            if (isTraining) {
                // 培训讲解：纯白大圆角描边卡片 + 顶部胶囊色条 + 深绿圆角编号徽章
                next.decorations.push(
                    shape(`item_card_${index}`, x, 212, width, 388, cardFillRight, 1, 16, 0, { stroke: rule, strokeWidth: 1 }),
                    shape(`item_rule_${index}`, x + 22, 230, 56, 6, index % 2 === 0 ? primary : (accent || secondary || primary), 1, 3, 1)
                );
                if (kind === 'key-metrics') {
                    next.decorations.push(shape(`item_kpi_div_${index}`, x + 22, 392, 44, 3, index % 2 === 0 ? primary : (accent || secondary || primary), 0.9, 2, 1));
                } else {
                    next.decorations.push(
                        shape(`item_badge_${index}`, x + 22, 250, 54, 34, primary, 1, 17, 1),
                        label(`item_number_${index}`, String(index + 1).padStart(2, '0'), x + 22, 250, 54, badgeInk, 18, 'center', 34)
                    );
                }
            } else if (isFormal) {
                // 政企正式：政务藏青方框结构（指标为上下蓝金双线居中卡片；步骤/卡片为蓝顶栏+金内线+细边方框）
                if (kind === 'key-metrics') {
                    next.decorations.push(
                        shape(`item_card_${index}`, x, 220, width, 368, cardFillRight, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                        shape(`item_rule_${index}`, x, 220, width, 5, primary, 1, 0, 1),
                        shape(`item_kpi_div_${index}`, Math.round(x + (width - 44) / 2), 408, 44, 3, accent || primary, 0.9, 0, 1),
                        shape(`item_bottom_${index}`, x, 584, width, 3, accent || rule, 1, 0, 1)
                    );
                } else {
                    next.decorations.push(
                        shape(`item_card_${index}`, x, 216, width, 384, cardFillRight, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                        shape(`item_head_${index}`, x, 216, width, 54, index % 2 === 0 ? primary : (secondary || primary), 1, 0, 1),
                        shape(`item_gold_${index}`, x, 270, width, 3, accent || rule, 1, 0, 1),
                        label(`item_number_${index}`, `第 ${String(index + 1).padStart(2, '0')} 项`, x, 216, width, badgeInk, 20, 'center', 54)
                    );
                }
            } else {
                // 咨询式简报：精致轻描边白卡 + 顶色条分层（指标左侧粗竖线 / 流程轴线节点）
                if (kind === 'key-metrics') {
                    next.decorations.push(
                        shape(`item_card_${index}`, x, 224, width, 364, cardFillRight, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                        shape(`item_spine_${index}`, x, 224, 5, 364, index % 2 === 0 ? primary : (accent || primary), 1, 0, 1),
                        shape(`item_rule_${index}`, x, 224, width, 1, rule, 1, 0, 1),
                        shape(`item_kpi_div_${index}`, x + 22, 390, 44, 3, index % 2 === 0 ? primary : (accent || primary), 0.9, 0, 1)
                    );
                } else if (['process', 'timeline'].includes(kind)) {
                    next.decorations.push(
                        shape(`item_card_${index}`, x, 286, width, 304, cardFillRight, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                        shape(`item_node_${index}`, x, 244, 18, 18, index === 0 ? (accent || primary) : primary, 1, 0, 1),
                        label(`item_number_${index}`, String(index + 1).padStart(2, '0'), x + 28, 210, width - 32, primary, 30)
                    );
                } else {
                    next.decorations.push(
                        shape(`item_card_${index}`, x, 216, width, 376, cardFillRight, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                        shape(`item_rule_${index}`, x, 216, width, 4, index === 0 ? primary : index === 1 ? (secondary || primary) : (accent || primary), 1, 0, 1),
                        label(`item_number_${index}`, String(index + 1).padStart(2, '0'), x + 20, 232, width - 40, primary, 30)
                    );
                }
            }
        }
    }
    if (kind === 'title-content') {
        const items = grouped(slide, ['body']);
        const count = Math.max(1, Math.min(8, items.length));
        const gap = count > 4 ? 10 : 16;
        const avail = 388 - gap * (count - 1);
        const original = slots.find(slot => slot.role === 'body');
        if (count === 1) {
            original.x = 116;
            original.width = 1048;
            original.y = isFormal ? 246 : 242;
            original.height = 350;
            if (isTraining) {
                next.decorations.push(shape('body_single_card', 80, 212, 1120, 404, cardFillRight, 1, 16, 0, { stroke: rule, strokeWidth: 1 }));
            } else if (!isFormal) {
                next.decorations.push(
                    shape('body_single_card', 80, 212, 1120, 404, cardFillRight, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                    shape('body_single_spine', 80, 212, 6, 404, primary, 1, 0, 1),
                    shape('body_single_accent', 80, 212, 6, 84, accent || primary, 1, 0, 2)
                );
            }
        } else {
            const weights = items.length ? items.slice(0, count).map(el => Math.max(1, Math.ceil(Array.from(String(el.content?.text || '')).length / 32))) : [1];
            const totalWeight = weights.reduce((sum, w) => sum + w, 0) || 1;
            const minimum = Math.min(38, Math.floor(avail / count));
            const heights = weights.map(w => minimum + Math.floor((avail - minimum * count) * w / totalWeight));
            let curY = isTraining ? 216 : isFormal ? 236 : 216;
            const textX = isTraining ? 168 : isFormal ? 166 : 158;
            const textW = isTraining ? 1004 : isFormal ? 1004 : 1018;
            const padY = count >= 5 ? 4 : 8;
            const bodyFontSize = count >= 7 ? 20 : count >= 5 ? 22 : (original.style?.fontSize || 28);
            const bodyLineHeight = count >= 5 ? 1.24 : (original.style?.lineHeight || 1.32);
            const denseStyle = { ...original.style, fontSize: bodyFontSize, lineHeight: bodyLineHeight, ...(!isFormal ? { verticalAlign: 'middle' } : {}) };
            original.x = textX;
            original.width = textW;
            original.y = curY + (isFormal ? 0 : padY);
            original.height = Math.max(30, heights[0] - (isFormal ? 0 : padY * 2));
            original.style = denseStyle;
            const addRowDec = (idx, yPos, hVal) => {
                if (isTraining) {
                    const badgeH = Math.min(32, Math.max(22, hVal - 8));
                    const badgeY = yPos + Math.max(4, Math.floor((hVal - badgeH) / 2));
                    next.decorations.push(
                        shape(`body_card_${idx}`, 80, yPos, 1120, hVal, cardFillRight, 1, 12, 0, { stroke: rule, strokeWidth: 1 }),
                        shape(`body_badge_${idx}`, 98, badgeY, 48, badgeH, tint || cardFillLeft, 1, 8, 1),
                        label(`body_number_${idx}`, String(idx + 1).padStart(2, '0'), 98, badgeY, 48, primary, 18, 'center', badgeH)
                    );
                } else if (isFormal) {
                    next.decorations.push(
                        label(`body_number_${idx}`, `（${idx + 1}）`, 96, yPos + 2, 68, primary, 18),
                        ...(idx > 0 ? [shape(`body_sep_${idx}`, 108, yPos - Math.floor(gap / 2), 1064, 1, rule)] : [])
                    );
                } else {
                    const badgeH = Math.min(30, Math.max(22, hVal - 8));
                    const badgeY = yPos + Math.max(4, Math.floor((hVal - badgeH) / 2));
                    next.decorations.push(
                        shape(`body_card_${idx}`, 80, yPos, 1120, hVal, cardFillRight, 1, 0, 0, { stroke: rule, strokeWidth: 1 }),
                        shape(`body_tick_${idx}`, 80, yPos, 5, hVal, idx === 0 ? (accent || primary) : primary, 1, 0, 1),
                        shape(`body_num_bg_${idx}`, 98, badgeY, 44, badgeH, cardFillLeft, 1, 4, 1),
                        label(`body_number_${idx}`, String(idx + 1).padStart(2, '0'), 98, badgeY, 44, primary, 18, 'center', badgeH)
                    );
                }
            };
            addRowDec(0, curY, heights[0]);
            curY += heights[0] + gap;
            for (let index = 1; index < count; index++) {
                const h = heights[index] || Math.floor(avail / count);
                slots.push({ ...original, id: `slot_body_${index + 1}`, role: `body_${index + 1}`, x: textX, width: textW, y: curY + (isFormal ? 0 : padY), height: Math.max(30, h - (isFormal ? 0 : padY * 2)) });
                addRowDec(index, curY, h);
                curY += h + gap;
            }
        }
    }
    if (!['cover', 'section'].includes(kind) && !(kind === 'summary' && !isTraining)) {
        next.decorations.push(shape('footer_rule', 80, 656, 1120, 1, rule));
    }
    // 版式中的文字都使用内容色，装饰标号仅辅助阅读，不作为材料事实。
    for (const slot of next.placeholders) if (slot.style && !slot.style.color) slot.style.color = ink;
    return next;
}

module.exports = { resolveEditorialLayout };
