(function () {
    if (window.Pivot?.moduleApi?.('apps.presentations.presenter')?.ready) return;

    const API = '/api/apps/presentations';
    const byId = id => document.getElementById(id);

    async function requestJson(url, options = {}) {
        const res = await apiFetch(url, options);
        const data = await res.clone().json().catch(() => ({}));
        if (!res.ok) {
            const error = new Error(data?.error?.message || data?.error || data?.message || `请求失败（${res.status}）`);
            error.status = res.status;
            error.code = data?.code || data?.error?.code || '';
            throw error;
        }
        return data;
    }

    function jsonOptions(body, options = {}) {
        return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), ...options };
    }

    function downloadBlob(name, blob) {
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function exportFilename(title, format) {
        const safeTitle = String(title || '演示文稿')
            .replace(/[\\/:*?"<>|\u0000-\u001F]+/g, '_')
            .replace(/^\.+|\.+$/g, '')
            .trim()
            .slice(0, 120) || '演示文稿';
        return `${safeTitle}.${format}`;
    }

    function inferAssetType(file) {
        const mime = String(file?.type || '').toLowerCase();
        const name = String(file?.name || '').toLowerCase();
        if (/^font\//.test(mime) || /\.(ttf|otf|woff2?)$/.test(name)) return 'font';
        if (/^audio\//.test(mime) || /\.(mp3|wav|ogg|aac|m4a)$/.test(name)) return 'audio';
        if (/^video\//.test(mime) || /\.(mp4|webm|mov)$/.test(name)) return 'video';
        if (/\.(pdf|docx|xlsx|txt|md)$/.test(name) || /^(application\/pdf|text\/plain|text\/markdown)/.test(mime)) return 'attachment';
        return 'image';
    }

    function fontFamilyFromFile(file) {
        return String(file?.name || '自定义字体').replace(/\.(ttf|otf|woff2?)$/i, '').replace(/[._-]+/g, ' ').trim().slice(0, 80) || '自定义字体';
    }

    // ==========================================
    // 1. 远程演示与全屏展示会话
    // ==========================================
    async function startRemotePresentation(state, { toast, canPresent = () => state.active?.isOwner !== false } = {}) {
        if (!state.active?.id || !canPresent()) {
            toast?.('只有文稿所有者或管理员可以发起远程投屏。', 'warning');
            return;
        }
        const minutes = await window.Pivot.legacy.showInputPrompt?.({ title: '远程投屏', message: '投屏链接有效分钟数（5–1440）', value: '60', required: true, width: 440 });
        if (!minutes) return;
        const data = await requestJson(API + '/' + encodeURIComponent(state.active.id) + '/remote-sessions', jsonOptions({ ttlMinutes: Number(minutes) || 60 }));
        state.remoteSession = data.session;
        byId('presentation-remote-start-btn')?.classList.add('hidden');
        byId('presentation-remote-stop-btn')?.classList.remove('hidden');
        byId('presentation-remote-badge')?.classList.remove('hidden');
        const url = new URL(data.displayUrl, window.location.origin).toString();
        try { await navigator.clipboard?.writeText(url); } catch (_) {}
        const opened = window.open(url, 'pivot-presentation-display', 'noopener,noreferrer');
        if (!opened) toast?.('远程投屏链接已复制，请在展示设备浏览器中打开。', 'warning');
        else toast?.('远程展示已打开，链接已复制。');
    }

    async function syncRemoteSlide(state) {
        const slide = state.active?.content?.slides?.find(s => s.id === state.selectedSlideId) || state.active?.content?.slides?.[0];
        if (!state.remoteSession?.id || !slide) return;
        await requestJson(API + '/remote-sessions/' + encodeURIComponent(state.remoteSession.id) + '/slide', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ slideIndex: slide.index })
        });
    }

    async function stopRemotePresentation(state, { toast } = {}) {
        if (!state.remoteSession?.id) return;
        await requestJson(API + '/remote-sessions/' + encodeURIComponent(state.remoteSession.id), { method: 'DELETE' });
        state.remoteSession = null;
        byId('presentation-remote-start-btn')?.classList.remove('hidden');
        byId('presentation-remote-stop-btn')?.classList.add('hidden');
        byId('presentation-remote-badge')?.classList.add('hidden');
        toast?.('远程投屏已结束。');
    }

    // ==========================================
    // 2. 演讲者视图与全屏提词器
    // ==========================================
    function presenterTextElement(element, state, scale = 0.55) {
        const node = document.createElement(element.type === 'image' ? 'img' : 'div');
        node.className = 'presentation-presenter-element presentation-presenter-' + element.type;
        const canvasW = Number(state.active?.content?.width || 1280);
        const canvasH = Number(state.active?.content?.height || 720);
        node.style.left = (Number(element.x || 0) / canvasW * 100) + '%';
        node.style.top = (Number(element.y || 0) / canvasH * 100) + '%';
        node.style.width = (Number(element.width || 0) / canvasW * 100) + '%';
        node.style.height = (Number(element.height || 0) / canvasH * 100) + '%';
        node.style.zIndex = String(element.zIndex || 0);
        if (element.type === 'text') {
            if (window.Pivot?.moduleApi?.('apps.presentations.templates')?.renderPresentationTextWithSvgIcons) { window.Pivot.moduleApi('apps.presentations.templates').renderPresentationTextWithSvgIcons(node, element.content?.text, element.style, scale); } else { node.textContent = element.content?.text || ''; }
            node.style.fontFamily = element.style?.fontFamily || 'Microsoft YaHei';
            const scaledFont = Math.max(9, Number(element.style?.fontSize || 18) * scale);
            node.style.fontSize = scaledFont + 'px';
            node.dataset.baseFontPx = String(scaledFont);
            node.style.fontWeight = String(element.style?.fontWeight || 400);
            node.style.color = element.style?.color || '#1F2937';
            node.style.textAlign = element.style?.align || 'left';
            node.style.lineHeight = String(element.style?.lineHeight || 1.35);
            node.style.padding = `${Number(element.style?.padding || 0) * scale}px`;
            node.style.display = 'flex';
            node.style.flexDirection = 'column';
            node.style.justifyContent = ({ top: 'flex-start', middle: 'center', bottom: 'flex-end' })[element.style?.verticalAlign] || 'flex-start';
            node.style.alignItems = ({ left: 'flex-start', center: 'center', right: 'flex-end' })[element.style?.align] || 'flex-start';
        } else if (element.type === 'shape') {
            window.Pivot.presentationGraphics.mountSvg(node, window.Pivot.presentationGeometry.shapeSvg(element), window.Pivot.presentationGeometry.label(element.shapeType));
        } else if (element.type === 'image') {
            node.src = API + '/assets/content/by-ref?ref=' + encodeURIComponent(element.assetRef) + '&presentationId=' + encodeURIComponent(state.active?.id || '');
            node.alt = element.alt || '';
            node.style.objectFit = element.fit === 'contain' ? 'contain' : element.fit === 'stretch' ? 'fill' : 'cover';
        } else if (['chart', 'diagram'].includes(element.type) && window.Pivot?.presentationGraphics) {
            const graphics = window.Pivot.presentationGraphics;
            const slide = state.active?.content?.slides?.[state.presenterIndex] || null;
            const themedChart = element.type === 'chart' ? themedChartForStage(element, state, slide) : element;
            graphics.mountSvg(node, element.type === 'chart' ? graphics.chartSvg(themedChart) : graphics.diagramSvg(element), element.title || element.items?.join('，') || '数据图表');
        } else if (element.type === 'table') {
            renderTableElement(node, element, scale);
        } else {
            node.textContent = element.title || (element.type === 'chart' ? '图表' : '表格');
            node.style.fontSize = '14px';
            node.style.padding = '10px';
            node.style.border = '1px solid #CBD5E1';
            node.style.background = '#FFFFFF';
        }
        if (element.animation?.type && element.animation.type !== 'none') {
            node.classList.add('presentation-animate-' + element.animation.type);
            node.style.setProperty('--anim-duration', `${element.animation.durationMs || 500}ms`);
            node.style.animationDelay = `${element.animation.delayMs || 0}ms`;
        }
        return node;
    }

    function fitPresenterTextNodes(canvas) {
        if (!canvas) return;
        for (const node of canvas.querySelectorAll('.presentation-presenter-text')) {
            const basePx = Number(node.dataset.baseFontPx || 0);
            if (!basePx || !node.clientHeight || node.scrollHeight <= node.clientHeight + 2) continue;
            const floorPx = Math.max(9, basePx * 0.56);
            let size = basePx;
            for (let step = 0; step < 18 && size > floorPx && node.scrollHeight > node.clientHeight + 2; step++) {
                size = Math.max(floorPx, size - Math.max(0.75, basePx * 0.04));
                node.style.fontSize = `${Math.round(size * 100) / 100}px`;
            }
        }
    }

    function renderPresenterMode(state) {
        const content = state.active?.content;
        if (!content?.slides?.length) return;
        state.presenterIndex = Math.max(0, Math.min(state.presenterIndex, content.slides.length - 1));
        const slide = content.slides[state.presenterIndex];
        const preview = byId('presentation-presenter-preview');
        if (preview) {
            preview.replaceChildren();
            const canvas = document.createElement('div');
            const transitionType = slide.transition?.type && slide.transition.type !== 'none' ? slide.transition.type : 'fade';
            canvas.className = `presentation-presenter-canvas presentation-transition-${transitionType}`;
            canvas.style.background = slide.background?.fill || '#FFFFFF';
            window.Pivot?.moduleApi?.('apps.presentations.canvas')?.applyStagePattern?.(canvas, slide, content.theme);
            canvas.style.aspectRatio = (content.width || 1280) + ' / ' + (content.height || 720);
            preview.appendChild(canvas);
            const canvasW = Number(content.width || 1280);
            const measuredW = canvas.clientWidth || Math.max(0, (preview.clientWidth || 0) - 44);
            const scale = measuredW > 120 ? Math.max(0.25, Math.min(1.5, measuredW / canvasW)) : 0.55;
            (slide.elements || []).filter(item => item.visible !== false).sort((a, b) => Number(a.zIndex || 0) - Number(b.zIndex || 0)).forEach(item => canvas.appendChild(presenterTextElement(item, state, scale)));
            fitPresenterTextNodes(canvas);
        }
        const notes = byId('presentation-presenter-notes-text');
        if (notes) notes.textContent = slide.speakerNotes || '本页暂无备注。';
        const counter = byId('presentation-presenter-counter');
        if (counter) counter.textContent = '第 ' + (state.presenterIndex + 1) + ' / ' + content.slides.length + ' 页';
        byId('presentation-presenter-prev-btn')?.toggleAttribute('disabled', state.presenterIndex <= 0);
        byId('presentation-presenter-next-btn')?.toggleAttribute('disabled', state.presenterIndex >= content.slides.length - 1);
    }

    function updatePresenterTimer(state) {
        const target = byId('presentation-presenter-timer');
        if (!target || !state.presenterStartedAt) return;
        const seconds = Math.max(0, Math.floor((Date.now() - state.presenterStartedAt) / 1000));
        target.textContent = String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
    }

    async function openPresenterMode(state, { saveActive, syncRemoteSlide } = {}) {
        const content = state.active?.content;
        if (!content) return;
        if (state.dirty) await saveActive?.();
        const slide = content.slides?.find(s => s.id === state.selectedSlideId) || content.slides?.[0];
        state.presenterIndex = Math.max(0, content.slides.findIndex(item => item.id === slide?.id));
        state.presenterStartedAt = Date.now();
        clearInterval(state.presenterTimer);
        state.presenterTimer = window.setInterval(() => updatePresenterTimer(state), 1000);
        updatePresenterTimer(state);
        byId('presentation-presenter-modal')?.classList.remove('hidden');
        renderPresenterMode(state);
        syncRemoteSlide?.().catch(() => {});
    }

    function closePresenterMode(state) {
        clearInterval(state.presenterTimer);
        state.presenterTimer = null;
        state.presenterStartedAt = 0;
        byId('presentation-presenter-modal')?.classList.add('hidden');
    }

    function movePresenterSlide(delta, state, { syncRemoteSlide } = {}) {
        const slides = state.active?.content?.slides || [];
        const next = state.presenterIndex + delta;
        if (next < 0 || next >= slides.length) return;
        state.presenterIndex = next;
        state.selectedSlideId = slides[next].id;
        state.selectedElementId = '';
        renderPresenterMode(state);
        syncRemoteSlide?.().catch(() => {});
    }

    function renderSpeakerNotes(state) {
        const input = byId('presentation-speaker-notes');
        const slide = state.active?.content?.slides?.find(s => s.id === state.selectedSlideId) || state.active?.content?.slides?.[0];
        if (input && document.activeElement !== input) input.value = slide?.speakerNotes || '';
    }

    // ==========================================
    // 3. 组织/部门模板管理、审核与导入导出
    // ==========================================
    // ==========================================
    // 4. 素材、字体与富媒体管理
    // ==========================================
    async function loadAssets(state) {
        const data = await requestJson(API + '/assets?limit=120', { cache: 'no-store' });
        state.assets = Array.isArray(data.assets) ? data.assets : [];
        renderAssetsPanel(state);
    }

    function renderAssetsPanel(state) {
        const list = byId('presentation-assets-list');
        if (!list) return;
        list.replaceChildren();
        if (!state.assets.length) {
            const empty = document.createElement('div');
            empty.className = 'presentation-empty-note';
            empty.textContent = '暂无可访问素材。可通过字体、音视频、附件或图片按钮添加。';
            list.appendChild(empty);
            return;
        }
        state.assets.forEach(asset => {
            const row = document.createElement('article');
            row.className = 'presentation-asset-row';
            const info = document.createElement('div');
            const title = document.createElement('strong');
            title.textContent = ({ image: '图片', font: '字体', audio: '音频', video: '视频', attachment: '附件' }[asset.assetType] || '素材') + ' · ' + asset.filename;
            const meta = document.createElement('small');
            meta.textContent = Math.max(1, Math.round(asset.byteSize / 1024)) + ' KB · ' + (asset.scope === 'department' ? '部门' : asset.scope === 'organization' ? '组织' : '个人');
            info.append(title, meta);
            const actions = document.createElement('div');
            if (asset.assetType === 'font') {
                ['heading', 'body'].forEach(kind => {
                    const btn = document.createElement('button');
                    btn.type = 'button';
                    btn.className = 'btn-secondary';
                    btn.textContent = kind === 'heading' ? '设为标题' : '设为正文';
                    btn.dataset.presentationAssetAction = 'font-' + kind;
                    btn.dataset.presentationAssetRef = asset.ref;
                    actions.appendChild(btn);
                });
            } else {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'btn-secondary';
                btn.textContent = '插入';
                btn.dataset.presentationAssetAction = 'insert';
                btn.dataset.presentationAssetRef = asset.ref;
                actions.appendChild(btn);
            }
            row.append(info, actions);
            list.appendChild(row);
        });
    }

    function applyFontAsset(asset, kind, state, { recordHistory, renderEditor, toast } = {}) {
        const content = state.active?.content;
        if (!content) return;
        const family = fontFamilyFromFile({ name: asset.filename });
        content.theme.fonts[kind] = family;
        content.theme.fontAssets = { ...(content.theme.fontAssets || {}), [kind]: asset.ref };
        recordHistory?.();
        renderEditor?.();
        toast?.('已应用 ' + asset.filename + ' 为' + (kind === 'heading' ? '标题' : '正文') + '字体。');
    }

    function insertAssetFromLibrary(asset, state, { recordHistory, renderEditor } = {}) {
        const slide = state.active?.content?.slides?.find(s => s.id === state.selectedSlideId) || state.active?.content?.slides?.[0];
        if (!slide) return;
        const id = asset.assetType + '_' + Date.now();
        if (asset.assetType === 'audio' || asset.assetType === 'video') {
            slide.elements.push({ id, type: 'media', mediaType: asset.assetType, assetRef: asset.ref, posterAssetRef: '', x: 160, y: 220, width: asset.assetType === 'video' ? 720 : 420, height: asset.assetType === 'video' ? 405 : 90, rotation: 0, zIndex: 9, locked: false, visible: true, sourceRefs: [], autoPlay: false, loop: false, showControls: true, alt: asset.filename });
        } else if (asset.assetType === 'attachment') {
            slide.elements.push({ id, type: 'attachment', assetRef: asset.ref, filename: asset.filename, description: '', x: 160, y: 420, width: 480, height: 70, rotation: 0, zIndex: 9, locked: false, visible: true, sourceRefs: [] });
        } else if (asset.assetType === 'image') {
            slide.elements.push({ id, type: 'image', assetRef: asset.ref, x: 180, y: 180, width: 600, height: 360, rotation: 0, zIndex: 8, locked: false, visible: true, sourceRefs: [], fit: 'cover', opacity: 1, intrinsicWidth: Number(asset.pixelWidth || 0), intrinsicHeight: Number(asset.pixelHeight || 0), alt: asset.filename });
        } else return;
        state.selectedElementId = id;
        state.selectedElementIds = [id];
        recordHistory?.();
        renderEditor?.();
    }

    async function uploadRichAsset(file, state, { kind, current, setSaveState, recordHistory, renderEditor, toast } = {}) {
        const slide = state.active?.content?.slides?.find(s => s.id === state.selectedSlideId) || state.active?.content?.slides?.[0];
        if (!file || !slide) return;
        const detectedType = inferAssetType(file);
        const assetType = kind === 'media' ? detectedType : (kind || detectedType);
        const checkTarget = () => {
            if (current && !current()) throw new Error('目标页面发生变化，未插入素材。可从素材库重新选择。');
        };
        const form = new FormData();
        form.append('file', file);
        form.append('assetType', assetType);
        setSaveState?.('正在上传素材…', 'saving');
        try {
            const data = await requestJson(API + '/assets', { method: 'POST', body: form });
            checkTarget();
            const asset = data.asset;
            if (assetType === 'font') {
                const family = await window.Pivot.legacy.showInputPrompt?.({ title: '应用自定义字体', message: '字体名称', value: fontFamilyFromFile(file), required: true, width: 480 });
                if (!family) return;
                const heading = await window.Pivot.legacy.showConfirm?.('字体用途', '将此字体应用于标题？选择“取消”则应用于正文。');
                checkTarget();
                const kind = heading ? 'heading' : 'body';
                state.active.content.theme.fonts[kind] = family;
                state.active.content.theme.fontAssets = { ...(state.active.content.theme.fontAssets || {}), [kind]: asset.ref };
                recordHistory?.();
                renderEditor?.();
                toast?.('已将字体应用于' + (heading ? '标题' : '正文') + '。');
                return;
            }
            insertAssetFromLibrary({ ...asset, assetType }, state, { recordHistory, renderEditor });
            toast?.('素材已插入。');
        } finally {
            if (byId('presentation-save-state')?.textContent === '正在上传素材…') setSaveState?.(state.dirty ? '待保存' : '已保存', state.dirty ? 'dirty' : 'saved');
        }
    }

    // ==========================================
    // 5. 性能与运维指标面板
    // ==========================================
    async function loadPresentationMetrics() {
        const data = await requestJson(API + '/metrics', { cache: 'no-store' });
        const counters = Array.isArray(data.metrics?.counters) ? data.metrics.counters : [];
        const durations = Array.isArray(data.metrics?.histograms) ? data.metrics.histograms : [];
        const summary = byId('presentation-metrics-summary');
        if (summary) summary.textContent = '操作计数 ' + counters.reduce((sum, item) => sum + Number(item.value || 0), 0) + ' · 耗时样本 ' + durations.reduce((sum, item) => sum + Number(item.count || 0), 0);
        const list = byId('presentation-metrics-list');
        if (!list) return;
        list.replaceChildren();
        window.Pivot.moduleApi('apps.presentations.delivery')?.metrics?.(list, data.production);
        [...counters.map(item => ({ title: (item.labels.operation || item.name) + ' · ' + (item.labels.outcome || 'count'), body: String(item.value) })), ...durations.map(item => ({ title: (item.labels.operation || item.name) + ' · 平均耗时', body: item.count ? Math.round(item.sumMs / item.count) + ' ms（' + item.count + ' 次）' : '暂无样本' }))].forEach(item => {
            const row = document.createElement('div');
            row.className = 'presentation-issue';
            const title = document.createElement('strong');
            title.textContent = item.title;
            const body = document.createElement('span');
            body.textContent = item.body;
            row.append(title, body);
            list.appendChild(row);
        });
        if (!list.children.length) {
            const empty = document.createElement('div');
            empty.className = 'presentation-empty-note';
            empty.textContent = '暂无指标样本。';
            list.appendChild(empty);
        }
    }

    // ==========================================
    // 6. 数据分析图表生成与绑定
    // ==========================================
    function populateChartDatasetSelect(state) {
        const select = byId('presentation-chart-dataset');
        if (!select) return;
        select.replaceChildren();
        if (!state.dataSets.length) {
            const option = document.createElement('option');
            option.value = '';
            option.textContent = '暂无可用数据集';
            select.appendChild(option);
            return;
        }
        state.dataSets.forEach(dataset => {
            const option = document.createElement('option');
            option.value = dataset.id;
            option.textContent = dataset.name || dataset.id;
            select.appendChild(option);
        });
    }

    function populateChartFields(dataset) {
        const x = byId('presentation-chart-x-field');
        const y = byId('presentation-chart-y-field');
        if (!x || !y) return;
        x.replaceChildren();
        y.replaceChildren();
        const columns = dataset?.columns || [];
        const normalized = columns.map(column => ({ key: column.key || column.name || column, name: column.name || column.key || column, type: column.type || '' }));
        normalized.forEach(column => {
            const option = document.createElement('option');
            option.value = column.key;
            option.textContent = column.name;
            x.appendChild(option);
        });
        const countOption = document.createElement('option');
        countOption.value = '';
        countOption.textContent = '（计数时无需数值字段）';
        y.appendChild(countOption);
        normalized.filter(column => /number|integer|decimal|float|double/i.test(column.type) || column.isNumeric === true).forEach(column => {
            const option = document.createElement('option');
            option.value = column.key;
            option.textContent = column.name;
            y.appendChild(option);
        });
        if (y.options.length === 1) {
            normalized.slice(0, 1).forEach(column => {
                const option = document.createElement('option');
                option.value = column.key;
                option.textContent = `${column.name}（将尝试转为数值）`;
                y.appendChild(option);
            });
        }
    }

    let chartSession;
    function closeDataChartModal() {
        chartSession = null;
        byId('presentation-data-chart-modal')?.classList.add('hidden');
    }
    async function loadChartDatasetFields() {
        const id = byId('presentation-chart-dataset')?.value;
        const session = chartSession;
        if (!id || !session?.current()) return;
        const sequence = ++session.fields;
        const button = byId('presentation-data-chart-submit-btn');
        button.disabled = true;
        populateChartFields(null);
        const data = await requestJson(`/api/apps/data-analysis/datasets/${encodeURIComponent(id)}`);
        if (session !== chartSession || !session.current() || sequence !== session.fields) return;
        populateChartFields(data.dataset);
        button.disabled = false;
    }

    async function openDataChartModal(state, { toast, current } = {}) {
        const session = chartSession = { current, fields: 0 };
        const data = await requestJson('/api/apps/data-analysis/datasets');
        if (session !== chartSession || !current()) return;
        state.dataSets = Array.isArray(data.datasets) ? data.datasets : [];
        if (!state.dataSets.length) {
            toast?.('请先在“数据分析”应用中导入数据集。', 'warning');
            return;
        }
        populateChartDatasetSelect(state);
        await loadChartDatasetFields();
        if (session !== chartSession || !current()) return;
        const button = byId('presentation-data-chart-submit-btn');
        button.textContent = '插入图表';
        byId('presentation-data-chart-modal')?.classList.remove('hidden');
    }

    async function importDataChart(state, { current, recordHistory, renderEditor, toast } = {}) {
        const session = chartSession;
        if (!session?.current() || session.pending || byId('presentation-data-chart-submit-btn')?.disabled) return;
        const datasetId = byId('presentation-chart-dataset')?.value;
        const xField = byId('presentation-chart-x-field')?.value;
        const yField = byId('presentation-chart-y-field')?.value;
        if (!datasetId || !xField) {
            toast?.('请选择数据集和分类字段。', 'error');
            return;
        }
        const button = byId('presentation-data-chart-submit-btn');
        button?.setAttribute('disabled', '');
        if (button) button.textContent = '正在生成…';
        session.pending = true;
        const fields = session.fields;
        try {
            const data = await requestJson(`${API}/data-chart`, jsonOptions({
                datasetId,
                xField,
                yField,
                chartType: byId('presentation-chart-type')?.value || 'bar',
                aggregation: yField ? (byId('presentation-chart-aggregation')?.value || 'sum') : 'count',
                title: byId('presentation-chart-title')?.value || ''
            }));
            if (session !== chartSession) return;
            if (!session.current() || !current() || fields !== session.fields || byId('presentation-data-chart-modal')?.classList.contains('hidden')) throw new Error('目标页或操作已变化，请重新选择数据图表。');
            const chart = data.chart;
            const id = `chart_${Date.now()}`;
            const sourceId = `dataset_${datasetId}`;
            const dataset = state.dataSets.find(item => String(item.id) === String(datasetId));
            const content = state.active?.content;
            if (content && !content.sources.some(source => source.id === sourceId)) {
                content.sources.push({ id: sourceId, title: dataset?.name || `数据集 ${datasetId}`, type: 'data_analysis', locator: chart.binding?.queryDigest || '', digest: '', excerpt: chart.binding?.queryDigest ? `查询口径：${chart.binding.queryDigest}` : '', excerptTruncated: false });
            }
            const slide = content?.slides?.find(s => s.id === state.selectedSlideId) || content?.slides?.[0];
            if (slide) {
                const cw = Number(content?.width || 1280);
                const surface = window.Pivot?.moduleApi?.('apps.presentations.templates')?.resolveSlideThemeSurface?.(state, slide);
                const fb = window.Pivot?.moduleApi?.('apps.presentations.colors')?.FALLBACK_COLORS || {};
                const chartW = Math.min(720, cw - 160);
                const chartX = Math.round((cw - chartW) / 2);
                const themedOptions = {
                    ...(chart.options || {}),
                    background: surface?.cardSurface || fb.white,
                    textColor: surface?.cardTextColor || fb.darkText,
                    gridColor: surface?.cardBorder || fb.lightMuted,
                    ...(surface?.chartPalette?.length ? { colors: surface.chartPalette } : {})
                };
                slide.elements.push({ id, ...chart, options: themedOptions, x: chartX, y: 185, width: chartW, height: 315, rotation: 0, zIndex: 7, locked: false, visible: true, sourceRefs: [sourceId] });
                if (byId('presentation-chart-insert-narrative')?.checked !== false && chart.narrative?.annotation) {
                    slide.elements.push({ id: `chart_note_${Date.now()}`, type: 'text', x: chartX, y: 525, width: chartW, height: 66, rotation: 0, zIndex: 8, locked: false, visible: true, sourceRefs: [sourceId], content: { text: chart.narrative.annotation }, style: { fontFamily: surface?.bodyFont || content.theme?.fonts?.body || 'Microsoft YaHei', fontSize: 17, fontWeight: 400, color: surface?.textColor || content.theme?.colors?.text, align: 'left', verticalAlign: 'middle', lineHeight: 1.3, italic: false, underline: false, bullet: false, padding: 0 } });
                    slide.speakerNotes = [slide.speakerNotes, chart.narrative.headline, `数据口径：${chart.binding?.queryDigest || '见数据来源引用'}`].filter(Boolean).join('\n');
                }
                if (byId('presentation-chart-create-backup')?.checked && chart.narrative?.backupRows?.length) {
                    const index = content.slides.findIndex(item => item.id === slide.id);
                    const backupId = `slide_backup_${Date.now()}`;
                    const padX = Math.round(cw * 0.0625);
                    const innerW = cw - padX * 2;
                    content.slides.splice(index + 1, 0, {
                        id: backupId, index: index + 1, type: 'appendix', layoutId: 'table', sectionId: slide.sectionId || '',
                        background: { fill: surface?.slideBg || content.theme?.colors?.background || fb.white, imageAssetRef: '', opacity: 1, ...(slide.background?.pattern ? { pattern: slide.background.pattern } : {}) },
                        elements: [
                            { id: 'title', type: 'text', x: padX, y: 58, width: innerW, height: 72, rotation: 0, zIndex: 10, locked: false, visible: true, sourceRefs: [sourceId], content: { text: `${chart.title || '数据图表'} 数据明细` }, style: { fontFamily: surface?.headingFont || content.theme?.fonts?.heading || 'Microsoft YaHei', fontSize: 30, fontWeight: 700, color: surface?.textColor || content.theme?.colors?.text, align: 'left', verticalAlign: 'middle', lineHeight: 1.2, italic: false, underline: false, bullet: false, padding: 0 } },
                            { id: 'data_table', type: 'table', x: padX, y: 160, width: innerW, height: 420, rotation: 0, zIndex: 8, locked: false, visible: true, sourceRefs: [sourceId], columns: chart.data.columns, rows: chart.narrative.backupRows, style: { headerFill: surface?.primary || content.theme?.colors?.primary || fb.primaryLight, headerColor: surface?.headerColor || fb.white, cellFill: surface?.cardSurface || fb.white, cellColor: surface?.cardTextColor || content.theme?.colors?.text || fb.darkText, borderColor: surface?.cardBorder || fb.lightMuted, fontSize: 15 } }
                        ],
                        speakerNotes: `本页为“${chart.title || '数据图表'}”的数据明细与口径备份。`, sourceRefs: [sourceId], review: { status: 'draft', approvedAt: '', approvedBy: '' }, transition: { type: 'none', durationMs: 0, direction: '' }
                    });
                    content.slides.forEach((item, slideIndex) => { item.index = slideIndex; });
                }
            }
            state.selectedElementId = id;
            state.selectedElementIds = [id];
            closeDataChartModal();
            recordHistory?.();
            renderEditor?.();
            const chartTypeNames = { bar: '柱形图', line: '折线图', area: '面积图', pie: '饼图', doughnut: '环形图', radar: '雷达图' };
            const recommendedType = chart.narrative?.recommendation || chart.chartType;
            toast?.(`数据图表已插入，来源引用已保留。推荐图表类型：${chartTypeNames[recommendedType] || recommendedType}。`);
        } finally {
            session.pending = false;
            if (session === chartSession || !chartSession) {
                if (fields === session.fields) button?.removeAttribute('disabled');
                if (button) button.textContent = '插入图表';
            }
        }
    }

    // ==========================================
    // 7. 版本列表与回滚
    // ==========================================
    function renderVersions(state, { formatTime } = {}) {
        const list = byId('presentation-versions-list');
        if (!list) return;
        list.replaceChildren();
        if (!state.versions.length) {
            const empty = document.createElement('div');
            empty.className = 'presentation-empty-note';
            empty.textContent = '暂无历史版本。编辑过程已自动实时保存草稿；点击上方“保存新版本”可创建里程碑版本。';
            list.appendChild(empty);
            return;
        }
        state.versions.forEach(version => {
            const row = document.createElement('article');
            row.className = 'presentation-version-row';
            const info = document.createElement('div');
            const title = document.createElement('strong');
            title.textContent = `版本 ${version.version}`;
            const meta = document.createElement('span');
            meta.textContent = `${formatTime?.(version.createdAt) || version.createdAt} · ${version.note || '保存演示文稿'}`;
            meta.title = meta.textContent;
            info.append(title, meta);
            const restore = document.createElement('button');
            restore.type = 'button';
            restore.className = 'btn-secondary';
            restore.dataset.presentationRestoreVersion = String(version.version);
            restore.title = `恢复到版本 ${version.version}`;
            restore.textContent = '恢复';
            row.append(info, restore);
            list.appendChild(row);
        });
    }

    async function loadVersions(state, { formatTime } = {}) {
        if (!state.active?.id) return;
        const id = state.active.id, epoch = state.activeEpoch;
        const data = await requestJson(`${API}/${encodeURIComponent(id)}/versions`);
        if (state.active?.id !== id || state.activeEpoch !== epoch) return;
        state.versions = Array.isArray(data.versions) ? data.versions : [];
        renderVersions(state, { formatTime });
    }

    async function restoreVersion(version, state, { saveActive, resetHistory, renderEditor, formatTime, toast } = {}) {
        if (!state.active?.id) return;
        const id = state.active.id, epoch = state.activeEpoch;
        const current = () => state.active?.id === id && state.activeEpoch === epoch;
        const accepted = await window.Pivot.legacy.showConfirm?.('恢复演示文稿版本', `将以历史版本 ${version} 创建一个新的当前版本，当前内容仍会保留在版本历史中。`);
        if (!accepted || !current() || state.versionAction) return;
        const ticket = state.versionAction = {};
        const editor = byId('presentation-editor');
        if (editor) editor.inert = true;
        try {
            if (state.dirty && await saveActive?.({ force: true, note: '恢复前自动保存' }) === false || !current()) return;
            const revision = state.editRevision;
            const data = await requestJson(`${API}/${encodeURIComponent(id)}/rollback`, jsonOptions({ version, baseVersion: state.active.version, baseDigest: state.active.contentDigest, note: `用户恢复版本 ${version}` }));
            if (!current() || revision !== state.editRevision) return;
            state.active = data.presentation;
            state.selectedSlideId = state.active.content?.slides?.[0]?.id || '';
            state.selectedElementId = '';
            state.selectedElementIds = [];
            resetHistory?.();
            renderEditor?.();
            await loadVersions(state, { formatTime });
            if (current()) toast?.(`已恢复版本 ${version}。`);
        } finally {
            if (editor) editor.inert = false;
            if (state.versionAction === ticket) state.versionAction = null;
        }
    }

    // ==========================================
    // 8. 产物导出 PPTX / PDF / PNG
    // ==========================================
    async function exportPresentation(format, state, { saveActive, setSaveState, activeSlide, toast } = {}) {
        if (!state.active?.id) throw new Error('请先打开要导出的演示文稿。');
        if (state.exporting) return;
        state.exporting = true;
        const exportButtons = ['presentation-export-pptx-btn', 'presentation-export-pdf-btn', 'presentation-export-png-btn'].map(byId).filter(Boolean);
        const disabledBeforeExport = new Set(exportButtons.filter(button => button.disabled));
        exportButtons.forEach(button => button.setAttribute('disabled', ''));
        let exported = false;
        const id = state.active.id, epoch = state.activeEpoch, edit = state.editRevision, approval = state.sensitiveExportApproval;
        const slideId = format === 'png' ? activeSlide?.()?.id : undefined;
        const confirmed = window.Pivot.moduleApi('apps.presentations.persistence').exportApproved(state);
        const options = { ...state.exportOptions };
        state.sensitiveExportApproval = null;
        const current = () => state.active?.id === id && state.activeEpoch === epoch;
        setSaveState?.(`正在导出 ${format.toUpperCase()}…`, 'saving');
        try {
            if (await saveActive?.() === false) return;
            if (!current()) return;
            if (format === 'png' && !slideId) throw new Error('请先选择要导出的页面。');
            const title = state.active.content.title;
            const created = await requestJson(`${API}/${encodeURIComponent(id)}/export`, jsonOptions({
                format, baseVersion: state.active.version, baseDigest: state.active.contentDigest, aspectRatio: options.aspectRatio || state.active.content?.aspectRatio || '16:9', includeNotes: options.includeNotes !== false, includePageNumbers: options.includePageNumbers !== false, showSourceRefs: options.showSourceRefs !== false, allowSensitiveExport: Boolean(confirmed && state.editRevision === edit && approval.digest === state.active.contentDigest), imageQuality: options.imageQuality || 'standard', fontStrategy: options.fontStrategy || 'embed',
                ...(slideId ? { slideId } : {})
            }));
            const rendition = created.rendition;
            if (!rendition?.id) throw new Error('导出服务未返回可下载的文件。');
            const tokenResult = await requestJson(`/api/agents/renditions/${encodeURIComponent(rendition.id)}/download-token`, jsonOptions({}));
            if (!tokenResult?.token) throw new Error('下载令牌获取失败。');
            const response = await apiFetch(`/api/agents/renditions/${encodeURIComponent(rendition.id)}/download?token=${encodeURIComponent(tokenResult.token)}`);
            if (!response.ok) throw new Error('下载导出文件失败。');
            const blob = await response.blob();
            if (!current()) return;
            downloadBlob(exportFilename(title, format), blob);
            exported = true;
            toast?.(`${format.toUpperCase()} 已生成并开始下载。`);
        } finally {
            state.exporting = false;
            exportButtons.forEach(button => {
                if (disabledBeforeExport.has(button)) button.setAttribute('disabled', '');
                else button.removeAttribute('disabled');
            });
            if (current() && !state.saving && !state.dirty) setSaveState?.(exported ? '已保存' : '导出失败', exported ? 'saved' : 'error');
        }
    }

    // ==========================================
    // 9. 智能布局与版式调整
    // ==========================================
    function populateLayoutSelect(slide, state, templateById) {
        const select = byId('presentation-layout-select');
        if (!select) return;
        const template = templateById?.(state.active?.template?.id);
        const layouts = template?.definition?.layouts || [];
        select.replaceChildren();
        const templatesMod = window.Pivot?.moduleApi?.('apps.presentations.templates');
        layouts.forEach(layout => {
            const option = document.createElement('option');
            option.value = layout.id;
            option.textContent = templatesMod?.presentationLayoutLabel
                ? templatesMod.presentationLayoutLabel(layout, state, templateById)
                : (layout.name || layout.id);
            option.selected = layout.id === slide?.layoutId;
            select.appendChild(option);
        });
    }

    function applyLayoutToSlide(layoutId, state) {
        return window.Pivot?.moduleApi?.('apps.presentations.templates')?.applyLayoutToSlide?.(layoutId, state);
    }

    // ==========================================
    // 10. Agent 产物转 PPT
    // ==========================================
    async function openArtifactCreateModal(populateTemplateSelect, toast) {
        const data = await requestJson('/api/agents/artifacts?limit=100&view=selector');
        const artifacts = Array.isArray(data.data) ? data.data : [];
        const select = byId('presentation-artifact-select');
        if (!select) return;
        select.replaceChildren();
        const artifactTypeNames = { text: '文本', markdown: '文档', report: '报告', table: '表格', chart: '图表', presentation: '演示文稿', document: '文档', summary: '摘要', code: '代码', json: '数据' };
        artifacts.forEach(artifact => {
            const option = document.createElement('option');
            option.value = artifact.id;
            const typeLabel = artifactTypeNames[String(artifact.type || '').toLowerCase()] || '产物';
            option.textContent = typeLabel + ' · ' + (artifact.title || ('产物 ' + artifact.id));
            select.appendChild(option);
        });
        populateTemplateSelect?.(byId('presentation-artifact-template'));
        if (!artifacts.length) {
            toast?.('当前没有可转换的智能体文本产物。', 'warning');
            return;
        }
        const titleInput = byId('presentation-artifact-title-input');
        if (titleInput) titleInput.value = '';
        byId('presentation-artifact-modal')?.classList.remove('hidden');
    }

    async function createFromArtifact(state, { loadDocuments, openPresentation, templateById, toast } = {}) {
        const artifactId = byId('presentation-artifact-select')?.value;
        if (!artifactId) return;
        const title = byId('presentation-artifact-title-input')?.value.trim() || '';
        const templateId = byId('presentation-artifact-template')?.value || 'executive-clean';
        const data = await requestJson(API + '/from-artifact/' + encodeURIComponent(artifactId), jsonOptions({ title, templateId, templateVersion: templateById?.(templateId)?.version }));
        byId('presentation-artifact-modal')?.classList.add('hidden');
        await loadDocuments?.();
        await openPresentation?.(data.presentation.id);
        toast?.('已从智能体产物创建可编辑 PPT。');
    }

    // ==========================================
    // 11. 表格与图表渲染
    // ==========================================
    function mixHex(hexA, hexB, ratio) {
        const colorsApi = window.Pivot?.moduleApi?.('apps.presentations.colors');
        if (colorsApi?.mixHex) return colorsApi.mixHex(hexA, hexB, ratio);
        return hexA;
    }

    function themedChartForStage(element, state, slide) {
        if (!state || !element) return element;
        const surface = window.Pivot?.moduleApi?.('apps.presentations.templates')?.resolveSlideThemeSurface?.(state, slide);
        if (!surface) return element;
        const colorsApi = window.Pivot?.moduleApi?.('apps.presentations.colors');
        const fb = colorsApi?.FALLBACK_COLORS || {};
        const curBg = element.options?.background;
        const curIsDark = curBg && colorsApi?.contrast ? colorsApi.contrast(curBg, fb.white) >= 4.5 : false;
        const mismatch = !curBg || curIsDark !== surface.isDark;
        const hasColors = Array.isArray(element.options?.colors) && element.options.colors.length > 0;
        if (!mismatch && hasColors) return element;
        return {
            ...element,
            options: {
                ...(element.options || {}),
                ...(mismatch ? { background: surface.cardSurface, textColor: surface.cardTextColor, gridColor: surface.cardBorder } : {}),
                ...(!hasColors ? { colors: surface.chartPalette } : {})
            }
        };
    }

    function renderTableElement(node, element, zoom = 0.65) {
        const table = document.createElement('table');
        const head = document.createElement('thead'); const body = document.createElement('tbody');
        const makeRow = (cells, header, rowIdx) => {
            const row = document.createElement('tr');
            if (!header && rowIdx % 2 === 1) row.className = 'is-zebra-row';
            cells.forEach(cell => { const item = document.createElement(header ? 'th' : 'td'); item.textContent = cell; row.appendChild(item); });
            return row;
        };
        head.appendChild(makeRow(element.columns || [], true, 0));
        (element.rows || []).forEach((row, rowIdx) => body.appendChild(makeRow(row, false, rowIdx)));
        table.append(head, body);
        const colorsApi = window.Pivot?.moduleApi?.('apps.presentations.colors');
        const fb = colorsApi?.FALLBACK_COLORS || {};
        const cellFill = element.style?.cellFill || fb.white;
        const darkCell = colorsApi?.contrast ? colorsApi.contrast(cellFill, fb.white) >= 4.5 : false;
        const zebraFill = mixHex(cellFill, darkCell ? fb.white : fb.black, darkCell ? 0.045 : 0.03);
        table.style.setProperty('--presentation-header-fill', element.style?.headerFill || fb.primaryLight);
        table.style.setProperty('--presentation-header-color', element.style?.headerColor || fb.white);
        table.style.setProperty('--presentation-cell-fill', cellFill);
        table.style.setProperty('--presentation-cell-alt-fill', zebraFill);
        table.style.setProperty('--presentation-cell-color', element.style?.cellColor || fb.darkText);
        table.style.setProperty('--presentation-border-color', element.style?.borderColor || fb.lightMuted);
        table.style.fontSize = `${Number(element.style?.fontSize || 14) * zoom}px`;
        node.appendChild(table);
    }

    function renderChartElement(node, element, state = null, slide = null) {
        const graphics = window.Pivot.presentationGraphics;
        const prepared = state ? themedChartForStage(element, state, slide) : element;
        graphics.mountSvg(node, graphics.chartSvg(prepared), prepared.title || '数据图表');
    }

    // ==========================================
    // 12. 大纲确认与结构化编辑
    // ==========================================
    function renderEvidence(state) {
        const list = byId('presentation-evidence-list'); if (!list) return;
        list.replaceChildren();
        const content = state.active?.content; const sources = content?.sources || [];
        window.Pivot?.moduleApi?.('apps.presentations.studio')?.renderEvidence(list, state);
        for (const item of state.active?.generation?.draftReview || []) {
            const warning = document.createElement('p');
            warning.className = 'presentation-empty-note';
            warning.textContent = '待核对 · ' + item;
            list.appendChild(warning);
        }
        const approvedOutline = content?.metadata?.planApproval;
        if (approvedOutline?.status === 'approved') {
            const plan = document.createElement('article'); plan.className = 'presentation-evidence-card';
            const title = document.createElement('strong'); title.textContent = '已确认演示大纲';
            const sectionCount = approvedOutline.outline?.sections?.length || 0;
            const slideCount = (approvedOutline.outline?.sections || []).reduce((total, section) => total + (section.slides || []).length, 0);
            const meta = document.createElement('span'); meta.textContent = `${sectionCount} 个章节 · ${slideCount} 页 · ${approvedOutline.approvedAt || '已记录确认时间'}`;
            plan.append(title, meta); list.appendChild(plan);
        }
        if (!sources.length) {
            const empty = document.createElement('div'); empty.className = 'presentation-empty-note'; empty.textContent = '当前文稿没有可展示的来源证据。生成时添加材料，或为关键结论关联数据来源。'; list.appendChild(empty); return;
        }
        sources.forEach(source => {
            const references = (content.slides || []).reduce((count, slide) => count + (slide.sourceRefs || []).filter(ref => ref === source.id).length + (slide.elements || []).reduce((elementCount, element) => elementCount + (element.sourceRefs || []).filter(ref => ref === source.id).length, 0), 0);
            const card = document.createElement('article'); card.className = 'presentation-evidence-card';
            const title = document.createElement('strong'); title.textContent = source.title || source.id;
            const meta = document.createElement('span'); meta.textContent = `${source.locator || source.type || '材料'} · 已引用 ${references} 处`;
            card.append(title, meta);
            if (source.digest) { const digest = document.createElement('code'); digest.textContent = 'SHA-256 ' + String(source.digest).slice(0, 16) + '…'; card.appendChild(digest); }
            if (source.excerpt) { const excerpt = document.createElement('p'); excerpt.textContent = source.excerpt + (source.excerptTruncated ? '…' : ''); card.appendChild(excerpt); }
            list.appendChild(card);
        });
    }

    function formatChangeImpact(impact = {}) {
        const counts = impact.counts || {};
        const details = (impact.changes || []).slice(0, 6).map(change => {
            const label = change.kind === 'added' ? '新增' : change.kind === 'removed' ? '移除' : '修改';
            const description = change.after || change.before || change.elementType || '元素';
            return `${label}“${description}”${change.fields?.length ? `（${change.fields.join('、')}）` : ''}`;
        });
        return `${impact.summary || `当前页将新增 ${counts.added || 0} 项、修改 ${counts.updated || 0} 项、移除 ${counts.removed || 0} 项。`}${details.length ? ` 变更明细：${details.join('；')}。` : ''}`;
    }

    async function reviewActiveSlide(state, approved, { flush, finishDrag, renderEditor, resetHistory, toast } = {}) {
        const presentationId = state.active?.id;
        const slideId = state.selectedSlideId || state.active?.content?.slides?.[0]?.id;
        if (!presentationId || !slideId || state.versionAction) return;
        const epoch = state.activeEpoch;
        const current = () => state.active?.id === presentationId && state.activeEpoch === epoch;
        finishDrag?.();
        const ticket = state.versionAction = {};
        const editor = byId('presentation-editor');
        if (editor) editor.inert = true;
        try {
            if (await flush?.() === false || !current() || state.selectedSlideId !== slideId) return;
            const revision = state.editRevision;
            const data = await requestJson(`${API}/${encodeURIComponent(presentationId)}/slides/${encodeURIComponent(slideId)}/review`, {
                method: 'PUT', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ approved, baseVersion: state.active.version, baseDigest: state.active.contentDigest })
            });
            if (!current() || revision !== state.editRevision) return;
            state.active = data.presentation;
            state.selectedElementId = '';
            state.selectedElementIds = [];
            state.dirty = false;
            resetHistory?.();
            renderEditor?.();
            toast?.(approved ? '页面已批准并锁定编辑。' : '页面已解除批准，可继续编辑。');
        } finally {
            if (editor) editor.inert = false;
            if (state.versionAction === ticket) state.versionAction = null;
        }
    }

    async function loadDeliveryGuide(state, { toast } = {}) {
        if (!state.active?.id) return;
        const target = byId('presentation-delivery-guide');
        if (target) { target.classList.remove('hidden'); target.textContent = '正在生成演讲交付建议…'; }
        try {
            const data = await requestJson(`${API}/${encodeURIComponent(state.active.id)}/delivery-guide`);
            const guide = data.guide || {};
            if (!target) return;
            target.replaceChildren();
            const heading = document.createElement('strong'); heading.textContent = `预计讲解 ${guide.estimatedMinutes || 1} 分钟`;
            const summary = document.createElement('p'); summary.textContent = `共 ${guide.perSlide?.length || 0} 页，建议预留提问与过渡时间。`;
            target.append(heading, summary);
            if (guide.questions?.length) {
                const questionTitle = document.createElement('b'); questionTitle.textContent = '可能被问到的问题'; const list = document.createElement('div'); list.className = 'presentation-delivery-guide-questions';
                guide.questions.forEach(question => { const item = document.createElement('p'); item.textContent = question; list.appendChild(item); }); target.append(questionTitle, list);
            }
            if (guide.backupSlides?.length) {
                const backup = document.createElement('p'); backup.textContent = `建议准备备份页：${guide.backupSlides.map(item => item.title).join('；')}`; target.appendChild(backup);
            }
        } catch (error) {
            if (target) target.textContent = '未能生成演讲交付建议，请稍后重试。';
            toast?.(error.message || '未能生成演讲交付建议。', 'error');
        }
    }

    function renderLayoutVariants(state) {
        const target = byId('presentation-layout-variants'); if (!target) return;
        const variants = state.layoutVariantSlideId === state.selectedSlideId ? (state.layoutVariants || []) : [];
        target.replaceChildren(); target.classList.toggle('hidden', variants.length === 0);
        variants.forEach(variant => {
            const card = document.createElement('article'); card.className = 'presentation-layout-variant';
            const title = document.createElement('strong'); title.textContent = variant.name;
            const description = document.createElement('p'); description.textContent = variant.description;
            const button = document.createElement('button'); button.type = 'button'; button.className = 'btn-secondary'; button.dataset.presentationLayoutVariant = variant.id; button.textContent = '应用此方案';
            card.append(title, description, button); target.appendChild(card);
        });
    }

    async function generateLayoutVariants(state, { renderEditor: _renderEditor, toast } = {}) {
        const slide = state.active?.content?.slides?.find(item => item.id === state.selectedSlideId) || state.active?.content?.slides?.[0];
        if (!state.active?.id || !slide) return;
        const target = byId('presentation-layout-variants');
        const btn = byId('presentation-ai-layout-variants-btn');
        const instruction = byId('presentation-ai-instruction')?.value?.trim() || '';
        const model = byId('presentation-ai-model')?.value?.trim() || '';
        if (target) { target.classList.remove('hidden'); target.textContent = model ? 'AI 正在根据页面内容与要求生成版式方案…' : '正在生成版式方案…'; }
        if (btn) { btn.disabled = true; btn.dataset.originalText = btn.textContent; btn.textContent = '生成中…'; }

        state.aiAbortController?.abort();
        const controller = new AbortController();
        state.aiAbortController = controller;

        try {
            const data = await requestJson(`${API}/layout-variants`, jsonOptions({
                presentationId: state.active.id,
                aspectRatio: state.active.content.aspectRatio,
                slide,
                instruction,
                model
            }, { signal: controller.signal }));
            state.layoutVariantSlideId = slide.id;
            state.layoutVariants = data.variants || [];
            renderLayoutVariants(state);
            if (data.variants?.length) {
                toast?.(data.aiGenerated ? `AI 已根据当前页面生成 ${data.variants.length} 项个性化版式方案。` : `已生成 ${data.variants.length} 项版式方案。`);
            }
        } catch (error) {
            if (controller.signal.aborted) {
                if (target) { target.classList.remove('hidden'); target.textContent = '已停止生成版式方案。'; }
                toast?.('已停止生成。', 'warning');
                return;
            }
            if (target) { target.classList.remove('hidden'); target.textContent = '未能生成版式方案，请稍后重试。'; }
            toast?.(error.message || '未能生成版式方案。', 'error');
        } finally {
            if (state.aiAbortController === controller) state.aiAbortController = null;
            if (btn) { btn.disabled = false; btn.textContent = btn.dataset.originalText || '生成版式方案'; }
        }
    }

    function applyLayoutVariant(variantId, state, { recordHistory, renderEditor, toast } = {}) {
        const variant = (state.layoutVariants || []).find(item => item.id === variantId);
        const content = state.active?.content;
        const current = content?.slides?.find(item => item.id === state.selectedSlideId);
        if (!variant?.slide || !current || state.layoutVariantSlideId !== current.id || current.review?.status === 'approved') return;
        const replacement = JSON.parse(JSON.stringify(variant.slide));
        replacement.id = current.id; replacement.index = current.index; replacement.review = current.review;
        const index = content.slides.findIndex(item => item.id === current.id);
        content.slides[index] = replacement;
        recordHistory?.(); renderEditor?.(); toast?.(`已应用“${variant.name}”版式方案。`);
    }

    window.Pivot?.exposeModule?.('apps.presentations.presenter', {
        ready: true,
        startRemotePresentation, syncRemoteSlide, stopRemotePresentation,
        presenterTextElement, renderPresenterMode, updatePresenterTimer, openPresenterMode, closePresenterMode, movePresenterSlide, renderSpeakerNotes,
        loadAssets, renderAssetsPanel, applyFontAsset, insertAssetFromLibrary, uploadRichAsset,
        loadPresentationMetrics, populateChartDatasetSelect, populateChartFields, loadChartDatasetFields, openDataChartModal, closeDataChartModal, importDataChart,
        renderVersions, loadVersions, restoreVersion, exportPresentation, downloadBlob, exportFilename,
        populateLayoutSelect, applyLayoutToSlide, openArtifactCreateModal, createFromArtifact,
        renderTableElement, renderChartElement,
        renderEvidence, formatChangeImpact, reviewActiveSlide, loadDeliveryGuide,
        renderLayoutVariants, generateLayoutVariants, applyLayoutVariant
    });
})();
