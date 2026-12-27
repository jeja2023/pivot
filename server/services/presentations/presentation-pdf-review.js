'use strict';

const { PDFDocument } = require('pdf-lib');
const { extractPdfTextByPage } = require('../document-processing/text-extraction');
const { compact } = require('./presentation-pptx-xml');

async function verifyPdfExport(buffer, presentation, { signal } = {}) {
    const issues = [];
    const file = await PDFDocument.load(buffer);
    const pages = await extractPdfTextByPage(Buffer.from(buffer));
    if (file.getPageCount() !== presentation.slides.length || pages.length !== presentation.slides.length) {
        issues.push({ code: 'PDF_PAGE_COUNT', message: 'PDF 页数与文稿不一致。' });
    }
    for (const [index, slide] of presentation.slides.entries()) {
        signal?.throwIfAborted();
        const size = file.getPages()[index]?.getSize();
        if (!size || size.width !== presentation.width * 0.75 || size.height !== presentation.height * 0.75) {
            issues.push({ slideId: slide.id, code: 'PDF_SIZE', message: '第 ' + (index + 1) + ' 页画布大小不一致。' });
        }
        let text = compact(pages[index]?.text);
        for (const element of slide.elements.filter(item => item.visible)) {
            const values = element.type === 'text' ? [element.content.text] : element.type === 'table' ? [element.columns, ...element.rows].flat() : [];
            for (const value of values.map(compact).filter(Boolean)) {
                if (!text.includes(value)) issues.push({ slideId: slide.id, elementId: element.id, code: 'PDF_TEXT', message: '第 ' + (index + 1) + ' 页文字或表格回读不一致。' });
                else text = text.replace(value, '');
            }
        }
    }
    return { status: issues.length ? 'blocked' : 'passed', slideCount: pages.length, issues, checkedScope: ['page_count', 'dimensions', 'text', 'table_cells'] };
}

module.exports = { verifyPdfExport };
