'use strict';

/**
 * 数值与展示单位精确匹配工具（从旧 master/citation-repair.js 独立抽离）。
 */
function stripMarkdownFormatting(value) {
    return String(value || '')
        .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]*|[-*+][ \t]+)/gmu, '')
        .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/gu, '$2')
        .replace(/`([^`]+)`/gu, '$1')
        .replace(/\\([.*_\-()[\]#])/gu, '$1')
        .replace(/[ \t]*\|[ \t]*/gu, (match, offset, full) => {
            const left = full.slice(0, offset).trimEnd();
            const right = full.slice(offset + match.length).trimStart();
            return /\d$/u.test(left) && /^\d/u.test(right) ? '|' : ' ';
        });
}

const compact = value => stripMarkdownFormatting(value)
    .normalize('NFKC')
    .replace(/[“”「」『』]/gu, '"')
    .replace(/[‘’]/gu, "'")
    .replace(/\s+/gu, '');

const numericText = value => compact(value).replace(/−|负(?=\d)/gu, '-');
const escapePattern = text => text.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&');

function containsValue(source, value) {
    const needle = numericText(value);
    if (!needle) return false;
    const before = /^[+-]?\d/.test(needle) ? '(?<![\\d.+±-])(?<!\\d,)' + (/^\d/.test(needle) ? '\\+?' : '') : '';
    const after = /\d$/.test(needle) ? '(?!\\d|\\.\\d|,\\d{3})' : '';
    return new RegExp(before + escapePattern(needle) + after).test(numericText(source));
}

const unitScale = { 亿元: 8, 亿: 8, 万元: 4, 万: 4, 千元: 3, 元: 0, '%': 0 };
const exactUnitValue = /(?<![\dA-Za-z.,+±\-$€£¥])([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(亿元|亿(?![\p{sc=Han}])|万元|万(?![\p{sc=Han}])|千元|元|%)/gu;
const generalDecimal = /(?<![\d.,+±-])([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(?!\d|\.\d|,\d{3})/gu;

function normalizeDisplayUnits(text) {
    const unitNormalized = numericText(text).replace(exactUnitValue, (_, number, unit) => {
        const [whole, fraction = ''] = number.replace(/^[+-]|,/g, '').split('.');
        const at = whole.length + unitScale[unit];
        const digits = whole + fraction;
        const integer = digits.slice(0, at).padEnd(at, '0').replace(/^0+(?=\d)/, '');
        const remainder = digits.slice(at).replace(/0+$/, '');
        return (number.startsWith('-') ? '-' : '') + integer + (remainder ? '.' + remainder : '') + (unit === '%' ? '%' : '元');
    });
    return unitNormalized.replace(generalDecimal, (_, num) => {
        const sign = num.startsWith('-') ? '-' : '';
        const [whole, frac = ''] = num.replace(/^[+-]|,/g, '').split('.');
        const cleanFrac = frac.replace(/0+$/, '');
        return sign + whole.replace(/^0+(?=\d)/, '') + (cleanFrac ? '.' + cleanFrac : '');
    });
}

function matchesDisplayedValue(source, value) {
    return containsValue(source, value) || containsValue(normalizeDisplayUnits(source), normalizeDisplayUnits(value));
}

module.exports = { containsValue, matchesDisplayedValue, compact, stripMarkdownFormatting };
