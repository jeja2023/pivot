'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    COMMUNICATION_MODES,
    VALID_MODE_IDS,
    buildBlueprint,
    fillBlueprintSlides,
    readBlueprintConcurrency
} = require('../server/services/presentations/presentation-blueprint');
const { planDeckRhythm, VISUAL_ANCHOR_LAYOUTS } = require('../server/services/presentations/presentation-rhythm-planner');

test('Phase 3: 五套沟通模式完备且节奏规划器消除连续 3 页同版式并插入锚点页', () => {
    assert.deepEqual([...VALID_MODE_IDS].sort(), ['briefing', 'instructional', 'narrative', 'pyramid', 'showcase']);
    for (const mode of VALID_MODE_IDS) {
        assert.ok(COMMUNICATION_MODES[mode].preferredSequence.length >= 6);
    }

    const monotonous = [
        { layout: 'cover', title: '封面' },
        { layout: 'title-content', title: '一' },
        { layout: 'title-content', title: '二' },
        { layout: 'title-content', title: '三' },
        { layout: 'title-content', title: '四' },
        { layout: 'title-content', title: '五' },
        { layout: 'summary', title: '总结' }
    ];
    const paced = planDeckRhythm(monotonous, { communicationMode: 'pyramid' });
    for (let i = 2; i < paced.length - 1; i++) {
        assert.notEqual(
            paced[i].layout === paced[i - 1].layout && paced[i - 1].layout === paced[i - 2].layout,
            true,
            `第 ${i - 1}–${i + 1} 页不应连续 3 页同版式 (${paced[i].layout})`
        );
    }
    const body = paced.slice(1, -1);
    assert.ok(body.some(item => VISUAL_ANCHOR_LAYOUTS.has(item.layout)), '6 页以上文稿必须包含至少一个视觉锚点页');

    const bp = buildBlueprint({
        title: '2026 年度经营复盘',
        audience: '管理层',
        communicationMode: 'pyramid',
        slides: monotonous
    });
    assert.equal(bp.communicationMode, 'pyramid');
    assert.equal(bp.slides.length, 7);
    assert.ok(bp.summary.includes('2026 年度经营复盘'));
    assert.ok(bp.sections.length >= 1);
});

test('Phase 3: 并发逐页填槽支持受控并发度、单页退避重试与 draft evidenceBadge', async () => {
    assert.equal(readBlueprintConcurrency(1), 1);
    assert.equal(readBlueprintConcurrency(6), 6);
    assert.equal(readBlueprintConcurrency(99), 8);
    assert.equal(readBlueprintConcurrency(0), 1);

    const blueprint = buildBlueprint({
        title: '并发测试',
        communicationMode: 'briefing',
        slides: [
            { title: '封面', layout: 'cover', evidenceIds: ['s1'] },
            { title: '指标', layout: 'key-metrics', evidenceIds: ['s1'] },
            { title: '风险', layout: 'risk-actions', evidenceIds: [] },
            { title: '总结', layout: 'summary', evidenceIds: ['missing'] }
        ]
    });

    let active = 0;
    let maxActive = 0;
    const attempts = new Map();
    const res = await fillBlueprintSlides(blueprint, async (spec) => {
        active++;
        if (active > maxActive) maxActive = active;
        await new Promise(r => setTimeout(r, 15));
        const count = (attempts.get(spec.index) || 0) + 1;
        attempts.set(spec.index, count);
        active--;
        if (spec.index === 2 && count === 1) {
            throw new Error('模拟单页偶发超时');
        }
        return { title: spec.actionTitle, layout: spec.layout, points: ['要点 A'] };
    }, {
        concurrency: 3,
        maxRetries: 2,
        baseRetryMs: 10,
        availableSourceIds: new Set(['s1'])
    });

    assert.equal(res.concurrency, 3);
    assert.ok(maxActive >= 2, `并发度 3 时应并行执行 (实际峰值 ${maxActive})`);
    assert.equal(res.slides.length, 4);
    assert.equal(attempts.get(2), 2, '失败页应独立重试一次后成功');
    assert.equal(res.slides[0].evidenceBadge.status, 'verified');
    assert.equal(res.slides[2].evidenceBadge.status, 'partial');
    assert.equal(res.slides[3].evidenceBadge.status, 'partial');
});

test('Phase 3: AbortSignal 取消即时中止未完成填槽任务', async () => {
    const blueprint = buildBlueprint({
        title: '取消传播测试',
        slides: Array.from({ length: 6 }, (_, i) => ({ title: `页 ${i + 1}`, layout: 'title-content' }))
    });
    const controller = new AbortController();
    let started = 0;
    await assert.rejects(() => fillBlueprintSlides(blueprint, async (_spec, _bp, { signal }) => {
        started++;
        if (started === 1) setTimeout(() => controller.abort(new Error('用户取消')), 10);
        await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, 200);
            signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
        });
        return { ok: true };
    }, { concurrency: 1, baseRetryMs: 5, signal: controller.signal }), /用户取消/);
    assert.ok(started <= 2, '取消后不应继续执行后续页');
});
