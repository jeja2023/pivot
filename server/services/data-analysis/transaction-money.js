'use strict';
const SCALE = 100000000n;
const currencyCodes = {
    '¥': ['CNY', 'JPY'], '$': ['USD', 'HKD', 'CAD', 'AUD', 'NZD', 'SGD', 'TWD', 'MXN'],
    '€': ['EUR'], '£': ['GBP'], '人民币': ['CNY'], '元': ['CNY'], RMB: ['CNY'], 'US$': ['USD'], 'HK$': ['HKD']
};
const currencyMarker = 'US\\$|HK\\$|人民币|元|[¥$€£]|[A-Z]{3}';
const statementPattern = new RegExp(`^([+-])?\\s*(${currencyMarker})?\\s*([+-])?\\s*((?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d{1,8})?)\\s*(${currencyMarker})?$`);
function parse(value) {
    const text = String(value ?? '').trim();
    if (!/^-?\d{1,24}(?:\.\d{1,8})?$/.test(text)) throw new Error('金额应为最多八位小数的普通数字，不能包含科学计数、货币符号或千位分隔。');
    const negative = text.startsWith('-'); const [whole, fraction = ''] = text.replace(/^-/, '').split('.');
    const amount = BigInt(whole) * SCALE + BigInt(fraction.padEnd(8, '0'));
    return negative ? -amount : amount;
}
function parseStatement(value, currency) {
    let text = String(value ?? '').trim().replace(/[０-９＋－．，（）￥＄]/g, character => character.normalize('NFKC')).replace(/−/g, '-').toUpperCase();
    if (text.length > 128) throw new Error('金额文本过长，请核对原始流水。');
    const bracketed = text.startsWith('(') && text.endsWith(')');
    if (bracketed) text = text.slice(1, -1).trim();
    const match = statementPattern.exec(text);
    if (!match || (match[1] && match[3]) || (bracketed && (match[1] || match[3]))) {
        throw new Error('金额格式无效。请核对小数点、千位分隔和正负号，金额最多八位小数。');
    }
    const [, firstSign, prefix, secondSign, digits, suffix] = match;
    if ([prefix, suffix].some(marker => marker && !(currencyCodes[marker] || [marker]).includes(currency))) {
        throw new Error('金额中的币种与流水币种不一致，请核对币种列或默认币种。');
    }
    const unsigned = digits.replace(/,/g, '').replace(/^0+(?=\d)/, '');
    return parse((bracketed || firstSign === '-' || secondSign === '-' ? '-' : '') + unsigned);
}
function format(value) { const negative = value < 0n; const amount = negative ? -value : value; const fraction = (amount % SCALE).toString().padStart(8, '0').replace(/0+$/, '').padEnd(2, '0'); return `${negative ? '-' : ''}${amount / SCALE}.${fraction}`; }
const abs = value => value < 0n ? -value : value;
module.exports = { parse, parseStatement, format, abs };
