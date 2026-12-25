'use strict';

let templateWorkers = 0;
async function parsePptxTemplateInWorker(buffer, options, { publicError, Worker, path }) {
    if (!Buffer.isBuffer(buffer)) throw publicError('PPTX 模板内容无效。', 400, 'PRESENTATION_PPTX_TEMPLATE_INVALID');
    if (templateWorkers >= 2) throw publicError('模板解析任务较多，请稍后重试。', 429, 'PRESENTATION_PPTX_TEMPLATE_BUSY');
    const worker = new Worker(path.join(__dirname, 'presentation-pptx-template-worker.js'), {
        resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 }
    });
    templateWorkers++;
    return await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (callback, value) => {
            if (settled) return;
            settled = true; clearTimeout(timeout);
            worker.terminate().catch(() => {});
            callback(value);
        };
        const timeout = setTimeout(() => finish(reject, publicError('PPTX 模板解析超时。', 408, 'PRESENTATION_PPTX_TEMPLATE_TIMEOUT')), 30_000);
        worker.once('exit', () => {
            templateWorkers--;
            if (!settled) finish(reject, publicError('模板解析进程意外退出，请稍后重试。', 422, 'PRESENTATION_PPTX_TEMPLATE_WORKER_FAILED'));
        });
        worker.once('error', error => finish(reject, publicError('PPTX 模板解析工作进程失败：' + String(error?.message || ''), 422, 'PRESENTATION_PPTX_TEMPLATE_WORKER_FAILED')));
        worker.once('message', message => {
            if (!message?.ok) return finish(reject, publicError(message?.error?.message || 'PPTX 模板解析失败。', Number(message?.error?.status || 400), message?.error?.code || 'PRESENTATION_PPTX_TEMPLATE_INVALID'));
            const parsed = message.parsed || {};
            parsed.assets = (parsed.assets || []).map(asset => ({ ...asset, buffer: Buffer.from(asset.buffer || []) }));
            finish(resolve, parsed);
        });
        try {
            worker.postMessage({ buffer, options: { filename: options.filename, name: options.name, importMode: options.importMode || options.import_mode } });
        } catch (error) { finish(reject, error); }
    });
}

module.exports = { parsePptxTemplateInWorker };
