'use strict';

/**
 * 纯 Node.js 大纲校验与纯函数回归测试（原 presentation-outline-production.test.js 剥离旧容器逻辑后迁入 outline/）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { preview, templateSnapshot, requiresOutlineReconfirmation } = require('../server/services/presentations/outline/outline-plans');
const { confirmedOutlineChart, chartVisibleText } = require('../server/services/presentations/outline/outline-chart');
const { isStructuralSlideToken } = require('../server/services/presentations/outline/closed-text-policy');
const { containsValue, matchesDisplayedValue } = require('../server/services/presentations/outline/value-match');
const { normalizeMaterials } = require('../server/services/presentations/presentation-evidence');

test('outline-plans: 模板快照、大纲预览校验与待核对标记重确认规则', () => {
    const materials = normalizeMaterials([
        { id: 'm1', title: '经营月报', text: '华东区营收120万元。\n华南区营收85万元。' }
    ]);
    const data = preview({
        outline: {
            title: '月度经营复盘',
            slides: [
                { title: '月度经营复盘', keyPoints: ['汇报范围'] },
                {
                    title: '区域营收对比',
                    keyPoints: ['华东区营收120万元'],
                    chart: {
                        type: 'bar',
                        measure: '营收',
                        unit: '万元',
                        sourceId: 'm1',
                        rows: [
                            { label: '华东区', value: '120', quote: '华东区营收120万元。' },
                            { label: '华南区', value: '85', quote: '华南区营收85万元。' }
                        ]
                    }
                },
                { title: '总结与行动', keyPoints: ['推进重点区域突破'] }
            ]
        },
        materials
    });
    assert.deepEqual(data.issues, []);
    assert.equal(data.pages.length, 3);
    const snap = templateSnapshot('executive-clean');
    assert.ok(snap && snap.id);
    assert.equal(requiresOutlineReconfirmation({ title: 'A', pages: [{ title: 'P1', points: ['数据待核对'], speakerNotes: '' }] }), true);
    assert.equal(requiresOutlineReconfirmation({ title: 'A', pages: [{ title: 'P1', points: ['明确方案'], speakerNotes: '' }] }), false);
});

test('outline-chart & value-match & closed-text-policy: 纯函数数值匹配与图表可见文字提取', () => {
    const chart = {
        type: 'bar',
        measure: '营收',
        unit: '万元',
        sourceId: 'm1',
        rows: [
            { label: '华东区', value: '120', quote: '华东区营收120万元。' },
            { label: '华南区', value: '85', quote: '华南区营收85万元。' }
        ]
    };
    const texts = chartVisibleText(chart);
    assert.ok(texts.includes('营收（万元）') && texts.includes('华东区') && texts.includes('120'));
    assert.equal(typeof confirmedOutlineChart, 'function');
    assert.equal(containsValue('华东区营收120万元', '120'), true);
    assert.equal(matchesDisplayedValue('120万元', '120'), true);
    assert.equal(isStructuralSlideToken('01'), true);
    assert.equal(isStructuralSlideToken('1/10', { page: 1, totalPages: 10 }), true);
});
