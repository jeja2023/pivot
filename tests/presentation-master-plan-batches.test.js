'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { drive } = require('../server/services/presentations/master/driver');
const { validateTurn } = require('../server/services/presentations/master/actions');
const { initializeReview, exportReview } = require('../server/services/presentations/master/review-plan');
const { usageDiagnosticsView, recordTurnDiagnostic } = require('../server/services/presentations/master/observations');

const pages = ['背景', '目标', '需求', '方案', '试点', '实施', '验收', '总结']
    .map(title => ({ title, keyPoints: ['核对工作进度'], values: [] }));

async function planningState(saved = false, profile = 'default') {
    const state = { bootstrapped: true, steps: 0, usedTokens: 0, managedProject: 'report',
        request: { operation: 'generate', profile, pageCount: 8, draftFirst: true, requireOutlineContent: true,
            modelId: 'fixture', tokenBudget: 0, maxSteps: 10, inputFiles: [] },
        messages: [{ role: 'system', content: '清单测试' }] };
    initializeReview(state);
    if (saved) state.planBatch = (await validateTurn({ planPages: { pageCount: 8, summary: '进度', pages: pages.slice(0, 4) } }, state)).planBatch;
    return state;
}

test('分批校验区分总页数无效、固定页数冲突、修改已登记页数、起始位置、批次大小和尾批越界', async () => {
    const first = await planningState(), saved = await planningState(true);
    const flexible = await planningState(false, 'beautify');
    const flexibleSaved = await planningState(true, 'beautify');
    const cases = [
        [flexible, {}, 'invalidPageCount', /首批.*pageCount.*1 至 100 页/u],
        [first, { pageCount: 0 }, 'invalidPageCount', /总页数无效/u],
        [first, { pageCount: 101 }, 'invalidPageCount', /总页数无效/u],
        [saved, { pageCount: 4.5 }, 'invalidPageCount', /总页数无效/u],
        [first, { pageCount: 4 }, 'fixedPageCount', /任务指定.*8 页/u],
        [saved, { pageCount: 4 }, 'changedPageCount', /已登记的总页数.*8 页/u],
        [flexibleSaved, { pageCount: 9 }, 'changedPageCount', /已登记的总页数.*8 页/u],
        [saved, { offset: 5 }, 'offset', /收到 offset=5.*下一 offset=4/u],
        [first, { pages: [] }, 'size', /收到 0 页.*1 至 6 页/u],
        [first, { pages: pages.slice(0, 7) }, 'size', /收到 7 页.*1 至 6 页/u],
        [saved, { pages: pages.slice(3) }, 'remaining', /超过剩余页数.*1 至 4 页/u],
        [saved, { pages: null }, 'pages', /pages 数组/u]
    ];
    for (const [state, fields, reason, expected] of cases) {
        await assert.rejects(validateTurn({ planPages: { pages: pages.slice(4), ...fields } }, state), failure => {
            assert.equal(failure.code, 'PPT_MASTER_ACTION_INVALID');
            assert.equal(failure.batchIssue, 'range');
            assert.equal(failure.batchRange.reason, reason);
            assert.match(failure.message, expected);
            if (reason.endsWith('PageCount') && state !== flexible) assert.match(failure.message, /省略 pageCount 或填写整稿总页数 8/u);
            const history = { usageDiagnostics: [{}] };
            recordTurnDiagnostic(history, { batchIssue: failure.batchIssue, batchRange: failure.batchRange });
            const [diagnostic] = usageDiagnosticsView(history);
            assert.equal(diagnostic.batchRange.reason, reason);
            assert.equal(diagnostic.fieldMessage, failure.message);
            return true;
        });
    }
    assert.equal((await validateTurn({ planPages: { pages: pages.slice(0, 6) } }, first)).planBatch.pages.length, 6);
    assert.equal(saved.planBatch.pages.length, 4);
});

function runBatches(state, attempts) {
    return drive({ id: 1 }, 'test', state, { ensureCurrent: async () => {}, checkpoint: async () => {} }, {
        resolveModel: async () => ({ context_window_tokens: 256000 }),
        callModel: async () => {
            if (state.review.approvals.design) return { complete: { path: 'report/exports/final.pptx' } };
            assert.ok(attempts.length, '超出允许的纠正次数');
            return { planPages: { pages: pages.slice(4), ...attempts.shift() } };
        },
        execute: async () => ({ packageCheck: { slideCount: 8, checkedPages: 8, checkedValues: 8,
            checklistDigest: exportReview(state, 'report').checklistDigest } })
    });
}

test('同类错误更改参数后可继续纠正，正确尾批按原页序登记且不泄露非法输入', async () => {
    for (const attempts of [
        [{ offset: 5 }, { offset: 3 }, { offset: 4 }],
        [{ offset: 101 }, { offset: 102 }, { offset: '4' }],
        [{ pageCount: 4 }, { pageCount: 6 }, { pageCount: 8 }],
        [{ pageCount: '不可回显甲' }, { pageCount: '不可回显乙' }, { pageCount: 0 }, {}],
        [{ pages: null }, { pages: {} }, { pages: [] }, {}],
        [{ pages: pages.slice(2) }, { pages: pages.slice(3) }, {}],
        [{ pages }, { pages: pages.slice(1) }, {}]
    ]) {
        const state = await planningState(true);
        const retries = attempts.length - 1;
        await runBatches(state, attempts);
        assert.equal(state.actionRetries, retries);
        assert.equal(state.planBatch, undefined);
        assert.deepEqual(exportReview(state, 'report').checklist.map(([title]) => title), pages.map(page => page.title));
        assert.doesNotMatch(JSON.stringify(state), /不可回显/u);
    }
});

test('只改正文或改用等值整数格式不会续期，同一非法参数也不会反复请求', async () => {
    for (const [first, next] of [
        [{ pageCount: 6 }, { pageCount: '6', offset: '4' }],
        [{ offset: '不可回显' }, { offset: '不可回显', pageCount: 8 }],
        [{ pages: pages.slice(0, 5) }, { pages: pages.slice(3) }]
    ]) {
        const state = await planningState(true);
        await assert.rejects(runBatches(state, [first, next]), { code: 'PPT_MASTER_ACTION_INVALID' });
        assert.equal(state.actionRetries, 1);
        assert.deepEqual(usageDiagnosticsView(state).map(item => item.outcome), ['retry', 'failed']);
        assert.doesNotMatch(JSON.stringify(state), /不可回显/u);
    }
});

test('分批参数持续变化也最多纠正三次，失败保留检查点和逐轮诊断', async () => {
    const state = await planningState(true);
    const before = globalThis.structuredClone(state.planBatch);
    await assert.rejects(runBatches(state, [5, 3, 2, 1].map(offset => ({ offset }))), { code: 'PPT_MASTER_ACTION_INVALID' });
    assert.equal(state.actionRetries, 3);
    assert.equal(state.steps, 0);
    assert.deepEqual(state.planBatch, before);
    assert.deepEqual(usageDiagnosticsView(state).map(item => [item.outcome, item.batchRange.received]),
        [['retry', 5], ['retry', 3], ['retry', 2], ['failed', 1]]);
});

test('旧总页数诊断可回看，历史中的非法字段不会出现在公开结果中', () => {
    const legacy = { reason: 'pageCount', pageCount: 8, offset: 4, received: 6, privateText: '不可回显' };
    const history = { usageDiagnostics: [{ turnSummary: { batchIssue: 'range', batchRange: legacy } }] };
    const [item] = usageDiagnosticsView(history);
    assert.match(item.fieldMessage, /分批清单总页数不符.*已登记 4\/8 页/u);
    assert.doesNotMatch(JSON.stringify(item), /不可回显/u);
});
