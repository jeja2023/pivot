'use strict';

const { extractPdfTextByPage } = require('../../../document-text');

function layerError(message) {
    return Object.assign(new Error(message), { status: 409, code: 'SEARCHABLE_TEXT_INCOMPLETE' });
}

function normalized(text) {
    return String(text || '').normalize('NFKC').replace(/\s+/gu, '');
}

function visibleSize(row, width, height) {
    let box = row.cropBox;
    try { if (row.crop_box_json) box = JSON.parse(row.crop_box_json); } catch (_) { box = null; }
    if (box?.visibleSize) return [Number(row.pdf_width), Number(row.pdf_height)];
    const w = Number(box?.width || row.pdf_width || row.pdfWidth || width * 72 / 220);
    const h = Number(box?.height || row.pdf_height || row.pdfHeight || height * 72 / 220);
    return Math.abs(Number(row.rotation || 0)) % 180 === 90 ? [h, w] : [w, h];
}

// 无稳定坐标时，按实际字宽拆行，保持阅读顺序和完整文字。
function drawSearchableText({ page, row, blocks, font, width, height, rectFor }) {
    const body = String(row.text || '').trim();
    const number = row.page_number || row.pageNumber || 1;
    if (!body || row.processing_state === 'failed') throw layerError(`第 ${number} 页没有可搜索的文字，请完成识别或复核后重试。`);
    const entries = blocks.map(block => ({ text: String(block.text || '').trim(), rect: rectFor(block) })).filter(item => item.text);
    const located = entries.length && normalized(entries.map(e => e.text).join('')) === normalized(body)
        && entries.every(e => e.rect && e.rect.width > 0 && e.rect.x < width && e.rect.y < height && !/[\r\n]/.test(e.text));
    if (located) {
        for (const { text, rect } of entries) {
            const size = Math.min(rect.height * 0.72, 32, Math.min(rect.width, width - rect.x) / Math.max(font.widthOfTextAtSize(text, 1), 0.01));
            page.drawText(text, { x: rect.x, y: Math.min(rect.y, height - size), size, font });
        }
    } else {
        const chunks = body.split(/\r?\n/u).flatMap(line => line.match(/.{1,64}/gu) || []);
        const step = height * 0.94 / chunks.length;
        chunks.forEach((line, index) => {
            const size = Math.min(12, step * 0.8, width * 0.94 / Math.max(font.widthOfTextAtSize(line, 1), 0.01));
            page.drawText(line, { x: width * 0.03, y: height * 0.97 - (index + 1) * step, size, font });
        });
    }
    return Boolean(located);
}

async function verifySearchableText(bytes, pages) {
    const extracted = await extractPdfTextByPage(Buffer.from(bytes));
    for (const [index, page] of pages.entries()) {
        const actual = normalized(extracted[index]?.text);
        const expected = normalized(page.text);
        if (!expected || !actual || actual !== expected) {
            throw layerError(`第 ${page.page_number || index + 1} 页文字层回读不一致，请核对原文或导出文本。`);
        }
    }
}

module.exports = { visibleSize, drawSearchableText, verifySearchableText };
