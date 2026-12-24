// 浏览器按时间取样，Blender 工作进程从同一函数生成逐帧表演。角度均为角色局部弧度。
function smooth(x) {
    const k = Math.max(0, Math.min(1, x));
    return k * k * (3 - 2 * k);
}

function peak(t, start, attack, release) {
    return t < start ? smooth(1 + (t - start) / attack) : smooth(1 - (t - start) / release);
}

function skeletalPose(actor, time, seconds, voice, listen) {
    const rotations = Array.from({ length: 13 }, () => [0, 0, 0]);
    const start = actor.start ?? 0, end = Math.min(seconds, actor.end ?? seconds);
    const t = Math.max(0, Math.min(time, end) - start);
    const length = Math.max(0.01, end - start);
    const k = smooth(t / 0.42) * smooth((end - time) / 0.45) * (actor.strength ?? 0.85);
    const motion = actor.motion || 'auto';
    const offset = [0, 0, 0];
    let nod = 0;
    if (motion === 'nod') nod = k * 0.24 * (0.5 - 0.5 * Math.cos(t * 6.2));
    if (motion === 'present' || motion === 'auto') {
        const reach = k * (motion === 'auto' ? voice * 0.42 : 0.8 + 0.16 * Math.sin(t * 2.6));
        rotations[3] = [-0.36 * reach, 0, 0.24 * reach];
        rotations[4] = [-0.96 * reach, -0.24 * reach, 0];
        rotations[1][1] = -reach * 0.07;
    }
    if (motion === 'wave') {
        rotations[3] = [-0.92 * k, 0, 1.24 * k];
        rotations[4] = [-1.35 * k, 0, (0.55 + 0.26 * Math.sin(7.3 * t)) * k];
    }
    if (motion === 'sit') {
        // 大腿前抬，膝盖反向弯曲。落座后脚底保持在原地面高度。
        const angle = 1.51 * (actor.strength ?? 1);
        for (const i of [7, 10]) {
            rotations[i][0] = -angle;
            rotations[i + 1][0] = angle;
        }
        offset[1] = -0.41 * (1 - Math.cos(angle));
        rotations[1][0] = 0.08;
        for (const i of [3, 5]) { rotations[i][0] = -0.25; rotations[i + 1][0] = -0.88; }
    }
    if (motion === 'walk') {
        const stride = (actor.strength ?? 0.85) * 0.38;
        const phase = t / length * Math.max(1, Math.round(length * 0.84)) * 2 * Math.PI;
        const amount = k * Math.sin(phase);
        offset[0] = 0.033 * amount;
        offset[1] = -0.028 * Math.abs(amount);
        offset[2] = phase / Math.PI * stride;
        for (const [i, sign] of [[7, 1], [10, -1]]) {
            const swing = sign * amount;
            const bend = Math.max(0, sign * k * Math.cos(phase)) * 0.51;
            rotations[i][0] = -0.32 * swing - 0.46 * bend;
            rotations[i + 1][0] = bend;
            rotations[i + 2][0] = 0.32 * swing - 0.54 * bend;
            rotations[i === 7 ? 3 : 5][0] = 0.25 * swing;
        }
        rotations[1][1] = 0.08 * amount;
    }
    rotations[1][0] += 0.015 * listen;
    return { rotations, offset, nod };
}

export function actingPose(actor, order, cast, time, seconds) {
    const paired = cast.length === 2;
    const dialogue = paired && cast.every(n => n.speaking);
    const local = time + 0.71 * order;
    const part = time / seconds;
    const handover = 0.55;
    const cue = actor.cues?.find(c => time >= c[0] && time < c[1]);
    const turn = !actor.speaking ? 0 : actor.cues ? (cue?.[3] || 0) : !dialogue ? 1 : order === 0
        ? 1 - smooth((part - handover + 0.097) / 0.066) : smooth((part - handover + 0.018) / 0.054);
    const beat = time * 3.47 + order * 0.82;
    const emphasis = smooth((Math.sin(beat) + 0.66) / 1.18);
    const voice = actor.cues ? turn : turn * (0.21 + 0.79 * emphasis);
    const jaw = voice * (0.58 - 0.32 * Math.cos(beat * 6) - 0.1 * Math.cos(beat * 4.45));
    const breath = 0.46 - 0.4 * Math.cos(local * 1.62);
    const shift = 0.42 + 0.37 * Math.sin(local * 1.19 - 1.06);
    const blink = peak((local + 0.96) % 4.73, 1.81, 0.07, 0.127)
        + peak((local + 0.96) % 4.73, 4.22, 0.062, 0.104);
    const listen = (1 - turn) * peak((local + 0.39) % 2.96, 1.4, 0.2, 0.37);
    const expression = { happy: 'Happy', sad: 'Sad', angry: 'Angry', thinking: 'Thinking' }[actor.emotion];
    const weights = {
        Eyes_Closed_Max: blink,
        Eyes_Squint: 0.047 + 0.036 * Math.sin(local * 2.5) + 0.05 * listen,
        Eyebrows_Raised_Left: 0.047 + 0.22 * voice + 0.12 * listen,
        Eyebrows_Raised_Right: 0.034 + 0.17 * voice + 0.17 * listen,
        Jaw_Lower: jaw * 0.4,
        aa_02: jaw * 0.63,
        ow_08: Math.max(0, Math.sin(beat * 2.63)) * 0.36 * voice,
        p_b_m_21: Math.max(0, Math.cos(beat * 6)) * 0.25 * voice,
        f_v_18: Math.max(0, Math.sin(beat * 4)) * 0.12 * voice,
        Breathe: breath, Shift: shift,
        Gesture: !actor.motion || actor.motion === 'auto' ? turn * (0.06 + 0.54 * peak((local + 0.11) % 4.08, 1.24, 0.89, 1.08)) : 0
    };
    if (actor.cues) {
        const shape = cue?.[2];
        weights.Jaw_Lower = voice * (shape === 'A' ? 0.54 : shape === 'O' ? 0.33 : 0);
        weights.aa_02 = shape === 'A' ? voice * 0.82 : 0;
        weights.ow_08 = shape === 'O' ? voice : 0;
        weights.p_b_m_21 = shape === 'M' ? voice : 0;
        weights.f_v_18 = shape === 'F' ? voice : 0;
    }
    if (expression) weights[expression] = 0.29 + 0.19 * smooth(part * 3.2) + 0.09 * emphasis;
    // 计算另一位角色的方位。分组和手动换位不会交换说话顺序。
    let bearing = -0.053;
    if (paired) {
        const from = actor.location || [0, 0, 0], to = cast[1 - order].location || [0, 0, 0];
        const yaw = Math.atan2(to[0] - from[0], from[1] - to[1]) - (actor.rotation?.[2] || 0) * Math.PI / 180;
        bearing = Math.max(-0.77, Math.min(0.77, Math.atan2(Math.sin(yaw), Math.cos(yaw))));
    }
    bearing = ({ front: 0, left: -0.56, right: 0.56 })[actor.gaze] ?? bearing;
    const gaze = 0.041 * Math.tanh(Math.sin(local * 2.45) * 4.6);
    const { rotations, offset, nod } = skeletalPose(actor, time, seconds, voice, listen);
    rotations[2] = [0.006 + 0.012 * Math.sin(2.42 * local) + 0.025 * voice + 0.096 * listen + nod,
        bearing * 0.67 + 0.047 * Math.sin(1.7 * local) + 0.017 * Math.sin(local * 3.91),
        0.028 * Math.sin(local * 1.8 + 0.41) - 0.017 * voice];
    return {
        weights, rotations, offset,
        collar: ['host', 'guest'].includes(actor.model) ? [0.028 * shift, 0.009 * breath, 0.007 * shift + 0.008 * breath] : [0, 0, 0],
        eyeX: -0.004 + 0.015 * Math.sin(local * 1.66) - 0.052 * listen,
        eyeY: bearing * 0.33 + gaze
    };
}

// 关节使用随站点发布的角色局部坐标，Y 向上，Z 朝前。只在试拍副本上建立蒙皮。
export const joints = [
    ['hips', -1, 0, 0.88, 0], ['chest', 0, 0, 1.07, 0], ['neck', 1, 0, 1.495, 0],
    ['armL', 1, 0.212, 1.34, 0], ['forearmL', 3, 0.25, 1.102, 0.05],
    ['armR', 1, -0.212, 1.34, 0], ['forearmR', 5, -0.25, 1.102, 0.05],
    ['thighL', 0, 0.096, 0.87, 0], ['shinL', 7, 0.096, 0.46, 0], ['footL', 8, 0.096, 0.085, 0],
    ['thighR', 0, -0.096, 0.87, 0], ['shinR', 10, -0.096, 0.46, 0], ['footR', 11, -0.096, 0.085, 0]
];

const ease = (x, lo, hi) => smooth((x - lo) / (hi - lo));
export function influences(x, y, period) {
    const left = x >= 0;
    const arm = left ? 3 : 5, thigh = left ? 7 : 10;
    const shoulder = ease(Math.abs(x), period ? 0.205 : 0.153, period ? 0.31 : 0.222)
        * ease(y, 0.66, 0.79) * (1 - ease(y, 1.29, 1.42));
    const elbow = 1 - ease(y, 1.02, 1.18);
    const chest = ease(y, 0.93, 1.21);
    const knee = 1 - ease(y, 0.37, 0.54);
    const ankle = 1 - ease(y, 0.06, 0.17);
    const leg = (1 - ease(y, 0.78, 0.96)) * (1 - shoulder);
    const weights = [
        [0, (1 - shoulder - leg) * (1 - chest)], [1, (1 - shoulder - leg) * chest],
        [arm, shoulder * (1 - elbow)], [arm + 1, shoulder * elbow],
        [thigh, leg * (1 - knee)], [thigh + 1, leg * knee * (1 - ankle)], [thigh + 2, leg * ankle]
    ];
    return weights.filter(([, w]) => w > 1e-7);
}
