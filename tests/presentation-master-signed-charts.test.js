'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DOMParser } = require('@xmldom/xmldom');
const { outlineChartSvg, chartVisibleText } = require('../server/services/presentations/master/outline-chart');
const { designFromSpec, createPageRenderer } = require('../server/services/presentations/master/outline-layout');
const { assertReadableOutlineSvg } = require('../server/services/presentations/master/outline-readable-svg');

test('三类图表按正负数映射零轴，标签不越界，原生序列保留精确数值', async () => {
    const design = designFromSpec('');
    const render = await createPageRenderer(design);
    const region = { x: 84, y: 204, width: 620, height: 288 };
    for (const type of ['column', 'bar', 'line']) {
        for (const values of [[-150, 120], [-150, -60], [0, 0], [0, 650], [-9999999, 0, 0.01, 1000]]) {
            const chart = { type, measure: '净利润', unit: '万元',
                rows: values.map((value, i) => ({ label: '季度' + (i + 1), value: String(value) })) };
            const page = { id: 'p1', page: 1, title: '经营情况', points: [], chart, extraText: chartVisibleText(chart) };
            const xml = '<svg xmlns="http://www.w3.org/2000/svg">' + outlineChartSvg(page, design, region) + '</svg>';
            const doc = new DOMParser().parseFromString(xml, 'image/svg+xml');
            const nodes = tag => Array.from(doc.getElementsByTagName(tag));
            const attr = (node, key) => Number(node.getAttribute(key));
            const axis = nodes('line')[0];
            assert.deepEqual(JSON.parse(nodes('metadata')[0].textContent).series[0].values, values);
            for (const label of nodes('text')) {
                assert.ok(attr(label, 'y') >= region.y + 14 && attr(label, 'y') < region.y + region.height);
                assert.ok(attr(label, 'x') >= region.x && attr(label, 'x') < region.x + region.width);
            }
            for (const rect of nodes('rect').slice(1)) {
                assert.ok(attr(rect, 'x') >= region.x && attr(rect, 'x') + attr(rect, 'width') <= region.x + region.width);
                assert.ok(attr(rect, 'y') >= region.y && attr(rect, 'y') + attr(rect, 'height') <= region.y + region.height);
            }
            if (values.every(value => value === 0)) assert.equal(nodes('rect').length, 1);
            if (values[0] === -150 && values[1] === 120) {
                const [negative, positive] = nodes('rect').slice(1);
                if (type === 'column') {
                    assert.equal(attr(negative, 'y'), attr(axis, 'y1'));
                    assert.equal(attr(positive, 'y') + attr(positive, 'height'), attr(axis, 'y1'));
                } else if (type === 'bar') {
                    assert.equal(attr(negative, 'x') + attr(negative, 'width'), attr(axis, 'x1'));
                    assert.equal(attr(positive, 'x'), attr(axis, 'x1'));
                } else {
                    assert.ok(attr(nodes('circle')[0], 'cy') > attr(axis, 'y1'));
                    assert.ok(attr(nodes('circle')[1], 'cy') < attr(axis, 'y1'));
                }
            }
            await assertReadableOutlineSvg(render(page, 0), { chart: true, page, totalPages: 1 });
        }
    }
});
