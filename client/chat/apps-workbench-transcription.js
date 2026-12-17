(function () {
    const API = '/api/apps/transcription';
    const LAYOUT_VERSION = '3';
    const VIDEO_EXTENSIONS = new Set(['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi']);
    const messages = {
        queued: '排队中', processing: '处理中', completed: '已完成', partial: '部分完成',
        failed: '失败', cancelled: '已取消', personal: '个人可用', pending: '待审核', shared: '已共享', rejected: '未通过共享审核'
    };
    const languages = { auto: '自动识别', 'zh-CN': '中文', 'yue-HK': '粤语' };
    const get = id => document.getElementById(`transcription-${id}`);
    const active = job => ['queued', 'processing'].includes(job?.status);
    const userId = () => String(window.Pivot.legacy.currentUser?.id || '');
    const value = (form, name) => form.elements.namedItem(name).value;
    let timer;
    let generation = 0;
    let owner = '';
    let view = 'list';
    let listRequest = 0;
    let detailRequest = 0;
    let dictionaryRequest = 0;
    let capabilityRequest = 0;
    let detailId = '';
    let currentJob;
    let currentSegment;
    let rows = [];
    let segmentRows = [];
    let segmentsPage = 1;
    let jobsPage = 1;
    let dictionaryView = '';
    let dictionaryPage = 1;
    let player;
    let playbackEnd;
    let polling = false;
    let uploadRequestId = '';
    let uploading = false;
    let enabled = false;
    let starting = false;
    let saving = false;

    // 仅旧工作区缺少新控件时重取同源模板，避免在脚本中再维护一份工作台结构。
    async function ensureModernLayout(root, token) {
        if (root.dataset.layoutVersion === LAYOUT_VERSION && get('term-filter') && root.querySelector('.transcription-dropzone')) return;
        const response = await api('/chat/partials/workspaces/apps-transcription.html', { cache: 'no-store' });
        const markup = await response.text();
        if (generation !== token || owner !== userId()) return;
        const holder = document.createElement('div');
        window.Pivot.html.setHtml(holder, markup);
        const updated = holder.querySelector('#transcription-view');
        if (updated?.dataset.layoutVersion !== LAYOUT_VERSION || !updated.querySelector('#transcription-term-filter')) {
            throw new Error('转写模板未更新，请刷新应用中心后重试。');
        }
        root.classList.add('transcription-view');
        root.replaceChildren(...updated.childNodes);
        root.dataset.layoutVersion = LAYOUT_VERSION;
        delete root.dataset.bound;
    }

    function visible() {
        return owner && owner === userId() && !get('view')?.closest('.hidden,[hidden],[aria-hidden="true"]');
    }

    function notify(message, tone = 'error') { window.Pivot.legacy.showToast?.(message, tone); }
    function taskUrl(id) { return `${API}/jobs/${encodeURIComponent(id)}`; }

    async function api(url, opts) {
        const response = await window.Pivot.api.fetch(url, opts);
        if (!response.ok) {
            const body = await response.json().catch(() => ({}));
            throw new Error(body.error?.message || body.error || '请求失败，请稍后重试。');
        }
        return response;
    }

    async function json(url, opts) { return (await api(url, opts)).json(); }
    function mutate(method, data) {
        return data ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : { method };
    }

    function uploadId() {
        const random = globalThis.crypto;
        if (random.randomUUID) return random.randomUUID();
        const bytes = random.getRandomValues(new Uint8Array(16));
        bytes[6] = (bytes[6] & 15) | 64;
        bytes[8] = (bytes[8] & 63) | 128;
        const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
        return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
    }

    function formatBytes(size) {
        const valueNum = Number(size);
        if (!Number.isFinite(valueNum) || valueNum <= 0) return '';
        if (valueNum < 1024 * 1024) return `${Math.max(1, Math.round(valueNum / 1024))} KB`;
        return `${(valueNum / (1024 * 1024)).toFixed(1)} MB`;
    }

    function syncDropzoneDisplay() {
        const dropzone = get('dropzone');
        const input = get('file-input') || get('upload')?.elements.namedItem('file');
        const titleEl = get('file-title');
        const metaEl = get('file-meta');
        if (!dropzone || !titleEl || !metaEl) return;
        const file = input?.files?.[0];
        dropzone.classList.toggle('has-file', Boolean(file));
        if (file) {
            titleEl.textContent = file.name;
            titleEl.title = file.name;
            const sizeLabel = formatBytes(file.size);
            metaEl.textContent = sizeLabel ? `已选择 · ${sizeLabel} · 点击可重新选择` : '已选择文件 · 点击可重新选择';
        } else {
            titleEl.textContent = '点击选择或拖放音视频文件';
            titleEl.removeAttribute('title');
            metaEl.textContent = '支持 MP3、WAV、M4A、MP4、MOV 等格式';
        }
    }

    function button(label, action, data = '', tone = 'btn-secondary') {
        const element = document.createElement('button');
        element.type = 'button';
        element.className = `${tone} btn-xs`;
        element.dataset.transcriptionAction = action;
        element.dataset.value = data;
        element.textContent = label;
        return element;
    }

    function cellRow(items, cellClasses = []) {
        const row = document.createElement('tr');
        items.forEach((item, index) => {
            const cell = document.createElement('td');
            if (cellClasses[index]) cell.className = cellClasses[index];
            if (item instanceof Node) cell.append(item);
            else { cell.textContent = item ?? ''; cell.title = cell.textContent; }
            row.append(cell);
        });
        return row;
    }

    function actions(...controls) {
        const toolbar = document.createElement('div');
        toolbar.className = 'doc-tool-row-actions';
        toolbar.append(...controls);
        return toolbar;
    }

    function empty(body, message, count, hint = '') {
        const wrap = document.createElement('div');
        wrap.className = 'transcription-empty-state';
        const icon = document.createElement('span');
        icon.className = 'transcription-empty-icon';
        icon.setAttribute('aria-hidden', 'true');
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('width', '20');
        svg.setAttribute('height', '20');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '1.8');
        svg.setAttribute('stroke-linecap', 'round');
        for (const d of ['M2 10v4', 'M6 6v12', 'M10 3v18', 'M14 8v8', 'M18 5v14', 'M22 10v4']) {
            const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            path.setAttribute('d', d);
            svg.append(path);
        }
        icon.append(svg);
        const title = document.createElement('strong');
        title.className = 'transcription-empty-title';
        title.textContent = message;
        wrap.append(icon, title);
        if (hint) {
            const sub = document.createElement('span');
            sub.className = 'transcription-empty-hint';
            sub.textContent = hint;
            wrap.append(sub);
        }
        const row = cellRow([wrap], ['transcription-empty-cell']);
        row.firstElementChild.colSpan = count;
        body.replaceChildren(row);
    }

    function paginate(id, data, load) {
        window.Pivot.legacy.renderWorkspacePagination(get(id), { ...data, onPageChange: page => dispatch(() => load(page)) });
    }

    function formatDate(dateVal) { return new Date(dateVal).toLocaleString('zh-CN', { hour12: false }); }
    function time(ms) {
        const seconds = Math.floor(ms / 1000);
        return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
            .map(part => String(part).padStart(2, '0')).join(':');
    }

    function badge(status) {
        const element = document.createElement('span');
        const tones = {
            completed: 'is-success',
            processing: 'is-info',
            partial: 'is-warning',
            failed: 'is-danger',
            personal: 'is-info',
            pending: 'is-warning',
            shared: 'is-success',
            rejected: 'is-danger'
        };
        element.className = ['doc-tool-badge', tones[status]].filter(Boolean).join(' ');
        element.textContent = messages[status] || '—';
        return element;
    }

    function reviewBadge(segment) {
        if (!segment.reviewNeeded && !segment.suggestions.length && !segment.revision) return '—';
        const element = document.createElement('span');
        const tone = segment.reviewNeeded ? 'is-warning' : segment.suggestions.length ? 'is-info' : 'is-success';
        element.className = `doc-tool-badge ${tone}`;
        element.textContent = segment.reviewNeeded ? '待复核' : segment.suggestions.length ? '有纠错建议' : '已修订';
        return element;
    }

    function fileCell(job) {
        const wrap = document.createElement('div');
        wrap.className = 'transcription-file-cell';
        const ext = String(job.filename || '').split('.').pop()?.toLowerCase() || '';
        const isVideo = VIDEO_EXTENSIONS.has(ext);
        const mediaTag = document.createElement('span');
        mediaTag.className = isVideo ? 'transcription-media-tag is-video' : 'transcription-media-tag';
        mediaTag.textContent = isVideo ? '视频' : '音频';
        const label = document.createElement('span');
        label.className = 'transcription-file-name';
        label.textContent = job.filename;
        label.title = job.project ? `${job.filename}（项目：${job.project}）` : job.filename;
        wrap.append(mediaTag, label);
        if (job.project) {
            const chip = document.createElement('span');
            chip.className = 'transcription-project-chip';
            chip.textContent = job.project;
            chip.title = `项目词表：${job.project}`;
            wrap.append(chip);
        }
        return wrap;
    }

    function progressText(job) {
        return job.total ? `${job.processed} / ${job.total} 段` : job.status === 'processing' ? '准备音轨' : '—';
    }

    function progressCell(job) {
        if (!job.total) return progressText(job);
        const ratio = Math.max(0, Math.min(100, Math.round((Number(job.processed || 0) / Number(job.total)) * 100)));
        const wrap = document.createElement('div');
        wrap.className = 'transcription-progress-cell';
        wrap.title = `已完成 ${job.processed} / ${job.total} 段（${ratio}%）`;
        const track = document.createElement('span');
        track.className = 'transcription-progress-track';
        const fill = document.createElement('span');
        const fillTone = job.status === 'failed' ? 'is-danger' : job.status === 'partial' ? 'is-warning' : '';
        fill.className = ['transcription-progress-fill', fillTone].filter(Boolean).join(' ');
        fill.style.width = `${ratio}%`;
        track.append(fill);
        const text = document.createElement('span');
        text.className = 'transcription-progress-text';
        text.textContent = `${job.processed} / ${job.total} 段`;
        wrap.append(track, text);
        return wrap;
    }

    function termBadge(text, className) {
        const element = document.createElement('span');
        element.className = className;
        element.textContent = text;
        element.title = text;
        return element;
    }

    function metaPill(text, toneClass = '') {
        const pill = document.createElement('span');
        pill.className = toneClass ? `doc-tool-badge ${toneClass}` : 'transcription-meta-pill';
        pill.textContent = text;
        return pill;
    }

    function renderJobStatusPills(job) {
        const container = get('job-status');
        if (!container) return;
        const nodes = [badge(job.status)];
        const prog = progressText(job);
        if (prog !== '—') nodes.push(metaPill(prog));
        if (job.durationMs) nodes.push(metaPill(`时长 ${time(job.durationMs)}`));
        if (job.project) nodes.push(metaPill(`项目 ${job.project}`));
        if (job.failed) nodes.push(metaPill(`${job.failed} 段失败`, 'is-danger'));
        if (job.review) nodes.push(metaPill(`${job.review} 段待复核`, 'is-warning'));
        if (job.error) nodes.push(metaPill(job.error, active(job) ? 'is-info' : 'is-danger'));
        container.replaceChildren(...nodes);
    }

    function setSummary(id, text) {
        const target = get(id);
        if (target) target.textContent = text;
    }

    function syncDictionaryTabs(activeTarget) {
        const panel = get('dictionary');
        if (!panel) return;
        panel.querySelectorAll('.transcription-tab-btn').forEach(btn => {
            const isCurrent = btn.dataset.transcriptionAction === activeTarget;
            btn.classList.toggle('is-active', isCurrent);
            btn.setAttribute('aria-pressed', String(isCurrent));
        });
    }

    function markEditingRow(ordinal) {
        const body = get('segments');
        if (!body) return;
        body.querySelectorAll('tr').forEach(row => {
            row.classList.toggle('is-editing', Boolean(ordinal) && row.dataset.ordinal === String(ordinal));
        });
    }

    function setView(next) {
        view = next;
        listRequest++;
        detailRequest++;
        dictionaryRequest++;
        for (const item of ['list', 'detail', 'dictionary']) get(item).classList.toggle('hidden', item !== next);
        if (next !== 'detail') resetDetail();
    }

    function resetDetail() {
        detailId = '';
        currentJob = null;
        closeEdit();
        stopAudio();
    }

    function stopAudio() {
        if (!player) return;
        player.pause();
        player.removeAttribute('src');
        player.load();
        get('playback').replaceChildren();
        get('playback').classList.add('hidden');
        player = null;
        playbackEnd = null;
    }

    function closeEdit() {
        lockEdit(false);
        currentSegment = null;
        markEditingRow('');
        const form = get('edit');
        form.reset();
        form.classList.add('hidden');
        get('original').textContent = '';
        get('revisions').replaceChildren();
        get('suggestions').replaceChildren();
    }

    function hasDraft() {
        return currentSegment && owner === userId() && (value(get('edit'), 'text') !== currentSegment.text || value(get('edit'), 'scope'));
    }

    function confirmLeaveEdit() {
        if (saving && owner === userId()) {
            notify('修订正在保存，请稍后再离开。', 'warning');
            return false;
        }
        return !hasDraft() || window.confirm('片段修改尚未保存。确定放弃修改吗？');
    }

    function leave() {
        if (!owner) return true;
        if (!confirmLeaveEdit()) return false;
        suspend();
        return true;
    }

    function lockEdit(locked) {
        saving = locked;
        const form = get('edit');
        for (const control of form.elements) control.disabled = locked;
        form.setAttribute('aria-busy', String(locked));
    }

    function syncUpload() {
        const form = get('upload');
        for (const field of ['file', 'project', 'language']) form.elements.namedItem(field).disabled = uploading;
        form.setAttribute('aria-busy', String(uploading));
        get('submit').disabled = uploading || !enabled;
        get('submit').textContent = uploading ? '正在提交…' : '开始转写';
    }

    async function loadCapabilities() {
        const token = ++capabilityRequest;
        const caps = await json(`${API}/capabilities`);
        if (token !== capabilityRequest || !visible()) return;
        const select = get('upload').elements.namedItem('language');
        const before = select.value;
        select.replaceChildren(...['auto', 'zh-CN', 'yue-HK'].filter(key => caps.languages.includes(key)).map(key => new Option(languages[key], key)));
        if (caps.languages.includes(before)) select.value = before;
        enabled = caps.available && caps.languages.length > 0;
        starting = caps.starting === true;
        syncUpload();
        const capabilityEl = get('capability');
        capabilityEl.dataset.capabilityState = caps.available ? 'ready' : 'unavailable';
        capabilityEl.textContent = caps.available
            ? '单个文件最多 256 MB、最长 2 小时。文件和稿件自最近一次更新起保留 30 天。'
                + (caps.supportsHotwords === false ? '当前引擎仅在复核时提供词表建议。' : '识别时最多提示 100 个热词，复核建议按原话匹配。')
            : caps.reason || '请联系管理员启用本机或内网语音服务。';
        get('pending-button').classList.toggle('hidden', !caps.canReview);
        get('shared-button').classList.toggle('hidden', !caps.canReview);
    }

    function filters(form, page) { return new URLSearchParams({ ...Object.fromEntries(new FormData(form)), page }); }

    async function loadJobs(page = jobsPage) {
        if (view !== 'list') return;
        const token = ++listRequest;
        const data = await json(`${API}/jobs?${filters(get('job-filter'), page)}`);
        if (token !== listRequest || view !== 'list' || !visible()) return;
        if (page > 1 && !data.jobs.length) return loadJobs(Math.max(1, Math.ceil(data.total / data.limit)));
        jobsPage = page;
        rows = data.jobs;
        const totalJobs = Number.isFinite(Number(data.total)) ? Number(data.total) : rows.length;
        const pageSize = Math.max(1, Number(data.limit) || 20);
        const startIndex = Math.max(0, (page - 1) * pageSize);
        setSummary('list-summary', `${totalJobs} 个任务`);
        const body = get('jobs');
        if (!rows.length) {
            empty(body, '暂无匹配任务', 6, '在左侧选择或拖放音视频文件即可创建转写任务，也可调整上方筛选条件。');
        } else {
            body.replaceChildren(...rows.map((job, index) => {
                const buttons = [button('查看', 'open', job.id)];
                if (active(job)) buttons.push(button('取消', 'cancel', job.id));
                else {
                    if (['failed', 'partial', 'cancelled'].includes(job.status)) buttons.push(button('重试', 'retry', job.id));
                    buttons.push(button('删除', 'delete', job.id, 'btn-danger'));
                }
                return cellRow(
                    [String(startIndex + index + 1), fileCell(job), badge(job.status), progressCell(job), formatDate(job.updatedAt), actions(...buttons)],
                    ['transcription-cell-center transcription-cell-tabular', '', 'transcription-cell-center', 'transcription-cell-center', 'transcription-cell-tabular', 'transcription-cell-center']
                );
            }));
        }
        paginate('job-pages', data, loadJobs);
    }

    function setupPlayer(job) {
        if (!job.preview || player) return;
        player = document.createElement('audio');
        player.className = 'transcription-audio-player';
        player.controls = true;
        player.preload = 'metadata';
        player.setAttribute('aria-label', '原音轨回听');
        player.src = `${taskUrl(job.id)}/audio`;
        player.addEventListener('error', () => {
            if (visible() && view === 'detail') notify('暂时无法回听。请刷新任务详情后重试。');
        });
        player.addEventListener('seeking', () => {
            if (playbackEnd && player.currentTime >= playbackEnd) playbackEnd = null;
        });
        player.addEventListener('timeupdate', () => {
            if (playbackEnd && player.currentTime >= playbackEnd) { player.pause(); playbackEnd = null; }
        });
        const playbackLabel = document.createElement('span');
        playbackLabel.className = 'transcription-playback-label';
        playbackLabel.textContent = '原音轨回听';
        const playbackHint = document.createElement('span');
        playbackHint.className = 'transcription-playback-hint';
        playbackHint.textContent = '点击下方时间按钮可定点回听片段';
        get('playback').replaceChildren(playbackLabel, player, playbackHint);
        get('playback').classList.remove('hidden');
    }

    async function loadDetail(id, page = segmentsPage, opening = false) {
        if (view !== 'detail' || id !== detailId) return;
        const token = ++detailRequest;
        const form = get('segment-filter');
        const query = filters(form, page);
        query.set('review', String(form.elements.namedItem('review').checked));
        const base = taskUrl(id);
        const current = () => token === detailRequest && view === 'detail' && id === detailId && visible();
        let data;
        let job;
        try {
            // 首次查看仍走详情审计。轮询直接使用片段接口的同一快照，兼容没有 job 字段的旧服务。
            const [opened, result] = await Promise.all([
                opening ? json(base, { headers: { 'X-Pivot-App-View': 'detail' } }) : null,
                json(`${base}/segments?${query}`)
            ]);
            if (!current()) return;
            data = result;
            job = data.job || opened?.job || (await json(base)).job;
            if (!data.job && job.status === 'completed' && data.segments.some(row => row.state === 'pending') && current()) {
                data = await json(`${base}/segments?${query}`);
            }
        } catch (error) {
            if (!current()) return;
            if (!currentJob) get('job-status').replaceChildren(metaPill('详情加载失败，请点击刷新重试。', 'is-danger'));
            throw error;
        }
        if (!current()) return;
        if (!data.segments.length && page > 1) return loadDetail(id, Math.max(1, Math.ceil(data.total / data.limit)));
        currentJob = job;
        segmentsPage = page;
        segmentRows = data.segments;
        get('detail-title').textContent = job.filename;
        renderJobStatusPills(job);
        setupPlayer(job);
        form.querySelectorAll('[data-transcription-action="export"]').forEach(element => {
            element.disabled = !job.ready || !['completed', 'partial', 'cancelled'].includes(job.status);
        });
        const body = get('segments');
        if (!segmentRows.length) {
            empty(
                body,
                job.status === 'completed' && !job.ready ? '整份文件没有可导出的转写文字' : '当前没有匹配片段',
                4,
                job.status === 'completed' && !job.ready ? '可点击上方播放器回听原音轨确认。' : '请尝试清空搜索词或取消勾选复核筛选。'
            );
        } else {
            body.replaceChildren(...segmentRows.map(segment => {
                const ordinal = String(segment.ordinal);
                const replay = button(time(segment.startMs), 'play', ordinal);
                replay.classList.add('transcription-time-btn');
                replay.disabled = !job.preview;
                replay.setAttribute('aria-label', `回听第 ${ordinal} 段，${time(segment.startMs)}`);
                const edit = button('修订', 'edit', ordinal);
                edit.disabled = segment.state !== 'ready';
                const row = cellRow(
                    [replay, segment.text || segment.error || (segment.state === 'pending' ? '等待转写' : '空白'), reviewBadge(segment), actions(edit)],
                    ['transcription-cell-center', '', 'transcription-cell-center', 'transcription-cell-center']
                );
                row.dataset.ordinal = ordinal;
                if (currentSegment?.ordinal === segment.ordinal) row.classList.add('is-editing');
                return row;
            }));
        }
        paginate('segment-pages', data, next => loadDetail(id, next));
    }

    async function openDetail(id) {
        if (!confirmLeaveEdit()) return;
        resetDetail();
        setView('detail');
        detailId = id;
        segmentsPage = 1;
        segmentRows = [];
        get('segment-filter').reset();
        get('segment-filter').querySelectorAll('[data-transcription-action="export"]').forEach(control => { control.disabled = true; });
        get('detail-title').textContent = '任务详情';
        get('job-status').replaceChildren(metaPill('正在加载转写详情…'));
        get('segments').replaceChildren();
        get('segment-pages').replaceChildren();
        await loadDetail(id, 1, true);
        if (detailId === id && view === 'detail' && visible()) get('detail-title').focus();
    }

    function updateTermFields() {
        const enabled = Boolean(value(get('edit'), 'scope'));
        get('edit').querySelectorAll('[data-transcription-term-field]').forEach(element => {
            element.classList.toggle('hidden', !enabled);
            element.querySelector('input').required = enabled;
        });
    }

    function openEditor(segment) {
        if (!segment || !confirmLeaveEdit()) return;
        closeEdit();
        currentSegment = segment;
        const form = get('edit');
        get('edit-title').textContent = `修订 ${time(segment.startMs)} 至 ${time(segment.endMs)}`;
        get('original').textContent = `原始识别　${segment.originalText}`;
        form.elements.namedItem('text').value = segment.text;
        for (const option of form.elements.namedItem('scope').options) {
            if (['project', 'shared'].includes(option.value)) option.disabled = !currentJob.project;
        }
        updateTermFields();
        get('suggestions').replaceChildren(...segment.suggestions.map((term, index) => {
            const source = term.shared ? '共享词条' : term.project || '个人词表';
            const item = button(`建议将「${term.wrong}」改为「${term.correct}」（${source}）`, 'apply', String(index));
            if (term.sourceOrdinal) item.title = `来自任务 ${term.sourceJobId} 第 ${term.sourceOrdinal} 段`;
            return item;
        }));
        form.classList.remove('hidden');
        markEditingRow(segment.ordinal);
        form.elements.namedItem('text').focus();
    }

    async function loadDictionary(target, page = 1) {
        const token = ++dictionaryRequest;
        if (dictionaryView !== target) {
            dictionaryView = target;
            dictionaryPage = 1;
            syncDictionaryTabs(target);
            get('terms').replaceChildren();
            get('term-pages').replaceChildren();
            setSummary('dict-summary', '正在加载…');
        }
        const options = filters(get('term-filter'), page);
        options.set('pending', String(target === 'pending'));
        options.set('shared', String(target === 'shared-list'));
        let data;
        try {
            data = await json(`${API}/dictionary?${options}`);
        } catch (error) {
            if (token !== dictionaryRequest || !visible()) return;
            setSummary('dict-summary', '加载失败，请重新查询');
            throw error;
        }
        if (token !== dictionaryRequest || view !== 'dictionary' || !visible()) return;
        if (page > 1 && !data.terms.length) return loadDictionary(target, Math.max(1, Math.ceil(data.total / data.limit)));
        dictionaryPage = page;
        setSummary('dict-summary', `${data.total ?? data.terms.length} 条词条`);
        paginate('term-pages', data, next => loadDictionary(target, next));
        const body = get('terms');
        if (!data.terms.length) {
            return empty(body, '当前没有匹配的词条', 6, '修订转写片段时选择记住到个人词表或项目词表，词条会沉淀在这里。');
        }
        body.replaceChildren(...data.terms.map((term, index) => {
            let buttons = [button('停用', 'disable', term.id, 'btn-danger')];
            if (target === 'pending') buttons = [button('通过', 'shared', term.id), button('驳回', 'rejected', term.id)];
            if (target === 'shared-list') buttons = [button('撤销共享', 'disabled', term.id, 'btn-danger')];
            return cellRow(
                [
                    String((page - 1) * (data.limit || 20) + index + 1),
                    termBadge(term.wrong, 'transcription-term-wrong'),
                    termBadge(term.correct, 'transcription-term-correct'),
                    `${term.project || '个人通用'} · ${languages[term.language] || term.language}`,
                    badge(term.status),
                    actions(...buttons)
                ],
                ['transcription-cell-center transcription-cell-tabular', '', '', '', 'transcription-cell-center', 'transcription-cell-center']
            );
        }));
    }

    async function upload() {
        if (uploading || !enabled) return;
        const form = get('upload');
        const token = generation;
        const body = new FormData(form);
        uploading = true;
        syncUpload();
        try {
            uploadRequestId ||= uploadId();
            body.set('requestId', uploadRequestId);
            await json(`${API}/jobs`, { method: 'POST', body, timeoutMs: 180000 });
            if (token !== generation || !visible()) return;
            if (uploadRequestId === body.get('requestId')) {
                uploadRequestId = '';
                form.elements.namedItem('file').value = '';
                syncDropzoneDisplay();
            }
            notify('转写任务已提交。', 'success');
            if (view === 'list') {
                get('job-filter').reset();
                await loadJobs(1);
            }
        } finally {
            if (token === generation) {
                uploading = false;
                syncUpload();
            }
        }
    }

    async function save() {
        if (saving || !currentSegment || !currentJob) return;
        const token = generation;
        const jobId = currentJob.id;
        const segment = currentSegment;
        const form = get('edit');
        const scope = value(form, 'scope');
        const body = { expectedRevision: segment.revision, text: value(form, 'text') };
        if (scope) body.remember = { scope, wrong: value(form, 'wrong'), correct: value(form, 'correct') };
        lockEdit(true);
        try {
            const result = await json(`${taskUrl(jobId)}/segments/${segment.ordinal}`, mutate('PATCH', body));
            if (token !== generation || !visible() || currentJob?.id !== jobId || currentSegment !== segment) return;
            if (result.segment) {
                const index = segmentRows.findIndex(row => row.ordinal === segment.ordinal);
                if (index >= 0) segmentRows[index] = result.segment;
                if (value(form, 'text') !== body.text) {
                    Object.assign(segment, result.segment);
                    notify('已保存提交时的版本，请继续保存后续修改。', 'warning');
                    return;
                }
            }
            closeEdit();
            const message = scope === 'shared' ? '已保存修订，词条等待共享审核。' : '片段已保存。';
            notify(message, 'success');
            await loadDetail(jobId);
        } finally {
            if (token === generation && currentSegment === segment) lockEdit(false);
        }
    }

    async function history() {
        const segment = currentSegment;
        const token = generation;
        if (!segment || !currentJob) return;
        const { revisions } = await json(`${taskUrl(currentJob.id)}/segments/${segment.ordinal}/revisions`);
        if (generation !== token || segment !== currentSegment || !visible()) return;
        const items = revisions.length ? revisions.map(revision => `第 ${revision.revision} 版　${formatDate(revision.created_at)}　${revision.text}`) : ['暂无人工修订。'];
        get('revisions').replaceChildren(...items.map(content => {
            const p = document.createElement('p');
            p.textContent = content;
            return p;
        }));
    }

    async function download(format) {
        const job = currentJob;
        if (!job) return;
        const token = generation;
        const response = await api(`${taskUrl(job.id)}/export/${format}`);
        const blob = await response.blob();
        if (token !== generation || !visible() || currentJob !== job) return;
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        const encoded = response.headers.get('content-disposition')?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
        link.href = url;
        link.download = encoded ? decodeURIComponent(encoded) : `${job.filename.replace(/\.[^.]+$/, '')}.${format}`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
    }

    async function click(action, argument) {
        if (action === 'open') return openDetail(argument);
        if (action === 'refresh') return Promise.all([loadCapabilities(), loadJobs()]);
        if (action === 'refresh-detail') {
            if (!detailId) return;
            if (player?.error) stopAudio();
            return loadDetail(detailId, segmentsPage, !currentJob);
        }
        if (action === 'list') {
            if (!confirmLeaveEdit()) return;
            setView('list');
            return loadJobs();
        }
        if (['dictionary', 'pending', 'shared-list'].includes(action)) {
            if (view !== 'dictionary') get('term-filter').reset();
            setView('dictionary');
            get('dictionary-title').focus();
            return loadDictionary(action);
        }
        if (action === 'close-edit') { if (confirmLeaveEdit()) closeEdit(); return; }
        if (action === 'history') return history();
        if (action === 'apply') {
            const term = currentSegment?.suggestions[Number(argument)];
            const field = get('edit').elements.namedItem('text');
            if (term && field.value.includes(term.wrong)) field.value = field.value.replace(term.wrong, () => term.correct);
            return;
        }
        if (action === 'play' || action === 'edit') {
            const segment = segmentRows.find(item => item.ordinal === Number(argument));
            if (action === 'edit') return openEditor(segment);
            if (!segment || !player) return;
            player.currentTime = segment.startMs / 1000;
            playbackEnd = segment.endMs / 1000;
            return player.play();
        }
        if (action === 'export') return download(argument);
        const token = generation;
        if (['disable', 'disabled', 'shared', 'rejected'].includes(action)) {
            const current = dictionaryRequest;
            if ((action === 'disable' || action === 'disabled') && !window.confirm('停用该词条？以后将不再使用该词条。')) return;
            const target = `${API}/dictionary/${encodeURIComponent(argument)}`;
            await api(action === 'disable' ? target : `${target}/review`, action === 'disable' ? mutate('DELETE') : mutate('PUT', { decision: action }));
            if (token === generation && current === dictionaryRequest && view === 'dictionary' && visible()) return loadDictionary(dictionaryView, dictionaryPage);
            return;
        }
        if (['delete', 'retry', 'cancel'].includes(action)) {
            if (action === 'delete' && !window.confirm('确定删除该任务及其原音轨、转写和修订记录？')) return;
            if (action === 'cancel' && !window.confirm('确定停止此任务？已完成的片段将保留。')) return;
            await api(action === 'delete' ? taskUrl(argument) : `${taskUrl(argument)}/${action}`, mutate(action === 'delete' ? 'DELETE' : 'POST'));
            if (token === generation && view === 'list' && visible()) return loadJobs();
        }
    }

    function dispatch(operation) {
        const token = generation;
        void Promise.resolve().then(operation).catch(error => {
            if (token === generation && visible()) notify(error.message || '操作失败，请稍后重试。');
        });
    }

    function bindDropzone() {
        const dropzone = get('dropzone');
        const input = get('file-input') || get('upload')?.elements.namedItem('file');
        if (!dropzone || !input) return;
        input.addEventListener('change', syncDropzoneDisplay);
        for (const eventName of ['dragenter', 'dragover']) {
            dropzone.addEventListener(eventName, event => {
                event.preventDefault();
                dropzone.classList.add('is-dragover');
            });
        }
        for (const eventName of ['dragleave', 'drop']) {
            dropzone.addEventListener(eventName, event => {
                event.preventDefault();
                dropzone.classList.remove('is-dragover');
            });
        }
        dropzone.addEventListener('drop', event => {
            if (uploading) return;
            const file = event.dataTransfer?.files?.[0];
            if (!file || typeof globalThis.DataTransfer !== 'function') return;
            const transfer = new globalThis.DataTransfer();
            transfer.items.add(file);
            input.files = transfer.files;
            uploadRequestId = '';
            syncDropzoneDisplay();
        });
    }

    function bind(root) {
        if (root.dataset.bound === 'true') return;
        root.dataset.bound = 'true';
        root.addEventListener('click', event => {
            const target = event.target.closest('button[data-transcription-action]');
            if (!target?.disabled && target) dispatch(() => click(target.dataset.transcriptionAction, target.dataset.value));
        });
        get('upload').addEventListener('submit', event => { event.preventDefault(); dispatch(upload); });
        get('upload').addEventListener('change', () => { uploadRequestId = ''; syncDropzoneDisplay(); });
        get('job-filter').addEventListener('submit', event => { event.preventDefault(); dispatch(() => loadJobs(1)); });
        get('term-filter').addEventListener('submit', event => {
            event.preventDefault();
            dispatch(() => loadDictionary(dictionaryView || 'dictionary', 1));
        });
        get('segment-filter').addEventListener('submit', event => {
            event.preventDefault();
            if (currentJob) dispatch(() => loadDetail(currentJob.id, 1));
        });
        get('edit').addEventListener('submit', event => { event.preventDefault(); dispatch(save); });
        get('edit').elements.namedItem('scope').addEventListener('change', updateTermFields);
        bindDropzone();
    }

    function suspend() {
        generation++;
        listRequest++;
        dictionaryRequest++;
        detailRequest++;
        capabilityRequest++;
        clearInterval(timer);
        owner = '';
        uploading = false;
        enabled = false;
        starting = false;
        dictionaryView = '';
        dictionaryPage = 1;
        uploadRequestId = '';
        rows = [];
        segmentRows = [];
        if (!get('view') || !get('edit')) return;
        resetDetail();
        for (const id of ['jobs', 'segments', 'terms', 'job-pages', 'segment-pages', 'term-pages', 'job-status']) get(id)?.replaceChildren();
        get('detail-title').textContent = '任务详情';
        for (const id of ['upload', 'job-filter', 'segment-filter', 'term-filter']) get(id)?.reset();
        syncUpload();
        const capability = get('capability');
        if (capability) {
            delete capability.dataset.capabilityState;
            capability.textContent = '正在检查语音服务…';
        }
        syncDropzoneDisplay();
        setSummary('list-summary', '0 个任务');
        setSummary('dict-summary', '0 条词条');
        syncDictionaryTabs('');
    }

    async function open({ jobId } = {}) {
        const root = get('view');
        if (!root) throw new Error('转写工作台没有加载，请刷新应用中心。');
        if (!confirmLeaveEdit()) return false;
        suspend();
        owner = userId();
        const token = generation;
        await ensureModernLayout(root, token);
        if (token !== generation || owner !== userId()) return;
        bind(root);
        setView('list');
        window.Pivot.moduleApi('workspaces.apps').setStoredAppsActiveApp('transcription');
        Array.from(root.parentElement.children).forEach(item => {
            if (item.id?.endsWith('-view')) item.classList.toggle('hidden', item !== root);
        });
        document.getElementById('apps-back-btn')?.classList.remove('hidden');
        window.Pivot.moduleApi('workspaces.apps').setAppsTitle('音视频转写', '上传音视频，按时间回听和修订，导出文字或字幕。');
        await Promise.all([loadCapabilities(), loadJobs(1)]);
        if (token !== generation || !visible()) return;
        timer = setInterval(async () => {
            if (owner !== userId()) { suspend(); return; }
            if (!visible() || document.hidden || polling || currentSegment) return;
            polling = true;
            try {
                if (view === 'list' && starting) await loadCapabilities();
                if (token !== generation) return;
                if (view === 'list' && rows.some(active)) await loadJobs();
                if (view === 'detail' && active(currentJob)) await loadDetail(currentJob.id);
            } catch (_error) { /* 用户可手动刷新。 */ }
            finally { polling = false; }
        }, 3500);
        if (jobId) await openDetail(jobId);
    }

    window.addEventListener('beforeunload', event => {
        if (hasDraft() || saving) {
            event.preventDefault();
            event.returnValue = true;
        }
    });
    window.Pivot.exposeModule('apps.transcription', { open, suspend, leave });
})();
