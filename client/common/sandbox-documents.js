/* 只读已通过宿主校验的文件。所有 XML 节点留在分离文档内，不加载图片、外部关系或执行公式。 */
(function (scope) {
    'use strict';
    const office = scope.Pivot.moduleApi('chat.sandboxOffice');
    const first = (root, tag) => root?.getElementsByTagNameNS('*', tag)[0];
    const children = (root, tag) => Array.from(root?.children || []).filter(item => item.localName === tag);
    const attr = (item, key) => item?.getAttribute(key) || '';
    const value = item => attr(item, 'w:val') || item?.getAttributeNS('http://schemas.openxmlformats.org/wordprocessingml/2006/main', 'val');
    const size = 1024 * 1024;
    const unsupported = () => new Error('文件过大或结构不支持轻量预览，请下载原文件查看。');

    function words(root) {
        const blocks = [];
        const body = first(root, 'body');
        if (!body) throw unsupported();
        let remaining = 5000;
        let truncated = false;
        function paragraph(item) {
            const parts = [];
            for (const run of item.getElementsByTagNameNS('*', 'r')) {
                if (first(run, 'vanish')) continue;
                for (const child of run.children) {
                    if (child.localName === 't') parts.push(child.textContent);
                    if (child.localName === 'tab') parts.push('\t');
                    if (child.localName === 'br' || child.localName === 'cr') parts.push('\n');
                    if (child.localName === 'drawing' || child.localName === 'pict') parts.push('〔图片〕');
                }
            }
            return parts.join('');
        }
        for (const item of body.children) {
            if (blocks.length >= 500 || remaining <= 0) { truncated = true; break; }
            if (item.localName === 'p') {
                const text = paragraph(item);
                const heading = /^(?:heading|标题)\s*([1-4])$/iu.exec(value(first(item, 'pStyle')) || '');
                if (text) blocks.push(heading ? { type: 'heading', level: Number(heading[1]), text } : { type: 'paragraph', text });
                if (value(first(item, 'br')) === 'page' || attr(first(item, 'br'), 'w:type') === 'page') blocks.push({ type: 'page_break' });
            } else if (item.localName === 'tbl') {
                const rows = [];
                for (const row of children(item, 'tr')) {
                    const cells = children(row, 'tc');
                    if (cells.length > 50 || rows.length >= 200 || cells.length > remaining) { truncated = true; break; }
                    remaining -= cells.length;
                    rows.push(cells.map(cell => children(cell, 'p').map(paragraph).join('\n')));
                }
                if (rows.length) blocks.push({ type: 'table', header: rows.shift(), rows });
            }
        }
        if (!blocks.length) throw unsupported();
        return { blocks, notice: (truncated ? '仅显示部分内容。' : '') + '本地预览正文和表格，图片、复杂排版及分页请查看原文件。' };
    }

    function plainString(item) {
        return Array.from(item?.getElementsByTagNameNS('*', 't') || [], part => part.textContent).join('');
    }

    function worksheet(root, strings, budget) {
        const data = first(root, 'sheetData');
        if (!data) throw unsupported();
        const rows = [];
        let width = 0, last = 0, isTruncated = false;
        for (const row of data.children) {
            if (row.localName !== 'row') continue;
            const line = Number(attr(row, 'r') || last + 1);
            if (!Number.isSafeInteger(line) || line <= last) throw unsupported();
            last = line;
            if (line > 200) { isTruncated = true; break; }
            const values = [];
            let column = 0;
            for (const cell of row.children) {
                if (cell.localName !== 'c') continue;
                const ref = attr(cell, 'r');
                if (ref) {
                    const match = /^([A-Z]{1,3})(\d+)$/u.exec(ref);
                    if (!match || Number(match[2]) !== line) throw unsupported();
                    column = Array.from(match[1]).reduce((n, char) => n * 26 + char.charCodeAt(0) - 64, 0) - 1;
                }
                if (column >= 50) { isTruncated = true; break; }
                const kind = attr(cell, 't');
                const raw = first(cell, 'v')?.textContent || '';
                let text = raw;
                if (kind === 's') {
                    if (!/^\d+$/u.test(raw) || strings[Number(raw)] === undefined) throw unsupported();
                    text = strings[Number(raw)];
                } else if (kind === 'inlineStr') text = plainString(first(cell, 'is'));
                else if (kind === 'b') text = raw === '1' ? 'TRUE' : 'FALSE';
                if (!raw && first(cell, 'f')) text = '〔公式无缓存值〕';
                if (text.length > 4000) { text = text.slice(0, 4000) + '…'; isTruncated = true; }
                budget.left -= text.length;
                if (budget.left < 0) throw unsupported();
                values[column++] = text;
            }
            width = Math.max(width, values.length);
            rows[line - 1] = values;
        }
        return { rows: Array.from({ length: width ? rows.length : 0 }, (_, i) =>
            Array.from({ length: width }, (__, j) => rows[i]?.[j] ?? '')), isTruncated };
    }

    async function workbook(root, xml, entries) {
        const links = new Map();
        const rels = await xml('xl/_rels/workbook.xml.rels');
        for (const item of rels.children) {
            const path = attr(item, 'Target').match(/^(?:\/xl\/)?(worksheets\/[\w.-]+\.xml)$/iu);
            if (path && attr(item, 'TargetMode') !== 'External' && attr(item, 'Type').endsWith('/worksheet')) {
                links.set(attr(item, 'Id'), 'xl/' + path[1]);
            }
        }
        const strings = entries.has('xl/sharedStrings.xml') ? children(await xml('xl/sharedStrings.xml', 4), 'si').map(plainString) : [];
        const sheets = [];
        const used = new Set();
        const budget = { left: 1000000 };
        const visible = children(first(root, 'sheets'), 'sheet').filter(sheet => !attr(sheet, 'state') || attr(sheet, 'state') === 'visible');
        for (const sheet of visible.slice(0, 15)) {
            const id = sheet.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id') || attr(sheet, 'r:id');
            const path = links.get(id);
            if (!path || used.has(path)) throw unsupported();
            used.add(path);
            sheets.push({ name: attr(sheet, 'name').slice(0, 64), ...worksheet(await xml(path, 2), strings, budget) });
        }
        if (!sheets.length) throw unsupported();
        return { sheets, notice: (visible.length > 15 ? '仅显示前 15 张可见工作表。' : '')
            + '本地预览单元格原值，不计算公式。日期、格式、图表和公式结果以原文件为准。' };
    }

    async function read(file, format, signal) {
        if (!['docx', 'xlsx'].includes(format) || file.size > 16 * size || file.type !== office.formats[format].type) throw unsupported();
        const entries = office.directory(new Uint8Array(await file.arrayBuffer()));
        if (!entries) throw unsupported();
        async function xml(path, limit = 1) {
            signal?.throwIfAborted();
            const item = await office.xml(entries.get(path), limit * size);
            signal?.throwIfAborted();
            if (!item) throw unsupported();
            return item;
        }
        const root = await xml(office.formats[format].part, format === 'docx' ? 3 : 1);
        return format === 'docx' ? words(root) : workbook(root, xml, entries);
    }

    scope.Pivot.exposeModule('chat.sandboxDocuments', { read });
})(window);
