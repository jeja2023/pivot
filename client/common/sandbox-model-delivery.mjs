import { frameCamera } from './sandbox-model-camera.mjs';
import { scene } from './sandbox-model-construction.mjs';

const el = id => document.getElementById(id);

export function deliveryPlan({ model, project, source, dirty, restricted, proposal }, settings) {
    const { format, height, position, custom, fine, voice, changed, queue } = settings;
    const remote = ['cycles', 'exr', 'serverMovie'].includes(format);
    const movie = format === 'movie' || format === 'serverMovie';
    const tour = model?.tour || { points: [], seconds: 6, fps: 24, height: 720, sky: 'day' };
    const count = tour.fps * tour.seconds;
    const frame = position === 'custom' ? custom - 1 : position === 'middle' ? Math.floor(count / 2) : position === 'last' ? count - 1 : 0;
    const h = movie ? tour.height : height;
    const resolution = h * 16 / 9 + 'x' + h;
    const samples = movie ? fine ? 128 : 32 : fine ? 128 : 64;
    let reason;
    if (!source || !model || !scene.visible(model).length) reason = '请先显示项目中的对象。';
    else if (proposal) reason = '请先应用并保存建议，或放弃预览。';
    else if (!project || dirty || changed) reason = '请先应用路线并保存项目，再生成交付文件。';
    else if (remote && !queue) reason = '本站未开启服务器 GPU 队列。可使用本机出片。';
    else if (!remote && restricted) reason = '可见受控资产和地形只支持服务器渲染。';
    else if (remote && !tour.points.length) reason = '服务器按已保存路线出片，请记录至少两个机位后应用并保存。';
    else if (!movie && (!Number.isInteger(frame) || frame < 0 || frame >= count)) reason = '请选择第 1 至 ' + count + ' 帧。';
    const description = ['第 ' + project?.revision + ' 版', resolution, movie ? count + ' 帧 · ' + tour.fps + ' 帧/秒'
        : '第 ' + (frame + 1) + ' / ' + count + ' 帧 · ' + (frame / tour.fps).toFixed(2) + ' 秒',
    remote ? 'Cycles · ' + samples + ' 次采样 · 标准模型' : '本机逐帧渲染',
    movie ? !remote && voice ? '含本机原声' : '无声' : '', !model?.tour ? '默认 6 秒环绕' : ''].filter(Boolean).join(' · ');
    const result = { remote, movie, frame, count, reason, description, tour, height };
    if (reason || !remote) return result;
    if (movie) result.settings = { high: false, movie: { format: 'mp4', samples, resolution, fps: tour.fps, seconds: tour.seconds } };
    else result.settings = { high: false, frame, still: { format: format === 'exr' ? 'exr' : 'png', samples, resolution,
        lighting: model.light.preset, engine: 'cycles', denoiser: 'none', camera: frameCamera(tour, frame) } };
    return result;
}

export function deliveryPanel({ current, play, submit, status }) {
    const panel = el('delivery-panel'), format = el('delivery-format'), start = el('delivery-start');
    const frame = el('delivery-frame'), position = el('delivery-position'), info = el('delivery-info');
    let locked = false, changed = false, sending = false;
    const plan = () => deliveryPlan(current(), { format: format.value, height: Number(el('delivery-size').value),
        custom: frame.valueAsNumber, position: position.value, fine: el('delivery-tier').value === 'final',
        voice: !!el('tour-voice').files.length, changed, queue: current().queue });
    function refresh() {
        panel.hidden = !current().model;
        el('delivery-settings').disabled = locked || sending;
        try {
            const choice = plan();
            el('delivery-still').hidden = choice.movie;
            el('delivery-frame-field').hidden = choice.movie || position.value !== 'custom';
            el('delivery-sampling').hidden = !choice.remote;
            frame.max = choice.count;
            info.textContent = choice.reason || choice.description + (choice.remote ? '。提交前复核设备和权限。' : '。下载前确认。');
            start.disabled = !!choice.reason;
            start.textContent = sending ? '正在核对…' : choice.remote ? '提交服务器渲染' : choice.movie ? '本机生成 MP4' : '本机生成 PNG';
        } catch (error) { start.disabled = true; info.textContent = error.message; }
    }
    panel.ontoggle = refresh;
    el('delivery-settings').oninput = refresh;
    start.onclick = async () => {
        if (locked || sending) return;
        try {
            const choice = plan();
            if (choice.reason) return status(choice.reason, true);
            if (!choice.remote) return await play(choice);
            sending = true;
            refresh();
            await submit(choice.settings);
        } catch (error) { status(error.message, true); }
        finally { sending = false; refresh(); }
    };
    return {
        update(busy, unsaved) { locked = busy; changed = unsaved; refresh(); },
        open(index) {
            position.value = ['first', 'middle', 'last'][index] || 'first';
            refresh();
            panel.open = true;
            panel.scrollIntoView({ block: 'nearest' });
            format.focus();
        }
    };
}
