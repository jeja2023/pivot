import { scene } from './sandbox-model-construction.mjs';

const el = id => document.getElementById(id);
const stages = ['首帧', '中帧', '尾帧'];
const labels = {
    first: '首帧', middle: '中帧', last: '尾帧', all: '多帧',
    exposure: '曝光', composition: '构图', focus: '焦点', character: '人物', continuity: '连贯性', material: '材质',
    critical: '优先处理', warning: '建议调整', notice: '关注'
};

function enlarge(rows, index, origin) {
    const modal = el('tour-player'), display = el('tour-display'), close = el('tour-stop');
    if (!modal.hidden) return;
    const siblings = Array.from(document.querySelectorAll('body > header,body > main,body > footer'));
    const prior = close.textContent;
    const render = () => {
        el('tour-progress').textContent = stages[index] + (rows.length === 2 ? ' · 原版与调整后' : ' · 原版');
        const figures = rows.map(row => {
            const image = document.createElement('img');
            image.alt = (row.result ? '调整后' : '原版') + stages[index];
            image.src = row.frames[index];
            image.tabIndex = 0;
            image.setAttribute('role', 'button');
            image.setAttribute('aria-label', image.alt + '，切换放大');
            image.setAttribute('aria-pressed', 'false');
            image.onclick = () => {
                const zoom = image.getAttribute('aria-pressed') !== 'true';
                for (const shot of figures) shot.setAttribute('aria-pressed', String(zoom));
            };
            image.onkeydown = event => {
                if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); image.click(); }
            };
            return image;
        });
        display.replaceChildren(...figures);
    };
    const navigate = delta => { index = (index + delta + 3) % 3; render(); };
    const finish = () => {
        window.removeEventListener('keydown', keys, true);
        close.removeEventListener('click', finish);
        close.textContent = prior;
        modal.classList.remove('inspection-mode');
        el('inspection-nav').hidden = modal.hidden = true;
        el('tour-meter').hidden = false;
        display.classList.remove('inspection-enlarged');
        display.replaceChildren();
        siblings.forEach(node => { node.inert = false; });
        el('inspection-prev').onclick = el('inspection-next').onclick = null;
        origin.focus();
    };
    const keys = event => {
        if (!['Escape', 'Tab', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.key === 'Escape') return finish();
        if (event.key === 'Tab') {
            const buttons = [close, ...display.children, el('inspection-prev'), el('inspection-next')];
            return buttons[(buttons.indexOf(document.activeElement) + (event.shiftKey ? buttons.length - 1 : 1)) % buttons.length].focus();
        }
        navigate(event.key === 'ArrowRight' ? 1 : -1);
    };
    el('inspection-prev').onclick = () => navigate(-1);
    el('inspection-next').onclick = () => navigate(1);
    window.addEventListener('keydown', keys, true);
    close.addEventListener('click', finish);
    close.textContent = '关闭对比';
    modal.classList.add('inspection-mode');
    el('tour-meter').hidden = true;
    display.classList.add('inspection-enlarged');
    render();
    modal.hidden = el('inspection-nav').hidden = false;
    siblings.forEach(node => { node.inert = true; });
    close.focus();
}

// 使用相同网格采样各帧的显示亮度。不把低亮度的夜景或静止的镜头直接判定为错误。
export function inspectPixels(pixels, width, height) {
    const values = new Uint8Array(96 * 54);
    let total = 0, squares = 0, dark = 0, bright = 0;
    for (let i = 0; i < values.length; i++) {
        const x = Math.floor(((i % 96) + 0.5) * width / 96);
        const y = Math.floor((Math.floor(i / 96) + 0.5) * height / 54);
        const offset = 4 * (y * width + x);
        const v = Math.round(0.2126 * pixels[offset] + 0.7152 * pixels[offset + 1] + 0.0722 * pixels[offset + 2]);
        values[i] = v;
        total += v;
        squares += v * v;
        if (v <= 5) dark++;
        if (v >= 250) bright++;
    }
    const mean = total / values.length;
    return { values, mean: Math.round(mean), contrast: Math.sqrt(Math.max(0, squares / values.length - mean ** 2)),
        dark: Math.round(dark * 100 / values.length), bright: Math.round(bright * 100 / values.length) };
}

export function diagnostics(samples) {
    const warnings = [];
    for (const [i, sample] of samples.entries()) {
        if (sample.dark > 40) warnings.push(stages[i] + '近黑区域较多');
        if (sample.bright > 30) warnings.push(stages[i] + '高光可能溢出');
        if (sample.contrast < 6) warnings.push(stages[i] + '对比度低，请检查镜头遮挡');
        if (i > 0) {
            const prev = samples[i - 1];
            if (Math.abs(prev.mean - sample.mean) > 85) warnings.push(stages[i - 1] + '至' + stages[i] + '亮度变化较大');
            if (prev.values.every((v, k) => Math.abs(v - sample.values[k]) < 2)) warnings.push(stages[i - 1] + '与' + stages[i] + '画面接近静止');
        }
    }
    return warnings;
}

export function inspectionPanel({ current, review, suggest, deliver, status }) {
    const select = el('inspection-result'), report = el('inspection-report'), output = el('film-feedback');
    const cards = [];
    let context;
    let position = 0, original = false;
    const view = el('inspection-view'), image = el('inspection-image'), before = el('inspection-before');
    function hideView() {
        view.hidden = true;
        image.removeAttribute('src');
        el('inspection-view-again').hidden = false;
    }
    function display() {
        const selected = cards[select.selectedIndex];
        if (!valid() || !selected) return;
        const item = original ? cards[0] : selected;
        before.hidden = !selected.result;
        before.textContent = original ? '查看调整后' : '查看原版';
        image.alt = (item.result ? '方案 ' + select.selectedIndex : '原版') + ' · ' + stages[position];
        image.src = item.frames[position];
        el('inspection-caption').textContent = '试拍 · ' + image.alt;
        for (const button of el('inspection-positions').querySelectorAll('[data-shot]')) {
            button.setAttribute('aria-pressed', String(Number(button.dataset.shot) === position));
        }
        el('inspection-view-again').hidden = true;
        view.hidden = false;
    }
    for (const button of el('inspection-positions').querySelectorAll('[data-shot]')) {
        button.onclick = () => { position = Number(button.dataset.shot); display(); };
    }
    before.onclick = () => { original = !original; display(); };
    el('inspection-zoom').onclick = () => {
        const item = cards[select.selectedIndex];
        if (item && valid()) enlarge(item.result ? [cards[0], item] : [item], position, el('inspection-zoom'));
    };
    el('inspection-back').onclick = () => { hideView(); el('viewport').querySelector('canvas').focus(); };
    el('inspection-view-again').onclick = display;
    el('inspection-panel').ontoggle = () => { if (!el('inspection-panel').open) hideView(); };
    function clear() {
        hideView();
        position = 0;
        original = false;
        context = null;
        cards.length = 0;
        select.replaceChildren();
        el('inspection-stills').replaceChildren();
        el('inspection-findings').replaceChildren();
        el('inspection-stats').textContent = output.textContent = '';
        output.hidden = report.hidden = true;
    }
    function valid() {
        const data = current();
        return context && !data.dirty && !data.restricted && !data.proposal
            && data.version === context.version && data.model === context.model
            && data.project?.id === context.id && data.project?.revision === context.revision;
    }
    function update(locked, changed) {
        const { model, project, restricted, proposal, dirty, source } = current();
        el('inspection-panel').hidden = !model;
        // 首个本地网格替换参数场景时，文件已挂载，旧项目引用稍后才清空。
        if (!model) {
            if (context) clear();
            return;
        }
        const reason = restricted ? '请先隐藏受控资产和地形，保存后再检查。' : !source ? '请先显示场景对象。'
            : proposal ? '请先处理助手中的建议。' : changed || dirty || !project ? '请先应用路线并保存项目。' : '';
        el('inspection-scope').textContent = reason || '第 ' + project.revision + ' 版 · '
            + (model.tour ? '使用已保存的路线与机位' : '未设路线，将以 6 秒自动环绕试拍，不写入项目');
        el('inspection-controls').disabled = locked || !!reason;
        if (context && (changed || dirty || dataChanged(project))) clear();
        if (context) report.hidden = !cards.length || !valid();
        if (report.hidden || el('inspector-drawer').dataset.open !== 'true') hideView();
    }
    function dataChanged(project) {
        return current().version !== context.version || project?.id !== context.id || project?.revision !== context.revision;
    }
    function show() {
        const item = cards[select.selectedIndex];
        if (!item || !valid()) return;
        original = false;
        display();
        report.hidden = false;
        const rows = item === cards[0] ? [item] : [cards[0], item];
        const stills = el('inspection-stills');
        stills.replaceChildren();
        for (const row of rows) for (const [i, src] of row.frames.entries()) {
            const figure = document.createElement('figure');
            const thumb = document.createElement('img'), caption = document.createElement('figcaption');
            thumb.alt = caption.textContent = (row.result ? '调整后' : '原版') + ' · ' + stages[i];
            thumb.src = src;
            const zoom = document.createElement('button');
            zoom.type = 'button';
            zoom.className = 'btn-secondary';
            zoom.setAttribute('aria-label', '放大对比' + thumb.alt);
            zoom.onclick = () => enlarge(rows, i, zoom);
            zoom.append(thumb);
            figure.append(zoom, caption);
            stills.append(figure);
        }
        const metrics = item.samples.map((m, i) => stages[i] + ' · 亮度 ' + m.mean + ' / 255 · 近黑 ' + m.dark + '% · 近白 ' + m.bright + '%');
        const warnings = diagnostics(item.samples);
        el('inspection-stats').textContent = [...metrics, warnings.length ? '请复核：' + warnings.join('、') : '采样未发现明显亮度或静止异常。'].join('\n');
        const feedback = item.review;
        output.textContent = feedback ? '第 ' + context.revision + ' 版 · 第 ' + (select.selectedIndex + 1) + ' 轮检查\n' + feedback.answer
            : item.result ? '已按建议重拍，尚未由 AI 复检。\n' + item.result.answer : '已完成本机取样。';
        output.hidden = false;
        const list = el('inspection-findings');
        list.replaceChildren();
        for (const entry of feedback?.findings || []) {
            const li = document.createElement('li');
            li.textContent = [labels[entry.severity], labels[entry.frame], labels[entry.category], entry.detail].join(' · ');
            list.append(li);
        }
        el('inspection-use').hidden = !item.result;
        el('inspection-deliver').hidden = !!item.result;
    }
    function add(card) {
        cards.push(card);
        select.add(new Option(card.result ? '方案 ' + (cards.length - 1) + ' · 累计 ' + card.result.patch.operationCount + ' 步' : '原版 · 已保存场景', cards.length - 1));
        select.selectedIndex = cards.length - 1;
        show();
    }
    async function run({ signal, images, ai, capture, progress }) {
        const { project, version, model, source } = current();
        const rounds = ai ? Number(el('inspection-rounds').value) : 0;
        const goal = el('inspection-goal').value;
        clear();
        context = { version, model, id: project.id, revision: project.revision };
        const ensureActive = () => {
            if (signal.aborted || source !== current().source || !valid()) throw new Error('检查已停止或项目已变化，请重新开始。');
        };
        let prior = null;
        for (let step = 0; step <= rounds; step++) {
            ensureActive();
            const candidate = prior?.preview.parameters || model;
            progress(step ? '正在重拍方案 ' + step : '正在采集原版画面');
            const samples = [];
            const frames = await capture(candidate, ctx => {
                const { width, height } = ctx.canvas;
                samples.push(inspectPixels(ctx.getImageData(0, 0, width, height).data, width, height));
            });
            ensureActive();
            if (cards.some(row => row.frames.every((frame, i) => frame === frames[i]))) {
                status('三帧与已有结果相同，已停止优化。可查看保留的方案。');
                return;
            }
            const card = { result: prior, frames, samples };
            add(card);
            if (step === rounds) break;
            progress('等待确认和视觉检查 · 第 ' + (step + 1) + ' / ' + rounds + ' 轮');
            const result = await review({ projectId: project.id, baseRevision: project.revision, goal,
                references: images, frames, round: step + 1,
                ...(prior ? { originalFrames: cards[0].frames, pendingPatch: prior.patch } : {}) }, signal);
            ensureActive();
            if (result.revision !== project.revision || result.round && result.round !== step + 1) {
                throw new Error('本轮结果已过期，请重新检查。');
            }
            card.review = result;
            show();
            if (!result.patch) break;
            if (result.patch.baseRevision !== project.revision || !result.preview?.parameters) throw new Error('优化建议缺少有效预览，请重试。');
            scene.validate(result.preview.parameters);
            prior = result;
        }
        status(cards.length > 1 ? '已完成试拍，可选择方案对比，确认后才保存。' : '已完成画面检查，请查看结果。');
    }
    select.onchange = show;
    el('inspection-use').onclick = async () => {
        const result = cards[select.selectedIndex]?.result;
        if (!result || !valid() || current().locked) return;
        try { await suggest(result, context.version); }
        catch (error) { status(error.message, true); }
    };
    el('inspection-deliver').onclick = () => deliver(position);
    el('inspection-clear').onclick = () => { clear(); el('film-references').value = ''; };
    el('film-references').onchange = clear;
    el('inspection-goal').onchange = clear;
    window.addEventListener('pagehide', clear, { once: true });
    return { update, run, clear, hideView };
}
