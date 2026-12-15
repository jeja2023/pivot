'use strict';

const { shape, label } = require('./presentation-editorial-templates');

function roleOf(id, roles) { return roles.find(role => id === role || new RegExp(`^${role}_[2-9]$`).test(id)); }
function grouped(slide, roles) {
    return (slide.elements || []).filter(element => !element.locked && element.type === 'text' && roleOf(element.id, roles))
        .flatMap(element => String(element.content?.text || '').split('\n\n').map(text => ({ ...element, content: { text } })));
}

function resolveEditorialLayout(layout, slide) {
    const next = JSON.parse(JSON.stringify(layout));
    const { kind, templateId, tint, surfaceAlt, rule, primary, secondary, onPrimary, accent, muted, ink } = layout.editorial;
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
                shape('left_ground', 80, 214, 540, 396, cardFillRight, 1, 16),
                shape('right_ground', 660, 214, 540, 396, cardFillLeft, 1, 16)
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
                    shape('left_ground', 80, 266, 1120, 152, cardFillRight),
                    shape('right_ground', 80, 424, 1120, 174, cardFillLeft),
                    shape('pair_bridge', 639, 266, 2, 332, rule)
                );
            } else {
                next.decorations.unshift(
                    shape('left_ground', 80, 266, 558, 336, cardFillRight),
                    shape('right_ground', 642, 266, 558, 336, cardFillLeft),
                    shape('pair_bridge', 639, 266, 2, 336, rule)
                );
            }
        } else {
            // 咨询式简报：2x2 成对横带或左右锐利分栏
            if (pairedTwoRows) {
                next.decorations.unshift(
                    shape('left_ground', 80, 266, 1120, 146, cardFillLeft),
                    shape('right_ground', 80, 438, 1120, 146, cardFillRight),
                    shape('pair_bridge', 638, 282, 1, 98, rule),
                    shape('pair_bridge_second', 638, 458, 1, 98, rule)
                );
            } else {
                next.decorations.unshift(
                    shape('left_ground', 80, 266, 536, 332, cardFillLeft),
                    shape('right_ground', 664, 266, 536, 332, cardFillRight),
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
                return { ...slot, x: 184, y: top + idx * (rowHeight + gap) + Math.max(8, Math.floor((rowHeight - 40) / 2)), height: Math.max(36, rowHeight - 16), width: 984, style: { ...slot.style, fontSize: count > 5 ? 25 : 30, fontWeight: 500 } };
            });
            for (let index = 0; index < count; index++) {
                const y = top + index * (rowHeight + gap);
                const badgeH = Math.min(44, rowHeight - 12);
                const badgeY = y + Math.floor((rowHeight - badgeH) / 2);
                next.decorations.push(
                    shape(`agenda_card_${index}`, 80, y, 1120, rowHeight, cardFillRight, 1, 12, 0),
                    shape(`agenda_badge_${index}`, 98, badgeY, 64, badgeH, primary, 1, 10, 1),
                    label(`agenda_number_${index}`, String(index + 1).padStart(2, '0'), 98, badgeY + Math.max(2, Math.floor((badgeH - 28) / 2)), 64, badgeInk, 22, 'center')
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
                return { ...slot, x: baseX + 86, y: top + row * rowHeight + 14, height: Math.max(38, rowHeight - 28), width: colW - 104, style: { ...slot.style, fontSize: twoCols ? 25 : 30, fontWeight: 500 } };
            });
            for (let index = 0; index < count; index++) {
                const col = twoCols && index >= perCol ? 1 : 0;
                const row = twoCols ? (index % perCol) : index;
                const baseX = col === 0 ? 80 : 656;
                const colW = twoCols ? 544 : 1120;
                const y = top + row * rowHeight;
                next.decorations.push(
                    shape(`agenda_box_${index}`, baseX, y + 6, colW, rowHeight - 14, cardFillRight, 1, 0, 0),
                    shape(`agenda_num_bg_${index}`, baseX, y + 6, 68, rowHeight - 14, primary, 1, 0, 1),
                    label(`agenda_number_${index}`, String(index + 1).padStart(2, '0'), baseX, y + Math.floor((rowHeight - 36) / 2), 68, badgeInk, 24, 'center')
                );
            }
        } else {
            // 咨询式简报：极简大号编号 + 细分割线
            const rowHeight = Math.min(120, 370 / count), top = 226;
            next.placeholders = slots.filter(slot => !/^step/.test(slot.role) || Number(slot.role.slice(4)) <= count).map(slot => /^step/.test(slot.role)
                ? { ...slot, x: 198, y: top + (Number(slot.role.slice(4)) - 1) * rowHeight + 14, height: rowHeight - 28, width: 948, style: { ...slot.style, fontSize: count > 5 ? 27 : 32, fontWeight: 500 } } : slot);
            for (let index = 0; index < count; index++) next.decorations.push(
                label(`agenda_number_${index}`, String(index + 1).padStart(2, '0'), 94, top + index * rowHeight + 10, 72, primary, 42),
                shape(`agenda_rule_${index}`, 192, top + index * rowHeight + rowHeight - 5, 1004, 1, rule)
            );
        }
    }
    if (['process', 'timeline', 'three-card', 'roadmap', 'key-metrics'].includes(kind)) {
        const prefix = kind === 'key-metrics' ? 'value' : ['process', 'timeline'].includes(kind) ? 'step' : 'card';
        const count = Math.max(1, (slide.elements || []).filter(element => new RegExp(`^${prefix}\\d+$`).test(element.id)).length);
        const gap = isFormal ? 24 : 34;
        const width = (1120 - gap * (count - 1)) / count;
        next.placeholders = slots.filter(slot => !/\d+$/.test(slot.role) || Number(slot.role.match(/\d+$/)[0]) <= count).map(slot => {
            const number = slot.role.match(/\d+$/);
            return number ? { ...slot, x: 96 + (Number(number[0]) - 1) * (width + gap), width: width - 32 } : slot;
        });
        if (!isTraining && !isFormal && ['process', 'timeline'].includes(kind)) {
            // 咨询式时间线：顶部贯通横向轴线
            next.decorations.push(shape('timeline_axis', 88, 252, 1120, 2, rule));
        }
        for (let index = 0; index < count; index++) {
            const x = 80 + index * (width + gap);
            if (isTraining) {
                // 培训讲解：纯白大圆角卡片 + 顶部胶囊色条 + 深绿圆角编号徽章
                next.decorations.push(
                    shape(`item_card_${index}`, x, 212, width, 388, cardFillRight, 1, 16, 0),
                    shape(`item_rule_${index}`, x + 20, 228, 56, 6, index % 2 === 0 ? primary : (accent || secondary || primary), 1, 3, 1)
                );
                if (kind !== 'key-metrics') {
                    next.decorations.push(
                        shape(`item_badge_${index}`, x + 20, 248, 52, 34, primary, 1, 12, 1),
                        label(`item_number_${index}`, String(index + 1).padStart(2, '0'), x + 20, 253, 52, badgeInk, 18, 'center')
                    );
                }
            } else if (isFormal) {
                // 政企正式：红头方框结构（指标为上下双线居中卡片；步骤/卡片为红棕顶栏+纯白方框）
                if (kind === 'key-metrics') {
                    next.decorations.push(
                        shape(`item_card_${index}`, x, 220, width, 368, cardFillRight, 1, 0, 0),
                        shape(`item_rule_${index}`, x, 220, width, 4, primary, 1, 0, 1),
                        shape(`item_bottom_${index}`, x, 584, width, 2, accent || rule, 1, 0, 1)
                    );
                } else {
                    next.decorations.push(
                        shape(`item_card_${index}`, x, 216, width, 384, cardFillRight, 1, 0, 0),
                        shape(`item_head_${index}`, x, 216, width, 54, index % 2 === 0 ? primary : (secondary || primary), 1, 0, 1),
                        label(`item_number_${index}`, `第 ${String(index + 1).padStart(2, '0')} 项`, x + 16, 228, width - 32, badgeInk, 20, 'center')
                    );
                }
            } else {
                // 咨询式简报：极简结构线 + 左侧粗竖线（指标）/ 轴线节点（流程）
                if (kind === 'key-metrics') {
                    next.decorations.push(
                        shape(`item_spine_${index}`, x, 256, 4, 290, primary),
                        shape(`item_rule_${index}`, x, 232, width, 1, rule)
                    );
                } else if (['process', 'timeline'].includes(kind)) {
                    next.decorations.push(
                        shape(`item_node_${index}`, x, 244, 18, 18, primary),
                        label(`item_number_${index}`, String(index + 1).padStart(2, '0'), x + 28, 210, width - 32, primary, 30)
                    );
                } else {
                    next.decorations.push(
                        shape(`item_rule_${index}`, x, 268, width, 3, index === 0 ? primary : rule),
                        label(`item_number_${index}`, String(index + 1).padStart(2, '0'), x + 4, 210, width - 8, primary, 32)
                    );
                }
            }
        }
    }
    if (kind === 'title-content') {
        const items = grouped(slide, ['body']);
        const count = Math.max(1, Math.min(8, items.length));
        const gap = count > 4 ? 10 : 18;
        const avail = 376 - gap * (count - 1);
        const original = slots.find(slot => slot.role === 'body');
        if (count === 1) {
            original.x = isFormal ? 116 : isTraining ? 116 : 84;
            original.width = isFormal ? 1048 : isTraining ? 1048 : 1112;
            original.y = isFormal ? 246 : 238;
            original.height = 350;
            if (isTraining) next.decorations.push(shape('body_single_card', 80, 212, 1120, 404, cardFillRight, 1, 16));
        } else {
            const weights = items.length ? items.slice(0, count).map(el => Math.max(1, Math.ceil(Array.from(String(el.content?.text || '')).length / 32))) : [1];
            const totalWeight = weights.reduce((sum, w) => sum + w, 0) || 1;
            const minimum = Math.min(38, Math.floor(avail / count));
            const heights = weights.map(w => minimum + Math.floor((avail - minimum * count) * w / totalWeight));
            let curY = isTraining ? 220 : isFormal ? 236 : original.y;
            const textX = isTraining ? 168 : isFormal ? 166 : 134;
            const textW = isTraining ? 1004 : isFormal ? 1004 : 1000;
            original.x = textX;
            original.width = textW;
            original.y = curY + (isTraining ? 8 : 0);
            original.height = Math.max(32, heights[0] - (isTraining ? 14 : 0));
            const addRowDec = (idx, yPos, hVal) => {
                if (isTraining) {
                    next.decorations.push(
                        shape(`body_card_${idx}`, 80, yPos, 1120, hVal, cardFillRight, 1, 12, 0),
                        shape(`body_badge_${idx}`, 98, yPos + Math.max(6, Math.floor((hVal - 32) / 2)), 48, Math.min(32, hVal - 8), tint || cardFillLeft, 1, 8, 1),
                        label(`body_number_${idx}`, String(idx + 1).padStart(2, '0'), 98, yPos + Math.max(8, Math.floor((hVal - 26) / 2)), 48, primary, 18, 'center')
                    );
                } else if (isFormal) {
                    next.decorations.push(
                        label(`body_number_${idx}`, `（${idx + 1}）`, 100, yPos + 2, 58, primary, 20),
                        ...(idx > 0 ? [shape(`body_sep_${idx}`, 108, yPos - Math.floor(gap / 2), 1064, 1, rule)] : [])
                    );
                } else {
                    next.decorations.push(
                        shape(`body_tick_${idx}`, 80, yPos + 6, 4, Math.min(26, hVal - 6), primary),
                        label(`body_number_${idx}`, String(idx + 1).padStart(2, '0'), 92, yPos + 1, 36, muted, 20)
                    );
                }
            };
            addRowDec(0, curY, heights[0]);
            curY += heights[0] + gap;
            for (let index = 1; index < count; index++) {
                const h = heights[index] || Math.floor(avail / count);
                slots.push({ ...original, id: `slot_body_${index + 1}`, role: `body_${index + 1}`, x: textX, width: textW, y: curY + (isTraining ? 8 : 0), height: Math.max(32, h - (isTraining ? 14 : 0)) });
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
