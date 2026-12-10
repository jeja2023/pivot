'use strict';

// 保留 XML 1.0 允许的换行、制表符和增补平面字符。
const invalidXml = /[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
const invalidXmlText = new RegExp(invalidXml.source, 'gu');

function normalizeXmlText(value) {
    return String(value ?? '').replace(/[\u000B\u000C]/gu, '\n').replace(invalidXmlText, '');
}

function assertXmlText(value) {
    if (invalidXml.test(value)) throw new Error('PPTX XML 中含有不受支持的字符。');
}

module.exports = { normalizeXmlText, assertXmlText };
