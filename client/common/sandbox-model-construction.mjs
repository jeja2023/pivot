import * as THREE from 'three';
import './sandbox-model-budget.mjs';
import * as shared from './sandbox-model-scene.js';

export const scene = shared.default || globalThis.PivotModelScene || globalThis.Pivot.moduleApi('chat.modelScene');

function workerMain(generate) {
    self.onmessage = ({ data }) => {
        try {
            const rows = generate(data, () => self.postMessage({ step: true }), true);
            const buffers = rows.flatMap(r => [r.position, r.normal, r.uv, r.index].filter(Boolean).map(a => a.buffer));
            self.postMessage({ rows }, [...new Set(buffers)]);
        } catch { self.postMessage({ error: true }); }
    };
}

export async function construct(value, signal, progress) {
    const stats = scene.inspect(value);
    if (!stats.tools) return new Map();
    const { default: generate } = await import('./vendor/sandbox/model-codecs/solids.mjs');
    const canceled = new Error('已取消计算，原模型已保留。');
    if (signal.aborted) throw canceled;
    // 隔离页只运行随离线库发布的固定函数。节点及用户输入一律经结构化消息传递。
    const url = URL.createObjectURL(new Blob(['(', workerMain.toString(), ')(', generate.toString(), ');'], { type: 'text/javascript' }));
    let worker, timer, cancel;
    try {
        try { worker = new Worker(url); }
        catch { throw new Error('布尔计算需要工作线程，请启用浏览器工作线程或移除工具。'); }
        const rows = await new Promise((resolve, reject) => {
            cancel = () => reject(canceled);
            signal.addEventListener('abort', cancel, { once: true });
            timer = setTimeout(() => reject(new Error('布尔计算超时，请减少工具后重试。')), 8000);
            let step = 0;
            worker.onerror = () => reject(new Error('计算线程中断，请重新打开项目。'));
            worker.onmessage = ({ data }) => {
                if (data.error) reject(new Error('布尔结果为空或超出上限，请调整工具。'));
                else if (data.step) progress(++step, stats.tools);
                else resolve(data.rows);
            };
            worker.postMessage(value.nodes.filter(n => n.cutters));
        });
        const result = new Map(rows.map(row => [row.id, row]));
        scene.inspect(value, result);
        return result;
    } finally {
        clearTimeout(timer);
        if (cancel) signal.removeEventListener('abort', cancel);
        worker?.terminate();
        URL.revokeObjectURL(url);
    }
}

export function restoreGeometry(data) {
    const geometry = new THREE.BufferGeometry();
    for (const key of ['position', 'normal', 'uv']) geometry.setAttribute(key, new THREE.BufferAttribute(data[key], key === 'uv' ? 2 : 3));
    if (data.index) geometry.setIndex(new THREE.BufferAttribute(data.index, 1));
    return geometry;
}
