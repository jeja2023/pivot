import * as shared from './sandbox-model-policy.js';

export const policy = shared.default || globalThis.PivotModelPolicy || globalThis.Pivot.moduleApi('chat.modelPolicy');
export const localOnly = '请使用资源内嵌的单文件模型，不能加载外部材质、贴图或缓冲区。';
export const invalid = '模型内容无效或结构过于复杂，请使用较小的静态三角网格。';
export const count = value => Number.isSafeInteger(value) && value >= 0;
export const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
export function check(condition, message = invalid) {
    if (!condition) throw new Error(message);
}
export function checkSize(size, limits) {
    check(count(size) && size > 0 && size <= limits.encoded,
        '请选择不超过 ' + limits.encoded / 1048576 + ' MiB 的非空模型。');
}
const names = { encoded: '编码体积', decoded: '解码缓冲区', memory: '预计内存', nodes: '节点', meshes: '网格',
    materials: '材质', textures: '纹理', images: '图片', vertices: '顶点', triangles: '三角面', primitives: '绘制图元' };
export function checkBudget(stats, limits, scene = false) {
    for (const [key, label] of Object.entries(names)) {
        const value = stats[key] ?? 0;
        check(count(value) && value <= limits[key], (scene ? '组合场景' : '模型') + label + '超出安全上限，请减少对象、贴图或简化网格。');
    }
    return stats;
}
export function combine(items, limits) {
    const stats = {};
    for (const item of items) {
        for (const key of Object.keys(names)) stats[key] = (stats[key] || 0) + (item[key] || 0);
    }
    return checkBudget(stats, limits, true);
}

export const stages = ['预检', '解码', '创建几何', '上传纹理', '完成'];
export function abortIfNeeded(signal) {
    if (signal?.aborted) throw new DOMException('已取消导入。', 'AbortError');
}
export function schedule(signal) {
    let last = performance.now();
    return async (force = false) => {
        abortIfNeeded(signal);
        if (force || performance.now() - last > 8) {
            await new Promise(resolve => setTimeout(resolve, 0));
            abortIfNeeded(signal);
            last = performance.now();
        }
    };
}
// 只保留本地计数和分类，不采集文件名、内容或异常原文。
function failureReason(error) {
    if (error?.name === 'AbortError') return '取消';
    const details = safeFailure(error);
    for (const name of ['压缩比', '解码', '外部', '贴图', '扩展', '超时', '索引', '包围盒', '组合场景', '上限', 'MiB', '文件类型']) {
        if (details.includes(name)) return name === 'MiB' ? '文件大小' : name;
    }
    return '结构或数据无效';
}
export function record(stage, result, stats = {}, error) {
    const values = {};
    for (const key of Object.keys(names)) if (count(stats[key])) values[key] = stats[key];
    const event = { stage, result, ...values };
    if (error) event.reason = failureReason(error);
    if (typeof document !== 'undefined') document.dispatchEvent(new CustomEvent('pivot:model-metrics', { detail: event }));
    return event;
}
export function safeFailure(error) {
    const text = error?.message || '';
    return /^[\u3400-\u9fff][\u3400-\u9fff，。、；：A-Za-z0-9 +\-]{1,120}$/.test(text)
        ? text : '文件解析失败，请检查模型和贴图是否完整，或先导出未压缩的静态模型。';
}
