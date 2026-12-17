'use strict';

const { PDFName } = require('pdf-lib');

// 渲染器输出的是裁切、旋转后的可见页面。坐标转换始终以其左下角为原点。
function visiblePage(page) {
    const media = page.getMediaBox();
    const crop = page.getCropBox();
    const x = Math.max(media.x, crop.x);
    const y = Math.max(media.y, crop.y);
    const w = Math.min(media.x + media.width, crop.x + crop.width) - x;
    const h = Math.min(media.y + media.height, crop.y + crop.height) - y;
    const unit = page.node.lookup(PDFName.of('UserUnit'))?.asNumber?.() || 1;
    const rotation = (page.getRotation().angle % 360 + 360) % 360;
    if (!(w > 0 && h > 0 && unit > 0) || rotation % 90) throw new Error('页面尺寸或旋转角度异常，请检查原件。');
    const [width, height] = rotation % 180 ? [h * unit, w * unit] : [w * unit, h * unit];
    function rect(left, bottom, rw, rh) {
        const l = left / unit, b = bottom / unit, a = rw / unit, d = rh / unit;
        if (rotation === 90) return { x: x + w - b - d, y: y + l, width: d, height: a };
        if (rotation === 180) return { x: x + w - l - a, y: y + h - b - d, width: a, height: d };
        if (rotation === 270) return { x: x + b, y: y + h - l - a, width: d, height: a };
        return { x: x + l, y: y + b, width: a, height: d };
    }
    return { width, height, rotation, unit, rect };
}

function renderWidth(box, dpi, maxWidth = 10000) {
    const width = Math.max(1, Math.round(box.width * dpi / 72));
    if (width > maxWidth || width * Math.ceil(box.height * width / box.width) > 80 * 1024 * 1024) {
        throw new Error('页面像素尺寸过大，请降低分辨率或调整页面大小后重试。');
    }
    return width;
}

module.exports = { visiblePage, renderWidth };
