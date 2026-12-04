'use strict';

function outlineNotes(outline, page) {
    const sentences = page.points.map(point => /[。！？.!?]$/u.test(point) ? point : point + '。');
    const acknowledgements = new Map();
    for (const item of outline.evidence || []) {
        if (item.page === page.page) acknowledgements.set(item.sourceId + ':' + item.line, item.title + ' 第 ' + item.line + ' 行');
    }
    if (page.chart) {
        const lines = [...new Set([...(page.chart.headerLine ? [page.chart.headerLine] : []), ...page.chart.rows.map(row => row.line)])].join('、');
        acknowledgements.set(page.chart.sourceId + ':chart', page.chart.sourceTitle + ' 第 ' + lines + ' 行');
        sentences.push('请结合图表说明' + page.chart.measure + '，单位为' + page.chart.unit + '。');
    }
    for (const id of page.sourceRefs || []) {
        if ([...acknowledgements.keys()].some(key => key.startsWith(id + ':'))) continue;
        const material = (outline.sources || outline.materials)?.find(item => item.id === id);
        if (material) acknowledgements.set(id, material.title);
    }
    const overview = sentences.length ? '本页讨论' + page.title + '。' : page.title;
    const script = page.speakerNotes ? [page.speakerNotes] : [overview, ...sentences];
    return [...script, ...(acknowledgements.size ? ['', '来源', ...acknowledgements.values()] : [])].join('\n') + '\n';
}

module.exports = { outlineNotes };
