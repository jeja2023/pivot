// 固定分辨率、周期噪声。浏览器与渲染进程用同一份纹理数据，项目只保存材质名。
export const finishes = {
    oak: ['浅橡木', [0.64, 0.37, 0.16], 0, 0.58],
    walnut: ['胡桃木', [0.29, 0.116, 0.042], 0, 0.52],
    marble: ['大理石', [0.93, 0.9, 0.84], 0, 0.25],
    concrete: ['混凝土', [0.49, 0.47, 0.44], 0, 0.94],
    steel: ['拉丝钢', [0.75, 0.8, 0.84], 0.94, 0.43],
    brass: ['黄铜', [0.97, 0.64, 0.23], 0.92, 0.36],
    ceramic: ['青瓷砖', [0.18, 0.5, 0.52], 0, 0.22],
    canvas: ['亚麻织物', [0.74, 0.62, 0.45], 0, 0.97]
};

function noise(x, y, w, h) {
    const floorX = Math.floor(x * w), floorY = Math.floor(y * h);
    const at = (i, j) => {
        const v = Math.sin(((floorX + i) % w) * 74.3 + ((floorY + j) % h) * 37.91) * 24032.224;
        return v - Math.floor(v);
    };
    const mix = (a, b, k) => a + (b - a) * k * k * (3 - 2 * k);
    const u = x * w - floorX;
    return mix(mix(at(0, 0), at(1, 0), u), mix(at(0, 1), at(1, 1), u), y * h - floorY);
}

function grain(key, x, y) {
    const tau = Math.PI * 2;
    const fine = noise(x, y, 256, 256);
    const clouds = noise(x, y, 4, 4) + noise(x, y, 12, 12) * 0.22;
    if (key === 'canvas') return 0.42 + 0.27 * Math.cos(x * tau * 48) * Math.cos(y * tau * 48) + fine * 0.28;
    if (key === 'ceramic') return Math.min(x % 0.25, y % 0.25) < 0.008 ? 0.14 : 0.78 + clouds * 0.09;
    if (key === 'marble') {
        const veins = Math.sin(tau * (x + y + 0.25 * clouds + 0.02 * noise(x, y, 48, 48)));
        return 0.78 + clouds * 0.15 - 0.64 * Math.exp(-Math.abs(veins) * 14);
    }
    if (key === 'steel' || key === 'brass') return 0.42 + noise(x, y, 5, 256) * 0.47 + fine * 0.1;
    if (key === 'concrete') return 0.28 + clouds * 0.3 + fine * 0.32 - (fine < 0.034 ? 0.24 : 0);
    const ring = Math.sin(tau * (y * 17 + clouds * 0.71 + 0.45 * Math.sin(x * tau)));
    return 0.48 + ring * 0.13 + noise(x, y, 9, 192) * 0.27 - 0.26 * Math.pow(Math.abs(ring), 20);
}

export function surfacePixels(key) {
    const size = 256;
    const relief = new Float32Array(size * size);
    const data = () => new Uint8Array(size * size * 4);
    const map = data(), normalMap = data(), roughnessMap = data();
    const depth = { concrete: 1.4, canvas: 1.2, marble: 0.06, ceramic: 0.85 }[key] ?? 0.28;
    for (let i = 0; i < relief.length; i++) relief[i] = grain(key, (i % size) / size, Math.floor(i / size) / size);
    for (let i = 0; i < relief.length; i++) {
        const level = relief[i];
        const color = Math.round(Math.min(255, 150 + 111 * level));
        const roughness = Math.round(Math.min(255, 250 - 73 * level));
        const dx = depth * (relief[i - i % size + (i + 255) % size] - relief[i - i % size + (i + 1) % size]);
        const dy = depth * (relief[(i + size) % relief.length] - relief[(i - size + relief.length) % relief.length]);
        const scale = 127 / Math.hypot(dx, dy, 1);
        map.set([color, color, color, 255], 4 * i);
        normalMap.set([128 + dx * scale, 128 + dy * scale, 128 + scale, 255], 4 * i);
        roughnessMap.set([255, roughness, 255, 255], 4 * i);
    }
    return { map, normalMap, roughnessMap };
}
