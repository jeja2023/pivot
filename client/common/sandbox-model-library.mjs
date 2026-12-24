import { policy } from './sandbox-model-budget.mjs';
import { cameraSnapshot } from './sandbox-model-still.mjs';
import { scene } from './sandbox-model-construction.mjs';

const el = id => document.getElementById(id);
const states = { queued: '排队中', running: '渲染中', failed: '失败', cancelled: '已取消', completed: '已完成', expired: '已过期' };
const labels = { cancel: '取消任务', retry: '重试', download: '下载静帧' };
const textures = { albedo: '底色', normal: '法线', roughness: '粗糙度', metalness: '金属度', ao: '环境遮蔽', emissive: '自发光' };

export function library({ send, action, append, current, camera, controls, status }) {
    const pending = new Map();
    let ticket = 0, capabilities = {}, catalog = [], jobs = [], task, timer, submitting = false;
    let assetPage = 1, jobPage = 1, catalogTicket = 0, jobTicket = 0, requestId;
    const select = el('asset-select'), history = el('job-select');
    const queue = el('queue-panel'), assets = el('asset-panel');
    const format = el('queue-format'), high = el('queue-high');
    let devices, projectId;
    function rpc(op, input, signal) {
        const id = ++ticket;
        return new Promise((resolve, reject) => {
            const done = (value, error) => {
                clearTimeout(timeout);
                signal?.removeEventListener('abort', abort);
                pending.delete(id);
                if (error) reject(new Error(error));
                else resolve(value);
            };
            const abort = () => {
                send('abort-resource', { ticket: id });
                done(null, '操作已取消或超时，请刷新后重试。');
            };
            const timeout = setTimeout(abort, op === 'review' ? 180000 : 60000);
            if (signal?.aborted) return abort();
            signal?.addEventListener('abort', abort, { once: true });
            pending.set(id, done);
            send('resource', { ticket: id, op, input });
        });
    }
    function syncDevices() {
        const model = current().model;
        const visible = model ? scene.visible(model) : [];
        const canHigh = !visible.some(scene.piece) && visible.some(item => item.type === 'AssetRef');
        high.disabled = !canHigh || !devices?.high || format.value === 'exr' && !devices.highExr;
        if (high.disabled) high.checked = false;
        format.options[1].disabled = !devices?.exr || high.checked && !devices.highExr;
        if (format.options[1].disabled) format.value = 'png';
        el('queue-submit').disabled = !devices?.workers || !visible.length;
        const tour = model?.tour;
        el('queue-film').hidden = !devices?.movie;
        const canFilm = !!tour?.points.length && visible.length && (!high.checked || devices?.highMovie) && !current().routeChanged;
        el('queue-film-submit').disabled = !devices?.movie || !canFilm;
        el('queue-film-info').textContent = canFilm
            ? '使用已保存路线 · ' + tour.height + 'p · ' + tour.fps + ' 帧/秒 · ' + tour.seconds + ' 秒 · 无声 MP4'
            : '请应用并保存至少两个机位，显示模型，确认设备可用并核对高模选项。';
        el('queue-submit').textContent = current().dirty ? '请先保存项目' : !visible.length ? '请先显示构件' : '提交服务器渲染';
    }
    high.onchange = format.onchange = syncDevices;
    function clearJobs() {
        clearTimeout(timer);
        jobTicket++;
        jobs = [];
        devices = null;
        history.replaceChildren();
        describeJob();
        syncDevices();
    }
    function update(locked) {
        const { model, project, dirty } = current();
        const active = !!model;
        assets.hidden = !active || !capabilities.assets;
        queue.hidden = !active || !capabilities.renderQueue || !project;
        el('asset-controls').disabled = locked;
        el('queue-settings').disabled = locked || dirty || submitting;
        const nextId = queue.hidden ? null : project.id;
        if (projectId !== nextId) {
            projectId = nextId;
            requestId = null;
            clearJobs();
            if (nextId && queue.open) void refresh(1);
        }
        if (assets.hidden && assets.open) assets.open = false;
        if (!queue.hidden) syncDevices();
    }
    function describe() {
        const row = catalog[select.selectedIndex];
        el('asset-add').disabled = !row;
        el('asset-source').textContent = row ? [row.source, row.license, Math.ceil(row.bytes / 1024) + ' KiB',
            row.high && '含高模', row.textures.map(slot => textures[slot]).join('、')].filter(Boolean).join(' · ') : '本页无可用资产，请刷新目录或联系管理员授权。';
    }
    async function loadCatalog(page) {
        const id = ++catalogTicket;
        catalog = [];
        select.replaceChildren();
        el('assets-prev').disabled = el('assets-next').disabled = true;
        el('asset-source').textContent = '正在读取授权目录…';
        el('asset-add').disabled = true;
        try {
            const result = await rpc('catalog', { page });
            if (id !== catalogTicket || assets.hidden || !assets.open) return;
            assetPage = page;
            catalog = result.rows;
            select.replaceChildren(...catalog.map(row => new Option((row.type === 'Terrain' ? '地形 · ' : '') + row.name + ' · 第 ' + row.version + ' 版')));
            el('assets-prev').disabled = page <= 1;
            el('assets-next').disabled = !result.more;
            describe();
        } catch (error) {
            if (id === catalogTicket) el('asset-source').textContent = error.message;
        }
    }
    function describeJob() {
        const job = jobs[history.selectedIndex];
        const button = el('job-action');
        task = null;
        if (job) {
            if (job.status === 'completed') task = 'download';
            else if (['queued', 'running'].includes(job.status)) task = 'cancel';
            else if (['failed', 'cancelled'].includes(job.status) && job.attempts < 3) task = 'retry';
        }
        button.hidden = !task;
        button.textContent = task === 'download' && job.format === 'mp4' ? '下载视频' : labels[task] || '';
        el('job-detail').textContent = job ? [job.resolution, job.frame != null && '第 ' + (job.frame + 1) + ' 帧',
            job.samples + ' 次采样', job.high && '高模', '已运行 ' + job.attempts + ' 次',
            job.stage, job.reason, job.expiresAt && '到期 ' + new Date(job.expiresAt).toLocaleString('zh-CN')].filter(Boolean).join(' · ') : '还没有渲染记录。';
    }
    async function refresh(page = jobPage) {
        clearTimeout(timer);
        if (queue.hidden || !queue.open) return;
        const id = ++jobTicket;
        if (!devices) el('queue-health').textContent = '正在查询服务器和队列…';
        try {
            const result = await rpc('jobs', { projectId: current().project.id, page });
            if (id !== jobTicket || queue.hidden || !queue.open) return;
            jobPage = page;
            el('queue-health').textContent = result.workers ? '在线 GPU 工作进程 ' + result.workers + ' 个' : '无在线 GPU，请联系管理员或稍后刷新。';
            devices = result;
            syncDevices();
            const old = history.value;
            jobs = result.rows;
            history.replaceChildren(...jobs.map(row => new Option(states[row.status] + ' · 第 ' + row.revision + ' 版 · '
                + row.format.toUpperCase() + ' · ' + row.id.slice(0, 6), row.id)));
            if (jobs.some(job => job.id === old)) history.value = old;
            el('jobs-prev').disabled = page <= 1;
            el('jobs-next').disabled = !result.more;
            describeJob();
            if (jobs.some(job => ['queued', 'running'].includes(job.status))) timer = setTimeout(() => refresh(), 4000);
        } catch (error) {
            if (id === jobTicket) {
                clearJobs();
                el('job-detail').textContent = '未取得任务状态，请刷新进度。';
                el('queue-health').textContent = error.message;
            }
        }
    }
    select.onchange = describe;
    history.onchange = describeJob;
    assets.ontoggle = () => {
        if (assets.open) void loadCatalog(1);
        else {
            catalogTicket++;
            catalog = [];
            select.replaceChildren();
            el('asset-source').textContent = '';
        }
    };
    queue.ontoggle = () => { if (queue.open) void refresh(1); else clearJobs(); };
    action('assets-prev', () => loadCatalog(assetPage - 1));
    action('assets-next', () => loadCatalog(assetPage + 1));
    action('assets-refresh', () => loadCatalog(assetPage));
    action('jobs-prev', () => refresh(jobPage - 1));
    action('jobs-next', () => refresh(jobPage + 1));
    action('jobs-refresh', () => refresh());
    action('asset-add', async () => {
        const { assetId, version, digest, type, name } = catalog[select.selectedIndex];
        await append({ assetId, version, digest, type, name });
    });
    const resolution = el('queue-resolution');
    resolution.replaceChildren(...policy.resolutions.map(v => new Option(v.replace('x', ' × '), v)));
    resolution.onchange = () => el('queue-samples').replaceChildren(...policy.sampleOptions({
        cycles: true, maxResolution: '3840x2160', maxSamples: 512
    }, resolution.value, 'cycles').map(n => new Option(n + ' 次', String(n))));
    resolution.onchange();
    async function submit(movie) {
        const { project, model, dirty } = current();
        if (submitting || dirty || !project || movie && current().routeChanged
            || el(movie ? 'queue-film-submit' : 'queue-submit').disabled || queue.hidden) return;
        const still = { format: el('queue-format').value, resolution: resolution.value, samples: Number(el('queue-samples').value),
            lighting: model.light.preset, engine: 'cycles', denoiser: 'none', camera: cameraSnapshot(camera, controls) };
        const settings = movie ? { movie: { format: 'mp4', resolution: model.tour.height * 16 / 9 + 'x' + model.tour.height,
            fps: model.tour.fps, seconds: model.tour.seconds, samples: Number(el('queue-film-samples').value) } } : { still };
        return enqueue(project, { ...settings, high: el('queue-high').checked });
    }
    async function enqueue(project, settings) {
        const input = { projectId: project.id, revision: project.revision, settings };
        const fingerprint = JSON.stringify(input);
        if (requestId?.fingerprint !== fingerprint) requestId = { fingerprint, id: Array.from(crypto.getRandomValues(new Uint32Array(5))).join('_') };
        submitting = true;
        el('queue-settings').disabled = true;
        try {
            const result = await rpc('submit', { ...input, id: requestId.id });
            requestId = null;
            if (result) {
                status('已提交服务器渲染，可在队列中查看。');
                history.value = '';
                queue.open = true;
                queue.scrollIntoView({ block: 'nearest' });
            }
        } finally {
            submitting = false;
            current().update();
            await refresh(1);
        }
    }
    async function deliver(settings) {
        const { project, dirty, routeChanged } = current();
        if (submitting || !project || queue.hidden || dirty || routeChanged) throw new Error('请检查项目版本、队列和保存状态。');
        const ready = await rpc('jobs', { projectId: project.id, page: 1 });
        if (project !== current().project || current().dirty || current().routeChanged || submitting || queue.hidden) {
            throw new Error('项目已变化，请重新选择输出。');
        }
        if (!ready.workers || settings.movie && !ready.movie || settings.still?.format === 'exr' && !ready.exr) {
            throw new Error('没有支持此格式的在线 GPU，请检查设备或选择本机出片。');
        }
        return enqueue(project, settings);
    }
    action('queue-submit', () => submit(false));
    action('queue-film-submit', () => submit(true));
    action('job-action', async () => {
        if (!task || queue.hidden || !queue.open) return;
        el('job-action').disabled = true;
        try { await rpc(task, { projectId: current().project.id, id: history.value, digest: jobs[history.selectedIndex]?.digest,
            format: jobs[history.selectedIndex]?.format }); }
        finally { el('job-action').disabled = false; await refresh(); }
    });
    window.addEventListener('pagehide', () => {
        clearTimeout(timer);
        jobTicket++;
        catalogTicket++;
        for (const done of pending.values()) done(null, '已离开项目。');
    }, { once: true });
    return { rpc, update, deliver, receive(data) {
        if (data.type === 'studio-resource') pending.get(data.ticket)?.(data.value, data.error);
        if (data.type === 'studio-connection') { capabilities = data; current().update(); }
    } };
}
