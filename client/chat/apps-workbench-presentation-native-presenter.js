(function () {
    'use strict';

    const API = '/api/apps/presentations/native';
    const byId = id => document.getElementById(id);

    function el(tag, className = '', text = '') {
        const item = document.createElement(tag);
        if (className) item.className = className;
        if (text) item.textContent = text;
        return item;
    }

    function extractSlideNotes(slide) {
        if (!slide) return '本页暂无演讲提词。';
        if (typeof slide.notes === 'string' && slide.notes.trim()) return slide.notes.trim();
        const lines = [];
        for (const obj of slide.objects || []) {
            if (!Array.isArray(obj.runs) || !obj.runs.length) continue;
            const text = obj.runs.map(run => String(run.text || '')).join('').replace(/\s+/gu, ' ').trim();
            if (text && !lines.includes(text)) lines.push(text);
        }
        return lines.length ? lines.join('\n') : '本页暂无演讲提词或可提取文本。';
    }

    function create(deps) {
        let presenterDoc = null;
        let presenterIndex = 0;
        let presenterStartedAt = 0;
        let presenterTimer = null;
        let remoteSession = null;
        let keyHandler = null;
        let onSlideSync = null;

        function toast(message, type = 'success') {
            if (typeof deps.toast === 'function') deps.toast(message, type);
            else if (typeof showToast === 'function') showToast(message, type);
        }

        function updateTimer() {
            const target = byId('presentation-native-presenter-timer');
            if (!target || !presenterStartedAt) return;
            const seconds = Math.max(0, Math.floor((Date.now() - presenterStartedAt) / 1000));
            target.textContent = String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
        }

        function syncRemoteUi() {
            const active = Boolean(remoteSession?.id);
            byId('presentation-native-remote-start-btn')?.classList.toggle('hidden', active);
            byId('presentation-native-remote-stop-btn')?.classList.toggle('hidden', !active);
            byId('presentation-native-remote-badge')?.classList.toggle('hidden', !active);
        }

        async function syncRemoteSlide(index) {
            if (!remoteSession?.id) return;
            await deps.requestJson(`${API}/remote-sessions/${encodeURIComponent(remoteSession.id)}/slide`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ slideIndex: index })
            }).catch(() => {});
        }

        function renderPresenter() {
            const slides = presenterDoc?.manifest?.slides || [];
            if (!slides.length) return;
            presenterIndex = Math.max(0, Math.min(presenterIndex, slides.length - 1));
            const slide = slides[presenterIndex];
            const preview = byId('presentation-native-presenter-preview');
            if (preview) {
                preview.replaceChildren();
                const img = el('img', 'presentation-native-presenter-img');
                img.src = slide.previewUrl;
                img.alt = `${presenterDoc.title} 第 ${presenterIndex + 1} 页`;
                preview.appendChild(img);
            }
            const titleEl = byId('presentation-native-presenter-title');
            if (titleEl) titleEl.textContent = `演示者模式 · ${presenterDoc.title || '原稿演示'}`;
            const counter = byId('presentation-native-presenter-counter');
            if (counter) counter.textContent = `第 ${presenterIndex + 1} / ${slides.length} 页`;
            const notes = byId('presentation-native-presenter-notes');
            if (notes) notes.textContent = extractSlideNotes(slide);
            byId('presentation-native-presenter-prev')?.toggleAttribute('disabled', presenterIndex <= 0);
            byId('presentation-native-presenter-next')?.toggleAttribute('disabled', presenterIndex >= slides.length - 1);
        }

        function move(delta) {
            const slides = presenterDoc?.manifest?.slides || [];
            const next = presenterIndex + delta;
            if (next < 0 || next >= slides.length) return;
            presenterIndex = next;
            renderPresenter();
            if (typeof onSlideSync === 'function') onSlideSync(presenterIndex);
            void syncRemoteSlide(presenterIndex);
        }

        function toggleFullscreen() {
            const preview = byId('presentation-native-presenter-preview');
            if (!preview) return;
            if (document.fullscreenElement) {
                document.exitFullscreen?.().catch(() => {});
            } else {
                preview.requestFullscreen?.().catch(() => toast('当前浏览器不支持全屏演示，请按 F11 切换全屏。', 'warning'));
            }
        }

        function ensureModal() {
            let modal = byId('presentation-native-presenter-modal');
            if (modal) return modal;
            modal = el('div', 'modal-overlay hidden');
            modal.id = 'presentation-native-presenter-modal';
            modal.setAttribute('role', 'dialog');
            modal.setAttribute('aria-modal', 'true');
            modal.setAttribute('aria-labelledby', 'presentation-native-presenter-title');
            modal.addEventListener('click', event => { if (event.target === modal) event.stopPropagation(); });

            const dialog = el('div', 'modal presentation-presenter-dialog presentation-native-presenter-dialog');
            const head = el('div', 'presentation-create-dialog-head');
            const title = el('h3', '', '演示者模式');
            title.id = 'presentation-native-presenter-title';
            const meta = el('p', '');
            const timer = el('span', '', '00:00'); timer.id = 'presentation-native-presenter-timer';
            const sep = document.createTextNode(' · ');
            const counter = el('span', '', ''); counter.id = 'presentation-native-presenter-counter';
            meta.append(timer, sep, counter);
            head.append(title, meta);

            const preview = el('div', 'presentation-presenter-preview presentation-native-presenter-preview');
            preview.id = 'presentation-native-presenter-preview';
            preview.addEventListener('click', () => move(1));

            const notesSection = el('section', 'presentation-presenter-notes');
            notesSection.appendChild(el('strong', '', '本页提词与内容要点'));
            const notesText = el('div', '');
            notesText.id = 'presentation-native-presenter-notes';
            notesText.tabIndex = 0;
            notesSection.appendChild(notesText);

            const actions = el('div', 'presentation-create-actions');
            const prevBtn = el('button', 'btn-secondary', '上一页'); prevBtn.type = 'button'; prevBtn.id = 'presentation-native-presenter-prev';
            prevBtn.addEventListener('click', () => move(-1));
            const nextBtn = el('button', 'btn-primary', '下一页'); nextBtn.type = 'button'; nextBtn.id = 'presentation-native-presenter-next';
            nextBtn.addEventListener('click', () => move(1));
            const fullBtn = el('button', 'btn-secondary', '全屏放映'); fullBtn.type = 'button'; fullBtn.id = 'presentation-native-presenter-fullscreen';
            fullBtn.addEventListener('click', toggleFullscreen);
            const closeBtn = el('button', 'btn-secondary', '结束演示'); closeBtn.type = 'button'; closeBtn.id = 'presentation-native-presenter-close';
            closeBtn.addEventListener('click', closePresenter);
            actions.append(prevBtn, nextBtn, fullBtn, closeBtn);

            dialog.append(head, preview, notesSection, actions);
            modal.appendChild(dialog);
            document.body.appendChild(modal);
            return modal;
        }

        function openPresenter(doc, initialIndex = 0, syncCallback = null) {
            if (!doc?.manifest?.slides?.length) return;
            presenterDoc = doc;
            presenterIndex = initialIndex;
            onSlideSync = syncCallback;
            presenterStartedAt = Date.now();
            window.clearInterval(presenterTimer);
            presenterTimer = window.setInterval(updateTimer, 1000);
            ensureModal().classList.remove('hidden');
            updateTimer();
            renderPresenter();
            byId('presentation-native-presenter-next')?.focus();
            if (!keyHandler) {
                keyHandler = event => {
                    const modal = byId('presentation-native-presenter-modal');
                    if (!modal || modal.classList.contains('hidden')) return;
                    if (event.key === 'Escape') { event.preventDefault(); closePresenter(); }
                    else if (['ArrowRight', 'PageDown', ' '].includes(event.key)) { event.preventDefault(); move(1); }
                    else if (['ArrowLeft', 'PageUp'].includes(event.key)) { event.preventDefault(); move(-1); }
                    else if (event.key === 'Home') { event.preventDefault(); presenterIndex = 0; renderPresenter(); void syncRemoteSlide(0); }
                    else if (event.key === 'End') {
                        event.preventDefault();
                        presenterIndex = Math.max(0, (presenterDoc?.manifest?.slides?.length || 1) - 1);
                        renderPresenter();
                        void syncRemoteSlide(presenterIndex);
                    }
                };
                document.addEventListener('keydown', keyHandler);
            }
            void syncRemoteSlide(presenterIndex);
        }

        function closePresenter() {
            window.clearInterval(presenterTimer);
            presenterTimer = null;
            presenterStartedAt = 0;
            if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
            byId('presentation-native-presenter-modal')?.classList.add('hidden');
        }

        async function startRemote(doc, currentSlideIndex = 0) {
            if (!doc?.id) return;
            if (doc.isOwner === false && doc.collaboratorRole !== 'editor') {
                toast('只有原稿所有者或编辑者可以发起远程投屏。', 'warning');
                return;
            }
            const minutes = await window.Pivot.legacy?.showInputPrompt?.({
                title: '远程投屏', message: '投屏链接有效分钟数（5–1440）', value: '60', required: true, width: 440
            });
            if (!minutes) return;
            const data = await deps.requestJson(`${API}/documents/${encodeURIComponent(doc.id)}/remote-sessions`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ttlMinutes: Number(minutes) || 60, version: doc.version, slideIndex: currentSlideIndex })
            });
            remoteSession = data.session;
            syncRemoteUi();
            const url = new URL(data.displayUrl, window.location.origin).toString();
            try { await navigator.clipboard?.writeText(url); } catch (_) {}
            const opened = window.open(url, 'pivot-presentation-display', 'noopener,noreferrer');
            if (!opened) toast('远程投屏链接已复制，请在展示设备浏览器中打开。', 'warning');
            else toast('远程展示已打开，链接已复制。');
        }

        async function stopRemote() {
            if (!remoteSession?.id) return;
            const sessionId = remoteSession.id;
            remoteSession = null;
            syncRemoteUi();
            await deps.requestJson(`${API}/remote-sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }).catch(() => {});
            toast('远程投屏已结束。');
        }

        function reset() {
            closePresenter();
            if (remoteSession?.id) void stopRemote();
            else syncRemoteUi();
            presenterDoc = null;
        }

        return { openPresenter, closePresenter, startRemote, stopRemote, syncRemoteSlide, reset };
    }

    function buildDropdownItem({ id, label, desc = '', iconPaths = [], action, primary = false, danger = false, hidden = false, docAction = false, svgIcon, closeDropdowns, runSafe }) {
        const item = el('button', 'btn-secondary presentation-dropdown-item' + (primary ? ' presentation-dropdown-item-primary' : '') + (danger ? ' presentation-dropdown-item-danger' : ''));
        item.type = 'button';
        if (id) item.id = id;
        if (docAction) item.classList.add('presentation-native-doc-action');
        item.setAttribute('aria-label', label);
        if (hidden) item.hidden = true;
        if (iconPaths.length) item.appendChild(svgIcon(iconPaths, 15));
        const textWrap = el('div', 'presentation-dropdown-text');
        textWrap.appendChild(el('strong', '', label));
        if (desc) textWrap.appendChild(el('small', '', desc));
        item.appendChild(textWrap);
        item.addEventListener('click', () => {
            closeDropdowns();
            void runSafe(() => action(item));
        });
        return item;
    }

    function buildDropdownMenu({ id, label, titleText = '', iconPaths = [], items = [], primary = false, alignRight = false, docAction = false, badge = null, svgIcon, closeDropdowns }) {
        const details = el('details', 'presentation-dropdown' + (primary ? ' presentation-export-dropdown' : ''));
        details.id = id;
        if (docAction) details.classList.add('presentation-native-doc-action');
        const summary = el('summary', (primary ? 'btn-primary' : 'btn-secondary') + ' presentation-dropdown-summary');
        if (titleText) summary.title = titleText;
        if (iconPaths.length) {
            const icon = svgIcon(iconPaths, 14);
            icon.classList.add('presentation-btn-icon');
            summary.appendChild(icon);
        }
        summary.appendChild(el('span', '', label));
        if (badge) summary.appendChild(badge);
        const caret = svgIcon([['polyline', { points: '6 9 12 15 18 9' }]], 11);
        caret.classList.add('presentation-dropdown-caret');
        summary.appendChild(caret);
        details.addEventListener('toggle', () => { if (details.open) closeDropdowns(details); });
        const menu = el('div', 'presentation-dropdown-menu' + (alignRight ? ' presentation-dropdown-menu-right' : ''));
        items.forEach(item => menu.appendChild(item));
        details.append(summary, menu);
        return details;
    }

    function buildHeaderActions(ctx) {
        const { svgIcon, closeDropdowns, runSafe, actions } = ctx;
        const item = cfg => buildDropdownItem({ ...cfg, svgIcon, closeDropdowns, runSafe });
        const menu = cfg => buildDropdownMenu({ ...cfg, svgIcon, closeDropdowns });
        const collabDropdown = menu({
            id: 'presentation-native-collab-dropdown',
            label: '协作',
            titleText: '协同编辑、评论与版本同步',
            iconPaths: [['path', { d: 'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2' }], ['circle', { cx: '9', cy: '7', r: '4' }], ['path', { d: 'M23 21v-2a4 4 0 0 0-3-3.87' }], ['path', { d: 'M16 3.13a4 4 0 0 1 0 7.75' }]],
            docAction: true,
            items: [
                item({ id: 'presentation-native-collaborators-btn', label: '管理协作者', desc: '共享给单位成员并配置权限', iconPaths: [['path', { d: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2' }], ['circle', { cx: '9', cy: '7', r: '4' }], ['path', { d: 'M22 21v-2a4 4 0 0 0-3-3.87' }], ['path', { d: 'M16 3.13a4 4 0 0 1 0 7.75' }]], action: actions.openCollaborators }),
                item({ id: 'presentation-native-sync-btn', label: '同步最新版本', desc: '检查并拉取协作者保存的新版本', iconPaths: [['polyline', { points: '23 4 23 10 17 10' }], ['polyline', { points: '1 20 1 14 7 14' }], ['path', { d: 'M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15' }]], action: actions.syncLatest }),
                item({ id: 'presentation-native-comments-entry-btn', label: '页面批注与评论', desc: '查看或发表按页评论批注', iconPaths: [['path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }]], action: actions.openComments })
            ]
        });
        const remoteBadge = el('span', 'presentation-remote-live-badge hidden', '投屏中');
        remoteBadge.id = 'presentation-native-remote-badge';
        remoteBadge.title = '正在远程投屏中';
        const stopRemoteItem = item({ id: 'presentation-native-remote-stop-btn', label: '结束远程投屏', desc: '断开当前远程投屏会话', iconPaths: [['circle', { cx: '12', cy: '12', r: '10' }], ['rect', { x: '9', y: '9', width: '6', height: '6' }]], danger: true, action: actions.stopRemote });
        stopRemoteItem.classList.add('hidden');
        const presentDropdown = menu({
            id: 'presentation-native-present-dropdown',
            label: '演示',
            titleText: '全屏演示与远程投屏',
            iconPaths: [['polygon', { points: '5 3 19 12 5 21 5 3' }]],
            docAction: true,
            badge: remoteBadge,
            items: [
                item({ id: 'presentation-native-presenter-btn', label: '演示者模式', desc: '演讲者视图、提词、计时与全屏放映', iconPaths: [['rect', { x: '2', y: '3', width: '20', height: '14', rx: '2', ry: '2' }], ['line', { x1: '8', y1: '21', x2: '16', y2: '21' }], ['line', { x1: '12', y1: '17', x2: '12', y2: '21' }]], action: actions.openPresenter }),
                item({ id: 'presentation-native-remote-start-btn', label: '发起远程投屏', desc: '生成跨设备实时同步投屏链接', iconPaths: [['path', { d: 'M4 11a9 9 0 0 1 9 9' }], ['path', { d: 'M4 4a16 16 0 0 1 16 16' }], ['circle', { cx: '5', cy: '19', r: '1' }]], action: actions.startRemote }),
                stopRemoteItem
            ]
        });
        const moreDropdown = menu({
            id: 'presentation-native-more-dropdown',
            label: '更多',
            titleText: '制作记录、历史版本与切换原稿',
            iconPaths: [['circle', { cx: '12', cy: '12', r: '1' }], ['circle', { cx: '19', cy: '12', r: '1' }], ['circle', { cx: '5', cy: '12', r: '1' }]],
            alignRight: true,
            docAction: true,
            items: [
                item({ id: 'presentation-native-history', label: '制作记录', desc: '查看 AI 制作过程与模型用量', iconPaths: [['circle', { cx: '12', cy: '12', r: '10' }], ['polyline', { points: '12 6 12 12 16 14' }]], hidden: true, action: actions.history }),
                item({ id: 'presentation-native-delivered', label: '查看交付稿', desc: '翻页浏览原始交付页面预览', iconPaths: [['path', { d: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z' }], ['circle', { cx: '12', cy: '12', r: '3' }]], hidden: true, action: actions.preview }),
                item({ id: 'presentation-native-revise-page', label: 'AI 修改本页文字', desc: '按要求重写当前页文字并保存新版本', iconPaths: [['path', { d: 'M12 20h9' }], ['path', { d: 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z' }]], docAction: true, action: actions.revisePage }),
                item({ id: 'presentation-native-restore-btn', label: '恢复所选历史版本', desc: '将当前查看的历史版本另存为最新', iconPaths: [['polyline', { points: '1 4 1 10 7 10' }], ['path', { d: 'M3.51 15a9 9 0 1 0 2.13-9.36L1 10' }]], docAction: true, action: actions.restore }),
                item({ id: 'presentation-native-choose', label: '导入本地 PPTX', desc: '导入新的本地 PPTX 原稿并切换编辑', iconPaths: [['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }], ['polyline', { points: '17 8 12 3 7 8' }], ['line', { x1: '12', y1: '3', x2: '12', y2: '15' }]], docAction: true, action: actions.choose })
            ]
        });
        const exportDropdown = menu({
            id: 'presentation-native-export-dropdown',
            label: '导出',
            titleText: '下载 PPTX 或导出离线 MP4 视频',
            iconPaths: [['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }], ['polyline', { points: '7 10 12 15 17 10' }], ['line', { x1: '12', y1: '15', x2: '12', y2: '3' }]],
            primary: true,
            alignRight: true,
            docAction: true,
            items: [
                item({ id: 'presentation-native-download-btn', label: '下载此版本 PPTX', desc: '下载当前版本的完整 PPTX 原稿文件', iconPaths: [['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }], ['polyline', { points: '14 2 14 8 20 8' }], ['line', { x1: '16', y1: '13', x2: '8', y2: '13' }], ['line', { x1: '16', y1: '17', x2: '8', y2: '17' }]], primary: true, docAction: true, action: actions.download }),
                item({ id: 'presentation-native-video-btn', label: '离线导出MP4', desc: '配置逐页旁白与转场导出离线视频', iconPaths: [['polygon', { points: '23 7 16 12 23 17 23 7' }], ['rect', { x: '1', y: '5', width: '15', height: '14', rx: '2', ry: '2' }]], docAction: true, action: actions.video })
            ]
        });
        return [collabDropdown, presentDropdown, moreDropdown, exportDropdown];
    }

    function buildCommentsPanel() {
        const panel = el('section', 'presentation-inspector-panel presentation-native-comments hidden');
        panel.id = 'presentation-native-comments-panel';
        const head = el('div', 'presentation-comments-head');
        const titleGroup = el('div', 'presentation-panel-title-group');
        titleGroup.append(el('strong', '', '文稿与页面批注'), el('small', 'presentation-panel-subtitle', '团队协同修改与意见反馈'));
        const filter = el('div', 'presentation-comments-scope-toggle');
        const filterSlide = el('button', 'btn-secondary is-active', '当前页');
        filterSlide.type = 'button'; filterSlide.id = 'presentation-native-comments-filter-slide';
        const filterAll = el('button', 'btn-secondary', '全部');
        filterAll.type = 'button'; filterAll.id = 'presentation-native-comments-filter-all';
        filter.append(filterSlide, filterAll);
        head.append(titleGroup, filter);
        const form = el('form', 'presentation-comment-form');
        form.id = 'presentation-native-comment-form';
        const input = el('textarea', 'form-input');
        input.id = 'presentation-native-comment-input';
        input.rows = 3;
        input.maxLength = 2000;
        input.required = true;
        input.placeholder = '在此幻灯片添加评论或修改意见…';
        input.setAttribute('aria-label', '输入原稿评论内容');
        const actions = el('div', 'presentation-comment-form-actions');
        const submit = el('button', 'btn-primary', '发表批注');
        submit.type = 'submit';
        submit.id = 'presentation-native-comment-submit';
        actions.appendChild(submit);
        form.append(input, actions);
        const list = el('div', 'presentation-comments-list');
        list.id = 'presentation-native-comments-list';
        panel.append(head, form, list);
        return panel;
    }

    function buildVideoPanel({ field, button, startVideo }) {
        const panel = el('section', 'presentation-inspector-panel presentation-native-video hidden');
        panel.id = 'presentation-native-video';
        panel.appendChild(el('h4', '', '页面视频'));
        panel.appendChild(el('p', 'presentation-empty-note', '使用离线静态页面、所选转场和旁白生成 MP4。原生对象动画、嵌入视频播放与交互链接不包含在此模式中；原稿 PPTX 保留这些内容。'));
        const grid = el('div', 'presentation-native-fields');
        for (const [id, label, type, value, options] of [
            ['duration', '每页基础停留秒数', 'number', 5],
            ['resolution', '清晰度', 'select', '720p', { '720p': '高清 720p', '1080p': '全高清 1080p' }],
            ['fps', '帧率', 'select', 24, { 24: '24 帧', 30: '30 帧' }],
            ['transition', '页面转场', 'select', 'fade', { fade: '淡入淡出', none: '直接切页' }]
        ]) {
            const control = field(label, type, value, options);
            control.input.id = 'presentation-native-video-' + id;
            grid.appendChild(control.wrapper);
        }
        const narrationFold = el('details', 'presentation-native-narration-fold');
        narrationFold.id = 'presentation-native-narration-fold';
        const narrationSummary = el('summary', 'presentation-native-narration-summary');
        const narrationBadge = el('span', 'presentation-native-narration-badge', '未添加');
        narrationBadge.id = 'presentation-native-narration-badge';
        narrationSummary.append(el('span', '', '逐页旁白音频（可选）'), narrationBadge);
        const narrationBody = el('div', 'presentation-native-narration-body');
        narrationBody.appendChild(el('p', 'presentation-native-narration-hint', '支持 WAV、MP3 或 OGG 音频。页面停留时长会自动延长至旁白结束；单页最长 60 秒、整稿最长 10 分钟。'));
        const narration = el('div', 'presentation-native-narration-list');
        narration.id = 'presentation-native-narration';
        narrationBody.appendChild(narration);
        narrationFold.append(narrationSummary, narrationBody);
        const accepted = field('我确认使用页面视频模式，并已核对字体和静态预览', 'checkbox', false);
        accepted.input.id = 'presentation-native-video-accept';
        panel.append(grid, narrationFold, accepted.wrapper, button('开始离线视频导出', startVideo, true));
        return panel;
    }

    function renderNarrationRows(slides) {
        const narrationFold = byId('presentation-native-narration-fold');
        if (narrationFold) narrationFold.open = false;
        const narration = byId('presentation-native-narration');
        if (!narration) return;
        narration.replaceChildren();
        const total = slides.length;
        const updateBadge = () => {
            const badge = byId('presentation-native-narration-badge');
            if (!badge) return;
            const uploaded = Array.from(narration.querySelectorAll('input[type="file"]')).filter(input => input.files?.[0]).length;
            badge.textContent = uploaded ? `已添加 ${uploaded} / ${total} 页` : '未添加';
            badge.classList.toggle('has-files', uploaded > 0);
        };
        slides.forEach(slide => {
            const row = el('div', 'presentation-native-narration-row');
            const input = el('input', 'hidden');
            input.type = 'file';
            input.accept = '.wav,.mp3,.ogg';
            input.dataset.narrationSlide = String(slide.index);
            input.setAttribute('aria-label', `第 ${slide.index + 1} 页旁白音频`);
            const pageLabel = el('span', 'presentation-native-narration-page', `第 ${slide.index + 1} 页`);
            const fileName = el('span', 'presentation-native-narration-file-name', '未选择');
            const pickBtn = el('button', 'btn-secondary presentation-native-narration-file-btn', '选择音频');
            pickBtn.type = 'button';
            pickBtn.addEventListener('click', () => input.click());
            const clearBtn = el('button', 'btn-secondary presentation-native-narration-clear hidden', '清除');
            clearBtn.type = 'button';
            clearBtn.addEventListener('click', () => {
                input.value = '';
                fileName.textContent = '未选择';
                fileName.title = '';
                clearBtn.classList.add('hidden');
                updateBadge();
            });
            input.addEventListener('change', () => {
                const file = input.files?.[0];
                fileName.textContent = file ? file.name : '未选择';
                fileName.title = file ? file.name : '';
                clearBtn.classList.toggle('hidden', !file);
                updateBadge();
            });
            row.append(pageLabel, fileName, pickBtn, clearBtn, input);
            narration.appendChild(row);
        });
        updateBadge();
    }

    window.Pivot.exposeModule('apps.presentations.nativePresenter', { create, buildHeaderActions, buildCommentsPanel, buildVideoPanel, renderNarrationRows });
})();
