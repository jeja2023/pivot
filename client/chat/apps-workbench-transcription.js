(function () {
    const API = '/api/apps/transcription';
    const LAYOUT_VERSION = '2';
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
    let requestId = 0;
    let currentJob;
    let currentSegment;
    let rows = [];
    let segmentRows = [];
    let segmentsPage = 1;
    let jobsPage = 1;
    let dictionaryView = '';
    let player;
    let playbackEnd;
    let polling = false;
    let uploadRequestId = '';

    // 生产环境若服务端仍缓存旧版工作区模板，客户端打开时自动升级至新版双栏骨架。
    const WORKBENCH_MARKUP = `
        <section id="transcription-list" class="doc-tool-layout transcription-list-layout" aria-label="音视频转写任务">
            <aside class="workspace-panel doc-tool-sidebar transcription-sidebar" aria-label="新建转写任务配置">
                <div class="transcription-sidebar-head">
                    <div class="transcription-sidebar-title">
                        <span class="transcription-brand-dot" aria-hidden="true">
                            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <path d="M2 10v4"></path><path d="M6 6v12"></path><path d="M10 3v18"></path>
                                <path d="M14 8v8"></path><path d="M18 5v14"></path><path d="M22 10v4"></path>
                            </svg>
                        </span>
                        <h4>新建转写任务</h4>
                    </div>
                    <p>上传录音或视频，自动分段识别并支持按时间轴回听修订。</p>
                </div>
                <form id="transcription-upload" class="doc-tool-form transcription-upload-form" aria-label="创建转写任务">
                    <div class="doc-tool-field doc-tool-field-wide">
                        <span id="transcription-file-label">音频或视频</span>
                        <label id="transcription-dropzone" class="transcription-dropzone">
                            <input id="transcription-file-input" class="transcription-file-input" type="file" name="file" required
                                aria-labelledby="transcription-file-label"
                                accept=".wav,.mp3,.m4a,.aac,.ogg,.flac,.mp4,.mov,.m4v,.webm,.mkv,.avi">
                            <span class="transcription-dropzone-icon" aria-hidden="true">
                                <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                                    <polyline points="17 8 12 3 7 8"></polyline>
                                    <line x1="12" y1="3" x2="12" y2="15"></line>
                                </svg>
                            </span>
                            <span id="transcription-file-title" class="transcription-dropzone-title">点击选择或拖放音视频文件</span>
                            <span id="transcription-file-meta" class="transcription-dropzone-meta">支持 MP3、WAV、M4A、MP4、MOV 等格式</span>
                        </label>
                    </div>
                    <label class="doc-tool-field doc-tool-field-wide">
                        <span>识别语言</span>
                        <select name="language" class="form-input" required></select>
                    </label>
                    <label class="doc-tool-field doc-tool-field-wide">
                        <span>项目词表</span>
                        <input name="project" class="form-input" type="text" maxlength="60" placeholder="可选，复用同名项目词表">
                    </label>
                    <div class="doc-tool-actions transcription-upload-actions">
                        <button id="transcription-submit" class="btn-primary" type="submit" disabled>开始转写</button>
                    </div>
                </form>
                <p id="transcription-capability" class="transcription-capability-card" role="status">正在检查语音服务…</p>
                <div class="transcription-dict-entry">
                    <div class="transcription-dict-entry-text">
                        <strong>纠错词表</strong>
                        <p>沉淀个人与项目常用词，自动提示后续转写修订。</p>
                    </div>
                    <button class="btn-secondary transcription-dict-entry-btn" type="button" data-transcription-action="dictionary">管理纠错词表</button>
                </div>
            </aside>
            <main class="workspace-panel doc-tool-main transcription-main">
                <div class="workspace-toolbar doc-tool-toolbar transcription-main-toolbar">
                    <div class="transcription-toolbar-heading">
                        <h4>转写任务列表</h4>
                        <span id="transcription-list-summary" class="transcription-summary-tag">0 个任务</span>
                    </div>
                    <form id="transcription-job-filter" class="transcription-filter-bar" aria-label="筛选转写任务">
                        <input class="form-input transcription-search-input" name="search" type="search" aria-label="搜索文件名或项目" placeholder="搜索文件名或项目" maxlength="120">
                        <select class="form-input transcription-status-select" name="status" aria-label="任务状态">
                            <option value="">全部状态</option><option value="queued">排队中</option><option value="processing">处理中</option>
                            <option value="completed">已完成</option><option value="partial">部分完成</option><option value="failed">失败</option><option value="cancelled">已取消</option>
                        </select>
                        <button class="btn-secondary" type="submit">查询</button>
                        <button class="btn-secondary" type="button" data-transcription-action="refresh">刷新</button>
                    </form>
                </div>
                <div class="table-container workspace-table-wrap transcription-table-wrap">
                    <table class="data-table compact-table doc-tool-table transcription-job-table" aria-label="转写任务">
                        <thead>
                            <tr>
                                <th scope="col" class="transcription-col-index text-center">序号</th>
                                <th scope="col" class="transcription-col-file">文件</th>
                                <th scope="col" class="transcription-col-status text-center">状态</th>
                                <th scope="col" class="transcription-col-progress text-center">进度</th>
                                <th scope="col" class="transcription-col-time">更新时间</th>
                                <th scope="col" class="transcription-col-actions text-center">操作</th>
                            </tr>
                        </thead>
                        <tbody id="transcription-jobs"></tbody>
                    </table>
                </div>
                <div id="transcription-job-pages" class="workspace-pagination transcription-pagination"></div>
            </main>
        </section>
        <section id="transcription-detail" class="workspace-panel transcription-subpanel hidden" aria-labelledby="transcription-detail-title">
            <div class="workspace-section-head transcription-panel-head">
                <div class="transcription-panel-title-group">
                    <h3 id="transcription-detail-title" tabindex="-1">任务详情</h3>
                    <div id="transcription-job-status" class="transcription-status-pills" role="status"></div>
                </div>
                <div class="transcription-panel-head-actions">
                    <button class="btn-secondary" type="button" data-transcription-action="list">返回任务</button>
                </div>
            </div>
            <div id="transcription-playback" class="transcription-playback-bar hidden"></div>
            <form id="transcription-segment-filter" class="workspace-toolbar transcription-detail-toolbar" aria-label="搜索转写文本">
                <div class="transcription-filter-group">
                    <input class="form-input transcription-search-input" name="search" type="search" aria-label="搜索原话与修订稿" placeholder="搜索原话与修订稿" maxlength="120">
                    <label class="transcription-checkbox-pill"><input name="review" type="checkbox"><span>只看待复核和失败片段</span></label>
                    <button class="btn-secondary" type="submit">查询</button>
                    <button class="btn-secondary" type="button" data-transcription-action="refresh-detail">刷新</button>
                </div>
                <div class="transcription-export-group">
                    <span class="transcription-export-label">导出</span>
                    <button class="btn-secondary" type="button" data-transcription-action="export" data-value="txt">下载 TXT</button>
                    <button class="btn-secondary" type="button" data-transcription-action="export" data-value="srt">下载 SRT</button>
                    <button class="btn-secondary" type="button" data-transcription-action="export" data-value="vtt">下载 VTT</button>
                </div>
            </form>
            <form id="transcription-edit" class="transcription-edit-card hidden" aria-label="修订片段">
                <div class="workspace-section-head transcription-edit-head">
                    <h4 id="transcription-edit-title">修订片段</h4>
                    <button class="btn-secondary" type="button" data-transcription-action="close-edit">关闭修订</button>
                </div>
                <p id="transcription-original" class="transcription-original-box"></p>
                <div id="transcription-suggestions" class="transcription-suggestions"></div>
                <label class="doc-tool-field transcription-edit-textarea-field">
                    <span>修订文字</span>
                    <textarea name="text" class="form-input transcription-edit-textarea" rows="3" maxlength="4000"></textarea>
                </label>
                <div class="workspace-toolbar transcription-edit-footer">
                    <label class="doc-tool-field">
                        <span>纠错用途</span>
                        <select name="scope" class="form-input">
                            <option value="">仅修改本次</option><option value="personal">记住到个人词表</option>
                            <option value="project">记住到当前项目</option><option value="shared">提交当前项目共享审核</option>
                        </select>
                    </label>
                    <label class="doc-tool-field hidden" data-transcription-term-field><span>原错误词</span><input name="wrong" class="form-input" maxlength="40"></label>
                    <label class="doc-tool-field hidden" data-transcription-term-field><span>正确词</span><input name="correct" class="form-input" maxlength="40"></label>
                    <div class="transcription-edit-buttons">
                        <button class="btn-primary" type="submit">保存修订</button>
                        <button class="btn-secondary" type="button" data-transcription-action="history">查看历史修订</button>
                    </div>
                </div>
                <div id="transcription-revisions" class="transcription-revisions"></div>
            </form>
            <div class="table-container workspace-table-wrap transcription-table-wrap">
                <table class="data-table compact-table doc-tool-table transcription-segment-table" aria-label="转写片段">
                    <thead>
                        <tr>
                            <th scope="col" class="transcription-col-seg-time text-center">时间</th>
                            <th scope="col" class="transcription-col-seg-text">文字</th>
                            <th scope="col" class="transcription-col-seg-review text-center">复核</th>
                            <th scope="col" class="transcription-col-seg-actions text-center">操作</th>
                        </tr>
                    </thead>
                    <tbody id="transcription-segments"></tbody>
                </table>
            </div>
            <div id="transcription-segment-pages" class="workspace-pagination transcription-pagination"></div>
        </section>
        <section id="transcription-dictionary" class="workspace-panel transcription-subpanel hidden" aria-labelledby="transcription-dictionary-title">
            <div class="workspace-section-head transcription-panel-head">
                <div class="transcription-panel-title-group">
                    <h3 id="transcription-dictionary-title" tabindex="-1">纠错词表</h3>
                    <p class="transcription-status-line">词条用于后续同语言任务。项目词表在填写相同项目名称时生效。</p>
                </div>
                <div class="transcription-panel-head-actions">
                    <button class="btn-secondary" type="button" data-transcription-action="list">返回任务</button>
                </div>
            </div>
            <div class="workspace-toolbar transcription-dict-tabs">
                <div class="transcription-dict-tab-group">
                    <button class="btn-secondary transcription-tab-btn" type="button" data-transcription-action="dictionary" aria-pressed="false">我的词条</button>
                    <button id="transcription-pending-button" class="btn-secondary transcription-tab-btn hidden" type="button" data-transcription-action="pending" aria-pressed="false">待审核共享词条</button>
                    <button id="transcription-shared-button" class="btn-secondary transcription-tab-btn hidden" type="button" data-transcription-action="shared-list" aria-pressed="false">已共享词条</button>
                </div>
                <span id="transcription-dict-summary" class="transcription-summary-tag">0 条词条</span>
            </div>
            <div class="table-container workspace-table-wrap transcription-table-wrap">
                <table class="data-table compact-table doc-tool-table transcription-dict-table" aria-label="纠错词条">
                    <thead>
                        <tr>
                            <th scope="col" class="transcription-col-index text-center">序号</th>
                            <th scope="col" class="transcription-col-term">原错误词</th>
                            <th scope="col" class="transcription-col-term">正确词</th>
                            <th scope="col" class="transcription-col-scope">适用范围</th>
                            <th scope="col" class="transcription-col-status text-center">状态</th>
                            <th scope="col" class="transcription-col-actions text-center">操作</th>
                        </tr>
                    </thead>
                    <tbody id="transcription-terms"></tbody>
                </table>
            </div>
        </section>
    `;

    function ensureModernLayout(root) {
        if (!root) return;
        root.classList.add('transcription-view');
        if (root.dataset.layoutVersion === LAYOUT_VERSION && root.querySelector('.transcription-dropzone')) return;
        const safeHtml = window.Pivot?.html;
        if (!safeHtml?.setHtml) return;
        safeHtml.setHtml(root, WORKBENCH_MARKUP);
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
        if (job.error) nodes.push(metaPill(job.error, 'is-danger'));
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
        requestId++;
        for (const item of ['list', 'detail', 'dictionary']) get(item).classList.toggle('hidden', item !== next);
        if (next !== 'detail') resetDetail();
    }

    function resetDetail() {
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
        currentSegment = null;
        markEditingRow('');
        const form = get('edit');
        form.reset();
        form.classList.add('hidden');
        get('original').textContent = '';
        get('revisions').replaceChildren();
        get('suggestions').replaceChildren();
    }

    function confirmLeaveEdit() {
        return !currentSegment || value(get('edit'), 'text') === currentSegment.text && !value(get('edit'), 'scope')
            || window.confirm('片段修改尚未保存。确定放弃修改吗？');
    }

    async function loadCapabilities() {
        const token = generation;
        const caps = await json(`${API}/capabilities`);
        if (token !== generation || !visible()) return;
        const select = get('upload').elements.namedItem('language');
        const before = select.value;
        select.replaceChildren(...['auto', 'zh-CN', 'yue-HK'].filter(key => caps.languages.includes(key)).map(key => new Option(languages[key], key)));
        if (caps.languages.includes(before)) select.value = before;
        get('submit').disabled = !caps.available || !caps.languages.length;
        const capabilityEl = get('capability');
        capabilityEl.dataset.capabilityState = caps.available ? 'ready' : 'unavailable';
        capabilityEl.textContent = caps.available
            ? '单个文件最多 256 MB、最长 2 小时。文件和稿件自最近一次更新起保留 30 天。'
            : caps.reason || '请联系管理员启用本机或内网语音服务。';
        get('pending-button').classList.toggle('hidden', !caps.canReview);
        get('shared-button').classList.toggle('hidden', !caps.canReview);
    }

    function filters(form, page) { return new URLSearchParams({ ...Object.fromEntries(new FormData(form)), page }); }

    async function loadJobs(page = jobsPage) {
        const token = ++requestId;
        const data = await json(`${API}/jobs?${filters(get('job-filter'), page)}`);
        if (token !== requestId || view !== 'list' || !visible()) return;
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
        const token = ++requestId;
        const form = get('segment-filter');
        const query = filters(form, page);
        query.set('review', String(form.elements.namedItem('review').checked));
        const base = taskUrl(id);
        const [{ job }, data] = await Promise.all([
            json(base, opening ? { headers: { 'X-Pivot-App-View': 'detail' } } : undefined),
            json(`${base}/segments?${query}`)
        ]);
        if (token !== requestId || view !== 'detail' || !visible()) return;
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
        get('segment-filter').reset();
        get('detail-title').textContent = '任务详情';
        get('job-status').replaceChildren(metaPill('正在加载转写详情…'));
        get('segments').replaceChildren();
        get('segment-pages').replaceChildren();
        await loadDetail(id, 1, true);
        get('detail-title').focus();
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

    async function loadDictionary(target) {
        const token = ++requestId;
        const options = new URLSearchParams({ pending: String(target === 'pending'), shared: String(target === 'shared-list') });
        const data = await json(`${API}/dictionary?${options}`);
        if (token !== requestId || view !== 'dictionary' || !visible()) return;
        dictionaryView = target;
        syncDictionaryTabs(target);
        setSummary('dict-summary', `${data.terms.length} 条词条`);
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
                    String(index + 1),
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
        const form = get('upload');
        const submit = get('submit');
        const token = generation;
        submit.disabled = true;
        submit.textContent = '正在提交…';
        try {
            uploadRequestId ||= uploadId();
            const body = new FormData(form);
            body.set('requestId', uploadRequestId);
            await json(`${API}/jobs`, { method: 'POST', body, timeoutMs: 180000 });
            if (token !== generation || !visible()) return;
            uploadRequestId = '';
            form.elements.namedItem('file').value = '';
            syncDropzoneDisplay();
            get('job-filter').reset();
            await loadJobs(1);
            notify('转写任务已提交。', 'success');
        } finally {
            if (token === generation && visible()) {
                submit.disabled = false;
                submit.textContent = '开始转写';
            }
        }
    }

    async function save() {
        if (!currentSegment || !currentJob) return;
        const token = generation;
        const jobId = currentJob.id;
        const segment = currentSegment;
        const form = get('edit');
        const saveButton = form.querySelector('[type="submit"]');
        const scope = value(form, 'scope');
        const body = { expectedRevision: segment.revision, text: value(form, 'text') };
        if (scope) body.remember = { scope, wrong: value(form, 'wrong'), correct: value(form, 'correct') };
        saveButton.disabled = true;
        try {
            await json(`${taskUrl(jobId)}/segments/${segment.ordinal}`, mutate('PATCH', body));
            if (token !== generation || !visible() || currentJob?.id !== jobId || currentSegment !== segment) return;
            closeEdit();
            await loadDetail(jobId);
            const message = scope === 'shared' ? '已保存修订，词条等待共享审核。' : '片段已保存。';
            notify(message, 'success');
        } finally { saveButton.disabled = false; }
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
            if (!currentJob) return;
            if (player?.error) stopAudio();
            return loadDetail(currentJob.id);
        }
        if (action === 'list') {
            if (!confirmLeaveEdit()) return;
            setView('list');
            return loadJobs();
        }
        if (['dictionary', 'pending', 'shared-list'].includes(action)) {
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
            if ((action === 'disable' || action === 'disabled') && !window.confirm('停用该词条？以后将不再使用该词条。')) return;
            const target = `${API}/dictionary/${encodeURIComponent(argument)}`;
            await api(action === 'disable' ? target : `${target}/review`, action === 'disable' ? mutate('DELETE') : mutate('PUT', { decision: action }));
            if (token === generation && view === 'dictionary' && visible()) return loadDictionary(dictionaryView);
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
        requestId++;
        clearInterval(timer);
        if (!get('view')) return;
        resetDetail();
        owner = '';
        uploadRequestId = '';
        rows = [];
        segmentRows = [];
        for (const id of ['jobs', 'segments', 'terms', 'job-pages', 'segment-pages']) get(id)?.replaceChildren();
        for (const id of ['upload', 'job-filter', 'segment-filter']) get(id)?.reset();
        const submit = get('submit');
        if (submit) {
            submit.disabled = true;
            submit.textContent = '开始转写';
        }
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
        ensureModernLayout(root);
        suspend();
        owner = userId();
        const token = generation;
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
        if (jobId) {
            try { await openDetail(jobId); }
            catch (error) {
                if (token === generation && visible()) setView('list');
                throw error;
            }
        }
        if (token !== generation || !visible()) return;
        timer = setInterval(async () => {
            if (owner !== userId()) { suspend(); return; }
            if (!visible() || document.hidden || polling || currentSegment) return;
            polling = true;
            try {
                if (view === 'list' && rows.some(active)) await loadJobs();
                if (view === 'detail' && active(currentJob)) await loadDetail(currentJob.id);
            } catch (_error) { /* 用户可手动刷新。 */ }
            finally { polling = false; }
        }, 3500);
    }

    window.Pivot.exposeModule('apps.transcription', { open, suspend });
})();
