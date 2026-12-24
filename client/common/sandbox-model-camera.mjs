// 时长是相邻两机位之间的权重。硬切区间保持前一机位，不借用切点另一侧的曲线切线。
export function shotAt(points, fraction) {
    const span = i => points[i].span ?? 1;
    const last = points.length - 1;
    let remaining = fraction * points.slice(0, -1).reduce((sum, _, i) => sum + span(i), 0);
    let index = 0;
    while (index < last - 1 && remaining >= span(index)) remaining -= span(index++);
    const a = points[index], b = points[index + 1];
    const k = fraction >= 1 ? 1 : Math.max(0, Math.min(1, remaining / span(index)));
    const ease = k * k * (3 - 2 * k);
    const mode = a.transition || 'spline';
    const blend = mode === 'cut' ? Number(k >= 1) : mode === 'linear' ? k : ease;
    const mix = (x, y) => x + (y - x) * blend;
    function sample(key) {
        return a[key].map((x, axis) => {
            const y = b[key][axis];
            if (mode !== 'spline') return mix(x, y);
            const prev = points[index - 1];
            const before = prev && prev.transition !== 'cut' ? prev[key][axis] : 2 * x - y;
            const after = b.transition !== 'cut' && points[index + 2] ? points[index + 2][key][axis] : 2 * y - x;
            return mix(x, y) + 0.42 * ((y - before) * k * (1 - k) ** 2 + (after - x) * k * k * (k - 1));
        });
    }
    const distance = (p, q) => Math.hypot(...p.map((x, i) => x - q[i]));
    const position = sample('position'), target = sample('target');
    const focus = a.focus || b.focus ? mix(a.focus ?? distance(a.position, a.target), b.focus ?? distance(b.position, b.target))
        : distance(position, target);
    if (distance(position, target) < 1e-8) throw new Error('路线经过注视点，请调整机位后重试。');
    return { position, target, fov: mix(a.fov, b.fov), focus };
}

// 服务器静帧按保存的时间轴重新计算，不能让浏览器代替工作进程指定关键帧的位置或方向。
export function frameCamera(tour, frame) {
    const count = tour?.seconds * tour?.fps;
    if (!Number.isInteger(frame) || frame < 0 || frame >= count || !(tour?.points.length >= 2)) {
        throw new Error('请保存至少两个机位，选择有效帧。');
    }
    const shot = shotAt(tour.points, frame / (count - 1));
    const { position, target, fov } = shot;
    const [x, y, z] = target.map((v, i) => v - position[i]);
    const distance = Math.hypot(x, y, z);
    const horizontal = Math.hypot(x, y);
    const up = horizontal ? [-x * z / horizontal / distance, -y * z / horizontal / distance, horizontal / distance] : [0, 1, 0];
    return { position, target, fov, up, aspect: 16 / 9, near: Math.max(0.000001, Math.min(0.01, distance / 100)),
        far: Math.max(100000, distance * 2) };
}
