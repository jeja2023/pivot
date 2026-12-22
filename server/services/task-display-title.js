'use strict';

function taskDisplayTitle(value, fallback = '对话任务') {
    const text = String(value || '').split(/\n---\s*\n【参考文档/)[0]
        .replace(/!?\[([^\]]*)\]\(\/(?:uploads|downloads)\/[^\n)]*(?:\)|$)/g, '$1')
        .replace(/\/(?:uploads|downloads)\/[^\s<>"\n]+/g, '')
        .replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\r\n<>"|]+/g, '')
        .replace(/\/(?:home|root|Users|tmp|var|srv|opt|mnt)\/[^\s<>"']+/g, '')
        .replace(/\s+/g, ' ').trim();
    return (text || fallback).slice(0, 160);
}

function requestedPresentationFormats(value = '') {
    const text = require('./chat-request-constraints').currentRequestText(value);
    const create = /(?:生成|制作|创建|做|输出|交付|导出|转成|转换为|转为|create|generate|make|export)[^，,。！？\n；;]{0,30}(?:\b(?:pptx?|powerpoint)\b|幻灯片|演示文稿)(?!\s*(?:的\s*)?(?:制作(?:流程|方法|建议)|大纲|提纲|讲稿|文案|结构|方案|教程))/iu.test(text);
    const otherOnly = /(?:只(?:要|需|生成|输出|导出)|仅(?:需|要|生成|输出|导出))[^。！？\n]{0,14}\b(?:svg|png|pdf)\b/i.test(text);
    return create && !otherOnly && !/(?:不要|不用|无需|不生成|不制作).{0,8}(?:\b(?:pptx?|powerpoint)\b|幻灯片|演示文稿)/iu.test(text) ? ['pptx'] : [];
}

function requestedDeliveryFormats(value = '', { fileAliases = false } = {}) {
    let text = require('./chat-request-constraints').currentRequestText(value);
    if (fileAliases) {
        text = text.replace(/\bword\b/giu, 'docx').replace(/\bexcel\b/giu, 'xlsx')
            .replace(/\bmarkdown\b(?=\s*(?:文件|文档|附件|下载|格式文件))/giu, 'md');
    }
    const create = /(?:生成|制作|创建|输出|交付|导出|下载|保存|转成|转换为|create|generate|make|deliver|export|download)[^。！？\n；;，,]{0,60}/giu;
    const candidates = ['pdf', 'docx', 'xlsx', 'csv', 'svg', 'png', 'html', ...(fileAliases ? ['md'] : [])];
    const clauses = [...text.matchAll(create)].map(match => match[0]);
    const formats = candidates.filter(format => {
        const name = new RegExp('\\b' + format + '\\b', 'iu');
        const excluded = new RegExp('(?:不要|不用|无需|禁止|不需要|不必|不|without\\s+|no\\s+)(?:(?:生成|输出|导出|交付|下载|制作|提供|使用|\\s)){0,3}' + format + '\\b', 'iu');
        const inputBefore = new RegExp('(?:参考|依据|基于|读取|使用|附件|原文|来源)\\s*\\b' + format + '\\b', 'iu');
        const inputAfter = fileAliases ? new RegExp('\\b' + format + '\\s*(?:附件|材料|原文|扫描件|截图|原图|原件|(?:文件|文档|表格)\\s*(?:的|中|里|内|内容|摘要|总结|数据|作为来源))', 'iu')
            : new RegExp('\\b' + format + '\\s*(?:附件|文件|文档|材料|原文|扫描件|截图|原图|原件)', 'iu');
        return clauses.some(clause => name.test(clause) && !inputBefore.test(clause) && !inputAfter.test(clause)) && !excluded.test(text);
    });
    return [...requestedPresentationFormats(text), ...formats];
}

module.exports = { taskDisplayTitle, requestedPresentationFormats, requestedDeliveryFormats };
