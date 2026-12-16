'use strict';

const { ConcurrencySemaphore } = require('./concurrency');
const { extractDocumentTextWithOcrFallback } = require('./document-processing/text-extraction');
const { buildPdfPageSpans } = require('./knowledge-page-locator');
const { getKnowledgeLimits } = require('./resource-limits');

// 同进程内所有文档共用名额，避免索引并发和页面并发相乘。
let ocrSlots;
function getOcrSlots(concurrency) {
    if (!ocrSlots) ocrSlots = new ConcurrencySemaphore({ maxConcurrent: concurrency, maxQueueSize: 512, queueTimeoutMs: 600000 });
    else ocrSlots.updateMaxConcurrent(concurrency);
    return ocrSlots;
}

async function readKnowledgeDocumentFromPath(filePath, originalName = '', {
    limits = getKnowledgeLimits(), onCoverage, cachedOcrPages, onOcrPage, onOcrProgress,
    maxIndexChars, refreshOcrPages, failedOcrPages, signal
} = {}) {
    let coverage;
    const name = originalName || filePath;
    const text = await extractDocumentTextWithOcrFallback(filePath, '', name, {
        signal, maxOcrPages: limits.ocr.batchPages, ocrPolicy: limits.ocr,
        ocrSlots: /\.pdf$/i.test(name) ? getOcrSlots(limits.ocr.concurrency) : undefined,
        cachedOcrPages, refreshOcrPages, failedOcrPages, onOcrPage, onOcrProgress,
        onCoverage: result => { coverage = result; }
    });
    const maxChars = Math.min(Math.max(Number(maxIndexChars) || 0, limits.extractMaxChars), 10000000);
    const truncated = text.length > maxChars;
    onCoverage?.({
        sourcePageCount: coverage?.sourcePageCount ?? null,
        processedPages: coverage?.pages?.filter(page => page.source === 'native' || page.source === 'ocr').length ?? null,
        omittedPages: coverage?.omittedPages || [],
        ...(coverage?.ocrLimitPages ? { ocrLimitPages: coverage.ocrLimitPages, ocrMaxPages: coverage.ocrMaxPages } : {}),
        failedPages: coverage?.pages?.filter(page => page.source === 'unavailable').map(page => page.pageNumber) || [],
        originalChars: text.length, indexedChars: Math.min(text.length, maxChars), truncated,
        pageSpans: buildPdfPageSpans(coverage?.pages, maxChars),
        complete: !truncated && (coverage?.coverageComplete ?? true)
    });
    return text.slice(0, maxChars);
}

function describeCoverageWarning(coverage) {
    if (coverage?.complete !== false) return '';
    return [
        `正文未完整索引：已处理 ${coverage.processedPages ?? '-'} / ${coverage.sourcePageCount ?? '-'} 页`,
        coverage.ocrLimitPages && `已达到单文档 OCR 上限（${coverage.ocrMaxPages} 页），请拆分文档或联系管理员调高上限`,
        coverage.truncated && '正文超过字符上限',
        coverage.failedPages.length && `失败页 ${coverage.failedPages.join(',')}`,
        coverage.omittedPages.length && `未处理页 ${coverage.omittedPages.join(',')}`
    ].filter(Boolean).join('，');
}

module.exports = { readKnowledgeDocumentFromPath, describeCoverageWarning };
