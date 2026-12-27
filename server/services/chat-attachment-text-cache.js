'use strict';

const { stat } = require('node:fs/promises');
const { extractDocumentText, truncateExtractedText } = require('./document-processing/text-extraction');

function createChatAttachmentTextCache({ extract = extractDocumentText, fileStat = stat, maxEntries = 128, maxChars = 2000000 } = {}) {
    const cache = new Map();
    const inFlight = new Map();
    let size = 0;
    const fingerprint = ({ size, mtimeMs, ctimeMs, ino, dev }) => [size, mtimeMs, ctimeMs, ino, dev].join(':');

    return async ({ id, path, fileType }, name, limit) => {
        const before = await fileStat(path);
        if (!before.isFile()) return '';
        const identity = fingerprint(before);
        const key = JSON.stringify([id, path, fileType, name, limit, identity]);
        if (cache.has(key)) {
            const text = cache.get(key);
            cache.delete(key);
            cache.set(key, text);
            return text;
        }
        if (inFlight.has(key)) return inFlight.get(key);
        const pending = (async () => {
            const text = truncateExtractedText(await extract(path, fileType, name, { maxChars: limit }), limit);
            if (fingerprint(await fileStat(path)) !== identity) return '';
            if (text.length <= maxChars) {
                cache.set(key, text);
                size += text.length;
                while (size > maxChars || cache.size > maxEntries) {
                    const oldest = cache.keys().next().value;
                    size -= cache.get(oldest).length;
                    cache.delete(oldest);
                }
            }
            return text;
        })();
        inFlight.set(key, pending);
        try { return await pending; } finally { inFlight.delete(key); }
    };
}

module.exports = { createChatAttachmentTextCache };
