'use strict';

function hex(value) {
    const text = typeof value === 'string' ? value.trim().toUpperCase() : '';
    if (/^#[0-9A-F]{6}$/u.test(text)) return text;
    if (/^#[0-9A-F]{3}$/u.test(text)) return '#' + [...text.slice(1)].map(c => c + c).join('');
    return '';
}

function compositionFor(page, totalPages) {
    if (page.chart) return 'evidence';
    const hint = page.layoutHint || '';
    if (page.page === 1 || /cover|封面/iu.test(hint)) return 'cover';
    if (page.page === totalPages && /summary|closing|ending|conclusion|总结|结尾|致谢/iu.test(hint + ' ' + page.title)) return 'ending';
    if (/agenda|toc|目录|议程/iu.test(hint)) return 'toc';
    if (/section|divider|chapter|章节|过渡/iu.test(hint)) return 'section';
    if (/compar|two-column|双栏|对比/iu.test(hint)) return 'comparison';
    if (/process|timeline|roadmap|流程|步骤|时间线|路线图/iu.test(hint)) return 'process';
    if (/quote|executive-summary|引用|结论与证据/iu.test(hint)) return 'statement';
    if (/three-card|risk-actions|重点|风险/iu.test(hint)) return 'grid';
    return 'content';
}

function componentLayout(value) {
    return ['template', 'split', 'grid', 'sequence', 'steps', 'linear'].includes(value) ? value : '';
}

module.exports = { hex, compositionFor, componentLayout };
