/* 对话 Office 文稿只使用可见文本和表格值，浏览器和服务端按同一规则校验。 */
(function (scope) {
    'use strict';

    const formats = Object.freeze({ 'pivot-word': 'docx', 'pivot-docx': 'docx', 'pivot-excel': 'xlsx', 'pivot-xlsx': 'xlsx', 'pivot-pdf': 'pdf' });

    function check(ok, message = '文稿结构不完整或包含不支持的字段，请重新生成。') {
        if (!ok) throw new Error(message);
    }

    function fields(value, keys) {
        check(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key)));
    }

    function text(value, max, allowEmpty = false) {
        check(typeof value === 'string' && (allowEmpty || value.trim()) && value.length <= max
            && !/[\p{Cs}\uFFFE\uFFFF]|[^\P{Cc}\t\r\n]/u.test(value), '文稿文字为空、过长或含非法字符，请检查后重试。');
        return value.replace(/\r\n?/g, '\n');
    }

    function validSheetName(name) {
        return typeof name === 'string' && name.length > 0 && name.length <= 31 && name.trim() === name
            && !/[\p{Cc}\p{Cs}\uFFFE\uFFFF\\/?*:[\]]|^'|'$|^(?:history|__proto__|constructor|prototype)$/iu.test(name);
    }

    function parse(source, format) {
        check(typeof source === 'string' && source.length <= 160000, '文稿过长，请拆分后重试。');
        let data;
        try { data = JSON.parse(source); } catch (_) { throw new Error('文稿数据不完整，请重新生成。'); }
        check(format === 'docx' || format === 'xlsx' || format === 'pdf');
        fields(data, ['title', format === 'xlsx' ? 'sheets' : 'blocks']);
        const title = text(data.title, 120).trim();
        let remaining = 20000;
        function table(rows) {
            const width = rows?.[0]?.length;
            check(Array.isArray(rows) && Array.isArray(rows[0]) && rows.length <= 1001 && width > 0 && width <= 50
                && rows.length * width <= remaining, '表格过大或缺少表头，请拆分或补全表格。');
            remaining -= rows.length * width;
            return rows.map((row, index) => {
                check(Array.isArray(row) && row.length === width, '第 ' + (index + 1) + ' 行与表头列数不符，请核对表格。');
                return row.map(cell => {
                    if (index === 0) return text(cell, 160);
                    if (cell === null) return '';
                    if (typeof cell === 'boolean' || (Number.isFinite(cell) && Math.abs(cell) <= Number.MAX_SAFE_INTEGER)) return cell;
                    return text(cell, 4000, true);
                });
            });
        }
        if (format === 'xlsx') {
            check(Array.isArray(data.sheets) && data.sheets.length > 0 && data.sheets.length <= 15, '工作簿需要包含 1 至 15 张工作表。');
            const used = new Set();
            const sheets = data.sheets.map(sheet => {
                fields(sheet, ['name', 'rows']);
                const name = sheet.name;
                check(validSheetName(name) && !used.has(name.toLowerCase()), '工作表名重复或无效，请使用不超过 31 个字符的不同表名。');
                used.add(name.toLowerCase());
                return { name, rows: table(sheet.rows) };
            });
            return { title, sheets };
        }
        check(Array.isArray(data.blocks) && data.blocks.length > 0 && data.blocks.length <= 500, '文档需要包含 1 至 500 个内容块。');
        const blocks = data.blocks.map((block, i) => {
            const type = block?.type;
            if (type === 'paragraph') {
                fields(block, ['type', 'text']);
                return { type, text: text(block.text, 10000) };
            }
            if (type === 'heading') {
                fields(block, ['type', 'text', 'level']);
                const level = block.level === undefined ? 1 : block.level;
                check([1, 2, 3, 4].includes(level));
                return { type, level, text: text(block.text, 200) };
            }
            if (type === 'list') {
                fields(block, ['type', 'items', 'ordered']);
                check(Array.isArray(block.items) && block.items.length > 0 && block.items.length <= 100
                    && (block.ordered === undefined || typeof block.ordered === 'boolean'));
                return { type, ordered: !!block.ordered, items: block.items.map(item => text(item, 2000)) };
            }
            if (type === 'table') {
                fields(block, ['type', 'header', 'rows']);
                check(Array.isArray(block.rows));
                const [header, ...rows] = table([block.header, ...block.rows]);
                return { type, header, rows };
            }
            fields(block, ['type']);
            check(type === 'page_break' && i > 0 && i < data.blocks.length - 1 && data.blocks[i - 1].type !== type);
            return { type };
        });
        return { title, blocks };
    }

    const api = { formats, parse, validSheetName };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else scope.Pivot.exposeModule('chat.officeData', api);
})(globalThis);
