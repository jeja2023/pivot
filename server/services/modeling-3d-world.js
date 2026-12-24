'use strict';

const { randomUUID } = require('node:crypto');
const { check: ensureScene, keys, validateTour } = require('../../client/common/sandbox-model-scene');

// 六块地从南向北排列。单元内部的构件预留车行道和人行道，漫游可沿中轴穿过各区。
const plots = ['houses', 'towers', 'lake', 'forest', 'meadow', 'garden', 'square', 'field', 'clearing'];
const skies = ['day', 'dawn', 'dusk', 'night'];
const animals = ['deer', 'horse', 'sheep', 'none'];
const routes = ['avenue', 'flight', 'orbit'];
const fields = ['plots', 'mountains', 'people', 'cars', 'animals', 'sky', 'route', 'height', 'seconds', 'fps', 'floors', 'season'];
const names = { houses: '坡顶街区', towers: '城市天际线', lake: '湖畔栈桥', forest: '林间小径',
    meadow: '牧场', garden: '花园', square: '喷泉广场', field: '田野', clearing: '林间空地' };

function validatePlan(plan) {
    keys(plan, [...fields, 'landscape'], fields);
    ensureScene(plan.landscape === undefined || ['town', 'wild'].includes(plan.landscape));
    ensureScene(!(plan.landscape === 'wild' && plan.cars), '野外步道不适合车辆，请改用城镇布局。');
    ensureScene(Array.isArray(plan.plots) && plan.plots.length === 6 && plan.plots.every(p => plots.includes(p))
        && ['spring', 'summer', 'autumn', 'winter'].includes(plan.season)
        && skies.includes(plan.sky) && animals.includes(plan.animals) && routes.includes(plan.route)
        && ['people', 'cars', 'mountains'].every(k => typeof plan[k] === 'boolean')
        && Number.isInteger(plan.floors) && plan.floors >= 2 && plan.floors <= 24, '请检查场景区域、季节、楼层和漫游方式。');
    validateTour({ points: [], seconds: plan.seconds, height: plan.height, fps: plan.fps, sky: plan.sky });
}

function movieSettings(text) {
    const has = re => re.test(text);
    const seconds = Number(text.match(/(\d+)\s*秒/)?.[1] || 12);
    const fps = Number(text.match(/(\d+)\s*(?:fps|帧)/i)?.[1] || 24);
    const height = has(/8\s*k|4320|7680/i) ? 4320 : has(/4\s*k|2160|3840/i) ? 2160 : has(/720/) ? 720 : 1080;
    const sky = has(/夜晚|夜幕|夜色|夜景|华灯|晚上/) ? 'night'
        : has(/落日|傍晚|黄昏|夕阳|晚霞|日落/) ? 'dusk' : has(/早晨|晨|黎明|日出/) ? 'dawn' : 'day';
    return { seconds, fps, height, sky };
}

// 独立的内置规划入口，无需联网或模型。只承诺界面列出的地块与选项。
function describe(text) {
    const has = re => re.test(text);
    const requested = [];
    if (has(/城[市镇]|高楼|都市|写字楼|大厦|高层|摩天|商业|楼群|建筑|园区/)) requested.push('towers');
    if (has(/湖|水面|河|桥|溪流|水岸/)) requested.push('lake');
    if (has(/村|小镇|住宅|房|民宿|别墅|屋/)) requested.push('houses');
    if (has(/森林|松林|树林|林地|树木|林间/)) requested.push('forest');
    if (has(/草[原地]|牧场|鹿|马匹|骏马|动物|羊|马群/)) requested.push('meadow');
    if (has(/广场|喷泉/)) requested.push('square');
    if (has(/花|公园|园林/)) requested.push('garden');
    if (has(/稻|田|农场/)) requested.push('field');
    const wild = has(/自然|野外|荒野|山林|山谷|风景|草原|野生|无人区|山野|森林|山川|山地/) && !has(/城市|大道|公路|高楼|小镇|大厦|车|建筑|街道/);
    if (!requested.length) requested.push(...(wild ? ['forest', 'lake', 'meadow', 'clearing'] : ['houses', 'lake', 'forest', 'garden', 'towers', 'meadow']));
    ensureScene(requested.length <= 6, '内置规划最多容纳六类地块，请减少地块类型或改用 AI 描述创建。');
    const floors = Number(text.match(/(\d+)\s*层/)?.[1] || 8);
    const no = what => new RegExp('(?:不要|不含|没有|无|去掉|不需要)(?:任何)?(?:' + what + ')').test(text);
    const herd = no('动物|鹿|羊|马') ? 'none' : has(/羊/) ? 'sheep' : has(/骏马|马群|马匹|骑马/) ? 'horse'
        : has(/鹿|动物|牧场/) ? 'deer' : 'none';
    const plan = {
        plots: Array.from({ length: 6 }, (_, i) => requested[i % requested.length]),
        mountains: has(/山|雪峰|丘陵/) && !no('山'), people: has(/人|游客|行者|市民/) && !no('人|游客|行者|市民'),
        cars: !wild && has(/车|交通/) && !no('车|交通'), animals: herd, floors, landscape: wild ? 'wild' : 'town',
        season: has(/冬|积雪/) ? 'winter' : has(/秋|枫/) ? 'autumn' : has(/春|樱/) ? 'spring' : 'summer',
        ...movieSettings(text),
        route: has(/环绕|环拍|环行/) ? 'orbit' : has(/航拍|飞越|俯瞰|鸟瞰/) ? 'flight' : 'avenue'
    };
    validatePlan(plan);
    return plan;
}

function itinerary(plan) {
    const view = (position, target, fov = 52) => ({ position, target, fov });
    const height = plan.plots.includes('towers') ? Math.max(36, plan.floors * 3 + 14) : 30;
    const points = plan.route === 'orbit' ? [] : plan.route === 'flight' ? [
        view([82, -106, height + 24], [0, -12, 3]), view([32, -68, height], [0, -4, 4]),
        view([-12, -18, height + 4], [-12, 12, 3]), view([-45, 42, height + 12], [0, 12, 5]),
        view([-60, 98, height + 38], [0, 2, 5])
    ] : [
        view([0, -77, 32], [0, -31, 3]), view([0, -55, 11], [7, -31, 3], 63),
        view([0, -35, 4.7], [3, -14, 3], 68), view([0, -16, 3.6], [-7, 4, 3], 68),
        view([0, 2, 4.5], [-3, 23, 4], 64), view([0, 16, 8], [-11, 37, 3], 59),
        view([0, 25, 17], [-22, 43, 3], 54)
    ];
    return { points, height: plan.height, fps: plan.fps, seconds: plan.seconds, sky: plan.sky };
}

function buildWorld(scene, plan) {
    validatePlan(plan);
    ensureScene(!scene.nodes.length, '整体生成仅适用于空白项目，请新建项目以保留当前作品。');
    const { nodes } = scene;
    const winter = plan.season === 'winter', wild = plan.landscape === 'wild';
    const grass = winter ? 'd7e6e6' : plan.season === 'autumn' ? 'b6aa60' : '85b878';
    const leaf = { spring: 'efacb2', summer: '4e9965', autumn: 'de792e', winter: '8bbaba' }[plan.season];
    const glass = '41748a', bark = '815737', stone = 'e4dcc7', water = '379db1', dark = '314959';
    let x = 0, y = 0, parentId;
    function group(name) {
        parentId = randomUUID();
        nodes.push({ type: 'Group', id: parentId, name });
    }
    // 复用显式实例，柱、道路线、窗带、树阵均只保存一个可编辑节点。
    function put(name, color, pos, size, array, shape = 'cube', rotation) {
        const [a, b, z] = pos;
        const rgb = color.match(/../g).map(hex => Number(Math.pow(parseInt(hex, 16) / 255, 2.2).toFixed(4)));
        const item = { type: array ? 'Instance' : 'Primitive', id: randomUUID(), parentId, name, shape,
            location: [x + a, y + b, z], dimensions: size, color: rgb, roughness: color === water || color === glass ? 0.18 : 0.78 };
        if (array) item.array = array;
        if (rotation) item.rotation = rotation;
        if (shape === 'polygon') item.points = [[-0.5, -0.5], [0.5, -0.5], [0, 0.5]];
        nodes.push(item);
    }
    const line = (count, ...step) => ({ kind: 'linear', count, step });
    const grid = (columns, rows, ...step) => ({ kind: 'grid', columns, rows, step });
    function ridge(name, color, pos, size, array) {
        put(name, color, pos, size, array, 'polygon', [90, 0, 0]);
    }
    function trees(a, b, count, dx, dy, scale, tint) {
        const array = line(count, dx, dy, 0);
        put('树干', bark, [a, b, scale * 1.4], [0.38 * scale, 0.38 * scale, scale * 2.8], array);
        for (const angle of [0, 90]) {
            put('树冠', tint, [a, b, scale * 3.6], [3.4 * scale, 4.9 * scale, 1.5 * scale], array, 'polygon', [90, 0, angle]);
            put('树梢', winter ? 'f7fbff' : tint, [a, b, scale * 5.2], [2.65 * scale, 3.2 * scale, 1.22 * scale], array, 'polygon', [90, 0, angle]);
        }
    }
    function buildings(high, index) {
        const count = high ? [2, 2] : [3, 2];
        const dx = high ? 21 : 14, dy = 15;
        const start = high ? -10.5 : -14, w = high ? 12 : 8;
        const array = grid(...count, dx, dy);
        const h = high ? plan.floors * 3 : 4.2;
        const color = ['f8e2b9', 'e3ba92', 'e7d3be', 'd6e4e4'][index % 4];
        put('建筑主体', color, [start, -7.5, h / 2], [w, 9, h], array);
        put('门厅', bark, [start, -12.1, 1.4], [1.7, 0.3, 2.8], array);
        put('门檐', stone, [start, -12.6, 2.9], [2.6, 1.5, 0.25], array);
        if (high) {
            put('屋顶设备间', dark, [start + 1, -7, h + 0.95], [6, 5, 2], array);
            put('屋顶压檐', stone, [start, -7.5, h + 0.15], [w + 0.65, 9.6, 0.35], array);
            for (const a of [-10.5, 10.5]) for (const b of [-7.5, 7.5]) {
                for (const side of [-1, 1]) {
                    const floors = { kind: 'floors', count: plan.floors, step: 3 };
                    put('玻璃幕墙', glass, [a + side * 6, b, 1.6], [0.1, 8.2, 2.25], floors);
                    put('窗带', glass, [a, b + side * 4.5, 1.6], [11.3, 0.1, 2.25], floors);
                    put('立面竖框', stone, [a + side * 6.1, b - 3, h / 2], [0.23, 0.19, h], line(4, 0, 2, 0));
                }
            }
        } else {
            ridge('坡屋顶', winter ? 'f7fbff' : ['ae5037', '485b69', '994537'][index % 3], [start, -7.5, 5.7], [9.4, 3.1, 10], array);
            put('烟囱', bark, [start + 2, -6, 6.3], [0.8, 0.8, 2], array);
            for (const side of [-1, 1]) {
                put('前窗', glass, [start + side * 2.5, -12, 2.3], [1.7, 0.2, 1.6], array);
                put('侧窗', glass, [start + side * 4, -7.5, 2.3], [0.2, 4.8, 1.7], array);
                put('窗台', stone, [start + side * 4, -7.5, 1.45], [0.52, 5.1, 0.2], array);
            }
        }
        put('小区步道', stone, [0, -14, 0.05], [44, 2, 0.1], line(2, 0, 15, 0));
        trees(-19, 2.6, 6, 7.6, 0, 0.69, leaf);
    }
    group('道路与地景');
    put('草地', grass, [0, 0, -1], [124, 130, 2]);
    put('远景草甸', winter ? 'e7eeee' : '93af68', [0, 0, -1.6], [240, 240, 2.9]);
    for (const side of [-1, 1]) {
        trees(68 * side, -72, 18, 0, 8, 1.4, '48836b');
        trees(79 * side, -75, 16, 0, 9, 1.8, '417465');
    }
    trees(-64, 69, 17, 8, 0, 1.35, '446e61');
    if (wild) {
        put('山间步道', 'c8aa77', [0, 0, 0.04], [4.2, 130, 0.08]);
        for (const side of [-1, 1]) for (let j = 0; j < 5; j++) {
            const a = (5.6 + Math.sin(j * 5)) * side, b = j * 24 - 57 + side * 2;
            trees(a, b, 3, side * 1.5, 6.2, 0.94 + Math.cos(j * 3 + side) * 0.4, j % 2 ? leaf : '246b58');
            put('岩石', '899186', [a, b + 3, 0.32], [1.8, 1.5, 1.2], null, 'sphere');
            put('草丛', '88ab4b', [side * 3.6, b + 2, 0.44], [0.68, 0.91, 0.57], line(7, 0, 2.6, 0), 'polygon', [90, 0, 35]);
        }
    } else {
        put('环城路', '626969', [0, 61, 0.055], [119, 8, 0.11]);
        put('中央大道', '55606a', [0, 0, 0.04], [9, 130, 0.08]);
        put('分道线', 'f9de92', [0, -62, 0.095], [0.16, 3, 0.025], line(21, 0, 6, 0));
        put('人行道', stone, [-6.2, 0, 0.12], [3.4, 130, 0.24], line(2, 12.4, 0, 0));
        put('横向支路', '899393', [0, -19, 0.05], [112, 4, 0.1], line(2, 0, 38, 0));
        put('路灯杆', dark, [-4.8, -54, 2.55], [0.14, 0.14, 4.7], grid(2, 10, 9.6, 12));
        put('路灯', 'ffdc95', [-4.8, -54, 5], [0.48, 0.48, 0.55], grid(2, 10, 9.6, 12));
        for (const side of [-1, 1]) trees(side * 8.9, -54, 12, 0, 9.7, 0.92, side < 0 ? leaf : '30725b');
    }
    if (plan.mountains) {
        group('远山');
        for (let j = 0; j < 5; j++) {
            const h = [38, 51, 33, 48, 31][j];
            const a = (j - 2) * 34;
            ridge('山峰', j % 2 ? '658894' : '709e91', [a, 86 + j % 2 * 9, h / 2 - 1], [61, h, 22]);
            ridge('山脊', '51786e', [a - 5, 80 + j % 2 * 9, h * 0.37 - 1], [44, h * 0.75, 20], null);
            ridge('积雪', 'f2f4ef', [a, 86 + j % 2 * 9, h * 0.88 - 1], [15, h * 0.24, 22.4]);
        }
    }
    for (const [i, kind] of plan.plots.entries()) {
        x = i % 2 ? 33 : -33;
        y = (Math.floor(i / 2) - 1) * 38;
        group((i % 2 ? '东' : '西') + (Math.floor(i / 2) + 1) + ' ' + names[kind]);
        if (kind === 'houses' || kind === 'towers') buildings(kind === 'towers', i);
        if (kind === 'lake') {
            put('湖岸', 'dcc794', [0, 0, 0.07], [42, 30, 0.14], null, 'cylinder');
            put('湖面', water, [0, 0, 0.15], [40, 28, 0.12], null, 'cylinder');
            put('栈桥', 'c2844e', [0, 0, 0.54], [43, 3, 0.46]);
            put('桥桩', bark, [-20, -1.4, 0.8], [0.21, 0.21, 1.6], grid(11, 2, 4, 2.8));
            put('扶栏', bark, [0, -1.4, 1.58], [41, 0.16, 0.15], line(2, 0, 2.8, 0));
            put('涟漪', '92dace', [-12, 6, 0.22], [1.2, 0.08, 0.012], grid(7, 2, 4, 1.8));
            trees(-18, 14.8, 7, 6, 0, 0.91, leaf);
        }
        if (kind === 'square') {
            put('石板', stone, [0, 0, 0.06], [42, 31, 0.12]);
            put('喷泉外沿', '9badaf', [0, 0, 0.5], [14, 14, 1], null, 'cylinder');
            put('水池', water, [0, 0, 1.01], [13, 13, 0.08], null, 'cylinder');
            put('泉柱', '89deda', [0, 0, 3.3], [0.48, 0.48, 4.6], null, 'cylinder');
            put('水幕', '8ed7dd', [0, 0, 4.6], [4, 4, 1.9], null, 'sphere');
            trees(-17, -12, 5, 0, 6, 1.18, leaf);
        }
        if (kind === 'forest') {
            put('林道', 'd6bb85', [0, 0, 0.04], [44, 3.3, 0.08]);
            for (let j = 0; j < 6; j++) trees(-19 + j % 2, [-14, -9, -4, 4, 9, 14][j], 8, 5.2, 0,
                [1, 1.5, 0.82, 1.28, 1.07, 1.45][j], ['286249', leaf, '487c42'][j % 3]);
        }
        if (kind === 'field' || kind === 'garden') {
            for (let j = 0; j < 3; j++) {
                const tint = (kind === 'field' ? ['bccc56', 'e7b749', 'a5b957'] : ['ef805f', 'edb5c1', 'f3d65a'])[j];
                put('种植带', tint, [-19.5, -12 + j * 2, 0.34], [3.4, 1.7, 0.68], grid(10, 5, 4.3, 5.95));
            }
            trees(-19, -15, 7, 6, 0, 0.78, leaf);
        }
        if (kind === 'meadow' && !wild) {
            put('牧栏立柱', bark, [-18, -13, 0.75], [0.24, 0.24, 1.5], grid(10, 2, 4, 26));
            put('围栏', stone, [0, -13, 1], [37, 0.22, 0.24], line(2, 0, 26, 0));
            trees(-19, -10, 5, 0, 5, 1.15, leaf);
        }
    }
    x = y = 0;
    if (plan.people) {
        group('行人');
        for (const side of [-1, 1]) {
            const a = side * (wild ? 1.5 : 6.2), b = side === 1 ? -49 : -43;
            const row = line(9, 0, 11, 0);
            const base = wild ? -0.16 : 0;
            put('头部', 'd99868', [a, b, 1.85 + base], [0.29, 0.28, 0.34], row, 'sphere');
            put('上衣', side === 1 ? 'e68038' : '4382ab', [a, b, 1.39 + base], [0.44, 0.27, 0.63], row);
            for (const d of [-1, 1]) {
                put('腿', dark, [a + d * 0.12, b + d * 0.09, 0.68 + base], [0.17, 0.18, 0.89], row, 'cube', [d * 12, 0, 0]);
                put('手臂', 'c68b5b', [a + d * 0.28, b - d * 0.07, 1.33 + base], [0.13, 0.16, 0.57], row, 'cube', [-d * 14, 0, 0]);
            }
        }
    }
    if (plan.animals !== 'none') {
        const meadow = plan.plots.indexOf('meadow');
        group({ sheep: '绵羊', horse: '马群', deer: '鹿群' }[plan.animals]);
        x = meadow < 0 ? 58 : (meadow % 2 ? 23 : -18);
        y = meadow < 0 ? 0 : (Math.floor(meadow / 2) - 1) * 38;
        const wool = plan.animals === 'sheep', coat = wool ? 'fff9de' : plan.animals === 'horse' ? '82432e' : 'c58a52';
        const herd = line(5, 0, 4, 0);
        put('躯干', coat, [0, -8, 1.05], [1.55, 0.67, 0.79], herd, 'sphere');
        put('颈部', coat, [-0.65, -8, 1.45], [0.37, 0.35, 0.89], herd, 'cube', [0, -27, 0]);
        put('头', wool ? dark : coat, [-1, -8, 1.86], [0.66, 0.39, 0.42], herd, 'sphere');
        for (const d of [-1, 1]) {
            for (const f of [-1, 1]) put('腿', bark, [d * 0.53, -8 + f * 0.19, 0.44], [0.14, 0.14, 0.89], herd);
            if (plan.animals === 'deer') put('鹿角', bark, [-0.81, -8 + d * 0.19, 2.24], [0.07, 0.07, 0.58], herd, 'cube', [-d * 24, 15, 0]);
        }
    }
    if (plan.cars) {
        group('道路车辆');
        x = y = 0;
        for (const d of [-1, 1]) {
            const row = line(4, 0, 29, 0);
            const b = -44 + d * 5;
            put('车身', d > 0 ? 'ce4d3d' : 'f4dfab', [d * 2.45, b, 0.72], [1.86, 4.2, 0.75], row);
            put('车窗', dark, [d * 2.45, b, 1.33], [1.7, 2.58, 0.64], row);
            put('车顶', stone, [d * 2.45, b, 1.68], [1.73, 2.6, 0.1], row);
            for (const j of [-1, 1]) put('车轮', '253242', [d * 2.45, b + j * 1.36, 0.45], [0.69, 0.69, 2], row, 'cylinder', [0, 90, 0]);
        }
    }
    scene.tour = itinerary(plan);
    scene.light.preset = plan.sky === 'day' ? 'studio' : 'soft';
    scene.unit = 'm';
    const first = scene.tour.points[0] || { position: [105, -148, 94], target: [0, 0, 5], fov: 48 };
    scene.camera = { ...first, id: scene.camera?.id || randomUUID(), type: 'Camera' };
}

module.exports = { buildWorld, describe, movieSettings };
