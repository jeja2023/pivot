'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { drive } = require('../server/services/presentations/master/driver');
const { validateTurn } = require('../server/services/presentations/master/actions');
const { initializeReview, exportReview, verifyReceipt, reviewRecoveryGuidance,
    recordDraftPlan, restoreDraftTemplateBinding } = require('../server/services/presentations/master/review-plan');
const { readReviewDraft, recent, inspectPages, readPagePreview, saveReviewPages, readSavedPages } = require('../server/services/presentations/master/tasks');
const { pendingInput, parseDecision } = require('../server/services/presentations/master/confirmation');
const { getMaxImagesPerMessage } = require('../server/image-safety');
const { checkModel } = require('../server/services/presentations/master/model-preflight');

const direction = { requestInput: { kind: 'confirmation', stage: 'direction', question: '是否确认方向？', plan: { summary: '做经营复核。' } } };
const example = { title: '经营回顾', values: [{ text: '收入120万元', source: { path: 'instruction', quote: '原始收入120万元。' } }] };
const design = { requestInput: { kind: 'confirmation', stage: 'design', question: '是否确认页序与数据？',
    plan: { summary: '核对真实金额。', project: 'report', pages: [example] } } };

function makeState(profile = 'default') {
    const state = { bootstrapped: true, steps: 0, usedTokens: 0, request: { operation: 'generate', profile, modelId: '1',
        instruction: '原始收入120万元。', pageCount: 1, maxSteps: 10, tokenBudget: 0, inputFiles: [] },
    messages: [{ role: 'system', content: '受控制作。' }] };
    initializeReview(state);
    return state;
}

function approve(state) {
    const pending = pendingInput('task', state);
    state.response = parseDecision({ decision: 'approve', promptId: pending.promptId }, pending);
}

test('金额和百分比可按精确等值展示，引文仍须是原材料原文', async () => {
    const state = makeState(), turn = globalThis.structuredClone(design);
    const source = '原始收入120万元，增长率5.00%。';
    state.request.instruction = source;
    state.request.draftFirst = true;
    const page = turn.requestInput.plan.pages[0];
    page.title = '原始收入1,200,000元';
    page.values = ['收入1,200,000元', '增长率5%'].map(text => ({ text, source: { path: 'instruction', quote: source } }));
    const read = async () => source;
    const accepted = await validateTurn(globalThis.structuredClone(turn), state, read);
    assert.deepEqual(accepted.requestInput.plan.pages[0], page);
    page.values[0].source.quote = '原始收入1,200,000元，增长率5%。';
    await assert.rejects(validateTurn(globalThis.structuredClone(turn), state, read), /引文/);
    page.values[0].source.quote = source;
    page.values[1].text = '增长率5.01%';
    await assert.rejects(validateTurn(turn, state, read), /引文/);
});

test('同一来源唯一可核对的未批准错数允许更正并展示差异，歧义和符号冲突仍拒绝', async () => {
    const state = makeState('quick'), wrong = globalThis.structuredClone(design);
    const actual = '收入120万元。';
    wrong.requestInput.plan.pages[0].values[0] = { text: '收入100万元', source: { path: 'instruction', quote: '收入100万元' } };
    await assert.rejects(validateTurn(wrong, state, async () => actual), failure => {
        state.citationFacts = failure.citationFacts;
        return Boolean(state.citationFacts.length);
    });
    const fixed = globalThis.structuredClone(design);
    fixed.requestInput.plan.pages[0].values[0].source.quote = actual;
    await assert.rejects(validateTurn(fixed, state, async () => actual + '收入125万元。'), /仍需保留/);
    const corrected = await validateTurn(fixed, state, async () => actual);
    assert.equal(corrected.requestInput.plan.pages[0].values[0].previousText, '收入100万元');
    state.review.approvals.design = { plan: wrong.requestInput.plan };
    await assert.rejects(validateTurn(fixed, state, async () => actual), /仍需保留/);
    const unsigned = globalThis.structuredClone(design);
    const value = unsigned.requestInput.plan.pages[0].values[0];
    value.text = '100万元';
    for (const quote of ['100万元', '利润−100万元']) {
        value.source.quote = quote;
        await assert.rejects(validateTurn(unsigned, makeState('quick'), async () => '利润−100万元'), /引文/);
    }
});

test('检查退出码非零会停止同批导出，只有复检成功才放行', async () => {
    const state = makeState('quick'), calls = [];
    const check = { action: 'run', tool: 'check_svg', args: ['report'] };
    const exp = { action: 'run', tool: 'export', args: ['report'] };
    const batch = { actions: [check, exp] };
    let checks = 0;
    const outputs = [design, batch, { actions: [exp] }, batch, { requestInput: { kind: 'clarification', question: '是否添加附件？' } }];
    const deps = { resolveModel: async () => ({ context_window_tokens: 256000 }), callModel: async () => outputs.shift(),
        execute: async (_user, _id, action) => {
            calls.push(action.tool);
            return { exitCode: action.tool === 'check_svg' && ++checks === 1 ? 1 : 0 };
        } };
    const run = () => drive({ id: 1 }, 'task', state, { ensureCurrent: async () => {}, checkpoint: async () => {} }, deps);
    await run(); approve(state); await run();
    assert.deepEqual(calls, ['check_svg', 'check_svg', 'export']);
    assert.equal(state.failedChecks, undefined);
});

test('修复轮可定位已有材料的唯一完整引文，多个来源有歧义时继续查证', async () => {
    const state = makeState('quick'), first = 'inputs/material-1.md', second = 'inputs/material-2.md';
    state.request.inputFiles = [{ path: first, kind: 'text' }];
    const read = async path => path === 'instruction' ? '制作经营汇报。' : '原始收入120万元。';
    await assert.rejects(validateTurn(design, state, read), failure => {
        state.citationFacts = failure.citationFacts;
        return Boolean(state.citationFacts.length);
    });
    const proposal = () => globalThis.structuredClone(design);
    assert.equal((await validateTurn(proposal(), state, read)).requestInput.plan.pages[0].values[0].source.path, first);
    state.request.inputFiles.push({ path: second, kind: 'text' });
    await assert.rejects(validateTurn(proposal(), state, read), /与材料原文不一致/);
});

test('重复校验只在结果或源稿改变后推进，检查点恢复保留相同检查的识别', () => {
    const { createInspectionProgress } = require('../server/services/presentations/master/inspection-progress');
    const action = { action: 'run', tool: 'check_svg', args: ['report'] };
    const observation = { action: 'run', result: { exitCode: 0, stdout: '全部通过' } };
    const progress = createInspectionProgress([{ role: 'assistant', content: JSON.stringify({ actions: [action] }) },
        { role: 'user', content: JSON.stringify([observation]) }]);
    for (let index = 0; index < 3; index++) assert.equal(progress.evaluate([action], [observation]).progressed, false);
    assert.equal(progress.stalled(), true);
    const write = { action: 'write', path: 'report/svg_output/page.svg', savedSha256: 'a'.repeat(64) };
    const receipt = { action: 'write', result: { path: write.path, sha256: 'a'.repeat(64) } };
    assert.equal(progress.evaluate([write], [receipt]).productive, true);
    assert.equal(progress.evaluate([action], [observation]).progressed, true);
    assert.equal(progress.evaluate([write], [receipt]).progressed, false);
    assert.equal(progress.evaluate([action], [observation]).progressed, false);
});

test('引文核对与图片同轮发送时，下一轮不会重复附图', async () => {
    const { messagesForModel, selectImagePage } = require('../server/services/presentations/master/model-input');
    const { runModelTurn } = require('../server/services/presentations/master/model-turn');
    const state = makeState('quick'), path = 'inputs/asset-1.png', model = { context_window_tokens: 256000, supports_vision: 1 };
    state.request.inputFiles = [{ path, kind: 'image' }];
    state.seenImages = [path];
    state.imagePage = selectImagePage(state);
    const imageCalls = [];
    const deps = { messagesForModel: (...args) => messagesForModel(...args, { sourceImage: async () => 'data:image/jpeg;base64,test' }),
        callModel: async (_model, messages) => {
            imageCalls.push(messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url')));
            assert.match(messages.at(-1).content, /citationRepairEvidence/);
            return {};
        } };
    for (let round = 0; round < 2; round++) await runModelTurn({ id: 1 }, 'task', state, model,
        { ensureCurrent: async () => {}, checkpoint: async () => {} }, deps, '', [{ page: 1 }]);
    assert.deepEqual(imageCalls, [true, false]);
    assert.equal(state.imagePage, undefined);
});

test('默认制作只批准最终清单，非法动作批次整体拒绝，交付绑定页序、事实和当前项目', async () => {
    const state = makeState(), executed = [];
    const hooks = { ensureCurrent: async () => {}, checkpoint: async () => {} };
    const turns = outputs => drive({ id: 1 }, 'task', state, hooks, {
        resolveModel: async () => ({ context_window_tokens: 256000, max_tokens: 12000 }),
        callModel: async (_model, messages) => {
            const next = outputs.shift();
            return typeof next === 'function' ? next(messages) : next;
        },
        execute: async (_user, _id, action) => {
            executed.push(action);
            if (action.action === 'deliver') {
                const expected = exportReview(state, 'report');
                return { packageCheck: { slideCount: 1, checkedPages: 1, checkedValues: 1, checklistDigest: expected.checklistDigest } };
            }
            return { exitCode: 0 };
        }
    });
    const early = { actions: [{ action: 'write', path: 'report/skip.md', text: '不得写入' }, { action: 'run', tool: 'export', args: ['report'] }] };
    const bogus = globalThis.structuredClone(design);
    bogus.requestInput.plan.pages[0].values[0].source.quote = '并不存在的收入120万元。';
    await turns([early, messages => { assert.match(messages[0].content, /尚|明确批准/); return bogus; }, messages => {
        assert.match(messages[0].content, /未通过核验的引用/);
        assert.match(messages.at(-1).content, /引文与材料原文不一致/);
        return design;
    }]);
    assert.deepEqual(executed, []);
    assert.equal(pendingInput('task', state).stage, 'design');
    assert.equal(state.steps, 1);
    assert.throws(() => exportReview(state, 'report'), { code: 'PPT_MASTER_CHECKLIST_REQUIRED' });
    approve(state);
    const wrongProject = { actions: [{ action: 'run', tool: 'export', args: ['other'] }] };
    const done = await turns([wrongProject, { actions: [{ action: 'run', tool: 'export', args: ['report'] }] },
        { complete: { path: 'report/exports/final.pptx' } }]);
    assert.equal(done.receipt.packageCheck.slideCount, 1);
    assert.deepEqual(executed.map(action => action.action), ['run', 'deliver']);
    assert.deepEqual(executed.at(-1).checklist, [['经营回顾', ['收入120万元']]]);
    const expected = exportReview(state, 'report');
    assert.throws(() => verifyReceipt({ packageCheck: { slideCount: 1, checklistDigest: '旧回执' } }, expected), { code: 'PPT_MASTER_CHECKLIST_UNVERIFIED' });
});

test('生成、美化和按模板生成均跳过沟通方向，创建可复用模板仍确认模板方案', async () => {
    const read = async () => '原始收入120万元。';
    for (const profile of ['default', 'beautify']) {
        const state = makeState(profile);
        await assert.rejects(validateTurn(direction, state, read), /当前待确认阶段：最终页面与关键数据清单/);
        await assert.rejects(validateTurn({ requestInput: { ...direction.requestInput, kind: 'clarification' } }, state, read), /沟通方向由模型规划/);
        const turn = await validateTurn(globalThis.structuredClone(design), state, read);
        assert.equal(turn.requestInput.stage, 'design');
    }
    const state = makeState();
    state.request.operation = 'create_template';
    await assert.rejects(validateTurn(direction, state, read), /当前待确认阶段：模板制作方案/);
    const turn = await validateTurn({ requestInput: { kind: 'confirmation', stage: 'template', question: '确认模板方案？',
        plan: { summary: '使用统一标题', project: 'report' } } }, state, read);
    assert.equal(turn.requestInput.stage, 'template');
});

test('初稿匹配同一批无法核对的数据时停止盲目重试并用占位文字出稿', async () => {
    const state = makeState(), checklist = [];
    state.request.draftFirst = true;
    const bad = globalThis.structuredClone(design);
    bad.requestInput.plan.pages[0].values[0] = { text: '收入999万元' };
    let calls = 0;
    const result = await drive({ id: 1 }, 'task', state, { ensureCurrent: async () => {}, checkpoint: async () => {} }, {
        resolveModel: async () => ({ context_window_tokens: 256000 }),
        callModel: async (_model, messages) => {
            if (++calls <= 2) return globalThis.structuredClone(bad);
            assert.match(messages.at(-1).content, /宿主已登记本次初稿清单/);
            assert.match(messages.at(-2).content, /数据待核对/);
            return { complete: { path: 'report/exports/final.pptx' } };
        },
        execute: async (_user, _id, action) => {
            checklist.push(...action.checklist);
            return { packageCheck: { slideCount: 1, checkedPages: 1, checkedValues: 1, checklistDigest: exportReview(state, 'report').checklistDigest } };
        }
    });
    assert.equal(calls, 3);
    assert.equal(result.pending, undefined);
    assert.equal(state.review.approvals.design.basis, 'automatic');
    assert.equal(state.milestones?.firstApproval, undefined);
    assert.deepEqual(checklist, [['经营回顾', ['数据待核对（第 1 项）']]]);
    assert.equal(state.draftCitationIssues[0].page, 1);
    assert.equal(state.usageDiagnostics[1].turnSummary.outcome, 'citation_placeholder');
    const plan = state.review.approvals.design.plan;
    state.review.approvals.design.plan = { pages: plan.pages, project: plan.project, summary: plan.summary };
    assert.deepEqual(exportReview(state, 'report').checklist, checklist);
});

test('初稿按稳定条目标识核对，保留成功项，错误和过期修正耗尽后只占位未核对项', async () => {
    const state = makeState(), material = 'inputs/material-1.md';
    const proposal = globalThis.structuredClone(design);
    state.request.draftFirst = true;
    state.request.inputFiles = [{ path: material, kind: 'text' }];
    state.messages.push({ role: 'user', content: JSON.stringify({ runtimeDocument: 'workflows/generate-pptx.md', text: '长制作指引' }) },
        { role: 'user', content: '宿主中断后从已保存检查点继续。旧版 repairCitations 修复提示' });
    proposal.requestInput.plan.pages[0].values = [
        { text: '收入120万元' }, { text: '成本70万元' }, { text: '预算30万元', source: { path: material, quote: '已核定预算30万元。' } }
    ];
    let calls = 0, previousIds;
    const result = await drive({ id: 1 }, 'task', state, { ensureCurrent: async () => {}, checkpoint: async () => {} }, {
        resolveModel: async () => ({ context_window_tokens: 256000 }),
        inputBuffer: async () => Buffer.from('已核定收入120万元。\n已核定预算30万元。'),
        callModel: async (_model, messages) => {
            if (++calls === 1) return proposal;
            if (calls === 5) return { complete: { path: 'report/exports/final.pptx' } };
            const { citationRepairEvidence: evidence, savedCitationPlan } = JSON.parse(messages.at(-1).content);
            assert.equal(savedCitationPlan.pages.length, 1);
            assert.ok(!messages.some(message => /长制作指引|旧版 repairCitations 修复提示/u.test(message.content)));
            if (calls === 2) {
                previousIds = evidence.map(({ id }) => id);
                return { repairCitations: [
                    { id: previousIds[0], path: material, quote: '已核定收入120万元。' },
                    { id: previousIds[1], path: material, quote: '不存在成本999万元。', correctedText: '成本999万元' },
                    { id: '过期标识', path: material, quote: '旧引文' }
                ] };
            }
            assert.deepEqual(evidence.map(({ id }) => id), [previousIds[1]]);
            return { repairCitations: [{ id: previousIds[0], path: material, quote: '已核定收入120万元。' }] };
        },
        execute: async () => ({ packageCheck: { slideCount: 1, checkedPages: 1, checkedValues: 3, checklistDigest: exportReview(state, 'report').checklistDigest } })
    });
    assert.equal(calls, 5);
    assert.equal(result.receipt.packageCheck.checkedValues, 3);
    assert.deepEqual(exportReview(state, 'report').checklist[0][1], ['收入120万元', '数据待核对（第 2 项）', '预算30万元']);
    assert.equal(state.usageDiagnostics[1].turnSummary.citationPatchIgnored, 1);
    assert.equal(state.usageDiagnostics[2].turnSummary.correctionKind, 'citation_patch');
    assert.equal(state.usageDiagnostics[3].turnSummary.outcome, 'citation_placeholder');
});

test('图片可分页，清单确认要求读完所有图片，切换纯文本模型明确拒绝', async () => {
    const state = makeState('quick'), cap = getMaxImagesPerMessage(), attached = [];
    state.request.inputFiles = Array.from({ length: cap + 1 }, (_, index) => ({ path: `inputs/asset-${index + 1}.png`, kind: 'image' }));
    const opts = { ensureCurrent: async () => {}, checkpoint: async () => {} };
    await assert.rejects(validateTurn(design, state, async () => state.request.instruction), /图片未读取/);
    const { messagesForModel } = require('../server/services/presentations/master/model-input');
    await assert.rejects(messagesForModel({ id: 1 }, 'task', state, { supports_vision: 0 }), { code: 'PPT_MASTER_VISION_REQUIRED' });
    const output = [{ actions: [{ action: 'read_images', offset: cap }] }, design];
    await drive({ id: 1 }, 'task', state, opts, {
        resolveModel: async () => ({ context_window_tokens: 256000, supports_vision: 1 }),
        messagesForModel: (...args) => messagesForModel(...args, { sourceImage: async (_user, _id, path) => {
            attached.push(path);
            return 'data:image/jpeg;base64,test';
        } }),
        callModel: async () => output.shift()
    });
    assert.deepEqual(attached, state.request.inputFiles.map(file => file.path));
    assert.equal(state.seenImages.length, cap + 1);
    assert.ok(!JSON.stringify(state).includes('base64,test'));
});

test('只重试一次无效动作，两个失败回复分别计量且不会部分执行', async () => {
    const state = makeState('quick');
    let attempts = 0;
    await assert.rejects(drive({ id: 1 }, 'task', state, { ensureCurrent: async () => {}, checkpoint: async () => {} }, {
        resolveModel: async () => ({ context_window_tokens: 256000 }),
        callModel: async (_model, _messages, opts) => {
            attempts++;
            opts.usageRef.usage = { prompt_tokens: 50, completion_tokens: 10 };
            return { actions: [{ action: 'write', path: 'report/allow.md', text: '未执行' }, { action: 'unknown' }] };
        },
        execute: async () => assert.fail('不完整的动作批次不得部分执行')
    }), { code: 'PPT_MASTER_ACTION_INVALID' });
    assert.equal(attempts, 2);
    assert.equal(state.steps, 0);
    assert.equal(state.usedTokens, 120);
});

test('定位不一致的引文及数据项，续跑提示携带原拒绝原因', async () => {
    const state = makeState('quick');
    state.request.pageCount = 2;
    state.request.inputFiles = [{ path: 'inputs/material-1.md', kind: 'text' }];
    const proposal = globalThis.structuredClone(design);
    proposal.requestInput.plan.pages.push({ title: '季度营收', values: [
        { text: '营收120万元', source: { path: 'inputs/material-1.md', quote: '本期营收 120 万元。' } },
        { text: '净利润30万元', source: { path: 'inputs/material-1.md', quote: '本期净利润为30万元。' } }
    ] });
    const read = async path => path === 'instruction' ? state.request.instruction : '本期营收120万元。净利润30万元。';
    await assert.rejects(validateTurn(proposal, state, read), error => {
        assert.equal(error.code, 'PPT_MASTER_ACTION_INVALID');
        assert.match(error.message, /第 2 页第 2 项（inputs\/material-1\.md）的关键数据引文与材料原文不一致/);
        assert.match(reviewRecoveryGuidance(state, error.code, error.message), /第 2 页第 2 项/);
        return true;
    });
    proposal.requestInput.plan.pages[1].values[1].source.quote = '净利润30万元。';
    proposal.requestInput.plan.pages[1].values[1].text = '净利润40万元';
    await assert.rejects(validateTurn(proposal, state, read), /第 2 页第 2 项.*关键数据未完整出现在引文中/);
    proposal.requestInput.plan.pages[1].values[1].text = '净利润30万元';
    const validated = await validateTurn(proposal, state, read);
    assert.equal(validated.requestInput.plan.pages[1].values[1].source.quote, '净利润30万元。');
});

test('引文自动修复使用材料原文，拒绝删除失败引用，修正后继续正式交付', async () => {
    const state = makeState('quick'), calls = [], progress = [];
    const bogus = globalThis.structuredClone(design), omitted = globalThis.structuredClone(design);
    bogus.requestInput.plan.pages[0].values[0].source.quote = '并不存在的收入120万元。';
    delete omitted.requestInput.plan.pages[0].values[0].source;
    const hooks = { ensureCurrent: async () => {}, checkpoint: async (_state, update) => progress.push(update.message) };
    const turns = outputs => drive({ id: 1 }, 'task', state, hooks, {
        resolveModel: async () => ({ context_window_tokens: 256000 }),
        callModel: async (_model, messages) => {
            const next = outputs.shift();
            return typeof next === 'function' ? next(messages) : next;
        },
        execute: async (_user, _task, action) => {
            calls.push(action);
            const expected = exportReview(state, 'report');
            return { packageCheck: { slideCount: 1, checkedPages: 1, checkedValues: 1, checklistDigest: expected.checklistDigest } };
        }
    });
    const checkEvidence = messages => {
        assert.match(messages[0].content, /按实际数据项核对引用/);
        const evidence = messages.find(message => message.role === 'user' && typeof message.content === 'string'
            && message.content.startsWith('{"citationRepairEvidence":'));
        assert.equal(JSON.parse(evidence.content).citationRepairEvidence[0].excerpt, '原始收入120万元。');
    };
    await turns([bogus, messages => { checkEvidence(messages); return omitted; }, messages => { checkEvidence(messages); return design; }]);
    assert.equal(state.citationRepairAttempts, undefined);
    assert.equal(state.actionRetries, 2);
    assert.equal(state.steps, 1);
    assert.equal(progress.filter(message => /正在查证并修复清单引用/.test(message)).length, 2);
    assert.deepEqual(calls, []);
    assert.equal(pendingInput('task', state).plan.pages[0].values[0].source.quote, '原始收入120万元。');
    approve(state);
    const completed = await turns([{ complete: { path: 'report/exports/final.pptx' } }]);
    assert.equal(completed.receipt.packageCheck.checkedValues, 1);
});

test('找不到原文时自动查证次数有上限并保留检查点', async () => {
    const state = makeState('quick');
    const bogus = globalThis.structuredClone(design);
    bogus.requestInput.plan.pages[0].values[0].source.quote = '并不存在的本月收入。';
    bogus.requestInput.plan.pages[0].values[0].text = '本月收入100万元';
    let calls = 0;
    await assert.rejects(drive({ id: 1 }, 'task', state, { ensureCurrent: async () => {}, checkpoint: async () => {} }, {
        resolveModel: async () => ({ context_window_tokens: 256000 }),
        callModel: async () => { calls++; return bogus; },
        execute: async () => assert.fail('无法核验的引文不能触发工具动作')
    }), { code: 'PPT_MASTER_CITATION_REVIEW_REQUIRED', message: /第 1 页第 1 项/ });
    assert.equal(calls, 4);
    assert.equal(state.citationRepairAttempts, 3);
    assert.equal(state.citationRepair[0].excerpt, undefined);
    assert.equal(state.citationPause, true);
});

test('同一材料中的唯一完整数据行可还原引文，歧义、限定条件和金额冲突仍需查证', async () => {
    const state = makeState('quick'), proposal = globalThis.structuredClone(design);
    const entry = proposal.requestInput.plan.pages[0].values[0];
    entry.source.quote = '报告显示收入120万元。';
    const raw = '费用80万元。\n收入 １２０ 万元。';
    const verified = await validateTurn(proposal, state, async () => raw);
    assert.equal(verified.requestInput.plan.pages[0].values[0].source.quote, '收入 １２０ 万元。');
    const match = source => validateTurn({ requestInput: { ...design.requestInput, plan: { ...design.requestInput.plan,
        pages: [{ title: '经营回顾', values: [entry] }] } } }, state, async () => source);
    for (const source of [raw + '\n收入120万元。', '预计收入120万元。', '预计\n收入120万元。', '收入120万元\n以上。', '收入1200万元。']) {
        await assert.rejects(match(source), /关键数据引文与材料原文不一致/);
    }
    entry.source.quote = '报告显示收入150万元。';
    await assert.rejects(match(raw), /关键数据引文与材料原文不一致/);
    entry.source.quote = '本期收入\r\n120\t万元';
    assert.equal((await match('本期收入\n120 万元')).requestInput.plan.pages[0].values[0].source.quote, entry.source.quote);
    entry.source.quote = '收入\u0000120万元';
    await assert.rejects(match(raw), /无效字符/);
});

test('同一条唯一原文可补齐过短引文，其他行的同名数据不能借用', async () => {
    const state = makeState('quick'), proposal = globalThis.structuredClone(design);
    proposal.requestInput.plan.pages[0].values[0].source.quote = '收入120';
    const run = raw => validateTurn(globalThis.structuredClone(proposal), state, async () => raw);
    const verified = await run('费用80万元。\n收入 １２０ 万元。');
    assert.equal(verified.requestInput.plan.pages[0].values[0].source.quote, '收入 １２０ 万元。');
    const paragraph = await run('场景说明。收入120万元。回顾完成。');
    assert.equal(paragraph.requestInput.plan.pages[0].values[0].source.quote, '收入120万元。');
    for (const raw of ['收入120亿元。\n收入120万元。', '预计收入120万元。', '预计\n收入120万元。', '收入120万元以上。']) {
        await assert.rejects(run(raw), /关键数据未完整出现在引文中/);
    }
});

test('标题待核对不占用已满数据清单，初稿保留已核对项和安全标题', async () => {
    const { draftWithCitationPlaceholders } = require('../server/services/presentations/master/citation-repair');
    const state = makeState(), proposal = globalThis.structuredClone(design);
    state.request.draftFirst = true;
    const page = proposal.requestInput.plan.pages[0];
    page.title = '经营回顾；预算99万元';
    page.values = Array.from({ length: 8 }, (_, index) => ({ text: '经核实指标' + (index + 1) + '万元',
        source: { path: 'instruction', quote: '经核实指标' + (index + 1) + '万元。' } }));
    state.request.instruction = page.values.map(value => value.source.quote).join('\n');
    let fallback;
    await assert.rejects(validateTurn(proposal, state, async () => state.request.instruction), error => {
        assert.equal(error.citationIssues[0].titleClaim, true);
        fallback = draftWithCitationPlaceholders(error);
        return true;
    });
    assert.equal(fallback.plan.pages[0].title, '经营回顾');
    assert.deepEqual(fallback.plan.pages[0].values, page.values);
    assert.doesNotMatch(JSON.stringify(fallback), /预算99万元/);
});

test('按模板生成 8 页时可从局部清单误提交恢复，阶段耗尽时保留 9 项引文问题', async () => {
    const state = makeState();
    const material = 'inputs/material-1.md', rule = '各页使用统一的一级标题样式和对齐位置';
    state.request.pageCount = 8;
    state.request.inputFiles = [{ path: material, kind: 'text' }];
    state.request.template = { type: 'runtime', id: 'fixed-template' };
    state.templateSpec = { id: 'fixed-template', path: 'templates/fixed-template', text: '## V. Visual System Defaults\n' + rule, digest: 'a'.repeat(64) };
    state.managedProject = 'report';
    const proposal = globalThis.structuredClone(design);
    const originals = new Map();
    const value = id => {
        const text = `指标 ${id} 收入 120 万元`;
        originals.set(text, `本期核准${text}。`);
        return { text, source: { path: material, quote: text.replace(/ 万元$/, '') } };
    };
    const plan = proposal.requestInput.plan;
    plan.pages = Array.from({ length: 8 }, (_, index) => ({ title: `经营回顾 ${index + 1}`, values: [value(index + 1)] }));
    plan.pages[0].values.push(value(9));
    plan.templateUse = { page: 1, rule, visibleText: plan.pages[0].title };
    const { normalizeTemplateUse } = require('../server/services/presentations/master/template-application');
    const metadata = '| Style Name | Academic Research |';
    state.templateSpec.text = '## I. Style Overview\n' + metadata + '\n' + state.templateSpec.text;
    const binding = { id: state.templateSpec.id, digest: state.templateSpec.digest };
    assert.deepEqual(normalizeTemplateUse(state, {}, plan.pages), binding);
    assert.deepEqual(normalizeTemplateUse(state, { templateUse: { ...plan.templateUse, rule: metadata } }, plan.pages), binding);
    state.templateSpec.text += '\n| Role | Evidence Obligation |\n| :--- | ---: |\n| Result | Include the verified finding. |';
    assert.deepEqual(normalizeTemplateUse(state, { templateUse: { ...plan.templateUse, rule: 'Evidence Obligation' } }, plan.pages), binding);
    assert.equal(normalizeTemplateUse(state, { templateUse: { ...plan.templateUse, rule: 'Include the verified finding.' } }, plan.pages).page, 1);
    const partial = globalThis.structuredClone(proposal);
    partial.requestInput.plan.pages = partial.requestInput.plan.pages.slice(0, 1);
    const invoke = (current, callModel) => drive({ id: 1 }, 'task', current, { ensureCurrent: async () => {}, checkpoint: async () => {} }, {
        resolveModel: async () => ({ context_window_tokens: 256000 }),
        callModel: (...args) => { assert.equal(current.installedTemplateProject, 'report'); return callModel(...args); },
        inputBuffer: async () => Buffer.from([...originals.values()].join('\n')),
        execute: async (_user, _id, action) => {
            assert.equal(action.tool, 'apply_template', '引文修复期间仅预先安装所选模板');
            assert.deepEqual(action.args, ['report', '--root', 'selected-template']);
            return { exitCode: 0, templateSpecDigest: state.templateSpec.digest };
        }
    });

    const exhausted = globalThis.structuredClone(state);
    exhausted.workflowProgress = { phase: 'design', calls: 17 };
    let attempts = 0;
    await assert.rejects(invoke(exhausted, async () => { attempts++; return proposal; }),
        { code: 'PPT_MASTER_CITATION_REVIEW_REQUIRED', message: /9 项引文待核对.*关键数据未完整出现在引文中/ });
    assert.equal(attempts, 1);
    assert.equal(exhausted.workflowProgress.calls, 18);
    assert.equal(exhausted.usageDiagnostics.at(-1).turnSummary.outcome, 'failed');
    assert.deepEqual(exhausted.citationDraft.plan.pages.map(page => page.title), plan.pages.map(page => page.title));

    state.workflowProgress = { phase: 'design', calls: 15 };
    const replies = [
        messages => { assert.match(messages[0].content, /含全部 8 页/); return proposal; },
        () => partial,
        messages => {
            assert.match(messages[0].content, /需要重提|不能只提交有问题的页/);
            assert.match(messages[0].content, /请提交包含全部 8 页/);
            const evidence = JSON.parse(messages.at(-1).content).citationRepairEvidence;
            assert.equal(evidence.length, 9);
            return { repairCitations: evidence.map(({ page, item, text }) => ({ page, item, text, path: material, quote: originals.get(text) })) };
        }
    ];
    await invoke(state, (_model, messages) => replies.shift()(messages));
    assert.equal(replies.length, 0);
    const pending = pendingInput('task', state);
    assert.deepEqual(pending.plan.pages.map(page => page.title), plan.pages.map(page => page.title));
    assert.equal(pending.plan.templateUse.rule, rule);
    assert.equal(pending.plan.pages.flatMap(page => page.values).length, 9);
    assert.throws(() => exportReview(state, 'report'), /明确批准/);
});

test('多页同名数据逐项修复，检查点恢复后校验整份清单并重新请求确认', async () => {
    const state = makeState('quick'), proposal = globalThis.structuredClone(design);
    const material = 'inputs/material-1.md', quote = '年度收入120万元。';
    state.request.inputFiles = [{ path: material, kind: 'text' }];
    state.request.pageCount = 6;
    proposal.requestInput.plan.pages = Array.from({ length: 6 }, (_, index) => ({
        title: '经营回顾' + (index + 1),
        values: index === 5 ? [{ text: '费用80万元' }] : [{ text: '收入120万元', source: { path: 'instruction', quote } }]
    }));
    const hooks = { ensureCurrent: async () => {}, checkpoint: async () => {} };
    const deps = { resolveModel: async () => ({ context_window_tokens: 256000 }),
        inputBuffer: async (_user, _id, name) => { assert.equal(name, 'material-1.md'); return Buffer.from(quote); } };
    let calls = 0;
    await assert.rejects(drive({ id: 1 }, 'task', state, hooks, { ...deps, callModel: async () => {
        if (++calls > 1) throw new Error('模拟检查点中断');
        return proposal;
    } }), /模拟检查点中断/);
    const resumed = JSON.parse(JSON.stringify(state)), draft = globalThis.structuredClone(resumed.citationDraft);
    const changes = resumed.citationRepair.map(({ page, item, text }) => ({ page, item, text, path: material, quote }));
    assert.deepEqual(changes.map(change => change.page), [1, 2, 3, 4, 5]);
    const patch = changes => validateTurn({ repairCitations: changes }, resumed, async () => quote);
    for (const invalid of [[changes[0], changes[0]], [{ ...changes[0], page: 6 }], [{ ...changes[0], text: '其他项' }]]) {
        await assert.rejects(patch(invalid), /最新待核对清单/);
    }
    await assert.rejects(patch([{ ...changes[0], path: 'inputs/other.md' }]), /当前任务的文本材料/);
    await assert.rejects(validateTurn({ repairCitations: changes, complete: {} }, resumed), /一并提交/);
    await assert.rejects(validateTurn({ complete: { path: 'report/exports/final.pptx' } }, resumed), /待核对的引文/);
    assert.deepEqual(resumed.citationDraft, draft);
    await drive({ id: 1 }, 'task', resumed, hooks, { ...deps, callModel: async (_model, messages) => {
        assert.match(messages[0].content, /repairCitations/);
        assert.equal(JSON.parse(messages.at(-1).content).citationRepairEvidence.length, 5);
        return { repairCitations: changes };
    } });
    const pending = pendingInput('task', resumed);
    assert.deepEqual(pending.plan.pages.map(page => page.title), draft.plan.pages.map(page => page.title));
    assert.deepEqual(pending.plan.pages.at(-1), draft.plan.pages.at(-1));
    assert.ok(pending.plan.pages.slice(0, 5).every(page => page.values[0].source.path === material));
    assert.equal(resumed.citationDraft, undefined);
    assert.throws(() => exportReview(resumed, 'report'), /明确批准/);
    approve(resumed);
    const done = await drive({ id: 1 }, 'task', resumed, hooks, { ...deps, callModel: async () => ({ complete: { path: 'report/exports/final.pptx' } }),
        execute: async () => ({ packageCheck: { slideCount: 6, checkedPages: 6, checkedValues: 6, checklistDigest: exportReview(resumed, 'report').checklistDigest } }) });
    assert.equal(done.receipt.packageCheck.checkedPages, 6);
});

test('用户补充单独持久登记，原任务引用可随事实重新排序', async () => {
    const { registerSupplement } = require('../server/services/presentations/master/user-supplements');
    const { resetCitationRepair, reopenReview } = require('../server/services/presentations/master/review-plan');
    const state = makeState('quick');
    state.request.pageCount = 2;
    const path = registerSupplement(state, '经核实，项目预算80万元。', 'clarify', 'prompt');
    const fact = { text: '项目预算80万元', source: { path, quote: '项目预算80万元' } };
    const proposal = globalThis.structuredClone(design);
    proposal.requestInput.plan.pages.push({ title: '项目预算', values: [fact] });
    const read = async () => state.request.instruction;
    const wrong = globalThis.structuredClone(proposal);
    wrong.requestInput.plan.pages[1].values[0].source.path = 'instruction';
    await assert.rejects(validateTurn(wrong, state, read), error => {
        state.citationFacts = error.citationFacts;
        return /第 2 页第 1 项/.test(error.message);
    });
    const reordered = globalThis.structuredClone(proposal);
    reordered.requestInput.plan.pages.reverse();
    assert.equal((await validateTurn(reordered, state, read)).requestInput.plan.pages[0].values[0].source.path, 'user-supplement:1');
    reordered.requestInput.plan.pages[0].values = [];
    await assert.rejects(validateTurn(reordered, state, read), /之前待核对的数据项仍需保留/);
    resetCitationRepair(state, { allowRevision: true });
    await validateTurn(reordered, state, read);
    reordered.requestInput.plan.pages[0].values = [{ text: fact.text }];
    await assert.rejects(validateTurn(reordered, state, read), /仍需为该数据项提供可核对的引用/);
    await assert.rejects(validateTurn({ actions: [{ action: 'write', path, text: '改写原文' }] }, state, read), /安全相对路径/);
    state.review.approvals.design = { plan: design.requestInput.plan };
    state.deliveryReceipt = { old: true };
    reopenReview(state);
    assert.equal(state.deliveryReceipt, undefined);
    assert.throws(() => exportReview(state, 'report'), { code: 'PPT_MASTER_CHECKLIST_REQUIRED' });
    assert.equal(state.userSupplements[0].text, '经核实，项目预算80万元。');
});

test('交付核验失败保留草稿检查点，仍需通过清单才有正式回执', async () => {
    const state = makeState('quick');
    const user = { id: 1 }, taskId = 'task';
    const hint = '交付第 1 页缺少已确认的可见标题，请修正后重新导出。';
    const sha256 = 'a'.repeat(64);
    const calls = [], checkpoints = [];
    const hooks = { ensureCurrent: async () => {}, checkpoint: async (_state, progress) => checkpoints.push(progress.phase) };
    const makeTurn = output => drive(user, taskId, state, hooks, {
        resolveModel: async () => ({ context_window_tokens: 256000 }),
        callModel: async () => output,
        execute: async (_user, _taskId, action) => {
            calls.push(action);
            return { reviewFailure: hint, reviewDraft: { sha256, byteSize: 321 } };
        }
    });
    await makeTurn(design);
    approve(state);
    await assert.rejects(makeTurn({ complete: { path: 'report/exports/report.pptx' } }), { code: 'PPT_MASTER_DELIVERY_REVIEW_REQUIRED', message: hint });
    assert.deepEqual(calls, [{ action: 'deliver', path: 'report/exports/report.pptx', checklist: [['经营回顾', ['收入120万元']]], retainReviewDraft: true }]);
    assert.deepEqual(state.reviewDraft, { sha256, byteSize: 321 });
    assert.equal(checkpoints.at(-1), 'delivery_review');
    assert.equal(state.deliveryReceipt, undefined);
    assert.match(reviewRecoveryGuidance(state, 'PPT_MASTER_DELIVERY_REVIEW_REQUIRED', hint), /经营回顾.*收入120万元/);
    assert.match(reviewRecoveryGuidance(state, 'PPT_MASTER_OPERATION_FAILED', hint), /复用已生成稿件/);
});

test('待核验草稿仅在任务仍可访问且失败状态和文件摘要一致时交付', async () => {
    const user = { id: 1 }, buffer = Buffer.from('待核验文件');
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const row = { result_json: { state: { reviewDraft: { sha256, byteSize: buffer.length }, request: { title: '经营回顾' } } } };
    const failed = { row, task: { status: 'failed' } };
    await assert.rejects(readReviewDraft({ id: 2 }, 'task', { lookup: async () => null,
        readOutput: async () => assert.fail('越权时不能读取草稿') }), { code: 'PPT_MASTER_DRAFT_UNAVAILABLE' });
    let checks = 0;
    await assert.rejects(readReviewDraft(user, 'task', { lookup: async () => ++checks === 1 ? failed : null,
        readOutput: async () => buffer }), { code: 'PPT_MASTER_DRAFT_CHANGED' });
    await assert.rejects(readReviewDraft(user, 'task', { lookup: async () => failed,
        readOutput: async () => Buffer.alloc(buffer.length) }), { code: 'PPT_MASTER_DRAFT_CHANGED' });
    assert.deepEqual(await readReviewDraft(user, 'task', { lookup: async () => failed, readOutput: async (_user, _id, name) => {
        assert.equal(name, 'review-draft.pptx'); return buffer;
    } }), { buffer, filename: '经营回顾-待核验草稿.pptx' });
});

test('按页恢复只能写指定源稿并复用原有确认，导出仍绑定范围', async () => {
    const state = makeState('quick');
    const sha256 = 'b'.repeat(64);
    state.pageRepair = { sha256, pages: [1], sourceFiles: ['report/svg_output/page1.svg'] };
    await assert.rejects(validateTurn({ actions: [{ action: 'write', path: 'report/svg_output/page2.svg', text: '<svg/>' }] }, state), /未选页面/);
    await assert.rejects(validateTurn(design, state, async () => state.request.instruction), /原已确认清单/);
    await assert.doesNotReject(validateTurn({ actions: [{ action: 'write', path: 'report/svg_output/page1.svg', text: '<svg/>' }] }, state));
});

test('制作记录仅显示当前仍可查阅的任务摘要', async () => {
    const user = { id: 1 };
    const list = async actor => {
        assert.equal(actor, user);
        return [{ id: 'one', status: 'completed', created_at: '先前', request: { title: '已交付', sourceAssetId: '1' } },
            { id: 'two', status: 'failed', request: { title: '已撤权', sourceAssetId: '2' } }];
    };
    const checkAccess = async (actor, request) => {
        assert.equal(actor, user);
        if (request.sourceAssetId === '2') throw Object.assign(new Error('已撤权'), { status: 403 });
    };
    assert.deepEqual(await recent(user, { list, checkAccess }), [{ id: 'one', status: 'completed', title: '已交付', createdAt: '先前' }]);
});

test('旧失败任务无草稿时也能核验已登记导出，并只返回通过页', async () => {
    const state = makeState('quick'), user = { id: 1 };
    const plan = { project: 'report', pages: [{ title: '通过页', values: [] }, { title: '未通过页', values: [{ text: '成本120万元' }] }] };
    state.review.approvals.design = { plan, digest: createHash('sha256').update(JSON.stringify(plan)).digest('hex') };
    state.messages.push({ role: 'assistant', content: JSON.stringify({ complete: { path: 'report/exports/original.pptx' } }) });
    const lookup = async () => ({ row: { result_json: { state } }, task: { status: 'failed' } });
    const file = page => 'review-' + 'a'.repeat(64) + '-' + page + '.png';
    const review = await inspectPages(user, 'old-task', { lookup, execute: async (actor, id, input) => {
        assert.equal(actor, user); assert.equal(id, 'old-task');
        assert.deepEqual(input, { action: 'inspect_export', path: 'report/exports/original.pptx', checklist: [['通过页', []], ['未通过页', ['成本120万元']]] });
        return { pageReview: { passedPages: [1], failedPages: [{ page: 2, missingValues: [1] }] }, pages: [{ page: 1, file: file(1) }, { page: 2, file: file(2) }] };
    } });
    assert.deepEqual(review.pages, [{ page: 1, file: file(1), title: '通过页' }]);
    assert.equal(review.failedPages[0].items[0].text, '成本120万元');
    await assert.rejects(readPagePreview(user, 'old-task', file(1), { lookup: async () => null, readOutput: async () => assert.fail('无权读取时不取图片') }), { code: 'PPT_MASTER_PREVIEW_UNAVAILABLE' });
    await assert.rejects(readPagePreview(user, 'old-task', '../../secret.png', { lookup }), /标识无效/);
});

test('已交付大纲初稿从受控 PPTX 生成并复用站内预览，不依赖原制作工作区', async () => {
    const user = { id: 1 }, id = 'finished';
    const source = Buffer.from('测试固定产物'), contentDigest = createHash('sha256').update(source).digest('hex');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7eQAAAAASUVORK5CYII=', 'base64');
    const state = { request: { outlinePlan: { id: 'confirmed' } }, review: { approvals: { design: { plan: { pages: [{ title: '验收首页' }] } } } } };
    const row = { review_revision: 'completed', result_json: { state, publicResult: { files: [{ format: 'pptx', renditionId: 12, contentDigest }] } } };
    const task = { status: 'completed' };
    let renderCount = 0, cleaned = 0, allowed = true;
    const deps = {
        lookup: async () => ({ row, task }),
        lookupRendition: async () => allowed && ({ tool_call_id: 'ppt-master:' + id, status: 'ready', content_digest: contentDigest,
            format: 'pptx', storage_ref: 'stored', tenant_id: 2 }),
        readBuffer: async options => ({ buffer: options.ref === 'stored' ? source : png }),
        inputFile: async (_user, workspace, name) => {
            assert.match(workspace, /^tooltask_/u);
            assert.equal(name, 'source.pptx');
            return 'inputs/source.pptx';
        },
        execute: async (_user, _workspace, input) => {
            renderCount++;
            assert.deepEqual(input, { action: 'native_video_prepare', source: 'inputs/source.pptx' });
            return { sourceDigest: contentDigest, slideCount: 1 };
        },
        readOutput: async (_user, _workspace, name) => {
            assert.equal(name, 'preview-1.png');
            return png;
        },
        cleanup: async () => { cleaned++; },
        putBuffer: async () => ({ objectId: 'saved-image' }),
        tenantContext: async () => ({ tenantId: 2 }),
        persist: async (_user, _id, revision, snapshot) => {
            assert.equal(revision, 'completed');
            row.result_json.savedReviewPages = snapshot;
            return snapshot;
        }
    };
    const [first, second] = await Promise.all([inspectPages(user, id, deps), inspectPages(user, id, deps)]);
    assert.deepEqual(first, second);
    assert.equal(first.pages[0].title, '验收首页');
    assert.equal(first.pages[0].objectId, undefined);
    assert.deepEqual(await readPagePreview(user, id, first.pages[0].file, deps), png);
    assert.deepEqual(await inspectPages(user, id, deps), first);
    assert.equal(renderCount, 1);
    assert.equal(cleaned, 1);
    const revision = '7'.repeat(64);
    const visualReview = {
        status: 'passed', exportRevision: revision, pptxDigest: contentDigest,
        pages: [{ page: 1, previewDigest: createHash('sha256').update(png).digest('hex') }]
    };
    row.result_json.publicResult.checks = { visualReview };
    delete row.result_json.savedReviewPages;
    let reads = 0;
    const reuse = { ...deps, readOutput: async (_user, workspace, name) => {
        if (workspace !== id) return deps.readOutput(_user, workspace, name);
        assert.equal(name, 'review-' + revision + '-1.png');
        reads++;
        return png;
    } };
    assert.deepEqual((await inspectPages(user, id, reuse)).pages, first.pages);
    assert.equal(reads, 1);
    assert.equal(renderCount, 1);
    task.status = 'failed';
    row.result_json.publishedRevision = row.review_revision;
    row.review_revision = '重排失败';
    assert.deepEqual(await readPagePreview(user, id, first.pages[0].file, deps), png);
    delete row.result_json.savedReviewPages;
    visualReview.pages[0].previewDigest = '0'.repeat(64);
    await inspectPages(user, id, reuse);
    assert.equal(renderCount, 2);
    assert.equal(cleaned, 2);
    allowed = false;
    await assert.rejects(readPagePreview(user, id, first.pages[0].file, deps), { code: 'PPT_MASTER_PREVIEW_UNAVAILABLE' });
    await assert.rejects(inspectPages(user, id, deps), { code: 'PPT_MASTER_PREVIEW_UNAVAILABLE' });
});

test('通过页只能按当前核验结果保存，恢复后从已保存图片读取', async () => {
    const user = { id: 1 }, state = makeState('quick'), id = 'old-task';
    const plan = { project: 'report', pages: [{ title: '通过页', values: [] }, { title: '未通过页', values: [] }] };
    state.review.approvals.design = { plan, digest: createHash('sha256').update(JSON.stringify(plan)).digest('hex') };
    state.messages.push({ role: 'assistant', content: JSON.stringify({ complete: { path: 'report/exports/original.pptx' } }) });
    const row = { review_revision: '最初失败', result_json: { state } }, task = { status: 'failed' };
    const revision = 'b'.repeat(64), file = 'review-' + revision + '-1.png';
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7eQAAAAASUVORK5CYII=', 'base64');
    const executor = {};
    let referenceCount = 0;
    const deps = {
        lookup: async () => ({ row, task }),
        execute: async () => ({ pageReview: { passedPages: [1], failedPages: [{ page: 2, missingTitle: true }] },
            pages: [{ page: 1, file }, { page: 2, file: 'review-' + revision + '-2.png' }] }),
        readOutput: async (_actor, _id, name) => { assert.equal(name, file); return png; },
        tenantContext: async () => ({ tenantId: 2 }),
        putBuffer: async options => {
            assert.equal(options.mimeType, 'image/png');
            assert.equal(options.ownerUserId, 1);
            assert.equal(options.tenantId, 2);
            return { objectId: 'stored-png' };
        },
        persist: async (_actor, _id, expected, snapshot, commit) => {
            assert.equal(expected, '最初失败');
            await commit(executor, row.result_json.savedReviewPages);
            row.result_json.savedReviewPages = snapshot;
            return snapshot;
        },
        incrementRefCount: async (objectId, delta, options) => {
            assert.equal(objectId, 'stored-png');
            assert.equal(options.executor, executor);
            referenceCount += delta;
        }
    };
    await assert.rejects(saveReviewPages(user, id, 'a'.repeat(64), { ...deps, putBuffer: async () => assert.fail('过期预览不能保存') }),
        { code: 'PPT_MASTER_DRAFT_CHANGED' });
    const saved = await saveReviewPages(user, id, revision, deps);
    assert.deepEqual(saved.pages, [{ page: 1, title: '通过页', file }]);
    assert.deepEqual(saved.failedPages, [{ page: 2 }]);
    assert.equal(referenceCount, 1);
    assert.deepEqual(await saveReviewPages(user, id, revision, { ...deps, execute: async () => assert.fail('重试应复用保存结果') }), saved);
    task.status = 'completed';
    row.review_revision = '已完成';
    assert.deepEqual(await readSavedPages(user, id, deps), saved);
    assert.deepEqual(await readPagePreview(user, id, file, {
        ...deps,
        readOutput: async () => assert.fail('已保存页面不能依赖临时工作区'),
        readBuffer: async options => {
            assert.deepEqual(options, { objectId: 'stored-png', tenantId: 2, userId: 1, tenantScoped: true });
            return { buffer: png };
        }
    }), png);
    await assert.rejects(readSavedPages(user, id, { lookup: async () => null }), { code: 'PPT_MASTER_PREVIEW_UNAVAILABLE' });
});

test('重新生成从授权快照恢复完整材料并以新任务关联原任务', async () => {
    const { regenerate } = require('../server/services/presentations/master/tasks');
    const user = { id: 1 }, bytes = Buffer.from('完整原始材料');
    const request = { title: '经营回顾', instruction: '保留经营数字。', materials: [{ id: 'a', path: 'inputs/material-1.md', digest: createHash('sha256').update(bytes).digest('hex') }] };
    const previous = { row: { result_json: { state: { request } } }, task: { status: 'failed' } };
    const options = { lookup: async () => previous, readOriginal: async () => bytes, start: async (_user, input, context) => {
        assert.equal(input.materials[0].text, '完整原始材料');
        assert.equal(context.regeneratedFrom, 'previous');
        return { id: 'new' };
    } };
    for (const status of ['failed', 'completed']) {
        previous.task.status = status;
        assert.deepEqual(await regenerate(user, 'previous', options), { id: 'new' });
    }
    previous.task.status = 'working';
    await assert.rejects(regenerate(user, 'previous', options), { code: 'PPT_MASTER_REGENERATE_UNAVAILABLE' });
    previous.task.status = 'completed';
    await regenerate(user, 'previous', { ...options, start: async (...args) => {
        assert.equal(args[1].instruction, '保留经营数字。\n\n本次整份修改要求：\n缩短正文');
        return options.start(...args);
    } }, { note: '缩短正文' });
    assert.equal(request.instruction, '保留经营数字。');
    await assert.rejects(regenerate(user, 'previous', options, { note: ' ' }), /修改要求/);
    assert.equal(request.materials[0].text, undefined);
    await assert.rejects(regenerate(user, 'previous', { ...options, readOriginal: async () => Buffer.from('被更换的材料') }), /原材料快照已不可用/);
});

test('预检先校验窗口和图片能力，仅合格配置使用端点探针', async () => {
    const request = { operation: 'generate', profile: 'default', modelId: 'model' }, probes = [];
    const model = { id: 5, context_window_tokens: 256000, max_tokens: 12000, supports_vision: 1 };
    const deps = changes => ({ loadModel: async () => ({ ...model, ...changes }), probeModel: async (_user, selected, vision) => probes.push([selected.id, vision]) });
    await assert.rejects(checkModel({ id: 1 }, request, deps({ max_input_tokens: 500 })), { code: 'PPT_MASTER_CONTEXT_LIMIT' });
    await assert.rejects(checkModel({ id: 1 }, request, deps({ max_tokens: 1000 })), { code: 'PPT_MASTER_MODEL_OUTPUT_LIMIT' });
    await assert.rejects(checkModel({ id: 1 }, request, { ...deps({ supports_vision: 0 }), visionRequired: true }), { code: 'PPT_MASTER_VISION_REQUIRED' });
    assert.deepEqual(probes, []);
    assert.equal((await checkModel({ id: 1 }, request, { ...deps({}), visionRequired: true })).contextWindow, 256000);
    assert.deepEqual(probes, [[5, true]]);
});

test('可省略模板风格规则证据，交付仍绑定所选模板安装摘要', async () => {
    const state = makeState();
    state.request.draftFirst = true;
    state.request.template = { type: 'runtime', id: 'fixed-template' };
    state.templateSpec = { id: 'fixed-template', digest: 'a'.repeat(64), text: '## V. Visual Theme\nEvidence.' };
    const { requestInput } = await validateTurn(design, state, async () => state.request.instruction);
    assert.deepEqual(requestInput.plan.templateUse, { id: 'fixed-template', digest: state.templateSpec.digest });
    require('../server/services/presentations/master/review-plan').recordDraftPlan(state, requestInput.plan);
    const expected = exportReview(state, 'report');
    const packageCheck = { slideCount: 1, checkedPages: 1, checkedValues: 1, checklistDigest: expected.checklistDigest };
    assert.throws(() => verifyReceipt({ packageCheck }, expected), /模板安装记录/);
    assert.throws(() => verifyReceipt({ packageCheck: { ...packageCheck, templateSpecDigest: 'b'.repeat(64) } }, expected), /模板安装记录/);
    assert.deepEqual(verifyReceipt({ packageCheck: { ...packageCheck, templateSpecDigest: state.templateSpec.digest } }, expected), { styleReview: 'manual' });
});

test('纯文本模型可制作带装饰图的清单，事实图与重建原图仍须读取', async () => {
    const state = makeState();
    const picture = { path: 'inputs/asset-12.png', kind: 'image/png', imageRole: 'decorative' };
    state.request.inputFiles = [picture];
    const { messagesForModel, imageCoverage } = require('../server/services/presentations/master/model-input');
    assert.equal(imageCoverage(state).total, 0);
    assert.equal(await messagesForModel({}, 'test', state, { supports_vision: 0 }), state.messages);
    assert.ok((await validateTurn(design, state, async () => state.request.instruction)).requestInput.plan);
    state.request.inputFiles.push({ path: 'inputs/source.png', kind: 'image' });
    assert.equal(imageCoverage(state).total, 1);
    await assert.rejects(messagesForModel({}, 'test', state, { supports_vision: 0 }), { code: 'PPT_MASTER_VISION_REQUIRED' });
    await assert.rejects(validateTurn(design, state, async () => state.request.instruction), /尚有 1 张图片未读取/);
});

test('图表接受同单位等值十进制，扩大清单仍逐项核对并限制容量', async () => {
    const state = makeState(), proposal = globalThis.structuredClone(design);
    const text = '本季收入1,200.00万元', source = { path: 'instruction', quote: text };
    const chart = { series: '收入', category: '本季', number: '1200' };
    const page = proposal.requestInput.plan.pages[0];
    page.values = [{ text, source, chart }, ...Array.from({ length: 8 }, (_, index) => ({ text: '事项' + (index + 1) + '项',
        source: { path: 'instruction', quote: '事项' + (index + 1) + '项' } }))];
    const material = page.values.map(value => value.text).join('。');
    const verify = () => validateTurn(globalThis.structuredClone(proposal), state, async () => material);
    await assert.rejects(verify(), /每页最多核验 8/);
    state.engine = { expandedChecklist: 1 };
    assert.deepEqual((await verify()).requestInput.plan.pages[0].values, page.values);
    for (const number of ['-1200', '12000000', '1200.01']) {
        chart.number = number;
        await assert.rejects(verify(), /图表数据/);
    }
    chart.number = '1200';
    state.request.pageCount = 21;
    proposal.requestInput.plan.pages = Array.from({ length: 21 }, () => ({ ...page, values: Array(24).fill(page.values[0]) }));
    await assert.rejects(verify(), /全稿最多 480 项/);
    state.request.pageCount = 1;
    proposal.requestInput.plan.pages = [page];
    page.values = Array.from({ length: 25 }, () => page.values[0]);
    await assert.rejects(verify(), /每页最多核验 24/);
});
test('图片证据请用户核对原图，答复绑定图片摘要并自动复核原清单', async () => {
    const state = makeState(), path = 'inputs/source.png', digest = 'a'.repeat(64);
    Object.assign(state.request, { draftFirst: true, profile: 'image_to_pptx', maxSteps: 2,
        inputFiles: [{ path, kind: 'image' }], inputDigests: [digest] });
    state.seenImages = [path];
    const proposal = globalThis.structuredClone(design), content = proposal.requestInput.plan.pages[0];
    content.values[0].source = { path, quote: '收入120万元' };
    const hooks = { ensureCurrent: async () => {}, checkpoint: async () => {} };
    const user = { id: 1 };
    const pending = await drive(user, 'image', state, hooks, {
        resolveModel: async () => ({ supports_vision: 1, context_window_tokens: 32768 }),
        callModel: async () => proposal
    });
    assert.match(pending.pending.question, /source\.png/);
    assert.match(pending.pending.context, /收入120万元/);
    const prompt = pendingInput('image', state);
    state.response = parseDecision({ decision: 'clarify', promptId: prompt.promptId, answer: '收入120万元' }, prompt);
    await assert.rejects(drive(user, 'image', state, hooks, { resolveModel: async () => assert.fail('原清单应由宿主复核') }),
        { code: 'PPT_MASTER_STEP_LIMIT' });
    const source = state.review.approvals.design.plan.pages[0].values[0].source;
    assert.deepEqual(source, { path: 'user-supplement:1', quote: '收入120万元', imageOrigin: { path, digest } });
});

test('密集清单逐批核实并合并，完整保留页序、数据及待修原文', async () => {
    const state = makeState(), pages = [];
    state.request.draftFirst = true;
    state.request.pageCount = 40;
    state.engine = { expandedChecklist: 1, tools: [] };
    for (let index = 0; index < 40; index++) {
        const values = Array.from({ length: 12 }, (_, item) => {
            const number = 100 + index * 12 + item, text = '经营指标' + number + '万元';
            return { text, source: { path: 'inputs/material-1.md', quote: text } };
        });
        pages.push({ title: '第 ' + (index + 1) + ' 页', values });
    }
    const material = pages.flatMap(page => page.values).slice(0, -1).map(value => value.text).join('。');
    state.request.inputFiles = [{ kind: 'text', path: 'inputs/material-1.md' }];
    const verify = async () => material;
    await assert.rejects(validateTurn({ planPages: { offset: 1, pageCount: 40, project: 'report', summary: '报告', pages: pages.slice(0, 6) } }, state, verify), /下一 offset/);
    let turn;
    for (let offset = 0; offset < pages.length; offset += 4) {
        const batch = { planPages: { offset, pageCount: 40, project: 'report', summary: '报告', pages: pages.slice(offset, offset + 4) } };
        if (offset === 36) {
            await assert.rejects(validateTurn(batch, state, verify), failure => {
                assert.deepEqual(failure.citationDraft.plan.pages, pages);
                assert.deepEqual(failure.citationIssues.map(({ page, item }) => [page, item]), [[40, 12]]);
                const draft = require('../server/services/presentations/master/citation-repair').draftWithCitationPlaceholders(failure);
                assert.equal(draft.plan.pages[39].values[11].text, '数据待核对（第 12 项）');
                return true;
            });
            break;
        }
        turn = await validateTurn(batch, state, verify);
        if (turn.planBatch) state.planBatch = turn.planBatch;
    }
});

test('分批清单由宿主续接页序，不同的范围错误可逐项纠正并按原顺序交付', async () => {
    const state = makeState();
    Object.assign(state.request, { draftFirst: true, pageCount: 8, requireOutlineContent: true });
    state.messages = require('../server/services/presentations/master/host-protocol').initialMessages(state.request);
    const legacyHint = '宿主中断后从已保存检查点继续。上次无效回复未执行。需要重提方案时，提交完整清单。';
    state.messages.push({ role: 'user', content: legacyHint });
    const pages = ['背景', '范围', '需求', '目标', '方法', '试点', '推广', '总结'].map(title => ({ title, keyPoints: ['核对实施进度'] }));
    const remaining = pages.slice(4);
    const turns = [
        { planPages: { project: 'report', summary: '试点汇报', pages } },
        { planPages: { project: 'report', summary: '试点汇报', pages: pages.slice(0, 4) } },
        { planPages: { offset: 5, pages: remaining } },
        { planPages: { pageCount: 4, pages: remaining } },
        { planPages: { pages: remaining } },
        { complete: { path: 'report/exports/final.pptx' } }
    ];
    const prompts = [];
    await drive({ id: 1 }, 'task', state, { ensureCurrent: async () => {}, checkpoint: async () => {} }, {
        resolveModel: async () => ({ context_window_tokens: 256000 }),
        callModel: async (_model, messages) => {
            if (!state.review.approvals.design) assert.ok(!messages.some(message => message.content === legacyHint));
            prompts.push(messages[0].content);
            assert.ok(turns.length);
            return turns.shift();
        },
        execute: async () => ({ packageCheck: { slideCount: 8, checkedPages: 8, checkedValues: 8,
            checklistDigest: exportReview(state, 'report').checklistDigest } })
    });
    assert.deepEqual(exportReview(state, 'report').checklist.map(([title]) => title), pages.map(page => page.title));
    assert.equal(state.planBatch, undefined);
    assert.equal(state.actionRetries, 3);
    assert.ok(state.messages.some(message => message.content === legacyHint));
    for (const prompt of prompts.slice(0, 5)) {
        assert.doesNotMatch(prompt, /按显示顺序提供全部页面|确认统一使用 requestInput/u);
        assert.match(prompt, /"planPages":\{"/u);
    }
    assert.match(prompts[2], /第 5 至 8 页/u);
    assert.match(prompts[2], /"planPages":\{"pages":\[/u);
    assert.match(prompts[3], /下一 offset=4/u);
    assert.match(prompts[4], /总页数.*8 页/u);
    const diagnostics = require('../server/services/presentations/master/observations').usageDiagnosticsView(state);
    assert.deepEqual(diagnostics.filter(item => item.batchIssue).map(item => item.batchRange.reason), ['size', 'offset', 'changedPageCount']);
    assert.equal(diagnostics[1].planPageCount, 8);
    assert.match(diagnostics[2].fieldMessage, /已登记 4\/8 页/u);
    assert.doesNotMatch(JSON.stringify(diagnostics), /核对实施进度|试点汇报/u);
});

test('分批检查点拒绝重置、跳页及超出尾批，续作只提交余页', async () => {
    const state = makeState();
    Object.assign(state.request, { draftFirst: true, pageCount: 5, requireOutlineContent: true });
    const pages = ['背景', '范围', '需求', '目标', '总结'].map(title => ({ title, keyPoints: ['核对实施进度'] }));
    state.planBatch = (await validateTurn({ planPages: { project: 'report', pages: pages.slice(0, 4) } }, state)).planBatch;
    const saved = globalThis.structuredClone(state.planBatch);
    for (const [fields, reason] of [[{ offset: 0 }, 'offset'], [{ offset: 5 }, 'offset'], [{ pageCount: 1 }, 'changedPageCount'],
        [{ pageCount: '不可回显的正文' }, 'invalidPageCount'], [{ pages: [] }, 'size'], [{ pages: pages.slice(3) }, 'remaining'],
        [{ pages: pages.slice(3, 4) }, 'replay'], [{ pages: {} }, 'pages'], [{ offset: '04' }, 'offset']]) {
        await assert.rejects(validateTurn({ planPages: { pages: pages.slice(4), ...fields } }, state), failure => {
            assert.equal(failure.code, 'PPT_MASTER_ACTION_INVALID');
            assert.equal(failure.batchRange.reason, reason);
            assert.doesNotMatch(failure.message + JSON.stringify(failure.batchRange), /不可回显/u);
            return true;
        });
    }
    const guidance = reviewRecoveryGuidance(state, 'PPT_MASTER_ACTION_INVALID', '分批清单错误');
    assert.match(guidance, /planPages/u);
    assert.doesNotMatch(guidance, /提交完整清单/u);
    await assert.rejects(validateTurn({ requestInput: { ...design.requestInput, stage: undefined,
        plan: { project: 'report', pages } } }, state), /planPages/u);
    assert.deepEqual(state.planBatch, saved);
    const result = await validateTurn({ planPages: { offset: '4', pageCount: '5', pages: pages.slice(4) } }, state);
    assert.deepEqual(result.requestInput.plan.pages.map(page => page.title), pages.map(page => page.title));
});

test('相同的分批偏移错误只纠正一次，重新载入检查点后从第五页继续', async () => {
    const state = makeState();
    Object.assign(state.request, { draftFirst: true, pageCount: 5, requireOutlineContent: true });
    const pages = ['背景', '范围', '需求', '目标', '总结'].map(title => ({ title, keyPoints: ['核对实施进度'] }));
    const hooks = { ensureCurrent: async () => {}, checkpoint: async () => {} };
    const resolveModel = async () => ({ context_window_tokens: 256000 });
    let calls = 0;
    await assert.rejects(drive({ id: 1 }, 'task', state, hooks, {
        resolveModel,
        callModel: async () => ++calls === 1 ? { planPages: { project: 'report', pages: pages.slice(0, 4) } }
            : { planPages: { offset: calls === 2 ? 5 : '5', pages: [{ ...pages[4], title: '候选标题' + calls }] } }
    }), { code: 'PPT_MASTER_ACTION_INVALID', message: /下一 offset=4/u });
    assert.equal(calls, 3);
    assert.equal(state.actionRetries, 1);
    assert.equal(state.steps, 1);
    const resumed = JSON.parse(JSON.stringify(state));
    assert.equal(resumed.planBatch.pages.length, 4);
    await drive({ id: 1 }, 'task', resumed, hooks, {
        resolveModel,
        callModel: async (_model, messages) => {
            if (resumed.review.approvals.design) return { complete: { path: 'report/exports/final.pptx' } };
            assert.match(messages[0].content, /只提交第 5 页，pages 填 1 项/u);
            return { planPages: { pages: pages.slice(4) } };
        },
        execute: async () => ({ packageCheck: { slideCount: 5, checkedPages: 5, checkedValues: 5,
            checklistDigest: exportReview(resumed, 'report').checklistDigest } })
    });
    assert.equal(resumed.usageDiagnostics.length, 5);
    assert.deepEqual(exportReview(resumed, 'report').checklist.map(([title]) => title), pages.map(page => page.title));
});

test('合并首批和末批的错误引文后一次修正，保留已核实项，正文错误只重写目标页', async () => {
    const state = makeState();
    Object.assign(state.request, { draftFirst: true, pageCount: 3, requireOutlineContent: true,
        instruction: '收入120万元。成本70万元。净利润50万元。' });
    const proposal = (title, text) => ({ title, layout: 'template', values: [{ text, source: { path: 'instruction', quote: '成本70万元。' } }] });
    let calls = 0;
    await drive({ id: 1 }, 'task', state, { ensureCurrent: async () => {}, checkpoint: async () => {} }, {
        resolveModel: async () => ({ context_window_tokens: 256000 }),
        callModel: async (_model, messages) => {
            calls++;
            if (calls === 1) return { planPages: { project: 'report', pages: [proposal('经营', '收入120万元')] } };
            if (calls === 2) return { planPages: { offset: 1, pages: [
                { ...proposal('支出', '成本70万元'), keyPoints: ['文'.repeat(121)] },
                { ...proposal('结余', '净利润50万元'), keyPoints: ['核对\n结果'] }] } };
            if (calls === 3) {
                assert.match(messages[0].content, /第 2 页第 1 条正文要点共 121 字/u);
                assert.match(messages[0].content, /第 3 页第 1 条正文要点含换行/u);
                assert.deepEqual(JSON.parse(messages.at(-1).content).bodyRepairPages.map(item => item.page), [2, 3]);
                return { repairBody: [{ page: 2, keyPoints: ['核对收支'] }, { page: 3, keyPoints: ['核对结果'] }] };
            }
            if (calls === 4) {
                const { citationRepairEvidence, savedCitationPlan } = JSON.parse(messages.at(-1).content);
                assert.deepEqual(citationRepairEvidence.map(item => item.page), [1, 3]);
                assert.equal(savedCitationPlan.pages[1].values[0].text, '成本70万元');
                assert.equal(state.planBatch, undefined);
                return { repairCitations: citationRepairEvidence.map(({ id, text }) => ({ id, quote: text + '。', path: 'instruction' })) };
            }
            assert.equal(calls, 5);
            return { complete: { path: 'report/exports/final.pptx' } };
        },
        execute: async () => ({ packageCheck: { slideCount: 3, checkedPages: 3, checkedValues: 5,
            checklistDigest: exportReview(state, 'report').checklistDigest } })
    });
    assert.deepEqual(exportReview(state, 'report').checklist, [['经营', ['收入120万元']], ['支出', ['成本70万元', '核对收支']], ['结余', ['净利润50万元', '核对结果']]]);
    const diagnostic = require('../server/services/presentations/master/observations').usageDiagnosticsView(state)[1];
    assert.match(diagnostic.fieldMessage, /第 2 页第 1 条正文要点共 121 字/u);
    assert.doesNotMatch(JSON.stringify(diagnostic), /文{5}/u);
    assert.deepEqual(state.draftCitationIssues, []);
});

test('表格短引文仅补齐唯一且完整等值的行，保留附加条件列和数值归属', () => {
    const { compact, extendCitation } = require('../server/services/presentations/master/citation-repair');
    const row = '| **硬件合计** |  | **20.60 万元** |';
    const input = [row, '| 硬件合计 | 含算力预留 | 25.30 万元 |', '| 税费 | 1.00 万元 |'].join('\n');
    const source = { raw: input, normalized: compact(input) };
    assert.equal(extendCitation(source, '20.60 万元', '硬件合计20.60万元'), row);
    assert.equal(extendCitation(source, '25.30 万元', '硬件合计25.30万元'), '');
    assert.equal(extendCitation(source, '20.60 万元', '硬件合计25.30万元'), '');
    assert.equal(extendCitation(source, '硬件合计', '硬件合计20.60万元'), '');
});

test('关键数据集中缺失时保留可恢复草稿，不用多个占位符交付', async () => {
    const state = makeState();
    Object.assign(state.request, { draftFirst: true, requireOutlineContent: true });
    const plan = { project: 'report', summary: '经营', pages: [{ title: '经营', values: [{ text: '收入777万元' }, { text: '成本333万元' }] }] };
    let calls = 0;
    await assert.rejects(drive({ id: 1 }, 'task', state, { ensureCurrent: async () => {}, checkpoint: async () => {} }, {
        resolveModel: async () => ({ context_window_tokens: 256000 }),
        callModel: async () => ++calls === 1 ? { planPages: plan } : { requestInput: { ...design.requestInput, plan } },
        execute: async () => assert.fail('不能写入或交付')
    }), { code: 'PPT_MASTER_CITATION_REVIEW_REQUIRED' });
    assert.equal(state.citationPause, true);
    assert.deepEqual(state.citationDraft.plan.pages, plan.pages);
    assert.equal(state.review.approvals.design, undefined);
});

test('分批清单绑定真实模板，已安装同一模板的旧检查点可以补回绑定', async () => {
    const state = makeState();
    const binding = { id: 'master-style-academic-research', digest: 'a'.repeat(64) };
    Object.assign(state.request, { draftFirst: true, pageCount: 2, template: { type: 'runtime', id: binding.id } });
    state.templateSpec = { ...binding, text: '## III. 视觉设计' };
    state.installedTemplateProject = 'report';
    const read = async () => state.request.instruction;
    state.planBatch = (await validateTurn({
        planPages: { offset: 0, pageCount: 2, project: 'report', summary: '经营复核', pages: [example] }
    }, state, read)).planBatch;
    const { requestInput: { plan } } = await validateTurn({
        planPages: { offset: 1, pages: [{ title: '后续安排', keyPoints: ['按期核对数据'] }],
            templateUse: { id: 'untrusted', digest: 'b'.repeat(64) } }
    }, state, read);
    assert.deepEqual(plan.templateUse, binding);
    recordDraftPlan(state, plan);
    assert.deepEqual(exportReview(state, 'report').templateUse, binding);

    const { templateUse: omittedBinding, ...legacy } = plan;
    assert.deepEqual(omittedBinding, binding);
    recordDraftPlan(state, legacy);
    state.installedTemplateProject = 'another-project';
    assert.equal(restoreDraftTemplateBinding(state), false);
    assert.throws(() => exportReview(state, 'report'), { code: 'PPT_MASTER_CHECKLIST_REQUIRED' });
    state.installedTemplateProject = 'report';
    assert.equal(restoreDraftTemplateBinding(state), true);
    assert.deepEqual(exportReview(state, 'report').templateUse, binding);
    assert.equal(restoreDraftTemplateBinding(state), false);
});

test('清单确认与分批提交兼容缺省阶段、缺省 values、字符串数据项和相对项目路径，仍严守数字引文核验', async () => {
    const state = makeState();
    state.request.draftFirst = true;
    state.managedProject = 'report';
    const verify = async () => '原始收入120万元。';
    const omitted = {
        requestInput: {
            kind: 'confirmation',
            question: '请确认大纲？',
            plan: {
                pages: [{ title: '战略定位', points: ['聚焦高价值客户', '   '] }]
            }
        }
    };
    const normalized = await validateTurn(omitted, state, verify);
    assert.equal(normalized.requestInput.stage, 'design');
    assert.equal(normalized.requestInput.plan.project, 'report');
    assert.match(normalized.requestInput.plan.summary, /战略定位/);
    assert.deepEqual(normalized.requestInput.plan.pages[0].values, []);
    assert.deepEqual(normalized.requestInput.plan.pages[0].keyPoints, ['聚焦高价值客户']);

    const aliased = {
        requestInput: {
            kind: 'confirmation',
            stage: '页面清单',
            question: '请确认清单？',
            plan: {
                project: './report/',
                pages: [{
                    title: '核心亮点',
                    values: [
                        '品牌升级与生态协同',
                        { text: '收入120万元', source: { path: 'instruction', quote: '原始收入120万元。' }, chart: { series: '收入', category: '本期', number: 120 } }
                    ]
                }]
            }
        }
    };
    const aliasedOut = await validateTurn(aliased, state, verify);
    assert.equal(aliasedOut.requestInput.stage, 'design');
    assert.equal(aliasedOut.requestInput.plan.project, 'report');
    assert.deepEqual(aliasedOut.requestInput.plan.pages[0].values[0], { text: '品牌升级与生态协同' });
    assert.equal(aliasedOut.requestInput.plan.pages[0].values[1].chart.number, '120');

    const ungroundedStringValue = {
        requestInput: {
            kind: 'confirmation',
            question: '请确认？',
            plan: { project: 'report', pages: [{ title: '财务指标', values: ['收入999万元'] }] }
        }
    };
    await assert.rejects(validateTurn(ungroundedStringValue, state, verify), /未通过核验|引文|引用/);

    const batchState = makeState();
    batchState.request.draftFirst = true;
    batchState.managedProject = 'report';
    batchState.request.pageCount = 1;
    const batchTurn = await validateTurn({
        thought: '先提交第 1 批页面规划',
        planPages: {
            pages: [{ title: '封面概述', keyPoints: ['年度经营总览'] }]
        }
    }, batchState, verify);
    assert.equal(batchTurn.requestInput.stage, 'design');
    assert.equal(batchTurn.requestInput.plan.project, 'report');
    assert.deepEqual(batchTurn.requestInput.plan.pages[0].values, []);
});

test('P0-P2 技术专词/冒号标题免误报、Markdown 表格与千分位/亿引文等价及预检 400 降级', async () => {
    const { quantitativeClauses } = require('../server/services/presentations/master/title-evidence');
    const { matchesDisplayedValue, patchCitationDraft } = require('../server/services/presentations/master/citation-repair');
    const { sendCompatibilityProbe } = require('../server/services/presentations/master/model-preflight');

    // 1. 技术标识符、序号与成语不再被误判为需要引文的统计数值
    for (const safeTitle of ['5G 与 IPv6 双栈演进', '工业4.0 下的 K8s 与 Qwen3 架构', '第一季度一次性统一治理', '第2阶段推进路线']) {
        assert.deepEqual(quantitativeClauses(safeTitle), [], `技术/序号标题不应要求数值引文: ${safeTitle}`);
    }
    assert.ok(quantitativeClauses('年度营收突破 120 万元').length > 0, '真实统计数值标题仍须核证');
    const clauses = quantitativeClauses('性能对比：响应耗时降低 35%');
    assert.deepEqual(clauses, ['响应耗时降低 35%'], '纯定性冒号前缀不应强绑到后续数值分句');

    // 2. Markdown 表格竖线、千分位/尾零与亿/亿元等价匹配
    assert.equal(matchesDisplayedValue('| 指标 | 营收 | 增长 |\n| --- | --- | --- |\n| 本年 | 1,200.0 亿元 | 15.0% |', '1200亿'), true);
    assert.equal(matchesDisplayedValue('| 指标 | 12 | 34 |', '1234'), false, '表格相邻单元格数字不可跨列拼接为 1234');

    // patchCitationDraft 容忍无害回显字段与数字类型 correctedNumber
    const draft = {
        plan: { project: 'report', summary: '概览', pages: [{ title: '业绩', values: [{ text: '收入 100 万元', chart: { series: '收入', category: '本期', number: '100' } }] }] }
    };
    const issue = { page: 1, item: 1, title: '业绩', text: '收入 100 万元' };
    const { citationId } = require('../server/services/presentations/master/citation-repair');
    const patched = patchCitationDraft({ request: {}, citationDraft: draft, citationRepair: [issue] }, [{
        id: citationId(issue), path: 'inputs/a.md', quote: '实际收入 120 万元', correctedText: '收入 120 万元',
        correctedNumber: 120, location: '第1页', title: '业绩', reason: '按原文修正'
    }]);
    assert.equal(patched.edits.length, 1);
    assert.equal(patched.draft.plan.pages[0].values[0].text, '收入 120 万元');
    assert.equal(patched.draft.plan.pages[0].values[0].chart.number, '120');

    // 3. 预检支持 400/422 回退去掉 responseFormat，以及语义蓝色判定
    let preflightCalls = 0;
    await sendCompatibilityProbe(
        { id: 1 },
        { id: 'preflight-400-test', name: 'test-model', context_window_tokens: 128000, max_tokens: 8192 },
        true,
        {
            reserveQuota: async () => () => {},
            recordUsage: async () => {},
            callModel: async (_model, _messages, opts) => {
                preflightCalls += 1;
                if (preflightCalls === 1) {
                    assert.ok(opts.responseFormat);
                    throw Object.assign(new Error('unsupported response_format'), { status: 400 });
                }
                assert.equal(opts.responseFormat, undefined);
                return JSON.stringify({ result: 'PPT_MASTER_PREFLIGHT_V1', color: 'deep blue' });
            }
        }
    );
    assert.equal(preflightCalls, 2);
});
