// 高度图相邻区块共享边界采样。每块四边补垂直裙边，遮住不同精度之间的缝隙。
export const segments = 32;
export const tileLimit = 64;
export const tileBytes = (segments + 1) ** 2 * 2;
const vertices = (segments + 1) ** 2 + 4 * (segments + 1);
const triangles = 2 * segments ** 2 + 8 * segments;
export const terrainBudget = { vertices: vertices * tileLimit, triangles: triangles * tileLimit,
    decoded: (vertices * 32 + triangles * 12 + tileBytes) * tileLimit };

export function selectTiles({ width, depth, height, levels }, [x, y, z]) {
    const span = Math.max(width, depth);
    const vertical = Math.max(0, Math.abs(z) - height / 2);
    const distance = Math.hypot(vertical, Math.max(0, Math.abs(x) - width / 2), Math.max(0, Math.abs(y) - depth / 2));
    const range = Math.max(distance * 3, span / 8);
    const leaves = new Map();
    const add = (level, i, j) => {
        const w = width / (2 ** level), d = depth / (2 ** level);
        const dx = Math.max(0, Math.abs(x + width / 2 - (i + 0.5) * w) - w / 2);
        const dy = Math.max(0, Math.abs(y + depth / 2 - (j + 0.5) * d) - d / 2);
        const near = Math.hypot(dx, dy, vertical);
        if (near > range) return;
        const key = [level, i, j].join('_');
        leaves.set(key, { level, i, j, score: level < levels ? near / Math.max(w, d) : Infinity });
    };
    add(0, 0, 0);
    // 优先细分最靠近机位的区块。预算耗尽时保留完整父块。
    while (leaves.size + 3 <= tileLimit) {
        let choice, best = 1.55;
        for (const [key, tile] of leaves) if (tile.score < best) { best = tile.score; choice = key; }
        if (!choice) break;
        const { level, i, j } = leaves.get(choice);
        leaves.delete(choice);
        for (const a of [0, 1]) for (const b of [0, 1]) add(level + 1, 2 * i + a, 2 * j + b);
    }
    return Array.from(leaves.keys());
}

export function terrainMesh({ width, depth, height }, key, data) {
    const [level, col, row] = key.split('_').map(Number);
    const n = segments, stride = n + 1, steps = n * (2 ** level);
    const position = new Float32Array(vertices * 3), index = new Uint32Array(triangles * 3);
    const view = new DataView(data.buffer, data.byteOffset, tileBytes);
    let cursor = 0;
    function quad(a, b, c, d) {
        index.set([a, b, c, b, d, c], cursor);
        cursor += 6;
    }
    for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) {
        const k = j * stride + i;
        position.set([((col * n + i) / steps - 0.5) * width, ((row * n + j) / steps - 0.5) * depth,
            (view.getUint16(k * 2, true) / 65535 - 0.5) * height], k * 3);
        if (j < n && i < n) quad(k, k + 1, k + stride, k + stride + 1);
    }
    let base = stride ** 2;
    for (const [start, step] of [[0, 1], [n, stride], [base - 1, -1], [n * stride, -stride]]) {
        for (let i = 0; i <= n; i++) {
            const k = start + i * step;
            position.set([position[k * 3], position[k * 3 + 1], -height / 2], (base + i) * 3);
            if (i < n) quad(k, base + i, k + step, base + i + 1);
        }
        base += stride;
    }
    return { position, index };
}
