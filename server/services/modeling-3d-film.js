'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { check: ensureScene, keys, sets, cast, environments, emotions, motions, pieceNames, validateTour } = require('../../client/common/sandbox-model-scene');
const { movieSettings } = require('./modeling-3d-world');
const { sha } = require('./modeling-3d-assets');
const index = require('../assets/film-v1/manifest.json');

const locations = ['atrium', 'city', 'hall', 'court', 'garden', 'loft'];
const shots = ['portrait', 'walk', 'wide'];
const names = { ...pieceNames, city: '商务街区', court: '宫苑', garden: '园林' };

// 只接受随版本发布的独立素材标识。所有文件在进入工作台或渲染进程前都与本地清单核对。
async function readPiece(model, edition, environment = false) {
    ensureScene(edition === 1 && (environment ? environments.includes(model) : sets.includes(model))
        && Object.hasOwn(index, model));
    const { size, digest } = index[model];
    const data = await fs.readFile(path.resolve(__dirname, '../assets/film-v1', model + (environment ? '.hdr' : '.glb')));
    ensureScene(data.length === size && size <= 16 * 1048576 && sha(data) === digest,
        '影视素材不完整，请联系管理员恢复同版资源。');
    return data;
}

function describeFilm(text) {
    const modern = /现代|办公|公司|前台|大厦|都市|商务|白领|城市|写字楼|机场|西装|建筑师|经理/.test(text);
    const period = !modern && /古[装代建筑]|皇|宫|朝堂|朝臣|汉服|大臣|明代|古镇|古风|古城|园林|庭院|侍卫/.test(text);
    const outside = /室外|庭院|外景|街|楼群|建筑群|航拍|古镇|古城|园林|公园|鹿|广场|园区|宫苑/.test(text)
        || /城市|写字楼|建筑外观|现代建筑|都市/.test(text) && !/室内|大厅|前台|办公室/.test(text);
    const loft = !period && /会客厅|客厅|落地窗|访谈|江景|沙发|临江|公寓|起居室|休息室|工作室|洽谈室|茶几|坐姿|坐下|落座/.test(text);
    const place = loft ? 'loft' : period ? outside ? /鹿|园林|公园/.test(text) ? 'garden' : 'court' : 'hall' : outside ? 'city' : 'atrium';
    const woman = /女子|女性|女人|女孩|女主|女士|女[演员建筑师经理嘉宾]|姑娘|汉服|一男一女/.test(text);
    const person = !/无人(?!机)|不要人物|空镜|纯建筑|没有人/.test(text) &&
        ((!outside && !loft) || woman || /人|男子|男士|角色|演员|大臣|朝臣|官员|皇帝|主角|对白|交谈|对话|访谈|嘉宾|男主|主持|男[建筑师经理]|挥手|坐姿|落座|走路/.test(text));
    const pair = /主持/.test(text) && /嘉宾/.test(text) || /女[士主]|女子/.test(text) && /男[士主]|男子/.test(text);
    const second = person && !/单人|独自|只有一人|不要嘉宾|不要主持/.test(text)
        && (pair || /两人|二人|两位|双人|交谈|对话|一男一女/.test(text));
    const lead = woman ? (period ? 'lady' : loft ? 'host' : 'architect') : (period ? 'envoy' : loft ? 'guest' : 'director');
    const emotion = /微笑|笑|喜悦|高兴/.test(text) ? 'happy' : /愤|怒|生气/.test(text) ? 'angry'
        : /悲|哀|伤感|难过/.test(text) ? 'sad' : /紧张|思考|凝重|沉思/.test(text) ? 'thinking' : 'neutral';
    const options = movieSettings(text);
    const motion = /坐姿|坐在|坐下|落座/.test(text) ? 'sit' : /挥手|招手/.test(text) ? 'wave'
        : /点头/.test(text) ? 'nod' : /走路|行走|向前走|迈步/.test(text) ? 'walk' : /讲解|演示手势/.test(text) ? 'present' : 'auto';
    if (!/(?:720|1080|2160|4320|3840|7680|[48]\s*k)/i.test(text)) options.height = 4320;
    if (!/\d+\s*秒/.test(text)) options.seconds = 8;
    return { place, ...(person && motion !== 'auto' ? { motion } : {}), lead: person ? lead : 'none', second,
        speaking: person && !/沉默|不说话|不开口|不讲话|静默/.test(text) && /说|交谈|讲|开口|发言|对白|对话|访谈|介绍|讨论/.test(text),
        emotion, shot: /远景|航拍|鸟瞰/.test(text) && !/特写/.test(text) ? 'wide' : person && (loft || !outside || /特写|近景|推进/.test(text)) ? 'portrait' : 'walk',
        deer: !loft && /鹿/.test(text), ...options };
}

function buildFilm(value, plan) {
    const fields = ['place', 'lead', 'second', 'speaking', 'emotion', 'shot', 'deer', 'height', 'fps', 'seconds', 'sky'];
    keys(plan, [...fields, 'motion'], fields);
    ensureScene(plan.motion === undefined || motions.includes(plan.motion));
    const { place, lead, second, speaking, emotion, shot, deer, height, fps, seconds, sky } = plan;
    const lounge = place === 'loft';
    const seated = lounge && plan.motion === 'sit' && lead !== 'none';
    const indoor = lounge || ['hall', 'atrium'].includes(place);
    const modern = lounge || ['atrium', 'city'].includes(place);
    const actor = lead !== 'none';
    ensureScene(!value.nodes.length && locations.includes(place) && (cast.includes(lead) || !actor) && shots.includes(shot)
        && emotions.includes(emotion) && [second, speaking, deer].every(x => typeof x === 'boolean')
        && (actor || !second && !speaking && shot !== 'portrait') && !(deer && indoor), '请检查角色、场地、表演和镜头选择，整场创建需要空白项目。');
    const add = spec => {
        const id = randomUUID();
        value.nodes.push({ id, ...spec });
        return id;
    };
    const set = add({ type: 'Group', name: names[place] + ' 布景' });
    const piece = (model, x, y, turn = 0, scale = 1, extra = {}) => add({ type: 'SetPiece', edition: 1, model, parentId: set,
        name: names[model], location: [x, y, 0], rotation: [0, 0, turn], scale, ...extra });
    if (indoor) {
        piece(place, 0, 0);
        if (lounge) {
            const parentId = add({ type: 'Group', name: '会客区陈设' });
            if (seated) {
                piece('settee', second ? 0.04 : -0.39, 0.135, 0, 1.06, { parentId });
                piece('tea', -1.8, -0.82, 0, 0.91, { parentId });
            } else {
                piece('settee', -2.47, 2.72, 9, 1.28, { parentId });
                piece('tea', -2.14, 1.39, 0, 0.96, { parentId });
            }
            piece('armchair', -3.52, 0.76, 118, 1, { parentId });
            piece('armchair', 2.96, 1.8, -51, 1.05, { parentId });
            piece('endtable', 2.02, 2.66, -12, 1.04, { parentId });
            for (const [x, y, h] of [[-2.64, 1.68, 3.7], [2.3, 2.04, 3.7]]) {
                piece('pendant', x, y, 0, 1.25, { parentId, location: [x, y, h] });
            }
        }
        if (!modern && !second) {
            piece('guard', -2.19, 2, 14);
            piece('guard', 2.19, 2, -14);
        }
    } else {
        add({ type: 'Primitive', shape: 'cube', name: '地面', parentId: set, location: [0, 0, -0.22],
            color: modern ? [0.185, 0.20, 0.21] : [0.085, 0.126, 0.055], dimensions: [130, 120, 0.4], roughness: 0.92 });
        add({ type: 'Instance', shape: 'cube', name: '石板路', parentId: set, location: [-3.5, -26, -0.042],
            dimensions: [0.995, 1.18, 0.083], color: [0.29, 0.274, 0.24], roughness: 0.48,
            array: { kind: 'grid', columns: 8, rows: 36, step: [1, 1.194] } });
        if (modern) {
            piece('office', 0, 26, 0, 1.24);
            piece('office', -16, 3, 74, 0.9);
            piece('villa', 13, 4, -66);
        } else {
            piece(place === 'garden' ? 'tower' : 'palace', 0, 22);
            piece(place === 'garden' ? 'pavilion' : 'house', -11, 2, 40);
            piece('pavilion', 9, 3, -33);
            if (place === 'court') piece('gate', 0, 8);
        }
        piece('oak', -6, -2, 32, 1.2);
        if (!(second && deer && place === 'court')) piece('oak', 6, -6, -37, 1.05);
        if (!second && (!actor || !deer || place !== 'court')) {
            piece('oak', 6.6, 8, 19, 1.22);
            piece('oak', -8, -12, 67, 0.98);
        }
        if (deer) piece('deer', -3.5, 1.7, 50);
        if (modern) {
            const row = (name, color, dimensions, location, columns, rows, step) => add({ name, color, dimensions, location,
                parentId: set, type: 'Instance', shape: 'cube', array: { kind: 'grid', columns, rows, step }, roughness: 0.65 });
            row('石质花池', [0.24, 0.222, 0.21], [2.4, 5.9, 0.58], [-5.45, -17.5, 0.27], 2, 5, [10.9, 7]);
            row('绿篱', [0.056, 0.105, 0.037], [2.06, 5.56, 0.89], [-5.45, -17.5, 0.61], 2, 5, [10.9, 7]);
            row('座椅支撑', [0.12, 0.11, 0.095], [0.11, 0.54, 0.39], [-3.8, -13.98, 0.195], 2, 4, [7.6, 7]);
            row('木质长椅', [0.25, 0.122, 0.061], [1.72, 0.54, 0.12], [-3.8, -13.98, 0.44], 2, 4, [7.6, 7]);
            row('庭院照明', [0.086, 0.087, 0.082], [0.14, 0.14, 3.8], [-4.16, -16.2, 1.89], 2, 4, [8.32, 7]);
            row('灯罩', [0.66, 0.59, 0.39], [0.29, 0.29, 0.71], [-4.16, -16.2, 4.12], 2, 4, [8.32, 7]);
        }
    }
    let selectedId;
    if (actor) {
        const parentId = add({ type: 'Group', name: '角色表演' });
        const action = plan.motion ? { motion: plan.motion } : {};
        selectedId = piece(lead, second ? -0.57 : 0, 0, seated ? 18 : second ? 55 : lounge ? 12 : 0, 1, { parentId, emotion, speaking, ...action });
        if (second) {
            const femaleLead = ['lady', 'architect', 'host'].includes(lead);
            const other = femaleLead ? (lounge ? 'guest' : modern ? 'director' : 'envoy') : (lounge ? 'host' : modern ? 'architect' : 'lady');
            piece(other, 0.66, seated ? 0 : 0.1, seated ? -18 : -58, 1, { parentId, emotion: 'thinking', speaking, ...(plan.motion === 'sit' ? action : {}) });
        }
    }
    const view = (position, target, fov) => ({ position, target, fov });
    const x = second ? -0.57 : 0;
    let points;
    if (shot === 'portrait' && second) {
        points = [view([0.25, -3.66, 1.46], [0, 0, 1.34], 31),
            view([0.51, -1.89, 1.55], [-0.39, -0.025, 1.49], 22),
            view([0.2, -1.39, 1.61], [-0.4, -0.05, 1.575], 21),
            view([-0.3, -1.64, 1.62], [0.38, 0, 1.54], 24),
            view([-0.52, -1.25, 1.65], [0.53, 0.03, 1.576], 18)];
    } else if (shot === 'portrait' && lounge) {
        points = [view([2.37, -4.16, 1.46], [-0.48, 0.43, 1.32], 28),
            view([1.31, -2.91, 1.565], [-0.14, 0, 1.43], 23),
            view([0.64, -1.97, 1.64], [0.06, -0.12, 1.555], 19),
            view([0.14, -1.62, 1.655], [0.053, -0.13, 1.601], 16.7)];
    } else if (shot === 'portrait') {
        points = [view([0.55, -5.3, 1.59], [0, 0, 1.14], 32), view([0.23, -2.54, 1.58], [x * 0.6, 0, 1.44], 26),
            view([x + (second ? 0.65 : -0.15), -1.45, 1.62], [x, 0, 1.565], 21),
            view([x + (second ? 0.64 : -0.24), -1.13, 1.643], [x, -0.06, 1.596], 19)];
    } else if (lounge) {
        points = [view([3.12, -3.98, 1.5], [-1.36, 1.89, 1.29], 42),
            view([1.12, -2.47, 1.24], [-1.86, 1.78, 1.15], 45),
            view([-0.62, -1.15, 1.12], [-2.27, 1.95, 1.02], 47),
            view([-0.32, 0.39, 1.52], [-1.34, 3.33, 1.36], 49)];
    } else if (indoor) {
        points = [view([-1.4, -7, 3.25], [0, 1, 1.9], 52), view([0.4, -4.1, 1.95], [0, 2.8, 1.84], 53),
            view([1.7, -1.83, 1.8], [0, 2.9, 1.7], 51)];
    } else if (shot === 'wide') {
        points = [view([21, -33, 29], [0, 6, 4], 47), view([1, -25, 19], [0, 10, 4], 43), view([-17, -20, 15], [0, 11, 4], 40)];
    } else points = [view([0, -21, 5.1], [0, 3, 2], 48), view([-1, -11, 2.8], [0, 5, 2], 52),
        view([1.65, -3, 1.72], [0, 7, 2.7], 57), view([2.15, 2.1, 2.45], [0, 12, 4], 53)];
    if (actor && plan.motion === 'sit') {
        for (const point of points) {
            point.position[2] -= 0.38;
            point.target[2] -= 0.38;
        }
    }
    if (actor && !second && plan.motion === 'walk') {
        const distance = Math.max(1, Math.round(seconds * 0.84)) * 0.646;
        const angle = (lounge ? 12 : 0) * Math.PI / 180;
        points = [0, 0.5, 1].map(t => {
            const dx = t * distance * Math.sin(angle), dy = -t * distance * Math.cos(angle);
            return view([dx + 1.2, dy - 3.85, 1.3], [dx, dy, 0.94], 32);
        });
    }
    value.tour = validateTour({ points, height, seconds, fps, sky });
    value.unit = 'm';
    value.light.preset = 'soft';
    value.camera = { ...points[0], id: value.camera?.id || randomUUID(), type: 'Camera' };
    return selectedId || set;
}
module.exports = { readPiece, describeFilm, buildFilm };
