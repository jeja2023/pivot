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
    function cleanup() {
        for (const [root, api] of registry) if (!api.valid()) dispose(root);
        syncRootObserver();
    }
    document.addEventListener('pivot:chat-session-changing', () => {
        for (const root of registry.keys()) dispose(root);
    });
    document.addEventListener('pivot:app-shown', () => { cleanup(); for (const api of registry.values()) api.stop?.(); });
    scope.addEventListener('pagehide', () => { for (const root of registry.keys()) dispose(root); });
    scope.Pivot.exposeModule('chat.presentationViewer', { viewer, node, button, dispose, track, sandboxHost });
})(window);
