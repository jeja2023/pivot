import * as THREE from 'three';
import { scene } from './sandbox-model-construction.mjs';
import { finishes } from './sandbox-model-surfaces.mjs';
import { readWave, speechCues } from './sandbox-model-dialogue.mjs';

const el = id => document.getElementById(id);
const groups = {
    cast: scene.cast, room: ['loft', 'atrium', 'hall', 'armchair', 'settee', 'tea', 'endtable', 'pendant'],
    buildings: ['office', 'villa', 'gate', 'tower', 'pavilion', 'palace', 'house'], props: ['oak', 'deer', 'guard']
};

export function cinemaControls({ action, numberField, readNumber, append, current, status }) {
    const catalog = el('set-model'), category = el('set-category');
    const file = el('speech-file');
    function describePiece() {
        const { faces, mib } = scene.pieceBudget(catalog.value);
        el('set-info').textContent = '第 1 版 · 预留 ' + faces.toLocaleString('zh-CN') + ' 个三角面 · ' + mib + ' MiB';
    }
    category.onchange = () => {
        catalog.replaceChildren(...groups[category.value].map(key => new Option(scene.pieceNames[key], key)));
        describePiece();
    };
    catalog.onchange = describePiece;
    category.onchange();
    ['X', 'Y', 'Z'].forEach((axis, i) => numberField(el('set-location'), '位置 ' + axis, 'set-pos-' + i, -10000, 10000, 0, axis));
    action('set-add', async () => {
        const model = catalog.value;
        const location = [0, 1, 2].map(i => readNumber('set-pos-' + i));
        await append({ type: 'SetPiece', model, edition: 1, name: scene.pieceNames[model], location,
            ...(scene.cast.includes(model) ? { emotion: 'neutral', speaking: false } : {}) });
        status('已加入' + scene.pieceNames[model] + '，可调整位置后保存。');
    });
    for (const key of scene.surfaces) el('surface').add(new Option(finishes[key][0], key));
    el('surface').onchange = () => {
        const spec = finishes[el('surface').value];
        if (!spec) return;
        const [, color, metal, rough] = spec;
        el('color').value = '#' + new THREE.Color(...color).getHexString();
        el('color-hex').textContent = el('color').value.toUpperCase();
        el('metallic').value = metal;
        el('roughness').value = rough;
    };
    // 选择文件本身不修改项目，读取结束后再次复核对象和输入，防止覆盖刚切换的角色。
    file.oninput = event => event.stopPropagation();
    action('speech-analyze', async () => {
        const target = current(), selected = file.files[0], text = el('actor-cues').value;
        if (!selected) throw new Error('请先选择本机的 16 位 PCM WAV 对白文件。');
        const audio = await readWave(selected);
        if (target !== current() || selected !== file.files[0] || text !== el('actor-cues').value || el('properties').disabled) return;
        const cues = speechCues(audio);
        if (!cues.length) throw new Error('未检测到有效对白，原有口型已保留。');
        el('actor-cues').value = cueText(cues);
        el('actor-speaking').checked = true;
        el('actor-cues').dispatchEvent(new Event('input', { bubbles: true }));
        el('speech-status').textContent = '已提取 ' + cues.length + ' 段口型。请检查时间并按参数生成。';
    });
}

const cueText = cues => cues.map(cue => cue.join(' ')).join('\n');

export function showPerformance(item, light) {
    for (const key of scene.lightingFields) el('look-' + key).value = light[key] ?? '';
    el('speech-file').value = '';
    el('speech-status').textContent = '';
    if (!scene.cast.includes(item.model)) return;
    for (const key of ['motion', 'gaze']) el('actor-' + key).value = item[key] || 'auto';
    for (const key of ['start', 'end', 'strength']) el('actor-' + key).value = item[key] ?? '';
    el('actor-cues').value = cueText(item.cues || []);
}

export function readPerformance(item, light, readNumber) {
    function optional(target, prefix, fields) {
        for (const key of fields) {
            const id = prefix + key;
            const field = el(id);
            if (field.validity.badInput) throw new Error('请输入有效数值。');
            if (field.value === '') delete target[key];
            else target[key] = field.type === 'number' ? readNumber(id) : field.value;
        }
    }
    optional(light, 'look-', scene.lightingFields);
    if (!scene.cast.includes(item.model)) return;
    optional(item, 'actor-', ['motion', 'gaze', 'start', 'end', 'strength']);
    const text = el('actor-cues').value.trim();
    if (!text) delete item.cues;
    else {
        item.cues = text.split(/\r?\n/).filter(line => line.trim()).map(line => {
            const fields = line.trim().split(/[\s,，]+/);
            scene.check(fields.length === 4, '每行请输入起秒、止秒、口型和强度。');
            return [Number(fields[0]), Number(fields[1]), fields[2].toUpperCase(), Number(fields[3])];
        });
    }
}

export function storyboard(camera, controls, changed, restoreCamera) {
    const list = el('shot-index');
    let points = [], index = 0;
    const vector = v => [v.x, -v.z, v.y];
    const snapshot = () => ({ position: vector(camera.position), target: vector(controls.target), fov: camera.fov });
    const optional = key => el('shot-' + key);
    function time() {
        const weights = points.slice(0, -1).map(p => p.span ?? 1);
        const total = weights.reduce((sum, weight) => sum + weight, 0);
        let start = 0;
        const duration = Number(el('tour-seconds').value);
        for (const [i, option] of Array.from(list.options).entries()) {
            option.textContent = '机位 ' + (i + 1) + ' · ' + start.toFixed(2) + ' 秒';
            const seconds = total ? duration * (weights[i] || 0) / total : 0;
            if (i === index) el('shot-time').textContent = i === points.length - 1 ? '片尾机位' :
                '本段 ' + seconds.toFixed(2) + ' 秒，按权重分配总时长。';
            start += seconds;
        }
    }
    function show(selected) {
        index = Math.max(0, Math.min(points.length - 1, selected));
        list.replaceChildren(...points.map((_, i) => new Option('', i)));
        list.disabled = !points.length;
        el('shot-fields').hidden = !points.length;
        if (!points.length) {
            list.add(new Option('自动环绕 · 请先记录机位', ''));
            return;
        }
        list.selectedIndex = index;
        const point = points[index];
        optional('transition').value = point.transition || 'spline';
        optional('span').value = point.span ?? 1;
        optional('fov').value = point.fov;
        optional('focus').value = point.focus ?? '';
        optional('up').disabled = index === 0;
        optional('down').disabled = optional('span').disabled = optional('transition').disabled = index === points.length - 1;
        time();
    }
    list.onchange = () => show(list.selectedIndex);
    const edit = i => { show(i); changed(); };
    for (const delta of [-1, 1]) optional(delta === 1 ? 'down' : 'up').onclick = () => {
        const next = index + delta;
        [points[index], points[next]] = [points[next], points[index]];
        edit(next);
    };
    optional('delete').onclick = () => { points.splice(index, 1); edit(index); };
    optional('replace').onclick = () => { Object.assign(points[index], snapshot()); edit(index); };
    optional('visit').onclick = () => {
        try {
            scene.validateTour({ points, sky: 'day', fps: 24, seconds: 1, height: 720 });
            restoreCamera(points[index], camera, controls);
        } catch (error) { el('shot-time').textContent = error.message; }
    };
    for (const key of ['transition', 'span', 'focus', 'fov']) {
        const field = optional(key);
        field.oninput = () => {
            if (key === 'focus' && field.value === '' && !field.validity.badInput) delete points[index].focus;
            else points[index][key] = key === 'transition' ? field.value : field.valueAsNumber;
            time();
            changed();
        };
    }
    el('tour-aperture').onchange = changed;
    el('tour-seconds').addEventListener('input', time);
    return {
        reset(value) {
            points = value.points.map(point => ({ ...point }));
            const field = el('tour-aperture');
            const aperture = value.aperture ?? '';
            if (!Array.from(field.options).some(o => o.value === String(aperture))) field.add(new Option('f/' + aperture, aperture));
            field.value = aperture;
            show(0);
        },
        get count() { return points.length; },
        read() {
            const aperture = el('tour-aperture').value;
            return { points: points.map(point => ({ ...point })), ...(aperture === '' ? {} : { aperture: Number(aperture) }) };
        },
        record() { if (points.length < 24) { points.push(snapshot()); edit(points.length - 1); } },
        remove() { points.pop(); edit(points.length - 1); },
        orbit() { points = []; edit(0); }
    };
}
