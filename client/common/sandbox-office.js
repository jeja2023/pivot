/* 仅核验离线沙箱生成的 Office 下载候选，不向页面授予文件系统或网络权限。 */
/* global DecompressionStream -- 浏览器和 Node 20+ 原生解压流 API。 */
(function (scope) {
    'use strict';
    const prefix = 'application/vnd.openxmlformats-officedocument.';
    const formats = Object.freeze({
        xlsx: { type: prefix + 'spreadsheetml.sheet', part: 'xl/workbook.xml', root: 'workbook' },
        docx: { type: prefix + 'wordprocessingml.document', part: 'word/document.xml', root: 'document' },
        pptx: { type: prefix + 'presentationml.presentation', part: 'ppt/presentation.xml', root: 'presentation' }
    });
    const decoder = new TextDecoder('utf-8', { fatal: true });

    // 对齐服务端文档处理的条目及解压上限。拒绝加密、多卷和超大 ZIP。
    function directory(bytes) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const uint16 = pos => view.getUint16(pos, true);
        const uint32 = pos => view.getUint32(pos, true);
        const end = bytes.length - 22;
        if (end < 0 || uint32(0) !== 0x04034b50 || uint32(end) !== 0x06054b50
            || uint16(end + 20) || uint32(end + 4) || uint16(end + 8) !== uint16(end + 10)) return null;
        const count = uint16(end + 10);
        const start = uint32(end + 16);
        if (!count || count > 2000 || start + uint32(end + 12) !== end) return null;
        let offset = start;
        let total = 0;
        const entries = new Map();
        const seen = new Set();
        const ranges = [];
        for (let i = 0; i < count; i++) {
            if (offset + 46 > end || uint32(offset) !== 0x02014b50) return null;
            const method = uint16(offset + 10);
            const flags = uint16(offset + 8);
            const packed = uint32(offset + 20);
            const size = uint32(offset + 24);
            const length = uint16(offset + 28);
            const local = uint32(offset + 42);
            total += size;
            if (flags & 1 || ![0, 8].includes(method) || (!method && packed !== size)
                || size > 20 * 1024 * 1024 || total > 60 * 1024 * 1024 || length > 512
                || local + 30 > start || uint32(local) !== 0x04034b50 || uint16(local + 6) !== flags
                || uint16(local + 8) !== method || uint16(local + 26) !== length) return null;
            const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + length));
            const key = name.toLowerCase();
            const data = local + 30 + length + uint16(local + 28);
            if (!name || seen.has(key) || data + packed > start || /[\\:\x00-\x1f]|^\/|(?:^|\/)\.{1,2}(?:\/|$)/.test(name)
                || /vbaproject|vbadata|activex|macrosheets|embeddings\/.+|externallinks\/.+|\.(?:exe|dll|bin)$/i.test(name)
                || decoder.decode(bytes.subarray(local + 30, local + 30 + length)) !== name) return null;
            seen.add(key);
            ranges.push([local, data + packed]);
            entries.set(name, { method, size, bytes: bytes.subarray(data, data + packed) });
            offset += 46 + length + uint16(offset + 30) + uint16(offset + 32);
        }
        ranges.sort((a, b) => a[0] - b[0]);
        if (offset !== end || ranges.some(([begin], index) => index && begin < ranges[index - 1][1])) return null;
        return entries;
    }

    async function unpack(entry, max) {
        if (!entry?.size || entry.size > max) return null;
        let bytes = entry.bytes;
        if (entry.method === 8) {
            const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
            bytes = new Uint8Array(entry.size);
            let offset = 0;
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (offset + value.length > bytes.length) return null;
                    bytes.set(value, offset);
                    offset += value.length;
                }
            } finally { await reader.cancel(); }
            if (offset !== bytes.length) return null;
        }
        return bytes;
    }

    async function xml(entry, max) {
        const bytes = await unpack(entry, max);
        if (!bytes) return null;
        const text = decoder.decode(bytes);
        if (/<!DOCTYPE|<!ENTITY/i.test(text)) return null;
        const doc = new DOMParser().parseFromString(text, 'application/xml');
        return doc.querySelector('parsererror') ? null : doc.documentElement;
    }

    async function validate(file, ext) {
        const format = formats[ext];
        if (!format || file.type !== format.type || file.size > 16 * 1024 * 1024) return false;
        try {
            const entries = directory(new Uint8Array(await file.arrayBuffer()));
            if (!entries?.has(format.part) || !entries.has('_rels/.rels')) return false;
            const relationships = await xml(entries.get('_rels/.rels'), 512 * 1024);
            if (relationships?.localName !== 'Relationships' || !Array.from(relationships.children).some(item =>
                item.localName === 'Relationship' && item.getAttribute('Type')?.endsWith('/officeDocument')
                && item.getAttribute('TargetMode') !== 'External'
                && item.getAttribute('Target')?.replace(/^\//, '') === format.part)) return false;
            const types = await xml(entries.get('[Content_Types].xml'), 512 * 1024);
            if (types?.localName !== 'Types') return false;
            let declared = false;
            for (const item of types.children) {
                const type = item.getAttribute('ContentType') || '';
                // SheetJS 声明未使用的 bin 默认类型。目录检查已拒绝所有实际二进制部件。
                if (item.localName === 'Default' && item.getAttribute('Extension')?.toLowerCase() === 'bin') continue;
                if (/macroEnabled|vbaProject|activeX|oleObject/i.test(type)) return false;
                if (item.getAttribute('PartName') === '/' + format.part && type === format.type + '.main+xml') declared = true;
            }
            if (!declared) return false;
            const main = await xml(entries.get(format.part), 20 * 1024 * 1024);
            return main?.localName === format.root;
        } catch (_) {
            return false;
        }
    }

    const api = { formats, validate, directory, xml, unpack };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else scope.Pivot.exposeModule('chat.sandboxOffice', api);
})(globalThis);
