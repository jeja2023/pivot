'use strict';

const { setTimeout: delay } = require('node:timers/promises');

function planPdfOcr(nativePages, options, batchPages) {
    const cache = options.cachedOcrPages instanceof Map ? options.cachedOcrPages : null;
    const refresh = options.refreshOcrPages instanceof Set ? options.refreshOcrPages : null;
    const policy = options.ocrPolicy;
    const previousFailures = new Set(Array.isArray(options.failedOcrPages) ? options.failedOcrPages : []);
    const pending = [], failed = [];
    let scanned = 0, overLimit = 0;
    const pages = nativePages.map(({ pageNumber, text }) => {
        const native = String(text || '').trim();
        if (native) return { pageNumber, text: native, source: 'native' };
        // 按原件中的扫描页序号计数，防止缓存命中或手动续处理绕过单文档上限。
        scanned++;
        const cached = String(cache?.get(pageNumber) || '').replace(/\r\n?/g, '\n').trim();
        const page = cached ? { pageNumber, text: cached, source: 'ocr' }
            : { pageNumber, text: '', source: 'omitted', error: '超出 OCR 页数上限' };
        if (cached && !refresh?.has(pageNumber)) return page;
        if (policy && scanned > policy.maxPages) {
            if (!cached) overLimit++;
            return page;
        }
        if (previousFailures.has(pageNumber) && !cached) {
            page.source = 'unavailable';
            page.error = '上次识别失败';
            failed.push(page);
        } else pending.push(page);
        return page;
    });
    // 关闭自动续处理时也让未尝试过的页排在历史失败页之前。
    const queue = pending.concat(failed);
    const planned = policy?.autoContinue ? queue : queue.slice(0, batchPages);
    return { pages, planned, overLimit };
}

async function runPdfOcrBatches(plan, options, batchPages, recognize) {
    const { signal, ocrPolicy, ocrSlots, onOcrProgress, onOcrPage } = options;
    const { pages, planned } = plan;
    const concurrency = ocrPolicy?.concurrency || 1;
    const retries = ocrPolicy?.retries || 0;
    let processed = pages.filter(page => page.text).length;
    let retry = 0;
    const report = () => onOcrProgress?.({ processed, total: pages.length, retry });
    async function processPage(page) {
        signal?.throwIfAborted();
        await ocrSlots?.acquire({ signal });
        try {
            signal?.throwIfAborted();
            let result;
            try {
                result = await recognize(page.pageNumber);
                if (!result.text) throw new Error('OCR 未识别到文字');
            } catch (error) {
                signal?.throwIfAborted();
                page.source = page.text ? 'ocr' : 'unavailable';
                page.error = String(error.message || error).slice(0, 300);
                return;
            }
            signal?.throwIfAborted();
            // 缓存写入失败交给持久任务恢复，不能把存储故障当成识别失败并发布缺页版本。
            await onOcrPage?.(page.pageNumber, result.text, result.location);
            if (!page.text) processed++;
            page.text = result.text;
            page.source = 'ocr';
            delete page.error;
        } finally {
            ocrSlots?.release();
            report();
        }
    }
    let remaining = planned;
    while (remaining.length) {
        signal?.throwIfAborted();
        report();
        if (retry) await delay(250 * 2 ** (retry - 1), undefined, { signal });
        for (let start = 0; start < remaining.length; start += batchPages) {
            const batch = remaining.slice(start, start + batchPages);
            let next = 0, fatal;
            async function worker() {
                while (!fatal && next < batch.length) {
                    try { await processPage(batch[next++]); }
                    catch (error) { fatal = error; }
                }
            }
            // 等待在途页面退出后再释放解析器和临时目录。
            await Promise.all(Array.from({ length: Math.min(concurrency, batch.length) }, worker));
            if (fatal) throw fatal;
        }
        if (retry >= retries) break;
        remaining = remaining.filter(page => page.error);
        retry++;
    }
}

module.exports = { planPdfOcr, runPdfOcrBatches };
