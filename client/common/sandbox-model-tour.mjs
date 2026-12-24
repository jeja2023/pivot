import { scene } from './sandbox-model-construction.mjs';
import { storyboard } from './sandbox-model-cinema.mjs';
import { restoreCamera } from './sandbox-model-scene-editor.mjs';
import { inspectionPanel } from './sandbox-model-inspection.mjs';
import { deliveryPanel } from './sandbox-model-delivery.mjs';
import { readWave } from './sandbox-model-dialogue.mjs';

const el = id => document.getElementById(id);

async function references() {
    const files = Array.from(el('film-references').files);
    if (files.length > 3) throw new Error('最多选择 3 张画质参考图。');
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

export function tourPanel({ camera, controls, status, send, current, applyEdits, applyTour, review, environment, suggest, deliver }) {
    const panel = el('tour-panel'), modal = el('tour-player');
    const fields = ['height', 'fps', 'seconds', 'sky'];
    const display = el('tour-display'), stop = el('tour-stop');
    let running, waiting = false, lastTour, changed = false;
    const delivery = deliveryPanel({ current, submit: deliver, status,
        play: choice => play(choice.movie, false, choice.tour, choice.movie ? null : choice) });
    const inspection = inspectionPanel({ current, review, suggest, status, deliver: delivery.open });
    const shots = storyboard(camera, controls, edit, restoreCamera);
    const read = () => scene.validateTour({ ...shots.read(), height: Number(el('tour-height').value), seconds: Number(el('tour-seconds').value),
        sky: el('tour-sky').value, fps: Number(el('tour-fps').value) });
    function update(locked) {
        const { model, source, restricted } = current();
        el('tour-settings').disabled = locked || !source || !!running || waiting || !!current().proposal;
        el('tour-export').disabled = restricted;
        el('tour-preview').disabled = restricted;
        const busy = locked || !!running || waiting;
        inspection.update(busy, changed);
        delivery.update(busy, changed);
        el('tour-keep').disabled = !model;
        el('tour-record').disabled = shots.count >= 24;
        el('tour-remove').disabled = el('tour-orbit').disabled = !shots.count;
        el('tour-path').textContent = !source ? '先添加或导入模型。' : restricted ? '请先隐藏受控资产与地形，再制作本地视频。'
            : (shots.count ? '自定义路线 · ' + shots.count + ' 个机位' : '自动环绕 · 一周') + (changed ? ' · 未应用' : '');
        const height = Number(el('tour-height').value);
        const frames = Number(el('tour-seconds').value) * Number(el('tour-fps').value);
        el('tour-info').textContent = height * 16 / 9 + ' × ' + height + ' · ' + frames + ' 帧 · VP9 ' + (el('tour-voice').files.length ? '含对白' : '无声')
            + (height === 4320 ? '。8K 每帧分 16 块渲染，耗时较长，建议先预览。' : '。')
            + (!model ? '本地文件的路线仅本次有效。' : '');
    }
    const refresh = () => update(current().locked);
    el('tour-voice').onchange = refresh;
    el('voice-clear').onclick = () => { el('tour-voice').value = ''; refresh(); };
    function reset(tour) {
        const value = tour || { points: [], height: 1080, fps: 24, sky: 'day', seconds: 12 };
        for (const name of fields) el('tour-' + name).value = value[name];
        shots.reset(value);
        changed = false;
        lastTour = tour;
        refresh();
    }
    function edit() { changed = true; refresh(); }
    for (const name of fields) el('tour-' + name).oninput = edit;
    el('tour-record').onclick = shots.record;
    el('tour-remove').onclick = shots.remove;
    el('tour-orbit').onclick = shots.orbit;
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
    async function play(exporting, compare = false, draft, still = null) {
        if (running || waiting || current().locked) return;
        if (current().proposal && (!draft || exporting || compare)) return;
        const controller = new AbortController();
        running = controller;
        refresh();
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 2 * 60 * 60 * 1000);
        const focus = document.activeElement;
        let audio, audioUrl;
        const siblings = Array.from(document.querySelectorAll('body > header,body > main,body > footer'));
        try {
            const fallback = { points: [], height: 720, fps: 24, seconds: 6, sky: 'day' };
            const tour = draft ? scene.validateTour(draft) : compare ? current().model?.tour || fallback : read();
            const dialogue = !compare && !still && el('tour-voice').files[0];
            const owner = current().project?.id;
            if (dialogue) {
                const { samples, rate, channels } = await readWave(dialogue);
                if (samples.length > tour.seconds * rate * channels) throw new Error('原声长于视频，请增加漫游时长或移除原声。');
                if (!exporting) {
                    audioUrl = URL.createObjectURL(dialogue);
                    audio = new Audio(audioUrl);
                }
            }
            const initial = current();
            if (compare && (changed || initial.dirty || !initial.project || !initial.model)) {
                throw new Error('请先将路线应用到项目，保存所有改动后再检查。');
            }
            const images = compare === 'ai' ? await references() : [];
            if (controller.signal.aborted) return;
            if (compare && (current().dirty || current().version !== initial.version || current().project !== initial.project
                || current().proposal || changed)) throw new Error('试拍条件已变化，请重新检查。');
            await applyEdits();
            const { source, restricted, version, project } = current();
            if (controller.signal.aborted || project?.id !== owner || restricted || !source || current().locked) {
                throw new Error('请先完成导入或编辑，并隐藏受控资产和地形。');
            }
            refresh();
            const screen = document.createElement('canvas');
            screen.id = 'tour-screen';
            screen.width = still ? still.height * 16 / 9 : 960;
            screen.height = still ? still.height : 540;
            screen.setAttribute('aria-label', '漫游画面');
            display.replaceChildren(screen);
            el('tour-meter').value = 0;
            el('tour-progress').textContent = '正在准备漫游画面…';
            modal.hidden = false;
            siblings.forEach(node => { node.inert = true; });
            stop.focus();
            const { playTour } = await import('./sandbox-model-tour-render.mjs');
            const progress = (i, total, retry) => {
                if (version !== current().version || source !== current().source) cancel();
                el('tour-meter').value = i / total;
                el('tour-progress').textContent = (retry ? '重试当前片段' : still ? '渲染静帧' : exporting ? '生成视频' : '预览漫游') + ' · ' + i + ' / ' + total + ' 帧';
            };
            const common = { source, screen, signal: controller.signal };
            if (compare) {
                await inspection.run({ signal: controller.signal, images, ai: compare === 'ai',
                    progress: text => { el('tour-progress').textContent = text; },
                    async capture(candidate, sample) {
                        const route = candidate.tour || fallback;
                        const lightMap = await environment(controller.signal, route.sky);
                        let count = 0;
                        return playTour({ ...common, tour: route, lightMap, exporting: false, compare: true, sample,
                            actors: scene.visible(candidate).filter(n => scene.cast.includes(n.model)), look: candidate.light,
                            progress() { el('tour-meter').value = ++count / 3; } });
                    }
                });
                return;
            }
            const lightMap = await environment(controller.signal, tour.sky);
            const frames = await playTour({ ...common, tour, exporting, still: still?.frame, lightMap, look: current().model?.light, progress,
                onStart: audio ? async () => {
                    try { await audio.play(); }
                    catch { throw new Error('浏览器未能播放所选原声，请检查播放权限或移除原声。'); }
                } : undefined });
            if (controller.signal.aborted || source !== current().source || version !== current().version) throw new Error('场景已变化。');
            if (still) {
                send('still', { pixels: frames, height: still.height, frame: still.frame, projectId: project.id, revision: project.revision });
                waiting = true;
                status('静帧已生成，请在工作台确认下载。');
            } else if (frames) {
                send('movie', { tour, frames, dialogue });
                waiting = true;
                status('正在核对视频，请在工作台确认下载。');
            } else status('预览结束。');
        } catch (error) {
            status(timedOut ? '已达到两小时渲染时限，请缩短时长或降低分辨率。' : controller.signal.aborted ? '已停止，原场景和路线均已保留。' :
                /[\u3400-\u9fff]/.test(error.message) ? error.message : '视频生成失败，请检查可用内存、硬件加速及浏览器编码能力。', timedOut || !controller.signal.aborted);
        } finally {
            clearTimeout(timer);
            audio?.pause();
            if (audioUrl) URL.revokeObjectURL(audioUrl);
            running = null;
            display.replaceChildren();
            modal.hidden = true;
            siblings.forEach(node => { node.inert = false; });
            refresh();
            focus?.focus();
        }
    }
    el('tour-preview').onclick = () => play(false);
    el('film-local').onclick = () => play(false, 'local');
    el('film-compare').onclick = () => play(false, 'ai');
    el('tour-export').onclick = () => play(true);
    reset();
    return {
        update, cancel, hideInspection: inspection.hideView, preview: draft => play(false, false, draft),
        get changed() { return changed; },
        sync(tour, force) {
            if (force) {
                el('tour-voice').value = '';
                el('film-references').value = '';
                inspection.clear();
            }
            if (force || lastTour !== tour && JSON.stringify(lastTour) !== JSON.stringify(tour)) reset(tour);
        },
        show() { panel.open = true; },
        result(data) {
            waiting = false;
            refresh();
            const title = data.type === 'studio-still' ? '静帧' : '漫游视频';
            status(data.error || (data.approved ? '已提交' + title + '下载。' : '已取消下载。'), !!data.error);
        }
    };
}
