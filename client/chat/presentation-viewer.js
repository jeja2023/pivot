/* 对话文稿和离线沙箱共用逐页浏览。每次绘制使用独立画布，迟到结果不能覆盖另一页。 */
(function (scope) {
    'use strict';
    function node(tag, className, label) {
        const element = document.createElement(tag);
        element.className = className;
        if (label !== undefined) element.textContent = label;
        return element;
    }
    function button(label, action, primary = false) {
        const item = node('button', (primary ? 'btn-primary' : 'btn-secondary') + ' btn-sm', label);
        item.type = 'button';
        item.addEventListener('click', action);
        return item;
    }
    const registry = new Map();
    const sandboxStages = new WeakMap();
    let rootObserver = null;
    function syncRootObserver() {
        if (registry.size > 0 && !rootObserver && typeof scope.MutationObserver === 'function') {
            const scheduleCleanup = typeof scope.Pivot?.rafThrottle === 'function' ? scope.Pivot.rafThrottle(cleanup) : cleanup;
            rootObserver = new scope.MutationObserver(scheduleCleanup);
            rootObserver.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-theme'] });
        } else if (registry.size === 0 && rootObserver) {
            rootObserver.disconnect();
            rootObserver = null;
        }
    }
    function dispose(root) {
        const active = registry.get(root);
        if (!active) return;
        active.close();
        registry.delete(root);
        const stage = sandboxStages.get(root);
        if (stage) {
            stage.classList.remove('hidden');
            sandboxStages.delete(root);
            root.remove();
        }
        syncRootObserver();
    }
    function track(root, api) {
        registry.set(root, api);
        syncRootObserver();
        return api;
    }
    function sandboxHost(frame) {
        const area = frame.closest('.code-preview-content') || frame.parentElement;
        const stage = frame.closest('.code-preview-stage') || frame;
        const old = area.querySelector('[data-office-host]');
        if (old) dispose(old);
        const root = node('div', 'chat-ppt-host');
        root.dataset.officeHost = 'true';
        area.append(root);
        sandboxStages.set(root, stage);
        stage.classList.add('hidden');
        const back = button('返回网页', () => {
            dispose(root);
            frame.focus();
        });
        return { root, back };
    }
    function viewer(root, current) {
        dispose(root);
        const box = node('section', 'chat-ppt');
        box.setAttribute('aria-label', '演示文稿');
        box.tabIndex = 0;
        const header = node('div', 'chat-ppt-head');
        const title = node('strong', 'chat-ppt-title');
        const badge = node('span', 'chat-ppt-badge');
        const content = node('div', 'chat-ppt-body');
        const strip = node('div', 'chat-ppt-strip');
        strip.setAttribute('aria-label', '幻灯片缩略图');
        const stage = node('div', 'chat-ppt-stage');
        const controls = node('div', 'chat-ppt-controls');
        const page = node('span', 'chat-ppt-page');
        page.setAttribute('aria-live', 'polite');
        const actions = node('div', 'chat-ppt-actions');
        const notice = node('div', 'chat-ppt-notice');
        notice.setAttribute('role', 'status');
        const notes = node('details', 'chat-ppt-notes');
        const notesBody = node('div', 'chat-ppt-script');
        notes.append(node('summary', '', '讲稿备注'), notesBody);
        const back = button('上一页', () => go(index - 1));
        const next = button('下一页', () => go(index + 1));
        const play = button('播放', () => {
            if (playing) return stop();
            playing = true;
            play.textContent = '暂停';
            play.setAttribute('aria-pressed', 'true');
            if (index + 1 === deck.slides.length) void go(0);
            else schedule();
        });
        const full = button('全屏', async () => {
            try {
                if (document.fullscreenElement === box) await document.exitFullscreen();
                else { await box.requestFullscreen(); box.focus({ preventScroll: true }); }
            } catch (_) { notice.textContent = '当前环境无法全屏，请在页面内翻页查看。'; }
        });
        const retry = button('重试本页', () => go(index));
        retry.hidden = true;
        header.append(badge, title);
        controls.append(back, page, next, play, full, retry);
        content.append(strip, stage);
        box.append(header, content, controls, notes, actions, notice);
        root.replaceChildren(box);
        const lifetime = new AbortController();
        const { signal } = lifetime;
        let deck, index = 0, epoch = 0, frame = 0, timer, playing = false, observer, painting, thumbnails;
        const valid = () => !signal.aborted && box.isConnected && current();
        const stop = () => {
            clearTimeout(timer);
            playing = false;
            play.textContent = '播放';
            play.setAttribute('aria-pressed', 'false');
        };
        function schedule() {
            clearTimeout(timer);
            if (!playing) return;
            timer = setTimeout(() => {
                if (!valid() || document.hidden || index + 1 === deck.slides.length) return stop();
                void go(index + 1);
            }, 5000);
        }
        const label = i => '第 ' + (i + 1) + ' 页 ' + (deck.slides[i].title || '');
        async function go(i) {
            if (!valid() || !deck || i < 0 || i >= deck.slides.length) return;
            const seq = ++frame;
            clearTimeout(timer);
            painting?.abort();
            painting = new AbortController();
            index = i;
            const count = deck.slides.length;
            page.textContent = (i + 1) + ' / ' + count;
            sync();
            retry.hidden = true;
            for (const [pos, item] of Array.from(strip.children).entries()) item.setAttribute('aria-current', String(pos === i));
            const active = strip.children[i];
            if (active.offsetTop < strip.scrollTop || active.offsetTop + active.offsetHeight > strip.scrollTop + strip.clientHeight) {
                strip.scrollTop = active.offsetTop;
            }
            if (active.offsetLeft < strip.scrollLeft || active.offsetLeft + active.offsetWidth > strip.scrollLeft + strip.clientWidth) {
                strip.scrollLeft = active.offsetLeft;
            }
            const slide = deck.slides[i];
            notes.hidden = !slide.speakerNotes;
            notesBody.textContent = slide.speakerNotes || '';
            stage.textContent = '正在显示页面…';
            const canvas = document.createElement('canvas');
            canvas.setAttribute('role', 'img');
            canvas.setAttribute('aria-label', [label(i), slide.description].filter(Boolean).join('。'));
            try {
                const hint = await deck.draw(canvas, i, painting.signal);
                if (!valid() || seq !== frame) return;
                stage.replaceChildren(canvas);
                if (hint) stage.append(node('span', 'chat-ppt-hint', hint));
                thumbnail(active, canvas);
                schedule();
            } catch (error) {
                if (!valid() || seq !== frame) return;
                stop();
                stage.textContent = error.message || '预览读取失败，请重试。';
                retry.hidden = false;
            }
        }
        function thumbnail(item, image) {
            const canvas = item.querySelector('canvas');
            canvas.width = 180; canvas.height = Math.round(180 * image.height / image.width);
            canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
            item.dataset.ready = 'true';
        }
        function show(data, start = index) {
            stop();
            const generation = ++epoch;
            thumbnails?.abort();
            thumbnails = new AbortController();
            const thumbnailSignal = thumbnails.signal;
            deck = data;
            title.textContent = data.title;
            badge.textContent = data.badge;
            strip.replaceChildren();
            observer?.disconnect();
            let chain = Promise.resolve();
            if (scope.IntersectionObserver) observer = new scope.IntersectionObserver(entries => {
                for (const entry of entries) {
                    if (!entry.isIntersecting) continue;
                    const item = entry.target;
                    observer?.unobserve(item);
                    chain = chain.then(async () => {
                        if (!valid() || generation !== epoch || item.dataset.ready || !item.isConnected) return;
                        const i = Number(item.dataset.slide);
                        if (i === index) return;
                        const image = document.createElement('canvas');
                        await data.draw(image, i, thumbnailSignal);
                        if (valid() && generation === epoch && item.isConnected) thumbnail(item, image);
                    }).catch(() => { /* 缩略图失败仍可点击页码在主视图重试。 */ });
                }
            }, { root: strip });
            data.slides.forEach((_slide, i) => {
                const item = button('', () => { if (box.getAttribute('aria-busy') !== 'true') void go(i); });
                item.dataset.slide = String(i);
                item.setAttribute('aria-label', label(i));
                item.append(document.createElement('canvas'), node('span', '', String(i + 1)));
                strip.append(item);
                observer?.observe(item);
            });
            return go(Math.max(0, Math.min(start, data.slides.length - 1)));
        }
        box.addEventListener('keydown', event => {
            if (!deck || box.getAttribute('aria-busy') === 'true' || event.ctrlKey || event.altKey || event.metaKey || event.target.closest('input,textarea,select')) return;
            const target = { ArrowLeft: index - 1, PageUp: index - 1, ArrowRight: index + 1, PageDown: index + 1, Home: 0, End: deck.slides.length - 1 };
            if (Object.hasOwn(target, event.key)) { event.preventDefault(); event.stopPropagation(); void go(target[event.key]); }
            if (event.key === 'Escape' && playing) { event.preventDefault(); stop(); }
        });
        box.addEventListener('fullscreenchange', () => { full.textContent = document.fullscreenElement === box ? '退出全屏' : '全屏'; });
        document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); }, { signal });
        const close = () => {
            stop(); observer?.disconnect(); painting?.abort(); thumbnails?.abort(); lifetime.abort();
            if (document.fullscreenElement === box) document.exitFullscreen().catch(() => {});
            box.remove();
        };
        const sync = () => {
            back.disabled = index === 0;
            next.disabled = index + 1 === deck.slides.length;
            play.disabled = deck.slides.length < 2;
        };
        const api = { box, header, show, go, stop, actions, notice, signal, valid, close, sync, index: () => index };
        return track(root, api);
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

    function draftDeck(data, palette, pages, previewSlides = null) {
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
                ctx.fillText(slide.layout === 'section' ? '章节导航  ·  第 ' + String(i + 1).padStart(2, '0') + ' 部分' : palette.name + '  ·  演示文稿', 92, 156);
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

    function cleanup() {
        for (const [root, api] of registry) if (!api.valid()) dispose(root);
        syncRootObserver();
    }
    document.addEventListener('pivot:chat-session-changing', () => {
        for (const root of registry.keys()) dispose(root);
    });
    document.addEventListener('pivot:app-shown', () => { cleanup(); for (const api of registry.values()) api.stop?.(); });
    scope.addEventListener('pagehide', () => { for (const root of registry.keys()) dispose(root); });
    scope.Pivot.exposeModule('chat.presentationViewer', { viewer, node, button, dispose, track, sandboxHost, draftDeck });
})(window);
