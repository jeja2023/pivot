/* 只从通过宿主校验的 PPTX 读取本地页面。XML 节点、链接和样式都不插入宿主文档。 */
(function (scope) {
    'use strict';
    const child = (node, tag) => Array.from(node?.children || []).find(item => item.localName === tag);
    const all = (node, tag) => Array.from(node?.getElementsByTagNameNS('*', tag) || []);
    const first = (node, tag) => node?.getElementsByTagNameNS('*', tag)[0];
    const attr = (node, name) => node?.getAttribute(name) || '';
    const relation = (node, key) => node?.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', key) || attr(node, 'r:' + key);
    function number(node, name, fallback = 0) {
        const raw = attr(node, name);
        const value = Number(raw);
        return raw && Number.isFinite(value) && Math.abs(value) < 1e9 ? value : fallback;
    }
    function color(node, fallback) {
        const value = attr(first(node, 'srgbClr'), 'val');
        return /^[\da-f]{6}$/i.test(value) ? '#' + value : fallback;
    }
    function links(root) {
        const map = new Map();
        for (const item of root?.children || []) {
            if (item.localName !== 'Relationship' || attr(item, 'TargetMode') === 'External') continue;
            map.set(attr(item, 'Id'), attr(item, 'Target'));
        }
        return map;
    }
    function drawText(ctx, shape, w, h, scale, ink) {
        let y = 0;
        for (const p of all(shape, 'p')) {
            const value = all(p, 't').map(item => item.textContent).join('').slice(0, 4000);
            const style = first(p, 'rPr') || first(p, 'defRPr');
            const size = Math.min(180, Math.max(8, number(style, 'sz', 1800) / 100 * 12700 * scale));
            ctx.font = (attr(style, 'b') === '1' ? 'bold ' : '') + size + 'px sans-serif';
            ctx.fillStyle = color(style, ink);
            ctx.textBaseline = 'top';
            const align = attr(child(p, 'pPr'), 'algn');
            ctx.textAlign = align === 'ctr' ? 'center' : align === 'r' ? 'right' : 'left';
            const x = align === 'ctr' ? w / 2 : align === 'r' ? w - 4 : 4;
            let line = '', width = 0;
            for (const character of value) {
                const advance = ctx.measureText(character).width;
                if (line && width + advance > w - 8) {
                    ctx.fillText(line, x, y);
                    line = ''; width = 0; y += size * 1.16;
                    if (y > h) return;
                }
                line += character;
                width += advance;
            }
            if (line) ctx.fillText(line, x, y);
            y += size * 1.16;
            if (y > h) return;
        }
    }
    async function picture(ctx, shape, refs, entries, w, h, office) {
        const target = refs.get(relation(first(shape, 'blip'), 'embed')) || '';
        const match = target.match(/^(?:\.\.\/|\/ppt\/)media\/([\w.-]+\.(?:png|jpe?g))$/iu);
        if (!match) return false;
        const bytes = await office.unpack(entries.get('ppt/media/' + match[1]), 8 * 1024 * 1024);
        if (!bytes || !(bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
            || [137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => bytes[i] === b))) return false;
        const image = await scope.createImageBitmap(new Blob([bytes]), {
            resizeWidth: Math.ceil(Math.max(1, Math.min(w, 1600))), resizeHeight: Math.ceil(Math.max(1, Math.min(h, 1200)))
        });
        try { ctx.drawImage(image, 0, 0, w, h); } finally { image.close(); }
        return true;
    }
    async function read(file) {
        const office = scope.Pivot.moduleApi('chat.sandboxOffice');
        const entries = office.directory(new Uint8Array(await file.arrayBuffer()));
        if (!entries) throw new Error('演示文稿目录无效。');
        const xml = path => office.xml(entries.get(path), 2 * 1024 * 1024);
        const root = await xml('ppt/presentation.xml');
        const size = first(root, 'sldSz');
        const width = number(size, 'cx'), height = number(size, 'cy');
        const rels = links(await xml('ppt/_rels/presentation.xml.rels'));
        const ids = all(child(root, 'sldIdLst'), 'sldId');
        if (!ids.length || ids.length > 100 || width <= 0 || height <= 0 || width / height > 4 || height / width > 3) {
            throw new Error('本地预览支持 1 至 100 页的常规尺寸文稿，请下载原文件或在工作台打开。');
        }
        const slides = ids.map((item, i) => {
            const part = (rels.get(relation(item, 'id')) || '').match(/^(?:\/ppt\/)?slides\/(slide\d+\.xml)$/u)?.[1];
            if (!part || !entries.has('ppt/slides/' + part)) throw new Error('文稿页序或页面引用无效。');
            return { part, title: '第 ' + (i + 1) + ' 页' };
        });
        async function draw(canvas, index, signal) {
            signal?.throwIfAborted();
            const slide = slides[index];
            const page = await xml('ppt/slides/' + slide.part);
            const tree = first(page, 'spTree');
            if (!tree || tree.childElementCount > 600 || tree.textContent.length > 120000) throw new Error('该页内容无效或过于复杂，请在工作台查看。');
            const refs = links(await xml('ppt/slides/_rels/' + slide.part + '.rels'));
            const ctx = canvas.getContext('2d');
            const scale = Math.min(1440 / width, 1080 / height);
            canvas.width = Math.round(width * scale); canvas.height = Math.round(height * scale);
            ctx.fillStyle = color(first(page, 'bgPr'), 'white');
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            let painted = 0, omitted = 0, pictures = 0;
            for (const shape of tree.children) {
                signal?.throwIfAborted();
                if (['nvGrpSpPr', 'grpSpPr'].includes(shape.localName)) continue;
                const transform = first(shape, 'xfrm');
                const off = child(transform, 'off'), ext = child(transform, 'ext');
                const w = number(ext, 'cx') * scale, h = number(ext, 'cy') * scale;
                if (!off || w < 0 || h < 0 || w > 5000 || h > 5000) { omitted++; continue; }
                ctx.save();
                try {
                    ctx.translate(number(off, 'x') * scale, number(off, 'y') * scale);
                    const props = child(shape, 'spPr');
                    const fill = color(child(props, 'solidFill'), '');
                    const stroke = color(child(props, 'ln'), '');
                    if (shape.localName === 'pic') {
                        if (++pictures <= 32 && await picture(ctx, shape, refs, entries, w, h, office)) painted++;
                        else omitted++;
                    } else if (shape.localName === 'sp' || shape.localName === 'cxnSp') {
                        const geometry = attr(child(props, 'prstGeom'), 'prst');
                        ctx.beginPath();
                        if (geometry === 'ellipse') ctx.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
                        else if (geometry === 'line' || shape.localName === 'cxnSp') { ctx.moveTo(0, 0); ctx.lineTo(w, h); }
                        else ctx.rect(0, 0, w, h);
                        if (fill) { ctx.fillStyle = fill; ctx.fill(); painted++; }
                        if (stroke) { ctx.strokeStyle = stroke; ctx.stroke(); painted++; }
                        const body = child(shape, 'txBody');
                        if (body?.textContent.trim()) {
                            ctx.beginPath(); ctx.rect(0, 0, w, h); ctx.clip();
                            drawText(ctx, body, w, h, scale, 'black');
                            painted++;
                        }
                    } else if (first(shape, 'tbl')) {
                        const rows = all(shape, 'tr');
                        if (rows.length > 100 || all(shape, 'tc').length > 1000) { omitted++; continue; }
                        rows.forEach((row, r) => {
                            const cells = all(row, 'tc');
                            cells.forEach((cell, c) => {
                                const cw = w / cells.length, ch = h / rows.length;
                                ctx.save(); ctx.translate(c * cw, r * ch);
                                ctx.fillStyle = color(child(cell, 'tcPr'), 'white'); ctx.fillRect(0, 0, cw, ch);
                                ctx.strokeStyle = 'silver'; ctx.strokeRect(0, 0, cw, ch);
                                ctx.beginPath(); ctx.rect(0, 0, cw, ch); ctx.clip();
                                drawText(ctx, cell, cw, ch, scale, 'black'); ctx.restore();
                            });
                        });
                        painted++;
                    } else omitted++;
                } catch (_) { omitted++; }
                finally { ctx.restore(); }
            }
            if (!painted) throw new Error('本页没有可本地显示的内容，请用原稿编辑打开或下载文件。');
            return omitted ? '本页部分对象需在原稿中查看。' : '';
        }
        return { slides, draw };
    }
    scope.Pivot.exposeModule('chat.sandboxPresentation', { read });
})(globalThis);
