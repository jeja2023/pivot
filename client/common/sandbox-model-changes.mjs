import * as THREE from 'three';
import { baseColor, names } from './geometry.mjs';
import { nodeTitle } from './sandbox-model-scene-editor.mjs';

const labels = {
    name: '名称', parentId: '所属分组', dimensions: '宽 × 深 × 高', location: '位置', rotation: '旋转角度',
    scale: '缩放', visible: '显示', color: '颜色', roughness: '粗糙度', metallic: '金属度', cutters: '布尔工具',
    points: '轮廓', array: '阵列', shape: '形状', emotion: '表情', speaking: '说话口型', surface: '表面材质',
    motion: '动作', strength: '强度', gaze: '视线', start: '开始秒', end: '结束秒', cues: '口型标记'
};
const defaults = { color: baseColor, roughness: 0.45, metallic: 0, location: [0, 0, 0], rotation: [0, 0, 0], scale: 1, visible: true };
const translations = {
    neutral: '平静', happy: '微笑', sad: '悲伤', thinking: '思考', angry: '愤怒',
    studio: '摄影棚', soft: '柔和', contrast: '高反差', day: '白天', dawn: '清晨', dusk: '黄昏',
    subtract: '差集', add: '并集', intersect: '交集', grid: '网格', floors: '楼层', linear: '线性',
    oak: '浅橡木', walnut: '胡桃木', concrete: '混凝土', steel: '拉丝钢', brass: '黄铜', canvas: '亚麻织物', ceramic: '青瓷砖', marble: '大理石',
    night: '夜景', auto: '自动', idle: '站立', present: '讲解', wave: '挥手', nod: '点头', sit: '坐姿', walk: '向前走',
    front: '前方', left: '向左', right: '向右', studio_small_09: '摄影棚', modern_buildings_2: '城市日景', shanghai_bund: '外滩夜景',
    off: '关闭', sharp: '清晰', none: '不使用', cut: '硬切', ease: '缓入缓出', spline: '平滑曲线', ...names
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const vector = value => Array.isArray(value) ? value.join('，') : String(value);
const camera = point => point ? vector(point.position) + ' → ' + vector(point.target) + ' · ' + point.fov + '°' : '自动取景';
function field(key, value, map) {
    if (value == null) return key === 'parentId' ? '根节点' : '无';
    if (key === 'parentId') return map.get(value);
    if (key === 'color') return '#' + new THREE.Color(...value).getHexString().toUpperCase();
    if (key === 'points') return value.map(vector).join(' / ');
    if (key === 'dimensions') return value.join(' × ');
    if (key === 'cutters') return value.map(tool => translations[tool.operation] +
        (tool.shape === 'rectangle' ? ' ' + tool.width + ' × ' + tool.depth : ' ⌀' + tool.diameter)
        + '（偏移 ' + (tool.x ?? 0) + '，' + (tool.y ?? 0) + '）').join('、');
    if (key === 'array') return translations[value.kind] + ' ' + (value.count || value.columns + ' × ' + value.rows)
        + ' · 间距 ' + vector(value.step) + (value.angle ? ' · ' + value.angle + '°' : '');
    if (typeof value === 'boolean') return value ? '是' : '否';
    if (key === 'name') return value;
    if (key === 'cues') return value.length + ' 段';
    return translations[value] || vector(value);
}

export function changeRows(before, after) {
    const rows = [];
    const push = (title, from, to) => rows.push([title, from, to]);
    const titles = model => new Map(model.nodes.map((n, i) => [n.id, nodeTitle(n, i, names)]));
    const left = titles(before), right = titles(after);
    const original = new Map(before.nodes.map(n => [n.id, n]));
    for (const n of before.nodes) if (!right.has(n.id)) push('移除', left.get(n.id), '无');
    for (const n of after.nodes) {
        const old = original.get(n.id);
        if (!old) push('新增', '无', right.get(n.id));
        for (const [key, title] of Object.entries(labels)) {
            if (!old && (key === 'name' || n[key] == null) || n[key] == null && old?.[key] == null) continue;
            const a = old?.[key] ?? defaults[key], b = n[key] ?? defaults[key];
            if (old && same(a, b)) continue;
            push((old ? left : right).get(n.id) + ' · ' + title, old ? field(key, a, left) : '—', field(key, b, right));
        }
    }
    for (const [key, name] of Object.entries({ preset: '灯光', exposure: '曝光', environment: '环境贴图', intensity: '环境强度', shadows: '投影' })) {
        const a = before.light[key], b = after.light[key];
        if (a !== b) push(name, translations[a] ?? a ?? '自动', translations[b] ?? b ?? '自动');
    }
    if (camera(before.camera) !== camera(after.camera)) push('机位', camera(before.camera), camera(after.camera));
    if (!same(before.tour, after.tour)) {
        const describe = t => t ? t.height + 'p · ' + t.seconds + ' 秒 · ' + t.fps + ' 帧/秒 · ' + translations[t.sky] : '无';
        push('漫游视频', describe(before.tour), describe(after.tour));
        if (before.tour?.aperture !== after.tour?.aperture) push('光圈', before.tour?.aperture ?? '自动', after.tour?.aperture ?? '自动');
        const shot = p => !p ? '无' : [camera(p), translations[p.transition || 'spline'], '权重 ' + (p.span ?? 1), '对焦 ' + (p.focus ?? '自动')].join(' · ');
        const a = before.tour?.points || [], b = after.tour?.points || [];
        for (let i = 0; i < Math.max(a.length, b.length); i++) {
            if (!same(a[i], b[i])) push('路线机位 ' + (i + 1), shot(a[i]), shot(b[i]));
        }
    }
    return rows;
}

export function showChanges(container, before, after) {
    container.replaceChildren();
    container.hidden = !after;
    if (!after) return;
    const rows = changeRows(before, after);
    if (!rows.length) {
        container.textContent = '当前建议未改变场景参数。';
        return;
    }
    const table = document.createElement('table');
    table.className = 'data-table compact-table';
    const head = table.createTHead().insertRow();
    for (const title of ['对象与参数', '修改前', '修改后']) {
        const th = document.createElement('th');
        th.scope = 'col';
        th.textContent = title;
        head.append(th);
    }
    const body = table.createTBody();
    const next = document.createElement('button');
    next.className = 'btn-secondary';
    next.type = 'button';
    let index = 0;
    function append() {
        const limit = Math.min(index + 40, rows.length);
        while (index < limit) {
            const row = body.insertRow();
            for (const text of rows[index++]) row.insertCell().textContent = text;
        }
        next.hidden = index === rows.length;
        next.textContent = '查看更多（剩余 ' + (rows.length - index) + ' 项）';
    }
    next.onclick = append;
    append();
    container.append(table, next);
    container.scrollTop = 0;
}
