import { abortIfNeeded, check, checkSize, policy, record, stages } from './sandbox-model-budget.mjs';
import { inspectModel } from './sandbox-model-formats.mjs';

const types = {
    glb: ['model/gltf-binary'], gltf: ['model/gltf+json', 'application/json', 'text/plain'],
    stl: ['model/stl', 'application/sla', 'application/vnd.ms-pki.stl', 'text/plain'],
    obj: ['model/obj', 'text/plain', 'application/x-tgif'], ply: ['model/ply', 'text/plain']
};
async function workerJob(file, ext, { signal, progress, flags, host }) {
    let url, worker;
    try {
        if (host) worker = new Worker('/common/sandbox-assets/model/sandbox-model-worker.mjs', { type: 'module' });
        else {
            // 隔离页无同源权限。入口为固定模块，不能从文件内容拼接工作线程脚本。
            const { default: source } = await import('./vendor/sandbox/model-codecs/worker.mjs');
            abortIfNeeded(signal);
            url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
            worker = new Worker(url);
        }
    } catch {
        abortIfNeeded(signal);
        if (url) URL.revokeObjectURL(url);
        return null;
    }
    return new Promise((resolve, reject) => {
        const stop = () => {
            worker.terminate();
            if (url) URL.revokeObjectURL(url);
            signal?.removeEventListener('abort', cancel);
            clearTimeout(timer);
        };
        const cancel = () => { stop(); reject(new DOMException('已取消导入。', 'AbortError')); };
        const timer = setTimeout(() => { stop(); reject(new Error('本地解码超时，请分拆模型后重试。')); }, 60000);
        signal?.addEventListener('abort', cancel, { once: true });
        let started = false;
        worker.onerror = event => {
            event.preventDefault();
            stop();
            if (started) reject(new Error('工作线程中断，请简化模型后重试。'));
            else resolve(null);
        };
        worker.onmessage = ({ data }) => {
            if (signal?.aborted) return;
            started = true;
            if (data.stage !== undefined) return progress(data.stage, data.ratio, data.stats);
            stop();
            if (data.error) reject(new Error(data.error));
            else resolve(data.result);
        };
        try { worker.postMessage({ file, ext, flags }); }
        catch { stop(); resolve(null); }
    });
}

export async function prepareModel(file, ext, options = {}) {
    const { signal, directory, host } = options;
    const flags = policy.features(options.flags);
    const limits = policy.budget(flags, ext);
    let stage = 0, stats = { encoded: file.size };
    const progress = (index, ratio, budget) => {
        abortIfNeeded(signal);
        stage = index;
        if (budget) stats = budget;
        options.progress?.(index, ratio, budget);
    };
    try {
        progress(0, 0);
        checkSize(file.size, limits);
        if (ext !== 'usdz' || !host) {
            const mime = file.type.split(';')[0];
            check(Array.isArray(types[ext]) && (!mime || mime === 'application/octet-stream' || types[ext].includes(mime)),
                '请检查模型扩展名与文件类型是否匹配。');
        }
        let parsed;
        if (ext !== 'usdz' && typeof Worker === 'function' && (host || typeof OffscreenCanvas === 'function')) {
            parsed = await workerJob(file, ext, { signal, flags, progress, host });
        }
        abortIfNeeded(signal);
        if (!parsed) {
            options.fallback?.();
            parsed = await inspectModel(await file.arrayBuffer(), ext, directory, { signal, flags, progress });
        }
        abortIfNeeded(signal);
        record(stages[1], parsed.views ? '网格已复核' : '预检通过', parsed.stats);
        return parsed;
    } catch (error) {
        record(stages[stage], error.name === 'AbortError' ? '取消' : '校验失败', stats, error);
        throw error;
    }
}
