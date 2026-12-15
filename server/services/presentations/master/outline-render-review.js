'use strict';

const { createHash } = require('node:crypto');
const sharp = require('sharp');
const runtime = require('./runtime');
const { toneFor } = require('./outline-visual-contract');

const sha256 = value => createHash('sha256').update(value).digest('hex');
const maximumPage = 8 * 1024 * 1024;
const failure = (message, pageNumber = 0) =>
    Object.assign(runtime.error(message, 'PPT_MASTER_OUTLINE_FINAL_REVIEW_REQUIRED', 422), { pageNumber });

// 只有宿主排版的组件保证右侧和下方留白。按导出后的实际模块坐标检查原分辨率，
// 纵向扫描右边距、横向扫描下边距，忽略贯穿整条扫描线的纯色分隔线和轻微抗锯齿。
async function checkComponentMargins(thumbnail, frames, page, palette) {
    const { data, info: { width, height } } = await thumbnail.clone().flatten({ background: '#FFFFFF' })
        .removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
    const pixel = (x, y) => {
        const pos = (y * width + x) * 3;
        return (data[pos] * 3 + data[pos + 1] * 6 + data[pos + 2]) / 10;
    };
    const paper = [palette.bg, ...(page === 1 ? [palette.primary] : [])];
    if (!paper.some(color => [0, 1, 2].every(c => Math.abs(data[(width - 3) * 3 + c]
        - parseInt(color.slice(1 + 2 * c, 3 + 2 * c), 16)) <= 12))) {
        throw failure(`第 ${page} 页导出底色与锁定色板不一致，请核对模板和导出主题。`, page);
    }
    function varied(length, shadeAtOffset) {
        let low = 255, high = 0;
        for (let i = 0; i < length; i++) {
            const shade = shadeAtOffset(i);
            low = Math.min(low, shade);
            high = Math.max(high, shade);
            if (high - low > 90) return true;
        }
        return false;
    }
    for (const frame of frames) {
        const left = Math.max(0, Math.round(frame.x * width)), top = Math.max(0, Math.round(frame.y * height));
        const right = Math.min(width, Math.round((frame.x + frame.w) * width));
        const bottom = Math.min(height, Math.round((frame.y + frame.h) * height));
        let across = 0, below = 0;
        for (let x = right + 2; x < Math.min(width, right + Math.round(width * 0.02)); x++) {
            if (varied(bottom - top, i => pixel(x, top + i))) across++;
        }
        for (let y = bottom + 2; y < Math.min(height, bottom + Math.round(height * 0.012)); y++) {
            if (varied(right - left, i => pixel(left + i, y))) below++;
        }
        if (across >= 3 || below >= 3) {
            throw Object.assign(failure(`第 ${page} 页导出后文字超出模块${across >= 3 ? '右侧' : '下方'}边界，请重新排版。`, page),
                { componentOverflow: true });
        }
    }
}

async function reviewRenderedPage(image, mode, page, { strictTone = false, frames, palette } = {}) {
    const thumbnail = sharp(image, { limitInputPixels: 6000000 });
    const info = await thumbnail.metadata();
    if (info.format !== 'png' || info.width < 320 || info.height < 180
        || Math.abs(info.width / info.height - 1280 / 720) > 0.025) {
        throw failure('第 ' + page + ' 页的最终渲染尺寸或格式异常。', page);
    }
    if (frames && palette) await checkComponentMargins(thumbnail, frames, page, palette);
    const { data, info: thumb } = await thumbnail.resize(256, 144, { fit: 'fill' }).flatten({ background: '#FFFFFF' })
        .removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
    const brightness = index => 0.2126 * data[index] + 0.7152 * data[index + 1] + 0.0722 * data[index + 2];
    const hist = new Uint32Array(256);
    for (let i = 0; i < data.length; i += thumb.channels) hist[Math.round(brightness(i))]++;
    const dominant = Math.max(...hist);
    const main = hist.indexOf(dominant);
    const total = thumb.width * thumb.height;
    const different = hist.reduce((sum, count, bucket) => Math.abs(bucket - main) >= 16 ? sum + count : sum, 0);
    if (different < Math.max(20, total * 0.0007)) throw failure('第 ' + page + ' 页最终渲染接近空白。', page);
    const warnings = [];
    if (mode !== 'template') {
        const corners = [[6, 5], [249, 5], [6, 138], [249, 138]];
        const matches = corners.filter(([x, y]) => {
            const value = brightness((y * thumb.width + x) * thumb.channels);
            return mode === 'light' ? value >= 150 : value <= 125;
        });
        let tonePixels = 0;
        for (let b = 0; b < 256; b++) {
            if (mode === 'light' ? b >= 150 : b <= 125) tonePixels += hist[b];
        }
        const dominantMatches = mode === 'light' ? main >= 150 : main <= 125;
        // 兼容非对称封面/深浅装饰带遮挡边角；非严格模式降级为 P1 明暗提示而不阻断整稿交付。
        if (matches.length < 2 && !(tonePixels / total >= 0.45 && dominantMatches)) {
            const msg = '第 ' + page + ' 页最终背景与确认的配色明暗不一致。';
            if (strictTone) throw failure(msg, page);
            warnings.push({ page, code: 'RENDER_TONE_ADVISORY', message: msg });
        }
    }
    return { page, previewDigest: sha256(image), width: info.width, height: info.height, warnings };
}

async function verifyRenderedOutline(user, id, { exportPath, checklist, digest, outline, composition, signal },
    { execute = runtime.execute, readOutput = runtime.readOutput } = {}) {
    signal?.throwIfAborted();
    const result = await execute(user, id, { action: 'inspect_export', path: exportPath, checklist }, { signal });
    const revision = sha256(digest + JSON.stringify(checklist));
    const expected = new Map(composition.pages.map(item => [item.page, item]));
    const roster = result?.pages || [];
    if (roster.length !== outline.pages.length || expected.size !== roster.length || result?.pageReview?.failedPages?.length
        || new Set(roster.map(item => item.page)).size !== roster.length) throw failure('整稿最终渲染缺页，无法登记正式交付。');
    const maxTotalBytes = Math.min(160 * 1024 * 1024, Math.max(32 * 1024 * 1024, roster.length * 4 * 1024 * 1024));
    const toneMode = toneFor(outline.productionProfile);
    for (const item of roster) {
        if (!expected.has(item.page) || item.file !== 'review-' + revision + '-' + item.page + '.png') {
            throw failure('最终预览与当前 PPTX 摘要或放映页序不一致。');
        }
    }
    // 并发拉取并核对最终渲染图（限 4 路），缩短大页数文稿的终稿核验等待。
    const pages = new Array(roster.length);
    let size = 0;
    let cursor = 0;
    const workerCount = Math.min(4, roster.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
        while (cursor < roster.length) {
            const idx = cursor++;
            const item = roster[idx];
            signal?.throwIfAborted();
            const image = await readOutput(user, id, item.file, maximumPage, { signal });
            size += image.length;
            if (size > maxTotalBytes) throw failure('整稿渲染超过检查上限，请拆分文稿。');
            const reviewed = await reviewRenderedPage(image, toneMode, item.page, {
                frames: composition.frames?.[item.page - 1],
                palette: !outline.componentPages || outline.componentPages.includes(item.page) ? outline.componentPalette : undefined
            });
            pages[idx] = { ...expected.get(item.page), ...reviewed };
        }
    }));
    if (new Set(pages.map(item => item.previewDigest)).size !== pages.length) {
        const repeated = pages.find((item, index) => pages.slice(0, index).some(previous => previous.previewDigest === item.previewDigest));
        throw failure('第 ' + repeated.page + ' 页的最终渲染与此前页面完全相同。', repeated.page);
    }
    const warnings = [
        ...(Array.isArray(composition.warnings) ? composition.warnings : []),
        ...pages.flatMap(item => item.warnings || [])
    ];
    return {
        status: 'passed', engine: 'LibreOffice', pptxDigest: digest, exportRevision: revision,
        pages: pages.map(({ warnings: _pageWarnings, ...rest }) => rest).sort((a, b) => a.page - b.page),
        ...(warnings.length ? { warnings } : {})
    };
}

module.exports = { verifyRenderedOutline, reviewRenderedPage };
