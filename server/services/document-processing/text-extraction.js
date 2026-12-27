const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const { extractDocumentText, extractPdfTextByPage, withPdfPageReader, renderPdfPages, truncateExtractedText } = require('../../document-text');
const { planPdfOcr, runPdfOcrBatches } = require('./pdf-ocr-batches');
const { normalizeEngine, recognizePage } = require('./ocr');

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);

function isImageDocument(filename = '') {
    return IMAGE_EXTENSIONS.has(path.extname(String(filename || '')).toLowerCase());
}

function normalizeOcrOptions(options = {}) {
    return {
        signal: options.signal,
        engine: normalizeEngine(options.engine || process.env.DOCUMENT_PROCESSING_OCR_ENGINE || 'http'),
        language: options.language || options.lang || 'ch',
        timeoutMs: Math.min(Math.max(Number.parseInt(options.timeoutMs || process.env.DOCUMENT_PROCESSING_OCR_TIMEOUT_MS || process.env.OCR_SERVICE_TIMEOUT_MS || '120000', 10) || 120000, 5000), 600000),
        password: options.password || '',
        maxOcrPages: Math.min(Math.max(Number.parseInt(options.maxOcrPages, 10) || 10, 1), 100),
        desiredWidth: Math.min(Math.max(Number.parseInt(options.desiredWidth, 10) || 1600, 800), 3200)
    };
}

function resultToText(result) {
    const text = String(result?.text || '').trim();
    if (text) return text;
    return (result?.blocks || [])
        .map(block => String(block?.text || '').trim())
        .filter(Boolean)
        .join('\n')
        .trim();
}

async function ocrImageFile(filePath, options = {}) {
    const result = await recognizePage(filePath, normalizeOcrOptions(options));
    return resultToText(result);
}

async function ocrPdfFile(filePath, options = {}) {
    const safe = normalizeOcrOptions(options);
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pivot-pdf-ocr-'));
    const imagePaths = [];
    try {
        const pages = await renderPdfPages(filePath, {
            password: safe.password,
            maxPages: safe.maxOcrPages,
            desiredWidth: safe.desiredWidth
        });
        const texts = [];
        for (const page of pages) {
            const pageNo = Number(page.page || texts.length + 1);
            const imagePath = path.join(tmpDir, `page-${String(pageNo).padStart(4, '0')}.png`);
            await fs.promises.writeFile(imagePath, page.data);
            imagePaths.push(imagePath);
            const text = await ocrImageFile(imagePath, safe);
            if (text) texts.push(text);
        }
        return texts.join('\n\n').trim();
    } finally {
        await Promise.all(imagePaths.map(imagePath => fs.promises.rm(imagePath, { force: true }).catch(() => {})));
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
}

async function extractPdfTextWithPageFallback(filePath, options = {}) {
    const safe = normalizeOcrOptions(options);
    const params = {
        password: safe.password,
        ...(Array.isArray(options.pageNumbers) && options.pageNumbers.length ? { pageNumbers: options.pageNumbers } : {})
    };
    const consume = (pages, render) => processPdfPages(filePath, pages, safe, options, options.renderPdfPages || render);
    safe.signal?.throwIfAborted();
    if (options.extractPdfTextByPage) return consume(await options.extractPdfTextByPage(filePath, params), renderPdfPages);
    return withPdfPageReader(filePath, params, consume);
}

async function processPdfPages(filePath, nativePages, safe, options, render) {
    safe.signal?.throwIfAborted();
    const plan = planPdfOcr(nativePages, options, safe.maxOcrPages);
    const { pages, planned, overLimit } = plan;
    const tmpDir = planned.length ? await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pivot-mixed-pdf-ocr-')) : '';
    async function recognize(pageNumber) {
        await options.beforeOcrPage?.();
        const [rendered] = await render(filePath, { password: safe.password, desiredWidth: safe.desiredWidth, first: pageNumber, last: pageNumber, maxPages: 1 });
        safe.signal?.throwIfAborted();
        if (!rendered?.data) throw new Error('页面渲染失败');
        const imagePath = path.join(tmpDir, `page-${String(pageNumber).padStart(4, '0')}.png`);
        try {
            await fs.promises.writeFile(imagePath, rendered.data);
            let text, location = null;
            if (options.ocrImageFile) text = await options.ocrImageFile(imagePath, safe);
            else {
                const result = await recognizePage(imagePath, safe);
                text = resultToText(result);
                const dimensions = await sharp(rendered.data).metadata();
                location = {
                    width: dimensions.width, height: dimensions.height,
                    blocks: (result.blocks || []).slice(0, 10000).map(block => ({ text: String(block.text || '').slice(0, 1000), bbox: block.bbox }))
                };
            }
            return { text: String(text || '').replace(/\r\n?/g, '\n').trim(), location };
        } finally {
            await fs.promises.rm(imagePath, { force: true }).catch(() => {});
        }
    }
    try {
        await runPdfOcrBatches(plan, options, safe.maxOcrPages, recognize);
        safe.signal?.throwIfAborted();
        const omittedPages = pages.filter(page => page.source === 'omitted').map(page => page.pageNumber);
        return {
            pages,
            sourcePageCount: pages.length,
            plannedPageCount: pages.length - omittedPages.length,
            omittedPages,
            ...(overLimit ? { ocrLimitPages: overLimit, ocrMaxPages: options.ocrPolicy.maxPages } : {}),
            coverageComplete: pages.every(page => page.source !== 'unavailable' && page.source !== 'omitted')
        };
    } finally {
        if (tmpDir) await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
}

async function extractDocumentTextWithOcrFallback(filePath, mimeType = '', originalName = '', options = {}) {
    options.signal?.throwIfAborted();
    const name = originalName || filePath || '';
    const ext = path.extname(String(name)).toLowerCase();
    if (isImageDocument(name)) {
        return ocrImageFile(filePath, options);
    }

    if (ext === '.pdf' || String(mimeType || '').toLowerCase() === 'application/pdf') {
        if (options.ocrFallback === false) return extractDocumentText(filePath, mimeType, name, options);
        const result = await extractPdfTextWithPageFallback(filePath, options);
        const body = result.pages.map(page => String(page.text || '').trim()).filter(Boolean).join('\n\n').trim();
        options.onCoverage?.(result);
        return body;
    }
    const text = await extractDocumentText(filePath, mimeType, name, options);
    if (String(text || '').trim() || options.ocrFallback === false) return text || '';
    return text || '';
}

module.exports = {
    IMAGE_EXTENSIONS,
    extractDocumentText,
    extractDocumentTextWithOcrFallback,
    extractPdfTextByPage,
    extractPdfTextWithPageFallback,
    isImageDocument,
    ocrImageFile,
    ocrPdfFile,
    renderPdfPages,
    truncateExtractedText
};
