// 浏览器按时间取样，Blender 工作进程从同一函数生成逐帧表演。角度均为角色局部弧度。
function smooth(x) {
    const k = Math.max(0, Math.min(1, x));
    return k * k * (3 - 2 * k);
}

function peak(t, start, attack, release) {
    return t < start ? smooth(1 + (t - start) / attack) : smooth(1 - (t - start) / release);
}

export function actingPose(actor, order, cast, time, seconds) {
    const paired = cast.length === 2;
    const dialogue = paired && cast.every(n => n.speaking);
    const local = time + 0.71 * order;
    const part = time / seconds;
    const handover = 0.55;
    const turn = !actor.speaking ? 0 : !dialogue ? 1 : order === 0
        ? 1 - smooth((part - handover + 0.097) / 0.066) : smooth((part - handover + 0.018) / 0.054);
    const beat = time * 3.47 + order * 0.82;
    const emphasis = smooth((Math.sin(beat) + 0.66) / 1.18);
    const voice = turn * (0.21 + 0.79 * emphasis);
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
        Gesture: turn * (0.06 + 0.88 * peak((local + 0.11) % 4.08, 1.24, 0.89, 1.08))
    };
    if (expression) weights[expression] = 0.29 + 0.19 * smooth(part * 3.2) + 0.09 * emphasis;
    // 计算另一位角色的方位。分组和手动换位不会交换说话顺序。
    let bearing = -0.053;
    if (paired) {
        const from = actor.location || [0, 0, 0], to = cast[1 - order].location || [0, 0, 0];
        const yaw = Math.atan2(to[0] - from[0], from[1] - to[1]) - (actor.rotation?.[2] || 0) * Math.PI / 180;
        bearing = Math.max(-0.77, Math.min(0.77, Math.atan2(Math.sin(yaw), Math.cos(yaw))));
    }
    const gaze = 0.041 * Math.tanh(Math.sin(local * 2.45) * 4.6);
    return {
        weights, breath, shift,
        pitch: 0.006 + 0.012 * Math.sin(2.42 * local) + 0.025 * voice + 0.096 * listen,
        yaw: bearing * 0.67 + 0.047 * Math.sin(1.7 * local) + 0.017 * Math.sin(local * 3.91),
        roll: 0.028 * Math.sin(local * 1.8 + 0.41) - 0.017 * voice,
        eyeX: -0.004 + 0.015 * Math.sin(local * 1.66) - 0.052 * listen,
        eyeY: bearing * 0.33 + gaze
    };
}
