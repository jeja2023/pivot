'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { drive } = require('../server/services/presentations/master/driver');
const { validateTurn, parsedOutput } = require('../server/services/presentations/master/actions');
const { recordDraftPlan, normalizeStage, exportReview, pageReviewFor, verifyReceipt, invalidateLegacyReceipt } = require('../server/services/presentations/master/review-plan');
const { requirePageSource } = require('../server/services/presentations/master/authoring-pages');
const { actionSummary, usageDiagnosticsView } = require('../server/services/presentations/master/observations');
const { authoringContext } = require('../server/services/presentations/master/reference-context');
const { repairSpecText } = require('../server/services/presentations/master/project-spec-repair');
const { usageRecord } = require('../server/services/presentations/master/context');
const { recordAgentModelUsage } = require('../server/services/agent-model');
const fixture = require('../scripts/test_support/ppt_master_default_model');

const project = 'report';
const path = n => project + '/svg_output/P0' + n + '.svg';
const digest = text => createHash('sha256').update(text).digest('hex');
const write = (n, color = '#17324D') => ({ action: 'write', path: path(n),
    text: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><g id="heading"><text x="64" y="100" font-size="44" fill="' + color + '">标题' + n + '</text></g></svg>' });
const check = n => ({ action: 'run', tool: 'check_svg', args: [project, '--canonical-authoring', '--stage', 'page', '--page', path(n), '--json'] });
const hooks = { checkpoint: async () => {}, ensureCurrent: async () => {}, signal: new AbortController().signal };

function scenario(count = 2, profile = 'default') {
    const state = { request: { operation: 'generate', profile, maxSteps: 40, tokenBudget: 0, draftFirst: true, inputFiles: [], pageCount: count },
        engine: { managedProject: 1, deliveryChecklist: 1, currentExport: 1, tools: ['project', 'check_svg', 'finalize', 'export'] },
        review: { version: 1, approvals: {} }, managedProject: project, bootstrapped: true, steps: 0, usedTokens: 0,
        messages: [{ role: 'system', content: '测试协议' }] };
    recordDraftPlan(state, { project, summary: '样稿', pages: Array.from({ length: count }, (_, index) => ({ title: '标题' + (index + 1), values: [] })) });
    const actions = [], turns = [], views = [];
    const deps = {
        resolveModel: async () => ({ context_window_tokens: 256000 }),
        callModel: async (_model, messages, options) => {
            views.push(messages);
            options.usageRef.usage = { prompt_tokens: 0, completion_tokens: 0 };
            assert.ok(turns.length, '不应为已确定的步骤再次调用模型');
            return turns.shift();
        },
        execute: async (_user, _id, action) => {
            actions.push(action);
            if (action.action === 'write') return { path: action.path, sha256: digest(action.text) };
            if (action.action === 'read_runtime') return { text: '模板规范', path: action.path, offset: 0, nextOffset: null };
            if (action.tool === 'export') return { exitCode: 0, progressExport: action.args.at(-1) };
            if (action.action === 'deliver') return { packageCheck: { status: 'passed', checkedValues: 0, checkedPages: count,
                slideCount: count, checklistDigest: digest(JSON.stringify(action.checklist)) } };
            return { exitCode: 0 };
        }
    };
    if (profile === 'default') turns.push({ actions: [
        { action: 'write', path: project + '/design_spec.md', text: fixture.spec() },
        { action: 'write', path: project + '/spec_lock.md', text: fixture.lock() }
    ] });
    return { state, actions, turns, views, deps, run: () => drive({ id: 1 }, 'test', state, hooks, deps) };
}

test('自主制作八页只写一次，首页和单页检查去重，规范冻结，齐页后宿主自动复检导出交付', async () => {
    const { state, actions, turns, views, run } = scenario(8);
    const read = { action: 'read_runtime', path: 'templates/scaffolds/spec_lock.md' };
    turns.push({ actions: [read, read] }, { actions: [write(1), check(1), check(1)] },
        { actions: [{ action: 'write', path: project + '/spec_lock.md', text: '不得改写' }, write(1), write(1, '#222222'), write(2)] },
        { actions: [3, 4, 5, 6, 7, 8].map(n => write(n)) });
    const { receipt } = await run();
    assert.equal(receipt.packageCheck.checkedPages, 8);
    assert.equal(views.length, 5);
    assert.equal(actions.filter(action => action.action === 'read_runtime').length, 1);
    assert.equal(actions.filter(action => action.path?.endsWith('spec_lock.md') && action.action === 'write').length, 1);
    assert.equal(actions.filter(action => action.path?.endsWith('.svg')).length, 8);
    assert.equal(actions.filter(action => action.tool === 'check_svg').length, 9);
    assert.deepEqual(actions.slice(-4).map(action => action.tool || action.action), ['check_svg', 'finalize', 'export', 'deliver']);
    assert.ok(actions.filter(action => action.path?.endsWith('.svg')).every(action => action.text.includes('data-pptx-bounds')));
    assert.equal(state.productionStats.protectedWrites, 2);
    assert.equal(state.productionStats.reusedWrites, 1);
    assert.equal(actionSummary(state.messages).pageRewrites, 0);
    await assert.rejects(validateTurn({ requestInput: { kind: 'confirmation', stage: 'design',
        question: '重做', plan: state.review.approvals.design.plan } }, state), /沿用当前清单/);
    await assert.rejects(validateTurn({ planPages: {} }, state), /沿用当前清单/);
    assert.ok(state.usedTokens > 0);
    assert.ok(usageDiagnosticsView(state).every(item => item.zeroReport && item.inputEstimated && item.outputEstimated));
});

test('独立正文要点不能从源页或整稿回读中遗漏，重复要点不改变数据定位', async () => {
    const { state } = scenario(1);
    const page = { title: '标题1', values: [{ text: '核实预算' }], keyPoints: ['核实预算', '保留交接记录', '保留交接记录'] };
    recordDraftPlan(state, { project, summary: '样稿', pages: [page] });
    const review = exportReview(state, project);
    assert.deepEqual(review.checklist, [['标题1', ['核实预算', '保留交接记录']]]);
    const action = write(1);
    action.text = action.text.replace('</g>', '<text x="60" y="250">核实预算</text></g>');
    assert.throws(() => requirePageSource(state, action), /保留交接记录/u);
    action.text = action.text.replace('</g>', '<text x="60" y="320">保留交接记录</text></g>');
    assert.doesNotThrow(() => requirePageSource(state, action));
    const missing = pageReviewFor(state, { passedPages: [], failedPages: [{ page: 1, missingValues: [2] }] }, review.checklist);
    assert.deepEqual(missing.failedPages[0].items, [{ index: 2, text: '保留交接记录' }]);
    const check = { slideCount: 1, checkedPages: 1, checkedValues: 1, checklistDigest: review.checklistDigest };
    state.lastExport = { path: 'report/exports/final.pptx' };
    state.deliveryReview = { project };
    state.deliveryReceipt = { packageCheck: check };
    assert.equal(invalidateLegacyReceipt(state), false);
    state.deliveryReceipt.packageCheck = { ...check, checklistDigest: digest(JSON.stringify([['标题1', ['核实预算']]])) };
    assert.equal(invalidateLegacyReceipt(state), true);
    assert.equal(state.deliveryPendingPath, state.lastExport.path);
    assert.equal(state.deliveryReceipt, undefined);
    assert.throws(() => verifyReceipt({ packageCheck: check }, review), /完整核验/u);
    assert.doesNotThrow(() => verifyReceipt({ packageCheck: { ...check, checkedValues: 2 } }, review));
    await assert.rejects(normalizeStage({ kind: 'confirmation', stage: 'design', question: '确认', plan: {
        project, summary: '说明', pages: [{ ...page, values: Array.from('甲乙丙丁戊己庚辛', text => ({ text })) }]
    } }, state), /核验容量/u);
});

test('尚未写入的页面先拦截，快速制作保留讲稿步骤并跳过定稿', async () => {
    const { actions, turns, views, run } = scenario(1, 'quick');
    const missing = check(1);
    missing.args.splice(1, 0, '--quick-generate');
    turns.push({ actions: [missing] }, { actions: [write(1)], continueAuthoring: true },
        { actions: [{ action: 'write', path: 'report/notes/P01.md', text: '讲稿' }], continueAuthoring: false });
    await run();
    assert.match(views[1].at(-1).content, /尚无对应的写入回执/u);
    assert.equal(actions[0].action, 'write');
    assert.ok(!actions.some(action => action.tool === 'finalize'));
    assert.ok(actions.find(action => action.tool === 'export').args.includes('--with-notes'));
});

test('整稿检查失败只解锁失败页，同页重新写入后必须复检', async () => {
    const { state, actions, turns, deps, run } = scenario();
    turns.push({ actions: [write(1), write(2)] }, { actions: [write(1, '#111111'), write(2, '#111111')] });
    const execute = deps.execute;
    let finals = 0;
    deps.execute = async (...args) => {
        const result = await execute(...args);
        if (args[2].args?.includes('final') && ++finals === 1) {
            return { exitCode: 1, stdout: '[ERROR] P02.svg - Failed\n   [ERROR] data-pptx-bounds overlaps' };
        }
        return result;
    };
    await run();
    assert.equal(finals, 2);
    assert.equal(actions.filter(action => action.path === path(1)).length, 1);
    assert.equal(actions.filter(action => action.path === path(2)).length, 2);
    assert.equal(actionSummary(state.messages).pageRewrites, 1);
    assert.equal(actions.filter(action => action.tool === 'export').length, 1);
});

test('非首页写入完成后中断，恢复先检查该页再整稿导出，不重写或追加模型调用', async () => {
    const { state, actions, turns, deps } = scenario();
    turns.push({ actions: [write(1), write(2)] });
    let checkpoint;
    await drive({ id: 1 }, 'test', state, { ...hooks, checkpoint: async current => {
        if (!checkpoint && current.authoringPages?.proofs?.[2]?.pending) checkpoint = globalThis.structuredClone(current);
    } }, deps);
    assert.ok(checkpoint);
    actions.length = 0;
    const result = await drive({ id: 1 }, 'test', checkpoint, hooks, deps);
    assert.equal(result.receipt.packageCheck.checkedPages, 2);
    assert.deepEqual(actions[0], check(2));
    assert.deepEqual(actions.map(item => item.tool || item.action), ['check_svg', 'check_svg', 'finalize', 'export', 'deliver']);
});

test('双零有回复时任务与平台统一估算，只有总数时保留总量，失败未知值不补写', async () => {
    for (const [usage, expected] of [[{ prompt_tokens: 0, completion_tokens: 0 }, 110], [{ total_tokens: 60 }, 60],
        [{ total_tokens: 100, completion_tokens: 6 }, 100], [{ prompt_tokens: 0, completion_tokens: 12 }, 12]]) {
        const state = { steps: 0, usedTokens: 0 };
        const usageRef = { usage };
        const estimatedUsage = usageRecord(state, { inputEstimate: 100 }, usageRef, '有效输出', 0, () => 10);
        const stored = await recordAgentModelUsage({ id: 0 }, { id: 0 }, [], '有效输出', 'ppt_master_engine', '', { usageRef, estimatedUsage });
        assert.equal(stored.totalTokens, expected);
        assert.equal(state.usedTokens, expected);
    }
    const state = { usedTokens: 0 };
    usageRecord(state, { inputEstimate: 100 }, {}, undefined, 0, () => 10, { failed: true });
    assert.equal(state.usageDiagnostics[0].inputTokens, null);
    const run = scenario(1, 'quick');
    run.state.request.tokenBudget = 10000;
    run.deps.callModel = async (_model, _messages, options) => {
        options.usageRef.usage = { prompt_tokens: 0, completion_tokens: 0 };
        return { actions: [{ action: 'write', path: path(1), text: '测试'.repeat(18000) }] };
    };
    await assert.rejects(run.run(), { code: 'PPT_MASTER_BUDGET_EXHAUSTED' });
    assert.equal(run.actions.length, 0);
});

test('制作视图收起早期长回执，保留近期结果、用户补充和当前诊断，检查点原文不变', () => {
    const { state } = scenario();
    state.authoringPages = { proofs: {} };
    const read = text => ({ role: 'user', content: JSON.stringify([{ action: 'read', result: { text, path: 'inputs/material-1.md', offset: 0, nextOffset: null } }]) });
    const original = [read('已读材料'.repeat(5000)), { role: 'user', content: '用户补充' }, read('最近读取'), read('当前诊断')];
    const view = authoringContext(original, state);
    assert.ok(JSON.stringify(view).length < JSON.stringify(original).length / 5);
    assert.deepEqual(view.slice(1), original.slice(1));
    assert.equal(JSON.parse(view[0].content)[0].result.nextOffset, null);
    assert.ok(original[0].content.includes('已读材料'));
});

test('兼容重发保留各次请求的计时、阶段用量和预算，失败只回报总数时不虚构输入输出', async () => {
    const { runModelTurn } = require('../server/services/presentations/master/model-turn');
    const { state } = scenario();
    state.request.tokenBudget = 15000;
    const options = [];
    await runModelTurn({ id: 1 }, 'test', state, { context_window_tokens: 256000, max_tokens: 16000 }, hooks, {
        callModel: async (_model, _messages, opts) => {
            options.push(opts);
            if (opts.responseFormat) {
                opts.usageRef.usage = { total_tokens: 300 };
                throw Object.assign(new Error('不支持 JSON 模式'), { response: { status: 422 } });
            }
            opts.usageRef.usage = { prompt_tokens: 500, completion_tokens: 25 };
            return '{}';
        }
    });
    const attempts = usageDiagnosticsView(state);
    assert.equal(options.length, 2);
    assert.equal(options[0].maxTokens - options[1].maxTokens, 300);
    assert.equal(attempts[0].inputTokens, null);
    assert.equal(attempts[0].reportedTotal, 300);
    assert.equal(attempts[0].outcome, 'model_failed');
    assert.equal(attempts[1].cumulativeTokens, 825);
    assert.equal(state.workflowProgress.calls, 2);
});

test('共享素材变化后同版源页需重新核验，讲稿和配音不能因页面写完而略过', async () => {
    const { actions, turns, run } = scenario(1);
    turns[0].actions[0].text = fixture.spec().replace('Speaker Notes | disabled', 'Speaker Notes | enabled');
    turns.push({ actions: [write(1)] }, { actions: [
        { action: 'write', path: project + '/images/legend.svg', text: write(1).text }, check(1)
    ] }, { actions: [{ action: 'write', path: project + '/notes/P01.md', text: '已有讲稿' }] });
    await run();
    assert.equal(actions.filter(action => action.tool === 'check_svg' && action.args.includes('--page')).length, 2);
    assert.ok(actions.find(action => action.tool === 'export').args.includes('--with-notes'));
});

test('模型回复局部修复保留 SVG 换行、拒绝截断，规范仅无损修正，未核实事实不补造', async () => {
    const { state } = scenario(1);
    const operation = '{"actions":[{"action":"write","path":"report/example.md","text":"甲\n乙",}]}';
    assert.equal(parsedOutput('<think>{"actions":[]}</think>' + operation).actions[0].text, '甲\n乙');
    assert.equal((await validateTurn(JSON.stringify(operation), state)).actions[0].text, '甲\n乙');
    assert.throws(() => parsedOutput(operation.slice(0, -2)), { code: 'PPT_MASTER_MODEL_OUTPUT_INVALID' });
    const lock = repairSpecText('spec_lock.md', '## typography\n- body："32 px"\n## colors\n- bg: "#fff"\n## canvas\n- viewBox: 0,0,1280,720', 1);
    assert.match(lock, /body: 32\n/u);
    assert.match(lock, /bg: #ffffff/u);
    assert.match(lock, /viewBox: 0 0 1280 720/u);
    const material = 'inputs/material-1.md';
    state.request.inputFiles = [{ path: material, kind: 'text' }];
    delete state.review.approvals.design;
    const validate = (source, quote) => normalizeStage({ kind: 'confirmation', stage: 'design', question: '确认', plan: {
        project, summary: '说明', pages: [{ title: '进展', values: [{ text: '营收120万元', source: { path: material, quote } }] }]
    } }, state, async () => source);
    assert.equal((await validate('年度情况。营收120万元。')).plan.pages[0].values[0].source.quote, '营收120万元。');
    for (const bad of ['目标数据\n营收120万元。', '营收120万元。营收120万元。', '营收-120万元。', '营收120亿元。']) {
        await assert.rejects(validate(bad), e => e.citationIssues?.length > 0);
    }
    for (const bad of ['目标数据\n营收120万元。', '预计营收120万元。', '营收120万元，尚未确认。']) {
        await assert.rejects(validate(bad, '营收120万元'), e => e.citationIssues?.[0]?.reason.includes('原文口径'));
    }
    await assert.rejects(normalizeStage({ kind: 'confirmation', stage: 'design', question: '确认', plan: {
        project, summary: '说明', pages: [{ title: '营收120万元', titleSource: { path: material, quote: '营收120万元' }, values: [] }]
    } }, state, async () => '预计营收120万元。'), e => e.citationIssues?.length > 0);
    assert.ok(await validate('预计营收110万元，实际营收120万元。', '实际营收120万元'));
});
