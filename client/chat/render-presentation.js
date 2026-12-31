/* global apiFetch */
/* 对话内 PPT 演示文稿以紧凑文件卡片展示，点击后在右侧非模态抽屉按需预览、切换模板、编辑与导出。 */
(function (scope) {
    'use strict';
    const api = name => scope.Pivot.moduleApi(name);
    const { viewer, node, button, dispose, sandboxHost } = api('chat.presentationViewer');
    const legacy = scope.Pivot.legacy;
    const endpoint = '/api/apps/presentations';
    const cardRecords = new Map();
    let active = null;
    let observer = null;

    const ICONS = Object.freeze({
        pptx: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="13" rx="2"/><line x1="12" y1="17" x2="12" y2="21"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="6" y1="9" x2="13" y2="9"/><line x1="6" y1="13" x2="10" y2="13"/></svg>'
    });

    const user = () => String(legacy.currentUser?.id || 'current-page');
    const currentSession = () => String(legacy.currentSessionId || '');
    const safeHtml = () => legacy.PivotSafeHtml || scope.Pivot?.html;
    const previewDrawer = () => scope.Pivot?.moduleApi?.('chat.previewDrawer') || null;

    function escapeHtml(value) {
        if (safeHtml()?.escapeHtml) return safeHtml().escapeHtml(value);
        return String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function peekRawTitle(source) {
        const match = String(source || '').match(/"title"\s*:\s*"((?:\\.|[^"\\])*)"/);
        if (!match) return '';
        try {
            return String(JSON.parse(`"${match[1]}"`) || '').trim();
        } catch (_) {
            return match[1].replace(/\\"/g, '"').trim();
        }
    }

    function sanitizeFilenameBase(raw) {
        return String(raw || '')
            .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .replace(/\.(?:pptx?|ppt)$/i, '')
            .slice(0, 48)
            .trim();
    }

    function derivePresentationFileMeta(source, { pending = false, data = null, doc = null } = {}) {
        const extracted = sanitizeFilenameBase(doc?.title || data?.title || peekRawTitle(source));
        const base = extracted || '演示文稿';
        const filename = `${base}.pptx`;
        const displayTitle = pending && !extracted ? '正在生成 PPT 文稿…' : filename;
        let description;
        if (pending) {
            description = '正在接收逐页演示文稿，完成后点击在右侧预览';
        } else if (doc) {
            const count = doc.content?.slides?.length || data?.slides?.length || 0;
            description = `文稿库 · 版本 ${doc.version}${count ? ` · 共 ${count} 页` : ''} · 点击在右侧抽屉预览`;
        } else if (data?.slides?.length) {
            description = `共 ${data.slides.length} 页演示文稿 · 点击在右侧抽屉预览`;
        } else {
            description = '演示文稿 · 点击在右侧抽屉预览';
        }
        return {
            badge: 'PPTX',
            filename,
            displayTitle,
            description
        };
    }

    function buildTriggerInnerHtml(meta, pending = false) {
        const safeFilename = escapeHtml(meta.filename);
        const safeTitle = escapeHtml(meta.displayTitle);
        const safeDesc = escapeHtml(meta.description);
        const actionLabel = pending ? '生成中' : '预览';
        return `<span class="chat-preview-file-icon" data-file-icon="pptx" aria-hidden="true"></span>`
            + `<span class="chat-preview-file-meta">`
            + `<span class="chat-preview-file-name" title="${safeFilename}">${safeTitle}</span>`
            + `<span class="chat-preview-file-desc">${safeDesc}</span>`
            + `</span>`
            + `<span class="chat-preview-file-badge">${meta.badge}</span>`
            + `<span class="chat-preview-file-action" aria-hidden="true">${actionLabel}</span>`;
    }

    function cardMarkup(source, { pending = false } = {}) {
        const safeCode = escapeHtml(source);
        if (pending) {
            const meta = derivePresentationFileMeta(source, { pending: true });
            const safeTitle = escapeHtml(meta.displayTitle);
            const safeFilename = escapeHtml(meta.filename);
            return `<section class="chat-ppt-block chat-preview-file-card" data-chat-ppt data-code-pending="true" data-preview-filename="${safeFilename}" aria-label="${safeTitle}">`
                + `<button type="button" class="btn-secondary chat-preview-file-trigger" data-chat-ppt-open="1" aria-expanded="false" disabled aria-busy="true">`
                + buildTriggerInnerHtml(meta, true)
                + `</button>`
                + `<pre hidden><code>${safeCode}</code></pre>`
                + `</section>`;
        }
        try {
            const data = api('chat.presentationData').parse(source);
            const meta = derivePresentationFileMeta(source, { pending: false, data });
            const safeTitle = escapeHtml(meta.displayTitle);
            const safeFilename = escapeHtml(meta.filename);
            return `<section class="chat-ppt-block chat-preview-file-card" data-chat-ppt data-code-pending="false" data-preview-filename="${safeFilename}" aria-label="${safeTitle}">`
                + `<button type="button" class="btn-secondary chat-preview-file-trigger" data-chat-ppt-open="1" aria-expanded="false">`
                + buildTriggerInnerHtml(meta, false)
                + `</button>`
                + `<pre hidden><code>${safeCode}</code></pre>`
                + `</section>`;
        } catch (error) {
            return `<div class="chat-ppt-block" data-chat-ppt data-code-pending="false">`
                + `<p role="status">${escapeHtml(error.message || '文稿数据不完整，请重新生成。')}</p>`
                + `<pre><code>${safeCode}</code></pre>`
                + `</div>`;
        }
    }

    function syncCompactCard(card, meta, { expanded = false } = {}) {
        card.classList.add('chat-preview-file-card');
        card.dataset.previewFilename = meta.filename;
        card.setAttribute('aria-label', meta.displayTitle);
        card.querySelector(':scope > [role="status"]')?.remove();
        let trigger = card.querySelector(':scope > [data-chat-ppt-open]');
        if (!trigger) {
            trigger = document.createElement('button');
            trigger.type = 'button';
            trigger.className = 'btn-secondary chat-preview-file-trigger';
            trigger.dataset.chatPptOpen = '1';
            card.prepend(trigger);
        }
        trigger.disabled = false;
        trigger.removeAttribute('aria-busy');
        trigger.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        safeHtml()?.setHtml?.(trigger, buildTriggerInnerHtml(meta, false));
    }

    function showCardError(card, pre, message) {
        card.classList.remove('chat-preview-file-card', 'is-preview-active');
        card.querySelector(':scope > [data-chat-ppt-open]')?.remove();
        let status = card.querySelector(':scope > [role="status"]');
        if (!status) {
            status = document.createElement('p');
            status.setAttribute('role', 'status');
            card.prepend(status);
        }
        status.textContent = message || '文稿数据不完整，请重新生成。';
        if (pre) pre.hidden = false;
    }

    const CHAT_TEMPLATES = [
        { id: 'executive-clean', name: '曜石决策' },
        { id: 'institutional-report', name: '政务蓝金' },
        { id: 'learning-studio', name: '青屿研习' },
        { id: 'consulting-slate', name: '石板智库' },
        { id: 'dark-tech', name: '极夜科技' },
        { id: 'swiss-editorial', name: '瑞士红黑' },
        { id: 'data-journalism', name: '油青研报' },
        { id: 'emerald-esg', name: '森翠永续' },
        { id: 'warm-narrative', name: '陶金叙事' },
        { id: 'cobalt-pitch', name: '星蓝路演' }
    ];
    const remotePalettes = new Map();
    let paletteLoadPromise = null;
    const luminanceOf = color => {
        const m = String(color || '').trim().match(/^#?([0-9a-f]{6})$/i);
        if (!m) return 1;
        const n = parseInt(m[1], 16);
        const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
        return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    };
    const colorsMod = () => scope.Pivot?.moduleApi?.('apps.presentations.colors');
    const mixHex = (hexA, hexB, ratio) => {
        const mod = colorsMod();
        if (mod?.mixHex) return mod.mixHex(hexA, hexB, ratio);
        return hexA;
    };
    function cssPalette(root) {
        const style = getComputedStyle(root || document.documentElement);
        const v = key => style.getPropertyValue('--' + key).trim();
        const fb = colorsMod()?.FALLBACK_COLORS || {};
        const bg = v('surface-subtle') || v('surface') || fb.darkBg;
        const dark = luminanceOf(bg) < 0.45;
        return {
            bg,
            hero: dark ? bg : (v('text-main') || fb.darkBg),
            primary: v('primary') || fb.primaryDark,
            accent: v('warning') || v('primary') || fb.accentGold,
            ink: dark ? fb.lightText : (v('text-main') || fb.darkInk),
            muted: dark ? fb.lightMuted : (v('text-muted') || fb.darkMuted),
            card: dark ? mixHex(bg, fb.white, 0.08) : fb.white,
            border: dark ? mixHex(bg, fb.white, 0.22) : (v('border') || fb.lightMuted),
            heroText: fb.lightInk,
            dark
        };
    }
    const templatePalette = (id, root) => {
        const entry = CHAT_TEMPLATES.find(item => item.id === id) || CHAT_TEMPLATES[0];
        const fallback = cssPalette(root);
        const remote = remotePalettes.get(entry.id);
        return remote ? { ...fallback, ...remote, id: entry.id, name: entry.name } : { ...fallback, id: entry.id, name: entry.name };
    };
    function ensurePalettes() {
        if (paletteLoadPromise || typeof apiFetch !== 'function') return paletteLoadPromise;
        paletteLoadPromise = apiFetch(endpoint + '/templates', { cache: 'no-store' })
            .then(res => (res.ok ? res.json() : null))
            .then(payload => {
                const fb = colorsMod()?.FALLBACK_COLORS || {};
                for (const tpl of payload?.templates || []) {
                    const colors = tpl?.theme?.colors || tpl?.definition?.theme?.colors;
                    if (!tpl?.id || !colors) continue;
                    const masters = tpl?.masters || tpl?.definition?.masters || [];
                    const bg = colors.background || fb.darkBg;
                    const hero = masters.find(m => /hero|dark|cover/i.test(m.id || ''))?.background?.fill || bg;
                    const bgDark = luminanceOf(bg) < 0.45;
                    const heroDark = luminanceOf(hero) < 0.45;
                    const baseInk = colors.text || (bgDark ? fb.lightText : fb.darkInk);
                    remotePalettes.set(tpl.id, {
                        bg,
                        hero,
                        primary: colors.primary || (bgDark ? fb.primaryDark : fb.navy),
                        accent: colors.accent || colors.secondary || colors.primary || fb.accentGold,
                        ink: baseInk,
                        muted: mixHex(baseInk, bg, 0.32),
                        card: bgDark ? mixHex(bg, fb.white, 0.09) : fb.white,
                        border: bgDark ? mixHex(bg, fb.white, 0.22) : mixHex(bg, fb.black, 0.16),
                        heroText: heroDark ? fb.lightInk : fb.darkHeroText,
                        dark: bgDark
                    });
                }
            })
            .catch(() => { paletteLoadPromise = null; });
        return paletteLoadPromise;
    }

    function roundRectPath(ctx, x, y, w, h, r) {
        const radius = Math.min(r, w / 2, h / 2);
        ctx.beginPath();
        ctx.moveTo(x + radius, y);
        ctx.arcTo(x + w, y, x + w, y + h, radius);
        ctx.arcTo(x + w, y + h, x, y + h, radius);
        ctx.arcTo(x, y + h, x, y, radius);
        ctx.arcTo(x, y, x + w, y, radius);
        ctx.closePath();
    }

    function draftView(data, root, pages, templateId = 'executive-clean', previewSlides = null) {
        const palette = templatePalette(templateId, root);
        void ensurePalettes();
        const fontFamily = '"PingFang SC", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif';
        async function draw(canvas, i, signal) {
            const ctx = canvas.getContext('2d');
            canvas.width = 1280; canvas.height = 720;
            if (pages?.[i]) {
                // 图片文档不共享宿主 DOM。绝不把文稿或服务返回的 SVG 写进页面。
                const url = URL.createObjectURL(new Blob([pages[i]], { type: 'image/svg+xml' }));
                try {
                    const image = new scope.Image();
                    image.src = url;
                    await image.decode();
                    if (!signal.aborted) ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
                    return '';
                } finally { URL.revokeObjectURL(url); }
            }
            const slide = data.slides[i];
            const isHero = slide.layout === 'cover' || slide.layout === 'section';
            const total = data.slides.length;
            const noStart = new Set('，。；：、！？）》】”’.,;:!?)]}');

            function lines(value, size, width, weight) {
                ctx.font = weight + ' ' + size + 'px ' + fontFamily;
                const rows = [];
                for (const paragraph of String(value || '').split('\n')) {
                    let row = '', used = 0;
                    for (const char of paragraph) {
                        const advance = ctx.measureText(char).width;
                        if (used + advance > width && row) {
                            if (noStart.has(char) && row.length > 2) {
                                const carry = row.slice(-1);
                                rows.push(row.slice(0, -1));
                                row = carry + char;
                                used = ctx.measureText(row).width;
                                continue;
                            }
                            rows.push(row); used = 0; row = '';
                        }
                        row += char; used += advance;
                    }
                    rows.push(row);
                }
                // 避免中文段落最后一行只剩 1 个孤字
                if (rows.length >= 2 && rows.at(-1).length === 1 && rows.at(-2).length >= 5) {
                    const prev = rows.at(-2);
                    rows[rows.length - 2] = prev.slice(0, -2);
                    rows[rows.length - 1] = prev.slice(-2) + rows.at(-1);
                }
                return rows;
            }

            ctx.textAlign = 'left';
            ctx.textBaseline = 'top';

            if (isHero) {
                ctx.fillStyle = palette.hero;
                ctx.fillRect(0, 0, 1280, 720);
                // 柔和径向光晕与装饰几何线条
                ctx.save();
                ctx.globalAlpha = 0.28;
                const glow = ctx.createRadialGradient(1080, 140, 20, 1080, 140, 520);
                glow.addColorStop(0, palette.primary);
                glow.addColorStop(1, palette.hero);
                ctx.fillStyle = glow;
                ctx.fillRect(0, 0, 1280, 720);
                ctx.restore();
                ctx.fillStyle = palette.accent;
                ctx.fillRect(0, 0, 14, 720);
                ctx.save();
                ctx.globalAlpha = 0.1;
                ctx.strokeStyle = palette.heroText;
                ctx.lineWidth = 2;
                ctx.beginPath(); ctx.arc(1160, 620, 220, 0, Math.PI * 2); ctx.stroke();
                ctx.beginPath(); ctx.arc(1160, 620, 150, 0, Math.PI * 2); ctx.stroke();
                ctx.restore();

                // 章节 / 封面铭牌
                ctx.fillStyle = palette.accent;
                ctx.fillRect(92, 196, 68, 6);
                ctx.font = '600 18px ' + fontFamily;
                ctx.save();
                ctx.globalAlpha = 0.72;
                ctx.fillStyle = palette.heroText;
                ctx.fillText(slide.layout === 'section' ? '章节导航  ·  PART ' + String(i + 1).padStart(2, '0') : palette.name + '  ·  演示文稿', 92, 156);
                ctx.restore();

                let titleSize = slide.layout === 'cover' ? 60 : 52;
                let titleLines;
                do { titleLines = lines(slide.title, titleSize, 1020, 700); if (titleLines.length * titleSize * 1.2 <= 180) break; titleSize -= 2; } while (titleSize > 28);
                ctx.fillStyle = palette.heroText;
                ctx.font = '700 ' + titleSize + 'px ' + fontFamily;
                titleLines.forEach((line, row) => ctx.fillText(line, 92, 232 + row * titleSize * 1.24));

                const subTop = 232 + titleLines.length * titleSize * 1.24 + 34;
                if (slide.points.length) {
                    ctx.save();
                    ctx.globalAlpha = 0.82;
                    ctx.fillStyle = palette.heroText;
                    const subLines = lines(slide.points.slice(0, 2).join('  ·  '), 26, 980, 400).slice(0, 3);
                    subLines.forEach((line, row) => ctx.fillText(line, 92, subTop + row * 38));
                    ctx.restore();
                }

                // 底部页码
                ctx.save();
                ctx.globalAlpha = 0.16;
                ctx.fillStyle = palette.heroText;
                ctx.fillRect(92, 636, 1096, 1);
                ctx.globalAlpha = 0.62;
                ctx.font = '500 18px ' + fontFamily;
                ctx.fillText(data.title, 92, 654, 900);
                ctx.textAlign = 'right';
                ctx.fillText(String(i + 1).padStart(2, '0') + ' / ' + String(total).padStart(2, '0'), 1188, 654);
                ctx.restore();
                ctx.textAlign = 'left';
                return '';
            }

            // 内容 / 双栏 / 小结页：清晰层次与卡片网格
            ctx.fillStyle = palette.bg;
            ctx.fillRect(0, 0, 1280, 720);
            // 顶部主题细彩带
            ctx.fillStyle = palette.primary;
            ctx.fillRect(0, 0, 1280, 8);
            ctx.fillStyle = palette.accent;
            ctx.fillRect(0, 0, 260, 8);

            // 顶部标头装饰与标题
            ctx.fillStyle = palette.accent;
            ctx.fillRect(72, 48, 36, 5);
            ctx.font = '600 15px ' + fontFamily;
            ctx.fillStyle = palette.muted;
            ctx.fillText(palette.name, 118, 42);

            let size = 42;
            let titleLines;
            do { titleLines = lines(slide.title, size, 1120, 700); if (titleLines.length * size * 1.18 <= 96) break; size -= 2; } while (size > 24);
            ctx.fillStyle = palette.ink;
            ctx.font = '700 ' + size + 'px ' + fontFamily;
            titleLines.forEach((line, row) => ctx.fillText(line, 72, 74 + row * size * 1.2));

            const dividerY = 74 + titleLines.length * size * 1.2 + 16;
            ctx.fillStyle = palette.border;
            ctx.fillRect(72, dividerY, 1136, 1.5);
            ctx.fillStyle = palette.primary;
            ctx.fillRect(72, dividerY, 96, 3);

            const areaTop = dividerY + 30;
            const areaBottom = 626;
            const areaHeight = areaBottom - areaTop;
            const slidePoints = Array.isArray(slide.points) && slide.points.length
                ? slide.points
                : [
                    ...(Array.isArray(slide.left) ? slide.left : []),
                    ...(Array.isArray(slide.right) ? slide.right : []),
                    ...(Array.isArray(slide.metrics) ? slide.metrics.map(m => `${m.value}  ${m.label}`) : []),
                    ...(slide.table ? [slide.table.columns.join(' | '), ...slide.table.rows.slice(0, 4).map(r => r.join(' | '))] : []),
                    ...(slide.chart ? [`图表：${slide.chart.columns.join(' / ')}`, ...slide.chart.rows.slice(0, 4).map(r => r.join('：'))] : [])
                ];
            const points = slidePoints.length ? slidePoints : [slide.title];
            const useTwoCol = ['two-column', 'comparison', 'risk-actions', 'executive-summary', 'summary'].includes(slide.layout) || points.length === 4 || points.length >= 5;
            const cols = useTwoCol ? 2 : 1;
            const rowsCount = Math.ceil(Math.max(1, points.length) / cols);
            const gapX = 24, gapY = 20;
            const cardW = (1136 - gapX * (cols - 1)) / cols;
            const cardH = Math.min(180, Math.max(82, (areaHeight - gapY * (rowsCount - 1)) / rowsCount));
            const totalGridH = rowsCount * cardH + (rowsCount - 1) * gapY;
            const gridStartY = areaTop + Math.max(0, (areaHeight - totalGridH) * 0.25);
            let clipped = false;

            points.forEach((point, idx) => {
                const col = idx % cols;
                const row = Math.floor(idx / cols);
                const x = 72 + col * (cardW + gapX);
                const y = gridStartY + row * (cardH + gapY);
                if (y + 56 > areaBottom + 10) { clipped = true; return; }

                // 卡片背景与强调左边条
                ctx.save();
                roundRectPath(ctx, x, y, cardW, cardH, 12);
                ctx.fillStyle = palette.card;
                ctx.fill();
                ctx.globalAlpha = 0.28;
                ctx.strokeStyle = palette.border;
                ctx.lineWidth = 1.25;
                ctx.stroke();
                ctx.restore();

                // 左侧强调竖条
                ctx.save();
                roundRectPath(ctx, x, y + 18, 5, Math.max(24, cardH - 36), 3);
                ctx.fillStyle = idx % 2 === 0 ? palette.primary : palette.accent;
                ctx.fill();
                ctx.restore();

                // 编号圆角徽章
                roundRectPath(ctx, x + 22, y + Math.max(18, (cardH - 34) / 2), 40, 34, 8);
                ctx.fillStyle = palette.dark ? palette.primary + '28' : palette.primary + '14';
                ctx.fill();
                ctx.font = '700 18px ' + fontFamily;
                ctx.fillStyle = palette.primary;
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText(String(idx + 1).padStart(2, '0'), x + 42, y + Math.max(18, (cardH - 34) / 2) + 17);

                // 正文自适应字号与垂直居中
                ctx.textAlign = 'left';
                ctx.textBaseline = 'top';
                const textX = x + 78;
                const textMaxW = cardW - 102;
                let font = cols === 2 ? 23 : 25;
                let wrapped = [];
                for (; font >= 15; font--) {
                    wrapped = lines(point, font, textMaxW, 500);
                    if (wrapped.length * font * 1.42 <= cardH - 28) break;
                }
                const blockH = wrapped.length * font * 1.42;
                let textY = y + Math.max(14, (cardH - blockH) / 2);
                ctx.fillStyle = palette.ink;
                ctx.font = '500 ' + font + 'px ' + fontFamily;
                for (const line of wrapped) {
                    if (textY + font > y + cardH - 6) { clipped = true; break; }
                    ctx.fillText(line, textX, textY);
                    textY += font * 1.42;
                }
            });

            // 精致页脚与胶囊页码
            ctx.fillStyle = palette.border;
            ctx.fillRect(72, 646, 1136, 1);
            ctx.font = '500 16px ' + fontFamily;
            ctx.fillStyle = palette.muted;
            ctx.textBaseline = 'middle';
            ctx.fillText(data.title, 72, 680, 920);
            roundRectPath(ctx, 1116, 665, 92, 30, 15);
            ctx.fillStyle = palette.dark ? palette.card : palette.primary + '12';
            ctx.fill();
            ctx.font = '700 15px ' + fontFamily;
            ctx.fillStyle = palette.primary;
            ctx.textAlign = 'center';
            ctx.fillText(String(i + 1).padStart(2, '0') + ' / ' + String(total).padStart(2, '0'), 1162, 680);
            ctx.textAlign = 'left';
            ctx.textBaseline = 'top';
            return clipped ? '文字较多，请展开逐页文字查看完整内容。' : '';
        }
        const slideSummaryText = s => {
            if (Array.isArray(s.points) && s.points.length) return s.points.join('。');
            if (Array.isArray(s.metrics) && s.metrics.length) return s.metrics.map(m => `${m.value} ${m.label}`).join('；');
            if (s.left?.length || s.right?.length) return [...(s.left || []), ...(s.right || [])].join('。');
            if (s.table?.columns?.length) return `表格（${s.table.columns.join('、')}，共 ${s.table.rows?.length || 0} 行）`;
            if (s.chart?.columns?.length) return `图表（${s.chart.columns.join('、')}，共 ${s.chart.rows?.length || 0} 项）`;
            return s.title || '';
        };
        const slides = pages && Array.isArray(previewSlides) && previewSlides.length === pages.length
            ? previewSlides
            : data.slides.map(s => ({ ...s, description: slideSummaryText(s) }));
        return { title: data.title, badge: '文稿草稿', slides, draw };
    }

    async function request(url, { method, body, signal, image, key } = {}) {
        const response = await apiFetch(endpoint + url, {
            signal, cache: 'no-store', method: method || (body ? 'POST' : 'GET'),
            ...(body ? { headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(body) } : {})
        });
        if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            throw new Error(data.error?.message || data.error || (response.status === 409 ? '版本已变化，请刷新文稿后重试。' : '文稿暂不可用，请稍后重试。'));
        }
        return image ? response.blob() : response.json();
    }

    const textItems = slide => slide.elements.filter(e => e.type === 'text' && e.visible !== false && !e.locked);
    const version = doc => ({ baseVersion: doc.version, baseDigest: doc.contentDigest });
    function documentView(doc) {
        return {
            title: doc.title, badge: '文稿库 · 版本 ' + doc.version,
            slides: doc.content.slides.map(slide => {
                const texts = textItems(slide).map(e => e.content.text);
                return { title: texts[0], description: texts.slice(1).join('。'), speakerNotes: slide.speakerNotes };
            }),
            async draw(canvas, index, signal) {
                const url = '/' + encodeURIComponent(doc.id) + '/chat-preview/' + index + '?version=' + doc.version + '&digest=' + doc.contentDigest;
                const blob = await request(url, { signal, image: true });
                if (blob.type !== 'image/png') throw new Error('未能读取演示页，请刷新文稿。');
                const image = await scope.createImageBitmap(blob);
                try {
                    canvas.width = image.width; canvas.height = image.height;
                    canvas.getContext('2d').drawImage(image, 0, 0);
                } finally { image.close(); }
            }
        };
    }

    function isDrawerCurrent(state) {
        if (!state || active !== state || state.disposed) return false;
        if (!state.drawer?.isCurrent?.()) return false;
        if (state.userId !== user() || state.sessionId !== currentSession()) return false;
        if (state.card?.isConnected) {
            return state.card.querySelector('code')?.textContent === state.source;
        }
        return Boolean(
            state.virtualMessageKey
            && scope.Pivot?.moduleApi?.('chat.messageVirtualizer')?.isActive?.()
            && currentSession() === state.sessionId
        );
    }

    function resolveMessageId(state) {
        if (state.card?.isConnected) {
            const found = Number(state.card.closest('.message-content[data-message-id],.message[data-message-id]')?.dataset.messageId);
            if (Number.isSafeInteger(found) && found > 0) state.messageId = found;
        }
        return state.messageId || 0;
    }

    function cleanup() {
        previewDrawer()?.checkOwner?.();
        if (active && !isDrawerCurrent(active)) {
            active.drawer.close({ restoreFocus: false, reason: 'invalidated' });
        }
        for (const [card, record] of cardRecords) {
            if (!card.isConnected) {
                cardRecords.delete(card);
            } else if (record.userId !== user()) {
                cardRecords.delete(card);
                card.textContent = '账号已切换，请重新打开当前回复。';
            }
        }
    }

    function ensureCardRecord(card) {
        if (!card || card.dataset.codePending === 'true') return null;
        const codeEl = card.querySelector('pre code');
        if (!codeEl) return null;
        const source = codeEl.textContent || '';
        const existing = cardRecords.get(card);
        if (existing && existing.userId === user() && existing.sessionId === currentSession() && existing.source === source) {
            return existing;
        }
        const data = api('chat.presentationData').parse(source);
        const record = {
            userId: user(),
            sessionId: currentSession(),
            rawSessionId: legacy.currentSessionId,
            source,
            data,
            doc: null,
            selectedTemplateId: data.templateId || 'executive-clean',
            templateVersion: undefined,
            lastPages: null,
            lastPreviewSlides: null,
            lastIndex: 0
        };
        cardRecords.set(card, record);
        return record;
    }

    function openDrawer(card, trigger = null, { autoLoad = true, focusViewer = true } = {}) {
        if (!card || !card.isConnected) return null;
        cleanup();
        const existingRecord = cardRecords.get(card);
        if (existingRecord && existingRecord.userId !== user()) {
            cleanup();
            return null;
        }
        if (card.dataset.codePending === 'true') {
            legacy.showToast?.('演示文稿仍在生成中，完成后即可预览。', 'info');
            return null;
        }
        if (active?.card === card && isDrawerCurrent(active)) {
            if (focusViewer) active.view.box?.focus?.({ preventScroll: true });
            else active.drawer.closeBtn?.focus?.({ preventScroll: true });
            return active;
        }
        const drawerApi = previewDrawer();
        if (!drawerApi?.open) {
            legacy.showToast?.('右侧预览抽屉模块尚未就绪，请刷新后重试。', 'warning');
            return null;
        }

        let record;
        try {
            record = ensureCardRecord(card);
        } catch (error) {
            showCardError(card, card.querySelector('pre'), error.message);
            return null;
        }
        if (!record) return null;

        const { source, data } = record;
        const meta = derivePresentationFileMeta(source, { pending: false, data, doc: record.doc });
        const triggerBtn = trigger || card.querySelector('[data-chat-ppt-open]');
        const drawer = drawerApi.open({
            kind: 'ppt',
            title: meta.filename,
            badge: 'PPTX',
            iconHtml: ICONS.pptx,
            trigger: triggerBtn,
            activeCard: card,
            panelClass: 'chat-ppt-drawer',
            ariaLabel: `${meta.filename}预览`
        });
        drawer.panel.dataset.chatPptDrawer = '1';

        const host = node('div', 'chat-ppt-host');
        drawer.body.replaceChildren(host);

        const initialMsgId = Number(card.closest('.message-content[data-message-id],.message[data-message-id]')?.dataset.messageId) || 0;
        const state = {
            card,
            drawer,
            host,
            record,
            source,
            data,
            userId: user(),
            sessionId: currentSession(),
            rawSessionId: legacy.currentSessionId,
            virtualMessageKey: drawer.virtualMessageKey,
            messageId: initialMsgId,
            linked: 0,
            disposed: false,
            view: null,
            load: null,
            revision: null,
            getMessageId: () => resolveMessageId(state)
        };
        active = state;

        const view = viewer(host, () => isDrawerCurrent(state));
        state.view = view;
        const { actions, signal, notice, valid } = view;
        const id = () => resolveMessageId(state);
        const sessionId = state.rawSessionId;
        let doc = record.doc || null;
        let busy = false;
        let editor = null;
        let templateVersion = record.templateVersion;
        let selectedTemplateId = record.selectedTemplateId || data.templateId || 'executive-clean';
        let lastPages = record.lastPages || null;
        let lastPreviewSlides = record.lastPreviewSlides || null;
        let initialLoadPromise = null;

        const tplWrap = node('label', 'chat-ppt-template-wrap');
        tplWrap.append(node('span', 'chat-ppt-template-label', '模板'));
        const tplSelect = node('select', 'form-input chat-ppt-template-select');
        tplSelect.setAttribute('aria-label', '选择预览与保存模板');
        CHAT_TEMPLATES.forEach(item => tplSelect.append(new Option(item.name, item.id)));
        tplSelect.value = selectedTemplateId;
        tplWrap.append(tplSelect);
        tplWrap.hidden = Boolean(doc);
        view.header.append(tplWrap);

        const setNotice = (msg, isError = false) => {
            notice.textContent = msg;
            notice.classList.toggle('is-error', isError);
        };
        const syncRecordMeta = () => {
            record.doc = doc;
            record.selectedTemplateId = selectedTemplateId;
            record.templateVersion = templateVersion;
            record.lastPages = lastPages;
            record.lastPreviewSlides = lastPreviewSlides;
            const nextMeta = derivePresentationFileMeta(source, { pending: false, data, doc });
            if (isDrawerCurrent(state)) drawer.setTitle(nextMeta.filename);
            if (card.isConnected) syncCompactCard(card, nextMeta, { expanded: active === state && !state.disposed });
        };

        const readout = node('details', 'chat-ppt-notes');
        readout.append(node('summary', '', '逐页文字'));
        view.box.append(readout);

        function display(deck, startIndex) {
            readout.replaceChildren(readout.firstChild);
            deck.slides.forEach((s, i) => readout.append(node('strong', '', (i + 1) + ' · ' + (s.title || '')), node('div', 'chat-ppt-script', s.description)));
            return startIndex === undefined ? view.show(deck) : view.show(deck, startIndex);
        }

        if (doc) {
            void display(documentView(doc), record.lastIndex || 0);
        } else {
            void display(draftView(data, host, lastPages, selectedTemplateId, lastPreviewSlides), record.lastIndex || 0);
        }

        tplSelect.addEventListener('change', () => {
            if (doc || busy || !valid()) { tplSelect.value = selectedTemplateId; return; }
            const nextTemplateId = tplSelect.value || 'executive-clean';
            if (nextTemplateId === selectedTemplateId && lastPages) return;
            if (id() && sessionId) {
                void run(async () => {
                    try {
                        await refresh(false, { templateId: nextTemplateId });
                    } catch (error) {
                        tplSelect.value = selectedTemplateId;
                        throw error;
                    }
                }, '正在按所选模板重新排版…');
            } else {
                selectedTemplateId = nextTemplateId;
                templateVersion = undefined;
                lastPages = null;
                lastPreviewSlides = null;
                syncRecordMeta();
                void display(draftView(data, host, null, selectedTemplateId));
                setNotice('已切换本地模板预览：' + templatePalette(selectedTemplateId).name + '。', false);
            }
        });

        async function run(operation, message) {
            if (!valid() || busy) return;
            busy = true;
            view.box.setAttribute('aria-busy', 'true');
            view.stop();
            setNotice(message, false);
            const inputs = [...view.box.querySelectorAll('button,textarea,select')].filter(el => !el.disabled);
            for (const el of inputs) el.disabled = true;
            try {
                if (document.fullscreenElement === view.box) await document.exitFullscreen();
                if (valid()) await operation();
            } catch (error) {
                if (valid()) setNotice(error.message || '操作未完成，请重试。', true);
            } finally {
                busy = false;
                view.box.removeAttribute('aria-busy');
                for (const el of inputs) el.disabled = false;
                if (valid()) view.sync();
            }
        }

        async function refresh(create, { templateId: requestedTemplateId } = {}) {
            const messageId = id();
            if (!messageId || !sessionId) throw new Error('请等待回复保存后再操作，或在原会话中打开文稿。');
            const targetTemplateId = requestedTemplateId || selectedTemplateId;
            const versionToSend = requestedTemplateId && requestedTemplateId !== selectedTemplateId ? undefined : templateVersion;
            const result = await request('/chat/document', { body: { source, messageId, sessionId, create, templateId: targetTemplateId, templateVersion: versionToSend }, signal });
            if (!valid() || messageId !== id()) throw new Error('原回复已变化，请重新打开。');
            state.linked = messageId;
            doc = result.presentation;
            const warnText = Array.isArray(result.warnings) && result.warnings.length ? ' · 提示：' + result.warnings[0] : '';
            if (doc) {
                tplWrap.hidden = true;
                if (result.templateId) {
                    selectedTemplateId = result.templateId;
                    tplSelect.value = result.templateId;
                }
                syncRecordMeta();
                await display(documentView(doc));
                save.textContent = '刷新文稿';
                setNotice((result.created ? '已保存到文稿库。预览和下载使用同一版本。' : '已加载最新保存版本。') + warnText, false);
            } else {
                tplWrap.hidden = false;
                selectedTemplateId = result.templateId || targetTemplateId;
                tplSelect.value = selectedTemplateId;
                templateVersion = result.templateVersion;
                lastPages = result.pages;
                lastPreviewSlides = result.previewSlides || null;
                syncRecordMeta();
                await display(draftView(data, host, lastPages, selectedTemplateId, lastPreviewSlides));
                save.textContent = '保存到文稿库';
                setNotice('已按工作台模板预览（' + (result.templateName || templatePalette(selectedTemplateId).name) + '）· 编辑或导出时保存到文稿库。' + warnText, false);
            }
            return doc;
        }

        const ensureSaved = async () => doc || await refresh(true);
        const save = button(doc ? '刷新文稿' : '保存到文稿库', () => run(async () => {
            if (editor && !await legacy.showConfirm('刷新文稿', '尚未保存的本页修改会被丢弃。继续刷新吗？')) { notice.textContent = '已保留修改。'; return; }
            if (!valid()) return;
            await refresh(!doc);
            editor?.remove(); editor = null;
        }, '正在读取文稿…'));

        function edit(index, slide, message) {
            editor?.remove();
            const base = doc;
            const panel = editor = node('div', 'chat-ppt-editor');
            panel.append(node('strong', '', '编辑第 ' + (index + 1) + ' 页'));
            const fields = [];
            function field(label, value, update, max) {
                const wrap = node('label', '');
                const input = node('textarea', 'form-input');
                input.value = value || ''; input.maxLength = max; input.rows = 2;
                wrap.append(node('span', '', label), input);
                panel.append(wrap);
                fields.push(() => update(input.value));
            }
            textItems(slide).forEach((entry, i) => field('文本 ' + (i + 1), entry.content.text, value => { entry.content.text = value; }, 2400));
            field('讲稿备注', slide.speakerNotes, value => { slide.speakerNotes = value; }, 4000);
            const row = node('div', 'chat-ppt-actions');
            row.append(button('保存本页', () => run(async () => {
                if (base !== doc || editor !== panel) throw new Error('版本已变化，请刷新文稿后重试。');
                fields.forEach(commit => commit());
                const content = structuredClone(base.content);
                content.slides[index] = slide;
                const result = await request('/' + encodeURIComponent(base.id) + '/content', {
                    method: 'PUT', body: { ...version(base), content, note: '对话修改第 ' + (index + 1) + ' 页' }, signal
                });
                if (!valid()) return;
                doc = result.presentation;
                syncRecordMeta();
                panel.remove(); editor = null;
                await display(documentView(doc));
                const slideId = doc.content.slides[index]?.id;
                const slideIssues = (doc.validation?.issues || []).filter(item => item.slideId === slideId && ['blocking', 'warning'].includes(item.level));
                setNotice(slideIssues.length
                    ? '第 ' + (index + 1) + ' 页已保存（提示：' + slideIssues[0].message + '，建议前往工作台精修）。'
                    : '第 ' + (index + 1) + ' 页已保存。', false);
            }, '正在保存本页…'), true), button('取消', () => { panel.remove(); editor = null; notice.textContent = '已保留原稿。'; }));
            panel.append(row);
            view.box.append(panel);
            notice.textContent = message;
            panel.querySelector('textarea')?.focus();
        }

        function action(label, task, primary = false) {
            return button(label, () => run(async () => {
                if (editor) throw new Error('请先保存本页修改或取消编辑。');
                const index = view.index();
                const file = await ensureSaved();
                if (valid()) await task(file, index);
            }, '正在准备文稿…'), primary);
        }

        function editable(file, index) {
            const slide = file.content.slides[index];
            if (!slide || slide.review?.status === 'approved') throw new Error('该页已批准或已移除，请在工作台核对后再修改。');
            return slide;
        }

        const manual = action('编辑本页', (file, i) => edit(i, structuredClone(editable(file, i)), '修改只作用于所选页面。'));

        async function rewrite(i, initial = '', model = document.getElementById('model-selector')?.value) {
            if (editor) throw new Error('请先保存本页修改或取消编辑。');
            const currentDeck = doc?.content || (lastPages && Array.isArray(lastPreviewSlides) && lastPreviewSlides.length === lastPages.length
                ? { title: data.title, slides: lastPreviewSlides }
                : data);
            if (!currentDeck.slides[i]) throw new Error('页码超出范围，请核对文稿页数。');
            if (!model) throw new Error('请先选择对话模型。');
            const instruction = await legacy.showInputPrompt({ title: '改写第 ' + (i + 1) + ' 页', value: initial,
                message: '《' + currentDeck.title + '》' + (doc ? '' : '将先保存到文稿库。') + '核对改写建议后再保存本页。', multiline: true, maxLength: 2000, okText: '生成建议' });
            if (!valid() || !instruction?.trim()) { notice.textContent = '已取消改写。'; return; }
            const file = await ensureSaved();
            if (!valid()) return;
            const slide = editable(file, i);
            if (view.index() !== i) await view.go(i);
            if (!valid()) return;
            notice.textContent = '正在生成单页建议…';
            const result = await request('/ai/rewrite', { body: { model, presentationId: file.id, title: file.title, topic: file.title, slide: { id: slide.id }, instruction },
                signal, key: 'chat-ppt-' + (scope.crypto.randomUUID?.() || Date.now() + '-' + Math.random().toString(36).slice(2)) });
            if (!valid()) return;
            const proposal = result.proposal?.presentation?.slides?.[0];
            if (!proposal) throw new Error('未返回可用页面，原稿未变。');
            edit(i, { ...proposal, id: slide.id, index: i }, '这是 AI 改写建议，保存后才会替换本页。');
            return true;
        }

        const ai = button('AI 改写本页', () => run(() => rewrite(view.index()), '准备改写本页…'));
        const open = action('工作台精修', async file => {
            await api('workspaces.navigation').openAppsWorkbench({ app: 'presentations', presentationId: file.id });
            if (valid()) notice.textContent = '已保存到文稿库。返回后可刷新文稿查看最新修改。';
        });
        const download = format => action('下载 ' + format.toUpperCase(), async file => {
            if (!await legacy.showConfirm('下载演示文稿', '导出《' + file.title + '》第 ' + file.version + ' 版为 ' + format.toUpperCase() + ' 文件？')) {
                notice.textContent = '已取消下载。'; return;
            }
            if (!valid()) return;
            notice.textContent = '正在导出已保存的版本…';
            const result = await request('/' + encodeURIComponent(file.id) + '/export', { body: { ...version(file), format, includeNotes: true }, signal });
            if (!valid()) return;
            await api('chat.codeDelivery').downloadRendition(result.rendition, file.title + '.' + format, valid);
            if (valid()) notice.textContent = '已提交下载请求。';
        }, format === 'pptx');

        const manageGroup = node('div', 'chat-ppt-actions-group');
        const exportGroup = node('div', 'chat-ppt-actions-export');
        manageGroup.append(save, manual, ai, open);
        exportGroup.append(download('pptx'), download('pdf'), download('html'));
        actions.append(manageGroup, exportGroup);

        function load() {
            const msgId = id();
            if (valid() && msgId && sessionId && state.linked !== msgId && !busy) {
                state.linked = msgId;
                const task = run(() => refresh(false), '正在检查已保存版本…');
                initialLoadPromise = task.finally(() => {
                    if (initialLoadPromise === task) initialLoadPromise = null;
                });
                return initialLoadPromise;
            }
            return null;
        }
        state.load = load;

        state.revision = async (i, snapshot) => {
            if (initialLoadPromise) {
                try { await initialLoadPromise; } catch (_) { /* 初始同步失败不影响改写流程 */ }
            }
            if (busy || !valid()) {
                legacy.showToast?.('文稿正在加载或已失效，请稍后重试。', 'warning');
                return false;
            }
            let proposed = false;
            await run(async () => { proposed = await rewrite(i, snapshot.content, snapshot.modelId); }, '准备改写指定页…');
            return proposed && valid();
        };

        setNotice(doc
            ? '已加载最新保存版本。'
            : '本地预览 · 编辑或导出时保存到 PPT 制作并按模板排版。', false);

        const workspace = new scope.MutationObserver(() => {
            if (document.body.dataset.activeWorkspace !== 'chat') { view.stop(); return; }
            if (doc && valid() && !editor && !busy) { state.linked = 0; load(); }
        });
        workspace.observe(document.body, { attributes: true, attributeFilter: ['data-active-workspace'] });
        signal.addEventListener('abort', () => workspace.disconnect(), { once: true });

        drawer.setOnClose(() => {
            if (state.disposed) return;
            record.lastIndex = view.index();
            record.doc = doc;
            record.selectedTemplateId = selectedTemplateId;
            record.templateVersion = templateVersion;
            record.lastPages = lastPages;
            record.lastPreviewSlides = lastPreviewSlides;
            state.disposed = true;
            if (active === state) active = null;
            dispose(host);
        });

        if (autoLoad) load();
        if (focusViewer) view.box.focus({ preventScroll: true });
        return state;
    }

    function render(root = document) {
        cleanup();
        const cards = [...(root.querySelectorAll?.('[data-chat-ppt]') || [])];
        if (root.matches?.('[data-chat-ppt]')) cards.unshift(root);
        for (const card of cards) {
            if (card.dataset.codePending === 'true' || !card.querySelector('pre code')) continue;
            card.querySelector('.chat-ppt-host')?.remove();
            const pre = card.querySelector('pre');
            try {
                const record = ensureCardRecord(card);
                if (!record) continue;
                if (pre) pre.hidden = true;
                const meta = derivePresentationFileMeta(record.source, { pending: false, data: record.data, doc: record.doc });
                syncCompactCard(card, meta, { expanded: active?.card === card && isDrawerCurrent(active) });
                if (active?.card === card && isDrawerCurrent(active) && !active.linked && active.getMessageId()) {
                    active.load?.();
                }
            } catch (error) {
                cardRecords.delete(card);
                showCardError(card, pre, error.message);
            }
        }
    }

    async function sandbox(frame, file, name, current, download) {
        const { root, back } = sandboxHost(frame);
        const view = viewer(root, current);
        const edit = button('原稿编辑', async () => {
            view.stop();
            if (document.fullscreenElement === view.box) await document.exitFullscreen();
            if (!await legacy.showConfirm('导入 PPT 制作', '将此 PPTX 导入当前站点的 PPT 制作工作台进行编辑。继续吗？') || !view.valid()) return;
            try {
                await api('workspaces.navigation').openAppsWorkbench({ app: 'presentations', localPptx: new File([file], name, { type: file.type }) });
            } catch (_) { if (view.valid()) view.notice.textContent = '无法打开工作台，请检查应用是否启用。'; }
        });
        view.actions.append(back, edit, button('下载 PPTX', async () => {
            view.stop();
            if (document.fullscreenElement === view.box) await document.exitFullscreen();
            if (view.valid()) await download(view.valid);
        }, true));
        view.notice.textContent = '正在本地读取演示文稿…';
        try {
            const parsed = await api('chat.sandboxPresentation').read(file);
            if (!view.valid()) return;
            await view.show({ ...parsed, title: name, badge: 'PPTX 本地预览' });
            view.notice.textContent = '本地近似预览 · 字体、母版、复杂对象和动画以原文件为准。';
        } catch (error) {
            if (view.valid()) {
                view.box.querySelector('.chat-ppt-controls').hidden = true;
                view.box.querySelector('.chat-ppt-stage').textContent = '无法预览该文稿。';
                view.notice.textContent = error.message || '请下载文件或在工作台打开。';
            }
        }
    }

    // 仅将紧接唯一文稿的明确单页请求带入改写框。保留普通问答、附件、其他来源与任务的发送流程。
    function pageRevision(snapshot) {
        if (!snapshot.sessionId || snapshot.quote || snapshot.attachments.length || snapshot.content.length > 2000
            || snapshot.ragPreference === 'enabled' || snapshot.mcpEnabled
            || Object.values(snapshot.ragScope || {}).some(value => Array.isArray(value) ? value.length : value)
            || Object.values(snapshot.routeOverrides || {}).some(value => Array.isArray(value) ? value.length : value)) return null;
        const text = snapshot.content.trim();
        const match = text.match(/^(?:请|帮我|麻烦|把|将|\s)*(?:(?:修改|改写|重写|重新生成|优化|精简|调整|美化)(?:一下)?\s*)?(?:这份|上面这份|当前)?(?:PPTX?|幻灯片|演示文稿)?(?:的)?\s*第\s*([1-9]\d?)\s*页/iu);
        if (!match || !/修改|改写|重写|重新生成|优化|精简|调整|美化|改成|换成|改为/u.test(text)
            || /[?？]|怎么|如何|不要|不用|不需要|为何|解释|知识库|查询|搜索|联网|执行|下载|导出|发送|工具|其他页|整份|全部|所有页|[，、到至和与]\s*\d+\s*页/u.test(text)
            || /第\s*\d+\s*页/u.test(text.slice(match[0].length))) return null;
        const latest = Array.from(document.querySelectorAll('#message-container .message')).at(-1);
        const cards = latest?.matches('.assistant') && latest.querySelectorAll('[data-chat-ppt]');
        if (cards?.length !== 1) return null;
        const virtual = api('chat.messageVirtualizer');
        if (virtual?.isActive?.() && (virtual.hasNewer() || Number(virtual.getRecords().at(-1)?.id) !== Number(latest.dataset.messageId))) return null;
        const card = cards[0];
        if (card.dataset.codePending === 'true') return null;
        let record;
        try {
            record = ensureCardRecord(card);
        } catch (_) {
            return null;
        }
        if (!record || record.userId !== user() || record.sessionId !== currentSession()) return null;
        const pageIndex = Number(match[1]) - 1;
        if (active?.card === card && isDrawerCurrent(active)) {
            return active.revision(pageIndex, snapshot);
        }
        const opened = openDrawer(card, card.querySelector('[data-chat-ppt-open]'), { autoLoad: false, focusViewer: false });
        if (!opened) return null;
        return opened.revision(pageIndex, snapshot);
    }

    document.addEventListener('click', event => {
        const trigger = event.target?.closest?.('[data-chat-ppt-open]');
        if (!trigger) return;
        const card = trigger.closest('[data-chat-ppt]');
        if (!card) return;
        event.preventDefault();
        openDrawer(card, trigger);
    });

    function startObserver() {
        if (observer || typeof scope.MutationObserver !== 'function' || !document.body) return;
        observer = new scope.MutationObserver(() => {
            if (active && !isDrawerCurrent(active)) {
                active.drawer.close({ restoreFocus: false, reason: 'card-removed' });
            }
        });
        observer.observe(document.body, { childList: true, subtree: true });
    }
    if (document.body) startObserver();
    else document.addEventListener('DOMContentLoaded', startObserver, { once: true });

    scope.addEventListener?.('pagehide', () => {
        observer?.disconnect();
        if (active) active.drawer.close({ restoreFocus: false, reason: 'pagehide' });
        cardRecords.clear();
    });

    scope.Pivot.exposeModule('chat.presentations', {
        cardMarkup,
        render,
        sandbox,
        pageRevision,
        openDrawer,
        cleanup,
        derivePresentationFileMeta
    });
})(window);
