import { scene } from './sandbox-model-construction.mjs';

const el = id => document.getElementById(id);

async function references() {
    const files = Array.from(el('film-references').files);
    if (!files.length || files.length > 3) throw new Error('请选择 1 至 3 张画质参考图。');
    const out = [];
    for (const file of files) {
        if (!['image/jpeg', 'image/png'].includes(file.type) || file.size > 8 * 1048576) throw new Error('请选择不超过 8 MiB 的 JPEG 或 PNG 文件。');
        const picture = await globalThis.createImageBitmap(file);
        try {
            const ratio = Math.min(1, 1024 / Math.max(picture.width, picture.height));
            const target = document.createElement('canvas');
            target.width = Math.round(picture.width * ratio);
            target.height = Math.round(picture.height * ratio);
            if (Math.min(target.width, target.height) < 128) throw new Error('参考图尺寸过小，请选择较大的图片。');
            target.getContext('2d').drawImage(picture, 0, 0, target.width, target.height);
            out.push(target.toDataURL('image/jpeg', 0.88));
        } finally { picture.close(); }
    }
    return out;
}

export function tourPanel({ camera, controls, status, send, current, applyEdits, applyTour, review, environment, suggest }) {
    const panel = el('tour-panel'), modal = el('tour-player');
    const fields = ['height', 'fps', 'seconds', 'sky'];
    const display = el('tour-display'), stop = el('tour-stop');
    let points = [], running, waiting = false, lastTour, changed = false;
    const read = () => scene.validateTour({ points, height: Number(el('tour-height').value), seconds: Number(el('tour-seconds').value),
        sky: el('tour-sky').value, fps: Number(el('tour-fps').value) });
    function update(locked) {
        const { model, source, restricted } = current();
        el('tour-settings').disabled = locked || !source || !!running || waiting;
        el('tour-export').disabled = restricted;
        el('tour-preview').disabled = restricted;
        el('film-compare').disabled = restricted || !model || !!current().proposal;
        el('film-references').disabled = restricted || !model;
        if (changed || current().dirty || String(current().project?.revision) !== el('film-feedback').dataset.revision) {
            el('film-feedback').hidden = true;
        }
        el('tour-keep').disabled = !model;
        el('tour-record').disabled = points.length >= 24;
        el('tour-remove').disabled = el('tour-orbit').disabled = !points.length;
        el('tour-path').textContent = !source ? '先添加或导入模型。' : restricted ? '请先隐藏受控资产与地形，再制作本地视频。'
            : (points.length ? '自定义路线 · ' + points.length + ' 个机位' : '自动环绕 · 一周') + (changed ? ' · 未应用' : '');
        const height = Number(el('tour-height').value);
        const frames = Number(el('tour-seconds').value) * Number(el('tour-fps').value);
        el('tour-info').textContent = height * 16 / 9 + ' × ' + height + ' · ' + frames + ' 帧 · VP9 无声'
            + (height === 4320 ? '。8K 每帧分 16 块渲染，耗时较长，建议先预览。' : '。')
            + (!model ? '本地文件的路线仅本次有效。' : '');
    }
    const refresh = () => update(current().locked);
    function reset(tour) {
        const value = tour || { points: [], height: 1080, fps: 24, sky: 'day', seconds: 12 };
        points = value.points.slice();
        for (const name of fields) el('tour-' + name).value = value[name];
        changed = false;
        lastTour = tour;
        refresh();
    }
    function edit() { changed = true; refresh(); }
    for (const name of fields) el('tour-' + name).oninput = edit;
    el('tour-record').onclick = () => {
        const vector = v => [v.x, -v.z, v.y];
        if (points.length < 24) points.push({ position: vector(camera.position), target: vector(controls.target), fov: camera.fov });
        edit();
    };
    el('tour-remove').onclick = () => { points.pop(); edit(); };
    el('tour-orbit').onclick = () => { points = []; edit(); };
    el('tour-reset').onclick = () => reset(current().model?.tour);
    el('tour-keep').onclick = async () => {
        try {
            const tour = read();
            await applyEdits();
            await applyTour(tour);
            reset(tour);
            status('漫游路线已应用到画布，点击「保存」可保留到项目。');
        } catch (error) { status(error.message, true); }
    };
    const cancel = () => running?.abort();
    window.addEventListener('pagehide', cancel, { once: true });
    stop.onclick = cancel;
    window.addEventListener('keydown', event => {
        if (!running) return;
        event.stopImmediatePropagation();
        if (event.key === 'Escape') cancel();
        if (event.key === 'Tab') { event.preventDefault(); stop.focus(); }
    }, true);
    async function play(exporting, compare = false) {
        if (running || waiting || current().locked) return;
        const controller = new AbortController();
        running = controller;
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 2 * 60 * 60 * 1000);
        const focus = document.activeElement;
        const siblings = Array.from(document.querySelectorAll('body > header,body > main,body > footer'));
        try {
            const tour = read();
            if (compare && (changed || current().dirty || !current().project || !current().model?.tour)) {
                throw new Error('请先将路线应用到项目，保存所有改动后再检查。');
            }
            const images = compare ? await references() : null;
            await applyEdits();
            const { source, restricted, version, project } = current();
            if (restricted || !source || current().locked) throw new Error('请先完成导入或编辑，并隐藏受控资产和地形。');
            refresh();
            const screen = document.createElement('canvas');
            screen.id = 'tour-screen';
            screen.width = 960;
            screen.height = 540;
            screen.setAttribute('aria-label', '漫游画面');
            display.replaceChildren(screen);
            el('tour-meter').value = 0;
            el('tour-progress').textContent = '正在准备漫游画面…';
            modal.hidden = false;
            siblings.forEach(node => { node.inert = true; });
            stop.focus();
            const { playTour } = await import('./sandbox-model-tour-render.mjs');
            const lightMap = await environment(controller.signal, tour.sky);
            const frames = await playTour({ source, tour, screen, exporting, compare, lightMap, signal: controller.signal,
                progress(i, total, retry) {
                    if (version !== current().version || source !== current().source) cancel();
                    el('tour-meter').value = i / total;
                    el('tour-progress').textContent = (retry ? '重试当前片段' : exporting ? '生成视频' : '预览漫游') + ' · ' + i + ' / ' + total + ' 帧';
                } });
            if (controller.signal.aborted || source !== current().source || version !== current().version) throw new Error('场景已变化。');
            if (compare) {
                el('tour-progress').textContent = '等待确认和视觉模型比对…';
                const result = await review({ frames, references: images, projectId: project.id, baseRevision: project.revision }, controller.signal);
                if (controller.signal.aborted || version !== current().version || result.revision !== current().project?.revision) {
                    throw new Error('场景已有改动，请重新比对。');
                }
                const output = el('film-feedback');
                output.dataset.revision = String(result.revision);
                output.textContent = '第 ' + result.revision + ' 版三帧试拍建议（仍须复核成片）\n' + result.answer;
                output.hidden = false;
                el('film-references').value = '';
                if (result.patch) await suggest(result, version);
                else status('请在漫游视频中查看参考图比对建议。');
            } else if (frames) {
                send('movie', { tour, frames });
                waiting = true;
                status('正在核对视频，请在工作台确认下载。');
            } else status('预览结束。');
        } catch (error) {
            status(timedOut ? '已达到两小时渲染时限，请缩短时长或降低分辨率。' : controller.signal.aborted ? '已停止，原场景和路线均已保留。' :
                /[\u3400-\u9fff]/.test(error.message) ? error.message : '视频生成失败，请检查可用内存、硬件加速及浏览器编码能力。', timedOut || !controller.signal.aborted);
        } finally {
            clearTimeout(timer);
            running = null;
            display.replaceChildren();
            modal.hidden = true;
            siblings.forEach(node => { node.inert = false; });
            refresh();
            focus?.focus();
        }
    }
    el('tour-preview').onclick = () => play(false);
    el('film-references').onchange = () => { el('film-feedback').hidden = true; };
    el('film-compare').onclick = () => play(false, true);
    el('tour-export').onclick = () => play(true);
    reset();
    return {
        update, cancel,
        sync(tour, force) {
            if (force || lastTour !== tour && JSON.stringify(lastTour) !== JSON.stringify(tour)) reset(tour);
        },
        show() { panel.open = true; },
        result(data) {
            waiting = false;
            refresh();
            status(data.error || (data.approved ? '已提交漫游视频下载。' : '已取消下载。'), !!data.error);
        }
    };
}
