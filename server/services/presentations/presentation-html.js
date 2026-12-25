'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const { presentationError } = require('./presentation-schema');

const escape = value => String(value).replace(/[&<>"']/gu, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const hash = value => crypto.createHash('sha256').update(value).digest('base64');

// 离线脚本和样式均为应用常量。文稿数据只进入转义文本、图片和数值属性。
const script = [
    "const pages = Array.from(document.querySelectorAll('main>section'));",
    "const bar = document.querySelector('nav'), count = bar.querySelector('output');",
    "const previous = bar.querySelector('[data-nav=\"prev\"]'), next = bar.querySelector('[data-nav=\"next\"]'), step = bar.querySelector('[data-nav=\"step\"]');",
    "const stepLabel = step.querySelector('[data-step-label]') || step;",
    "let index = 0, visible = Infinity;",
    "function show(page, limit = Infinity) {",
    "  index = Math.max(0, Math.min(page, pages.length - 1));",
    "  pages.forEach((item, position) => { item.hidden = position !== index; });",
    "  const layers = pages[index].querySelectorAll('[data-step]');",
    "  visible = Math.min(limit, layers.length);",
    "  layers.forEach((layer, i) => { layer.hidden = i >= visible; });",
    "  const stepping = visible < layers.length;",
    "  previous.disabled = index === 0; next.disabled = index === pages.length - 1;",
    "  step.disabled = !layers.length; step.classList.toggle('is-stepping', stepping); stepLabel.textContent = stepping ? '展开下一项' : '逐步展开';",
    "  count.textContent = (index + 1) + ' / ' + pages.length + (stepping ? ' · 已展开 ' + visible + ' 项' : '');",
    "}",
    "previous.onclick = () => show(index - 1); next.onclick = () => show(index + 1);",
    "step.onclick = () => show(index, visible >= pages[index].querySelectorAll('[data-step]').length ? 0 : visible + 1);",
    "document.addEventListener('keydown', e => {",
    "  if (e.target.closest('input,select') || e.altKey || e.ctrlKey || e.metaKey) return;",
    "  if (e.key === 'ArrowRight') next.click(); if (e.key === 'ArrowLeft') previous.click();",
    "  if (e.key === ' ' && !e.target.closest('button,summary')) { e.preventDefault(); step.click(); }",
    "});",
    "for (const field of document.querySelectorAll('input')) {",
    "  field.hidden = false; field.oninput = () => {",
    "    const rows = [...field.closest('details').querySelectorAll('tbody tr')];",
    "    for (const row of rows) row.hidden = !row.cells[0].textContent.toLowerCase().includes(field.value.trim().toLowerCase());",
    "    field.nextElementSibling.textContent = '匹配 ' + rows.filter(row => !row.hidden).length + ' 项';",
    "  };",
    "}",
    "bar.hidden = false; show(0);"
].join('\n');
const viewerStyles = [
    'body{background:var(--bg-side);font-size:.82rem;line-height:1.55}body [hidden]{display:none!important}',
    'main{max-width:90rem;margin:auto;padding:0 1rem}',
    'nav{position:sticky;top:0;z-index:2;display:flex;justify-content:center;padding:10px 1rem;background:var(--bg-side);backdrop-filter:blur(8px);border-bottom:1px solid var(--border-subtle)}',
    '.deck-nav-inner{display:inline-flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:8px;max-width:100%;padding:5px 8px;border:1px solid var(--border);border-radius:999px;background:var(--surface);box-shadow:var(--shadow-sm)}',
    '.deck-nav-pager{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:center}',
    '.deck-nav-divider{width:1px;height:18px;background:var(--border);flex:0 0 auto}',
    '.deck-nav-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:30px;min-height:30px;padding:0 12px;border-radius:999px;font-size:.78rem;font-weight:600;white-space:nowrap;transition:background .15s ease,border-color .15s ease,color .15s ease,opacity .15s ease}',
    '.deck-nav-btn svg{flex:0 0 auto}.deck-nav-btn:focus-visible{outline:2px solid var(--primary);outline-offset:2px}',
    '.deck-nav-btn.btn-secondary:hover:not(:disabled),.deck-nav-step.is-stepping{border-color:var(--primary);color:var(--primary);background:var(--surface-subtle)}',
    '@supports (color:color-mix(in srgb,red,blue)){',
    'nav{background:color-mix(in srgb,var(--bg-side) 88%,transparent)}',
    '.deck-nav-btn:focus-visible{outline-color:color-mix(in srgb,var(--primary) 55%,transparent)}',
    '.deck-nav-btn.btn-secondary:hover:not(:disabled){border-color:color-mix(in srgb,var(--primary) 45%,var(--border));background:color-mix(in srgb,var(--primary) 7%,var(--surface))}',
    '.deck-nav-step.is-stepping{border-color:color-mix(in srgb,var(--primary) 45%,var(--border));background:color-mix(in srgb,var(--primary) 10%,var(--surface))}',
    '}',
    'button:disabled{cursor:not-allowed;opacity:.45}',
    '.deck-nav-counter{display:inline-flex;align-items:center;justify-content:center;min-width:60px;height:30px;padding:0 11px;border-radius:999px;background:var(--bg-side);border:1px solid var(--border-subtle);color:var(--text-main);font-size:.76rem;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}',
    'summary{cursor:pointer;font-weight:600}input.form-input{width:min(100%,20rem);margin-block:8px}',
    'details output{padding-inline:6px;color:var(--text-muted)}section{padding-block:12px}.canvas{position:relative;margin:auto;max-width:132vh;border:1px solid var(--border);border-radius:var(--radius-sm);overflow:hidden;box-shadow:var(--shadow-sm)}',
    'img{width:100%;vertical-align:top}img+img{position:absolute;inset:0}details{overflow:auto;padding-block:.5rem}',
    'table{border-collapse:collapse;width:100%;background:var(--surface)}td,th{padding:6px 8px;border:1px solid var(--border);text-align:start}th{background:var(--bg-tertiary)}meter{max-width:7rem;margin-inline:.5rem}',
    'p{overflow-wrap:anywhere}@media (max-width:540px){nav{padding:8px 10px}.deck-nav-inner{width:100%;border-radius:var(--radius-md);padding:6px;gap:6px}.deck-nav-divider{display:none}.deck-nav-btn{padding:0 10px;font-size:.75rem}}',
    '@media print{nav{display:none}body section[hidden],body img[hidden]{display:block!important}section{break-after:page}}'
].join('');

function chartTable(chart) {
    const { columns, rows } = chart.data;
    const max = Math.max(1, ...rows.flatMap(row => row.slice(1).map(Math.abs)));
    const cell = (value, index) => '<td>' + escape(value) + (index ? '<meter min="-' + max + '" max="' + max + '" value="' + value + '"></meter>' : '') + '</td>';
    return '<details><summary>筛选图表数据 · ' + columns.slice(1).map(escape).join('、') + '</summary>'
        + '<input type="search" class="form-input" aria-label="按分类筛选" placeholder="按分类筛选" hidden><output aria-live="polite"></output><table class="data-table compact-table"><thead><tr>'
        + columns.map(value => '<th scope="col">' + escape(value) + '</th>').join('') + '</tr></thead><tbody>'
        + rows.map(row => '<tr>' + row.map(cell).join('') + '</tr>').join('') + '</tbody></table></details>';
}

async function renderHtml(presentation, options, slideSvg) {
    const theme = await fs.readFile(path.resolve(__dirname, '../../../client/common/styles/theme.css'), 'utf8');
    const css = theme.replace(/\r\n?/gu, '\n') + '\n' + viewerStyles;
    const chunks = [], images = new Map();
    let size = 0;
    const assetResolver = async ref => {
        if (!images.has(ref)) {
            const asset = await options.assetResolver?.(ref);
            if (!asset?.buffer || !/^image\//u.test(asset.mimeType)) throw presentationError('网页演示缺少可用图片，请检查素材权限后重试。', 422);
            const buffer = await sharp(asset.buffer, { animated: false, limitInputPixels: 48000000 }).png().toBuffer();
            images.set(ref, { buffer, mimeType: 'image/png' });
        }
        return images.get(ref);
    };
    for (const [index, slide] of presentation.slides.entries()) {
        options.signal?.throwIfAborted();
        const elements = slide.elements.filter(item => item.visible);
        const layers = [];
        await slideSvg(slide, presentation, { ...options, assetResolver, layers });
        const pictures = layers.map(({ svg, item }) => {
            const alt = item?.content?.text || item?.alt || (item?.type === 'table' ? [item.columns, ...item.rows].flat().join(' ') :
                item?.type === 'diagram' ? item.items.join(' ') : item?.type === 'chart' ? item.data.columns.join(' ') : '');
            const step = item && !item.locked && item.id !== 'title' && item.type !== 'shape' && item.type !== 'chart';
            size += Buffer.byteLength(svg);
            if (size > 48000000) throw presentationError('离线网页超过容量，请压缩图片或减少页数后重试。', 413);
            return '<img' + (step ? ' data-step' : '') + ' alt="' + escape(alt) + '" src="data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64') + '">';
        });
        const charts = elements.filter(item => item.type === 'chart');
        chunks.push('<section aria-label="第 ' + (index + 1) + ' 页"><div class="canvas">' + pictures.join('') + '</div>'
            + charts.map(chartTable).join('') + (elements.some(item => ['attachment', 'media'].includes(item.type)) ? '<p>音视频和附件仅显示静态信息。</p>' : '') + '</section>');
    }
    const policy = "default-src 'none'; img-src data:; base-uri 'none'; form-action 'none'; script-src 'sha256-" + hash(script)
        + "'; style-src 'sha256-" + hash(css) + "'";
    return Buffer.from('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + policy
        + '"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escape(presentation.title) + '</title><style>' + css
        + '</style></head><body><nav hidden aria-label="演示控制"><div class="deck-nav-inner"><div class="deck-nav-pager" role="group" aria-label="翻页控制">'
        + '<button type="button" class="btn-secondary btn-sm deck-nav-btn" data-nav="prev"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg><span>上一页</span></button>'
        + '<output class="deck-nav-counter" aria-live="polite"></output>'
        + '<button type="button" class="btn-primary btn-sm deck-nav-btn" data-nav="next"><span>下一页</span><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg></button>'
        + '</div><span class="deck-nav-divider" aria-hidden="true"></span>'
        + '<button type="button" class="btn-secondary btn-sm deck-nav-btn deck-nav-step" data-nav="step"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16M4 12h12M4 18h8"/></svg><span data-step-label>逐步展开</span></button>'
        + '</div></nav>'
        + '<noscript>当前为静态阅读模式，全部页面和数据已展开，可滚动查看。</noscript><main>' + chunks.join('')
        + '</main><script>' + script + '</script></body></html>', 'utf8');
}

function verifyHtml(buffer, presentation) {
    const html = buffer.toString('utf8');
    const pages = [...html.matchAll(/<section [^>]*>([\s\S]*?)<\/section>/gu)].map(match => match[1]);
    const issues = [];
    if (pages.length !== presentation.slides.length || !html.includes('<script>' + script + '</script>')) {
        issues.push({ code: 'HTML_PAGES', message: '网页页数或离线交互组件缺失。' });
    }
    for (const [index, slide] of presentation.slides.entries()) {
        const page = pages[index] || '';
        for (const item of slide.elements.filter(element => element.visible)) {
            if ((item.type === 'text' && !page.includes('alt="' + escape(item.content.text) + '"'))
                || (item.type === 'chart' && !page.includes(chartTable(item)))) {
                issues.push({ slideId: slide.id, code: 'HTML_CONTENT', message: '第 ' + (index + 1) + ' 页网页内容与文稿不一致。' });
            }
        }
        if (slide.background?.pattern && slide.background.pattern !== 'none' && !page.includes('data:image/svg+xml;base64,')) {
            issues.push({ slideId: slide.id, code: 'HTML_VISUAL_LAYER', message: '第 ' + (index + 1) + ' 页背景视觉层缺失。' });
        }
    }
    return { status: issues.length ? 'blocked' : 'passed', slideCount: pages.length, issues, checkedScope: ['page_count', 'text', 'chart_data', 'visual_layers', 'offline_controls'] };
}

module.exports = { renderHtml, verifyHtml };
