'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdir, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { normalizePresentation } = require('../server/services/presentations/presentation-schema');
const { generateFreeLayout } = require('../server/services/presentations/presentation-free-layout');
const { renderPresentation } = require('../server/services/presentations/presentation-renderer');
const { verifyPptxExport } = require('../server/services/presentations/presentation-pptx-inspector');

const text = { id: 'headline', type: 'text', x: 60, y: 50, width: 1080, height: 110, content: { text: '年度经营观察：现金流与主营收入同步改善' }, style: { fontSize: 36 }, sourceRefs: ['report'] };
const chart = { id: 'chart', type: 'chart', chartType: 'bar', x: 65, y: 185, width: 520, height: 390, title: '主营业务收入（万元）', data: { columns: ['季度', '收入'], rows: [['第一季度', 100], ['第二季度', 120]] }, sourceRefs: ['report'] };
const table = { id: 'table', type: 'table', x: 680, y: 185, width: 470, height: 250, columns: ['关键指标', '第二季度'], rows: [['主营业务收入', '120 万元'], ['经营现金净额', '32 万元']], sourceRefs: ['report'] };
const locked = { id: 'footer', type: 'text', x: 85, y: 635, width: 350, height: 48, locked: true, content: { text: '经营分析组' }, style: { fontSize: 20 } };
const resize = (id, x, y, width, height) => ({ id, x, y, width, height });
const reply = (...elements) => ({ content: JSON.stringify({ variants: [{ slide: { elements } }] }) });
const safe = reply(resize('chart', 65, 185, 575, 395), resize('table', 690, 185, 470, 250));
const deck = normalizePresentation({ title: '经营分析', slides: [{ id: 'page', elements: [text, chart, table, locked], sourceRefs: ['report'], speakerNotes: '已确认的备注' }],
    sources: [{ id: 'report', title: '经营报告', locator: '第 2 页', excerpt: '第二季度收入 120 万元' }] });

function generate(invoke, signal = new AbortController().signal) {
    return generateFreeLayout({ canvas: deck, slide: deck.slides[0], invoke, signal });
}

test('自由排版只调整几何，保留原文、图表表格数据、来源和锁定项，PPTX 保持可编辑对象', async () => {
    const before = globalThis.structuredClone(deck.slides[0]);
    const result = await generate(async messages => {
        assert.match(messages[1].content, /可移动元素 ID：\["headline","chart","table"\]/);
        return safe;
    });
    assert.equal(result.variants.length, 1, result.reason);
    assert.match(result.previews.original, /^data:image\/webp;base64,/);
    assert.notEqual(result.previews.original, result.previews.candidate);
    assert.deepEqual(deck.slides[0], before);
    const candidate = result.variants[0].slide;
    assert.equal(candidate.elements.find(item => item.id === 'chart').width, 575);
    const restored = globalThis.structuredClone(candidate);
    for (const element of restored.elements) {
        const original = before.elements.find(item => item.id === element.id);
        Object.assign(element, resize(original.id, original.x, original.y, original.width, original.height));
    }
    assert.deepEqual(restored, before);
    const editedDeck = { ...deck, slides: [candidate] };
    const { buffer } = await renderPresentation(editedDeck, 'pptx');
    const verification = await verifyPptxExport(buffer, editedDeck);
    assert.equal(verification.status, 'passed', JSON.stringify(verification));
    if (process.env.PIVOT_TEST_FREE_LAYOUT_OFFICE_DIR) {
        await mkdir(process.env.PIVOT_TEST_FREE_LAYOUT_OFFICE_DIR, { recursive: true });
        await writeFile(path.join(process.env.PIVOT_TEST_FREE_LAYOUT_OFFICE_DIR, '自由排版样稿.pptx'), buffer);
    }
});

test('未知、重复、锁定元素以及溢出和遮挡候选每页只修复一次，失败保留原页', async () => {
    const samples = [reply(resize('unknown', 0, 0, 100, 100)), reply(resize('chart', 65, 185, 570, 395), resize('chart', 72, 185, 580, 395)),
        reply(resize('footer', 0, 0, 100, 100)), reply(resize('table', 1200, 450, 100, 100)),
        reply(resize('table', 70, 185, 470, 250)), reply(resize('table', 690, 185, 470, 35)), reply(resize('headline', 60, 50, 100, 25))];
    for (const invalid of samples) {
        let calls = 0;
        const outcome = await generate(async messages => {
            if (++calls === 2) assert.match(messages[1].content, /上个候选未通过/);
            return invalid;
        });
        assert.equal(calls, 2);
        assert.deepEqual(outcome.variants, []);
        assert.ok(outcome.reason);
    }
    let attempts = 0;
    const recovered = await generate(async () => ++attempts === 1 ? samples[0] : safe);
    assert.equal(attempts, 2);
    assert.equal(recovered.variants.length, 1, recovered.reason);
});

test('模型超时与用户取消不会再发起模型请求', async () => {
    let calls = 0;
    await assert.rejects(generate(async () => { calls++; throw Object.assign(new Error('上游请求超时'), { code: 'ETIMEDOUT' }); }), { code: 'ETIMEDOUT' });
    assert.equal(calls, 1);
    const controller = new AbortController();
    await assert.rejects(generate(async () => { controller.abort(); return safe; }, controller.signal), { name: 'AbortError' });
});

test('自由排版容忍既有低清图告警、1-8px 边缘舍入、多候选与无害回显字段，同时仍拒绝改写内容', async () => {
    const lowResImage = {
        id: 'photo', type: 'image', x: 680, y: 455, width: 240, height: 135,
        assetRef: 'artifact-cas://0123456789abcdef0123456789abcdef', intrinsicWidth: 400, intrinsicHeight: 225, opacity: 1
    };
    const imgDeck = normalizePresentation({
        title: '带低清图页',
        slides: [{ id: 'page', elements: [text, chart, lowResImage, locked], sourceRefs: ['report'] }],
        sources: [{ id: 'report', title: '经营报告', locator: '第 2 页', excerpt: '第二季度收入 120 万元' }]
    });
    const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const assetResolver = async () => ({ buffer: png1x1, mimeType: 'image/png' });

    // 多候选数组 + 边缘 4px 舍入越界 + 无害只读回显字段（type/locked）+ 移动已有 IMAGE_LOW_RESOLUTION 的图片
    const tolerantReply = {
        content: JSON.stringify({
            variants: [
                { slide: { elements: [
                    { id: 'chart', type: 'chart', locked: false, x: 60, y: 185, width: 575, height: 395 },
                    { id: 'photo', type: 'image', x: 1044, y: 460, width: 240, height: 135 }
                ] } },
                { slide: { elements: [{ id: 'chart', x: 70, y: 185, width: 560, height: 390 }] } }
            ]
        })
    };
    const ok = await generateFreeLayout({
        canvas: imgDeck, slide: imgDeck.slides[0], assetResolver,
        invoke: async () => tolerantReply, signal: new AbortController().signal
    });
    assert.equal(ok.variants.length, 1, ok.reason);
    const movedPhoto = ok.variants[0].slide.elements.find(el => el.id === 'photo');
    assert.equal(movedPhoto.x + movedPhoto.width, 1280, '4px 边缘舍入越界应自动收敛至画布边界');

    // 试图篡改非白名单内容字段（content）仍应被拒绝
    const badContent = await generate(async () => ({
        content: JSON.stringify({ variants: [{ slide: { elements: [{ id: 'headline', x: 60, y: 50, width: 1080, height: 110, content: { text: '篡改标题' } }] } }] })
    }));
    assert.deepEqual(badContent.variants, []);
    assert.match(badContent.reason, /非排版字段/);
});
