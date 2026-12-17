const fs = require('fs');
const crypto = require('crypto');
const sharp = require('sharp');

const { withPdfRenderer } = require('../../document-text');
const { buildManagedPath, pagesRoot, toProjectRelativePath } = require('./paths');
const { readImageMetadata } = require('./files');

async function writePageBuffer({ userId, jobId, pageNumber, buffer }) {
    const fileName = `${jobId}-gc1-page-${String(pageNumber).padStart(4, '0')}-${crypto.randomUUID()}.png`;
    const targetPath = await buildManagedPath(pagesRoot, userId, fileName);
    await fs.promises.writeFile(targetPath, buffer);
    let width = 0;
    let height = 0;
    try {
        const metadata = await sharp(targetPath).metadata();
        width = Number(metadata.width || 0);
        height = Number(metadata.height || 0);
    } catch (_err) {
        width = 0;
        height = 0;
    }
    return {
        pageNumber,
        imagePath: toProjectRelativePath(targetPath),
        width,
        height,
        pixelWidth: width,
        pixelHeight: height
    };
}

async function renderPdfPagesToFiles({ filePath, userId, jobId, options = {} }) {
    const requestedPages = Array.isArray(options.pageNumbers)
        ? Array.from(new Set(options.pageNumbers.map(value => Number.parseInt(value, 10)).filter(value => Number.isSafeInteger(value) && value > 0))).sort((a, b) => a - b)
        : [];
    return withPdfRenderer(filePath, options, async render => {
        const written = [];
        if (!requestedPages.length) {
            const pages = await render(options);
            for (const page of pages) written.push(await writePageBuffer({ userId, jobId, pageNumber: page.page, buffer: page.data }));
            return written;
        }
        for (const pageNumber of requestedPages) {
            await options.beforePage?.();
            const [page] = await render({ first: pageNumber, last: pageNumber, desiredWidth: options.desiredWidth });
            if (!page?.data || Number(page.page) !== pageNumber) throw new Error(`第 ${pageNumber} 页渲染失败，请检查原件。`);
            written.push(await writePageBuffer({ userId, jobId, pageNumber, buffer: page.data }));
        }
        return written;
    });
}

// BMP 保留原件，统一将受限尺寸的单帧预览转为 OCR 和导出都支持的 PNG。
async function readBitmap(filePath, render = false) {
    const raw = await fs.promises.readFile(filePath);
    if (raw.length < 54 || raw.toString('ascii', 0, 2) !== 'BM' || raw.readUInt32LE(14) < 40) throw new Error('不支持此 BMP 格式，请转换为 PNG。');
    const width = raw.readInt32LE(18);
    const height = Math.abs(raw.readInt32LE(22));
    if (width <= 0 || !height || width > 20000 || height > 20000 || width * height > 40000000) throw new Error('BMP 尺寸无效或过大，请缩小图片。');
    const { loadImage, createCanvas } = require('@napi-rs/canvas');
    const image = await loadImage(raw);
    if (image.width !== width || image.height !== height) throw new Error('BMP 尺寸不匹配，请重新保存图片。');
    if (!render) return { width, height };
    const canvas = createCanvas(width, height);
    canvas.getContext('2d').drawImage(image, 0, 0);
    return canvas.encode('png');
}

async function imageFileToPage({ filePath, relativePath, pageNumber = 1 }) {
    const metadata = await readImageMetadata(filePath);
    return {
        pageNumber,
        imagePath: relativePath,
        width: metadata.width,
        height: metadata.height
    };
}

module.exports = {
    imageFileToPage,
    readBitmap,
    renderPdfPagesToFiles,
    writePageBuffer
};
