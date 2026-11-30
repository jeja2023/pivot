'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const directory = '../server/services/presentations/master/';
const { drive } = require(directory + 'driver');
const { workflowGuidance, progressFor, prepareManagedProject, recordFirstPageProgress } = require(directory + 'workflow-progress');
const { runModelTurn } = require(directory + 'model-turn');
const { createInspectionProgress } = require(directory + 'inspection-progress');
const { recordCheck, requireChecks } = require(directory + 'tool-checks');
const { requirePageSource, withFirstPageCheck, recordPageProof, requireAuthoringPages } = require(directory + 'authoring-pages');
const { normalizeStage, recordDraftPlan } = require(directory + 'review-plan');
const { validateTurn } = require(directory + 'actions');
const { deliverWithRecovery } = require(directory + 'delivery-recovery');
const runtime = require(directory + 'runtime');
const hooks = { ensureCurrent: async () => {}, checkpoint: async () => {} };

test('新版执行器允许同组拆行标题和等值金额，隐藏、跨组和拼接数字仍不通过', () => {
    const state = { managedProject: 'report', request: { operation: 'generate', profile: 'default', draftFirst: true },
        engine: { tools: ['check_svg'], checklistDisplayEquivalence: 1 }, review: { approvals: { design: { plan: {
            project: 'report', pages: [{ title: '2026经营复盘', values: [{ text: '年度收入80万元' }] }]
        } } } } };
    const verify = (title, value = '年度收入800,000元') => requirePageSource(state, { action: 'write', path: 'report/svg_output/slide_01.svg',
        text: `<svg xmlns="http://www.w3.org/2000/svg">${title}<text>${value}</text></svg>` });
    const split = '<g><text>2026经营</text>\n<text>复盘</text></g>';
    assert.doesNotThrow(() => verify(split));
    for (const title of ['<g><text>2026经营</text></g><g><text>复盘</text></g>', '<g><text>2026经营</text><text visibility="hidden">复盘</text></g>',
        '<g><text>20</text><text>26经营复盘</text></g>']) assert.throws(() => verify(title), /完整标题/);
    assert.throws(() => verify(split, '年度收入800,001元'), /第 1 项正文/);
    const splitValue = '<g><text>年度收入</text><text>800,000元</text></g>';
    const withValue = value => requirePageSource(state, { action: 'write', path: 'report/svg_output/slide_01.svg',
        text: `<svg xmlns="http://www.w3.org/2000/svg">${split}${value}</svg>` });
    assert.throws(() => withValue(splitValue), /第 1 项正文/);
    state.engine.checklistGroupedValues = 1;
    assert.doesNotThrow(() => withValue(splitValue));
    for (const value of ['<g><text>年度收入</text></g><g><text>800,000元</text></g>',
        '<g><text>年度收入</text><text opacity="0">800,000元</text></g>', '<g><text>年度收入80</text><text>0,000元</text></g>']) {
        assert.throws(() => withValue(value), /第 1 项正文/);
    }
    delete state.engine.checklistDisplayEquivalence;
    assert.throws(() => verify(split), /完整标题/);
});

test('首张正确复检覆盖临时失败，页序按上游文件名数字分段核对', () => {
    const project = 'report', state = { managedProject: project, request: { operation: 'generate', profile: 'default', draftFirst: true },
        engine: { tools: ['project', 'check_svg'] }, review: { approvals: { design: { plan: { project,
            pages: Array.from({ length: 10 }, (_, index) => ({ title: '标题 ' + (index + 1), values: [] })) } } } } };
    const write = (page, filename = `slide_${page}.svg`) => ({ action: 'write', path: project + '/svg_output/' + filename,
        text: `<svg xmlns="http://www.w3.org/2000/svg"><text>标题 ${page}</text></svg>` });
    const first = write(1);
    requirePageSource(state, first);
    const receipt = item => ({ action: 'write', result: { path: item.path, sha256: createHash('sha256').update(item.text).digest('hex') } });
    recordPageProof(state, first, receipt(first));
    const check = withFirstPageCheck(state, { actions: [first] }).actions[1];
    recordPageProof(state, check, { action: 'run', error: '执行端临时失败' });
    const passed = { action: 'run', result: { exitCode: 0 } };
    recordPageProof(state, { ...check, args: [project, '--stage', 'page', '--page', 'slide_2.svg', '--canonical-authoring'] }, passed);
    assert.throws(() => requirePageSource(state, write(2)), /第 1 页检查/);
    recordPageProof(state, { ...check, args: [project, '--page', 'slide_1.svg', '--canonical-authoring', '--stage', 'page', '--json'] }, passed);
    for (let page = 2; page <= 10; page++) {
        const action = write(page);
        requirePageSource(state, action);
        recordPageProof(state, action, receipt(action));
    }
    assert.doesNotThrow(() => requireAuthoringPages(state, project));
    assert.throws(() => requirePageSource(state, write(10, 'slide_010.svg')), /沿用已写入的文件名/);
    assert.throws(() => requirePageSource(state, write(11)), /带页码/);
});

test('首案阶段持续读取不同指引仍在阶段上限暂停，续跑保留累计进度', async () => {
    const current = { request: { operation: 'generate', profile: 'default', inputFiles: [], maxSteps: 80, tokenBudget: 0 },
        bootstrapped: true, messages: [{ role: 'system', content: '制作验收' }], steps: 0, usedTokens: 0,
        review: { approvals: {} } };
    let calls = 0;
    const dependencies = { resolveModel: async () => ({ context_window_tokens: 256000 }),
        callModel: async () => ({ actions: [{ action: 'read_runtime', path: 'references/topic-' + ++calls + '.md' }] }),
        execute: async (_user, _id, action) => ({ path: action.path, text: '当前指引', totalChars: 4, nextOffset: null }) };
    await assert.rejects(drive({ id: 1 }, 'case', current, hooks, dependencies), { code: 'PPT_MASTER_PHASE_LIMIT' });
    assert.equal(calls, 18);
    assert.equal(current.steps, 18);
    assert.ok(current.usedTokens > 0);
    assert.deepEqual(current.workflowProgress, { phase: 'design', calls: 18 });
    current.review.approvals.design = { plan: { project: 'draft' } };
    assert.match(workflowGuidance(current), /第一张页面 SVG/);
    current.milestones = { firstPageWrite: { steps: 13 } };
    assert.equal(workflowGuidance(current), '');
});

test('只读图表检索不会重置制作阶段进展', () => {
    const progress = createInspectionProgress([]);
    const action = { action: 'run', tool: 'chart_recall', args: ['show', 'column_chart'] };
    const observation = { action: 'run', result: { exitCode: 0, stdout: '图表参考' } };
    for (let index = 0; index < 4; index++) assert.equal(progress.evaluate([action], [observation]).productive, false);
    assert.equal(progress.stalled(), true);
});

test('首张页面阶段识别运行包资料，已有检查点的连续只读轮次转入真实写入', async () => {
    const project = 'report', source = project + '/svg_output/P01.svg';
    const state = {
        request: { operation: 'generate', profile: 'default', draftFirst: true, maxSteps: 80, tokenBudget: 0 },
        review: { approvals: { design: { plan: { project } } } },
        bootstrapped: true, managedProject: project, steps: 9, usedTokens: 123, workflowPhaseFrom: 1,
        workflowProgress: { phase: 'first_page', calls: 6 }, messages: [{ role: 'system', content: '首张页面验收' }]
    };
    for (let i = 0; i < 6; i++) {
        const path = `references/page-${i}.md`;
        state.messages.push({ role: 'assistant', content: JSON.stringify({ actions: [{ action: 'read_runtime', path }] }) },
            { role: 'user', content: JSON.stringify([{ action: 'read_runtime', result: { path, text: '指引', nextOffset: null } }]) });
    }
    const executed = [];
    let calls = 0;
    const run = user => drive(user, 'task', state, hooks, {
        resolveModel: async () => ({ context_window_tokens: 256000 }),
        callModel: async (_model, messages) => {
            calls++;
            if (calls === 1) return { actions: [{ action: 'read_runtime', path: 'references/modes/_index.md' }] };
            if (calls === 2) {
                assert.match(messages[0].content, /当前阶段目标/);
                return { actions: [
                    { action: 'read', path: 'references/executor-base.md', offset: 24000 },
                    { action: 'write', path: source, text: '<svg/>' }
                ] };
            }
            return { requestInput: { kind: 'clarification', question: '请补充下一页使用的材料。' } };
        },
        execute: async (_user, _id, action) => {
            executed.push(action);
            if (action.action === 'read_runtime') return { path: action.path, text: '运行包指引', offset: action.offset, nextOffset: null };
            return { path: action.path, sha256: createHash('sha256').update(action.text).digest('hex') };
        }
    });
    await run({ id: 1 });
    assert.deepEqual(executed.map(({ action, path, offset }) => [action, path, offset]), [
        ['read_runtime', 'references/modes/_index.md', undefined],
        ['read_runtime', 'references/executor-base.md', 24000], ['write', source, undefined]
    ]);
    assert.equal(state.milestones.firstPageWrite.steps, 11);
    assert.equal(state.usageDiagnostics[0].turnSummary.outcome, 'progressed');
});

test('不同的有效指引可继续读取，无阶段成果时仍有十六轮保护', async () => {
    const state = { bootstrapped: true, managedProject: 'report', steps: 0, usedTokens: 0,
        request: { operation: 'generate', profile: 'default', draftFirst: true, maxSteps: 80, tokenBudget: 0 },
        review: { approvals: { design: { plan: { project: 'report' } } } }, messages: [{ role: 'system', content: '测试' }] };
    let calls = 0, reads = 0;
    await assert.rejects(drive({ id: 1 }, 'task', state, hooks, {
        resolveModel: async () => ({ context_window_tokens: 256000 }),
        callModel: async () => ({ actions: [{ action: 'read_runtime', path: 'references/page-' + ++calls + '.md' }] }),
        execute: async (_user, _id, action) => { reads++; return { path: action.path, text: '指引', nextOffset: null }; }
    }), { code: 'PPT_MASTER_PHASE_LIMIT' });
    assert.equal(calls, 16);
    assert.equal(reads, 16);
    assert.equal(state.milestones?.firstPageWrite, undefined);
});

test('首张阶段只计已发起的模型请求，里程碑提供一次有界收尾机会', async () => {
    const project = 'report';
    const state = { managedProject: project, steps: 90, usedTokens: 123,
        request: { operation: 'generate', profile: 'default', draftFirst: true, maxSteps: 160, tokenBudget: 0 },
        review: { approvals: { design: { plan: { project } } } }, workflowProgress: { phase: 'first_page', calls: 15 },
        messages: [{ role: 'system', content: '输入材料'.repeat(20000) }] };
    const local = { context_window_tokens: 65536, max_input_tokens: 30000, max_tokens: 8000 };
    let sent = 0;
    const deps = { callModel: async () => { sent++; return {}; } };
    await assert.rejects(runModelTurn({ id: 1 }, 'case', state, local, hooks, deps, workflowGuidance(state)), { code: 'PPT_MASTER_CONTEXT_LIMIT' });
    assert.equal(sent, 0);
    assert.equal(progressFor(state).calls, 15);
    state.messages[0].content = '首张制作';
    await runModelTurn({ id: 1 }, 'case', state, local, hooks, deps, workflowGuidance(state));
    assert.equal(progressFor(state).calls, 16);
    assert.throws(() => workflowGuidance(state), { code: 'PPT_MASTER_PHASE_LIMIT' });
    state.projectPreparation = { files: { 'design_spec.md': 'a', 'spec_lock.md': 'b' } };
    recordFirstPageProgress(state);
    assert.equal(progressFor(state).limit, 20);
    state.workflowProgress.calls = 19;
    state.projectPreparation.files['spec_lock.md'] = 'c';
    recordFirstPageProgress(state);
    assert.equal(progressFor(state).limit, 20);
    state.projectPreparation.validation = { signature: 'a:c', exitCode: 0 };
    recordFirstPageProgress(state);
    assert.equal(progressFor(state).limit, 23);
});

test('改写规范后校验仍报告同一问题，读取新资料不会掩盖重复失败', () => {
    const progress = createInspectionProgress([]);
    const { projectErrorKeys, projectValidationDetails } = require(directory + 'project-validation-diagnostics');
    const validate = { action: 'run', tool: 'project', args: ['validate', 'report'] };
    for (const [i, sections] of [['a','b','c'], ['b','c'], ['c'], ['c'], ['c']].entries()) {
        const write = { action: 'write', path: 'report/spec_lock.md', text: '修订 ' + i };
        const result = { exitCode: 1, stdout: '[ERROR]\n' + sections.map(section => "  - spec_lock.md schema: unknown section '" + section + "'").join('\n') };
        progress.evaluate([write, validate], [{ action: 'write', result: { path: write.path, sha256: createHash('sha256').update(write.text).digest('hex') } },
            { action: 'run', error: '校验未通过', projectDetails: projectValidationDetails(result), projectErrorKeys: projectErrorKeys(result), result }]);
        assert.equal(progress.failed(), i === 4);
        if (i < 2) progress.evaluate([{ action: 'list' }], [{ action: 'list', result: { files: [{ path: '目录' + i }] } }]);
    }
    assert.equal(progress.failed(), true);
    progress.evaluate([validate], [{ action: 'run', result: { exitCode: 0 } }]);
    assert.equal(progress.failed(), false);
});

test('末步成功导出后宿主直接核验交付，仍检查回执且不额外消耗步骤', async () => {
    const project = 'report', path = project + '/exports/final.pptx';
    for (const verified of [true, false]) {
        const state = { bootstrapped: true, steps: 4, usedTokens: 0, engine: { tools: ['export'] }, messages: [],
            request: { operation: 'generate', profile: 'default', draftFirst: true, maxSteps: verified ? 80 : 5, tokenBudget: 0 }, review: { approvals: {} } };
        recordDraftPlan(state, { project, summary: '汇报', pages: [{ title: '首页', values: [] }] });
        const operations = [];
        const execution = drive({ id: 1 }, 'case', state, hooks, {
            resolveModel: async () => ({ context_window_tokens: 32768 }),
            callModel: async () => ({ actions: [{ action: 'run', tool: 'export', args: [project, '-o', path] }] }),
            execute: async (_user, _id, action) => {
                operations.push(action.tool || action.action);
                if (action.action === 'run') return { exitCode: 0, progressExport: path };
                assert.equal(action.path, path);
                return { packageCheck: { slideCount: 1, checkedPages: 1, checkedValues: 0,
                    checklistDigest: verified ? require(directory + 'review-plan').exportReview(state, project).checklistDigest : 'stale' } };
            }
        });
        if (verified) assert.ok((await execution).receipt);
        else await assert.rejects(execution, { code: 'PPT_MASTER_CHECKLIST_UNVERIFIED' });
        assert.deepEqual(operations, ['export', 'deliver']);
        assert.equal(state.steps, 5);
        assert.equal(state.usageDiagnostics.length, 1);
    }
});

test('有有效导出回执时直接交付，不请求模型或整理旧历史', async () => {
    const project = 'report', path = project + '/exports/final.pptx';
    const state = { bootstrapped: true, steps: 5, usedTokens: 0, engine: { tools: ['export'] }, messages: [],
        request: { operation: 'generate', profile: 'default', draftFirst: true, maxSteps: 80, tokenBudget: 0 }, review: { approvals: {} },
        lastExport: { path, args: [project, '-o', path] } };
    recordDraftPlan(state, { project, summary: '汇报', pages: [{ title: '首页', values: [] }] });
    state.messages.push({ role: 'user', content: 'x'.repeat(660000) });
    const { receipt } = await drive({ id: 1 }, 'job', state, hooks, {
        resolveModel: async () => assert.fail('无需额外模型额度'),
        execute: async (_u, _i, action) => {
            assert.equal(action.action, 'deliver');
            assert.equal(action.path, path);
            return { packageCheck: { slideCount: 1, checkedPages: 1, checkedValues: 0,
                checklistDigest: require(directory + 'review-plan').exportReview(state, project).checklistDigest } };
        }
    });
    assert.ok(receipt);
    assert.equal(state.steps, 5);
});

test('自动修页的导出失效且复检失败时保留待核验稿，只尝试一次', async () => {
    const project = 'report', path = project + '/exports/repair.pptx', sha256 = 'a'.repeat(64);
    const state = { bootstrapped: true, steps: 5, usedTokens: 0, messages: [],
        request: { operation: 'generate', profile: 'quick', draftFirst: true, maxSteps: 80, tokenBudget: 0 },
        review: { approvals: {} }, lastExport: { path, args: [project, '--quick-generate', '-o', path] } };
    recordDraftPlan(state, { project, summary: '汇报', pages: [{ title: '首页', values: [] }] });
    const selection = { sha256, pages: [1], sourceFiles: [project + '/svg_output/p01.svg'] };
    state.reviewDraft = { sha256, byteSize: 512 };
    state.pageRepair = { ...selection, automatic: true, phase: 'deliver', output: path };
    const operations = [];
    await assert.rejects(drive({ id: 1 }, 'job', state, hooks, {
        resolveModel: async () => assert.fail('修页失败应保留检查点'),
        execute: async (_u, _i, action) => {
            operations.push(action.tool || action.action);
            if (action.action === 'deliver') throw runtime.error('最终文件与最近成功的上游导出或当前源稿不一致。', 'PPT_MASTER_OPERATION_FAILED', 422);
            return { exitCode: 1, stdout: '单页复检失败' };
        }
    }), { code: 'PPT_MASTER_DELIVERY_REEXPORT_FAILED' });
    assert.deepEqual(operations, ['deliver', 'check_svg']);
    assert.deepEqual(state.pageRepair, selection);
    assert.equal(state.reviewDraft.sha256, sha256);
    assert.equal(state.deferredExport, path);
});

test('规范复制、等价项目路径和受控恢复摘要可放行首张页面，缺图报告可跳过', () => {
    const preparation = require(directory + 'project-preparation');
    const project = 'report';
    const state = { managedProject: project, request: { operation: 'generate', profile: 'default', draftFirst: true },
        review: { approvals: { design: { plan: { project } } } }, engine: { tools: ['project'] } };
    const digests = { 'design_spec.md': 'a'.repeat(64), 'spec_lock.md': 'b'.repeat(64) };
    const check = { action: 'run', tool: 'project', args: ['validate', './report/'] };
    const page = { action: 'write', path: 'report/svg_output/slide_01.svg', text: '<svg/>' };
    for (const [name, sha256] of Object.entries(digests)) {
        const path = project + '/' + name;
        preparation.recordProjectPreparation(state, { action: 'copy', path }, { action: 'copy', result: { path, sha256 } });
    }
    preparation.recordProjectPreparation(state, check, { action: 'run', result: { exitCode: 0 } });
    assert.doesNotThrow(() => preparation.requireValidatedProject(state, page));
    delete state.projectPreparation;
    assert.throws(() => preparation.requireValidatedProject(state, page), { code: 'PPT_MASTER_PROJECT_SPEC_REVIEW_REQUIRED' });
    preparation.recordProjectPreparation(state, check, { action: 'run', result: { exitCode: 0, validatedSpecs: digests } });
    assert.doesNotThrow(() => preparation.requireValidatedProject(state, page));
    const missing = runtime.error('任务文件不存在。', 'PPT_MASTER_OPERATION_FAILED');
    const read = { action: 'read', path: project + '/analysis/image_analysis.csv' };
    assert.equal(preparation.missingValidationRead(state, read, missing), true);
    assert.equal(preparation.missingValidationRead(state, { ...read, path: 'inputs/material-1.md' }, missing), false);
    state.request.inputFiles = [{ path: 'inputs/asset.png' }];
    assert.equal(preparation.missingValidationRead(state, read, missing), false);
});

test('首张 SVG 先核对可见文字再走执行器版式检查，失败会拦住同批后续页', async () => {
    const project = 'report', first = project + '/svg_output/P01.svg', second = project + '/svg_output/P02.svg';
    const state = { bootstrapped: true, managedProject: project, steps: 0, usedTokens: 0, engine: { tools: ['check_svg'] },
        request: { operation: 'generate', profile: 'default', draftFirst: true, maxSteps: 80, tokenBudget: 0 },
        review: { approvals: { design: { plan: { project, pages: [
            { title: '断网机房中的 AI 运行环境', values: [{ text: '保留 RTX 2080 Ti 与 120 万元' }] },
            { title: '安装检查', values: [{ text: '预算30万元' }] }
        ] } } } }, messages: [{ role: 'system', content: '测试' }] };
    const svg = body => '<svg xmlns="http://www.w3.org/2000/svg">' + body + '</svg>';
    const good = '<text>断网机房中的<tspan> AI 运行环境</tspan></text><text>保留 RTX 2080 Ti 与 120 万元</text>';
    const bad = '<text>断网机房中的</text><text>AI 运行环境</text><g display="none">' + good + '</g>';
    const table = '<g data-pptx-replace-with="table"><metadata type="application/json">' +
        '{"schema":"ppt-master.semantic-table.v2","rows":[["预算",{"paragraphs":[{"runs":[{"text":"30"},{"text":"万元"}]}]}]]}' + '</metadata></g>';
    const row = text => ({ actions: [
        { action: 'write', path: first, text: svg(text) },
        { action: 'write', path: second, text: svg('<text>安装检查</text>' + table) }
    ] });
    const replies = [row(bad), row(good), row(good), { requestInput: { kind: 'clarification', question: '验收完成' } }];
    const executed = [];
    let checks = 0;
    await drive({ id: 1 }, 'task', state, hooks, {
        resolveModel: async () => ({ context_window_tokens: 256000 }),
        callModel: async (_model, messages) => {
            if (replies.length === 3) assert.match(messages.at(-1).content, /完整标题/);
            return replies.shift();
        },
        execute: async (_user, _id, action) => {
            executed.push(action.path || action.tool);
            if (action.tool === 'check_svg') {
                assert.deepEqual(action.args, [project, '--canonical-authoring', '--stage', 'page', '--page', first, '--json']);
                if (++checks === 1) return { exitCode: 1, stdout: '[ERROR] P01.svg - Failed\n   [ERROR] Detected module without explicit data-pptx-bounds\n' };
                return { exitCode: 0 };
            }
            return { path: action.path, sha256: createHash('sha256').update(action.text).digest('hex') };
        }
    });
    assert.deepEqual(executed, [first, 'check_svg', first, 'check_svg', second]);
    assert.equal(state.authoringPages.first, 'passed');
    assert.deepEqual(state.usageDiagnostics[0].turnSummary.actions[0].pageCheck, { page: 1, kind: 'source_content' });
    assert.deepEqual(state.usageDiagnostics[1].turnSummary.actions[1].svgCheckPages, [{ page: 1, reasons: ['页面模块缺少边界声明'] }]);
});

test('已写入但首张检查尚未完成的旧进程中断状态，恢复后先使用执行器核验', async () => {
    const path = 'report/svg_output/P01.svg';
    const state = { bootstrapped: true, managedProject: 'report', steps: 2, usedTokens: 456, engine: { tools: ['check_svg'] },
        request: { operation: 'generate', profile: 'quick', draftFirst: true, maxSteps: 80, tokenBudget: 0 },
        authoringPages: { paths: { 1: path }, first: 'pending' }, milestones: { firstPageWrite: { steps: 2 } },
        review: { approvals: { design: { plan: { project: 'report', pages: [{ title: '首页', values: [] }] } } } },
        messages: [{ role: 'system', content: '测试' }] };
    const seen = [];
    await drive({ id: 1 }, 'task', state, hooks, {
        resolveModel: async () => ({ context_window_tokens: 256000 }),
        callModel: async () => { seen.push('model'); return { requestInput: { kind: 'clarification', question: '验收完成' } }; },
        execute: async (_user, _id, action) => {
            seen.push(action.tool);
            assert.ok(action.args.includes('--quick-generate'));
            assert.equal(action.args.at(-2), path);
            return { exitCode: 0 };
        }
    });
    assert.deepEqual(seen, ['check_svg', 'model']);
    assert.equal(state.authoringPages.first, 'passed');
    assert.equal(state.milestones.firstPageWrite.steps, 2);
});

test('宿主项目准备复用已有工作区并明确导入文字', async () => {
    const current = { request: { operation: 'generate', profile: 'quick', inputFiles: [{ kind: 'text', path: 'inputs/material-1.md' }] },
        engine: { managedProject: 1 }, messages: [] };
    const actions = [];
    await prepareManagedProject(current, async action => {
        actions.push(action);
        if (action.action === 'list') return { files: [{ path: 'pivot_authoring_ppt169/validation/workflow.log' }] };
        return { exitCode: 0 };
    });
    assert.equal(current.managedProject, 'pivot_authoring_ppt169');
    assert.deepEqual(actions.map(action => action.args?.[0]), [undefined, 'import-sources']);
    assert.equal(JSON.parse(current.messages[0].content).importedText, true);
});

test('规范写入兼容正文别名，缺失的可选记录不会阻断本批，项目校验失败后只复检新摘要', async () => {
    const project = 'report', spec = project + '/design_spec.md', lock = project + '/spec_lock.md', page = project + '/svg_output/P01.svg';
    const state = { bootstrapped: true, managedProject: project, steps: 0, usedTokens: 0, engine: { tools: ['project', 'check_svg'] },
        request: { operation: 'generate', profile: 'default', draftFirst: true, maxSteps: 80, tokenBudget: 0 },
        review: { approvals: { design: { plan: { project, pages: [{ title: '首页', values: [] }] } } } },
        messages: [{ role: 'system', content: '测试' }] };
    const writePage = { action: 'write', path: page, text: '<svg xmlns="http://www.w3.org/2000/svg"><text>首页</text></svg>' };
    const validate = { action: 'run', tool: 'project', args: ['validate', project] };
    const copy = { action: 'copy', source: 'selected-template/templates/cover.svg', path: project + '/templates/cover.svg' };
    const replies = [
        { actions: [{ ...writePage, unsupported: '私有内容' }] },
        { actions: [
            { action: 'read', path: project + '/validation/text_calibration.json' },
            { action: 'write', file_path: spec, content: '设计规范', encoding: 'UTF-8', append: false, offset: 0, description: '只用于显示' },
            { action: 'write', path: lock, text: '错误执行锁' },
            copy,
            writePage
        ] },
        { actions: [{ action: 'list', path: project }, validate, writePage] },
        { actions: [{ action: 'write', path: lock, text: '修好的执行锁' }, writePage] },
        { requestInput: { kind: 'clarification', question: '验收完成' } }
    ];
    const ran = [];
    let validations = 0;
    await drive({ id: 1 }, 'task', state, hooks, {
        resolveModel: async () => ({ context_window_tokens: 256000 }),
        callModel: async (_model, messages) => {
            if (replies.length === 4) {
                assert.match(messages[0].content, /第 1 项 write 含不支持的参数/);
                assert.match(messages[0].content, /第4个键/);
                assert.ok(messages[0].content.includes(require('../server/services/presentations/master/action-parameters').writeExample));
                assert.doesNotMatch(messages[0].content, /私有内容/);
            }
            if (replies.length === 3 || replies.length === 2) {
                assert.match(messages[0].content, /spec_lock\.md communication 中的 objective 缺失/);
                assert.match(messages[0].content, /templates\/scaffolds\/spec_lock\.md/);
                assert.doesNotMatch(messages[0].content, /客户私有章节/);
            }
            return replies.shift();
        },
        execute: async (_user, _id, action) => {
            ran.push(action.path || action.tool || action.action);
            if (action.action === 'read') throw runtime.error('任务文件不存在。', 'PPT_MASTER_OPERATION_FAILED', 422);
            if (action.action === 'list') {
                assert.deepEqual(action, { action: 'list' });
                return { files: [{ path: lock, bytes: 40 }, { path: 'report-other/spec_lock.md', bytes: 80 }] };
            }
            if (action.action === 'copy') return { path: action.path, bytes: 320 };
            if (action.tool === 'project') {
                assert.ok(ran.includes(copy.path), '应先完成同批附件和规范的写入，再校验');
                if (++validations === 1) return { exitCode: 1, stdout: 'Project validation\n[ERROR]\n'
                    + "  - spec_lock.md schema: section 'communication' is missing field 'objective'\n"
                    + "  - spec_lock.md schema: unknown section '客户私有章节'\n\n[WARN]\n  - detail\n" };
                return { exitCode: 0 };
            }
            if (action.tool === 'check_svg') return { exitCode: 0 };
            assert.equal(action.content, undefined);
            assert.equal(action.description, undefined);
            assert.equal(action.offset, undefined);
            if (action.action === 'write') assert.deepEqual(Object.keys(action).sort(), ['action', 'path', 'text']);
            return { path: action.path, sha256: createHash('sha256').update(action.text).digest('hex') };
        }
    });
    assert.deepEqual(ran, [project + '/validation/text_calibration.json', spec, lock, copy.path, 'project', 'list', lock, 'project', page, 'check_svg']);
    assert.equal(state.authoringPages.first, 'passed');
    assert.equal(state.usageDiagnostics[0].turnSummary.actionType, 'write');
    assert.equal(state.usageDiagnostics[1].turnSummary.actions[0].unavailable, true);
    assert.deepEqual(state.usageDiagnostics[1].turnSummary.actions.at(-1).projectIssues, ['lock']);
    assert.equal(state.usageDiagnostics[2].turnSummary.actions[0].fileCount, 1);
    assert.deepEqual(state.usageDiagnostics[2].turnSummary.actions[1].projectIssues, ['lock']);
    assert.deepEqual(state.usageDiagnostics[2].turnSummary.actions[1].projectDetails, state.usageDiagnostics[1].turnSummary.actions.at(-1).projectDetails);
    assert.doesNotMatch(JSON.stringify(state.usageDiagnostics), /客户私有章节/);
});

test('最终复检覆盖同一项目的旧检查，成功的单页检查不能代替整稿复检', () => {
    const action = args => ({ action: 'run', tool: 'check_svg', args: ['deck', '--quick-generate', ...args] });
    const current = { request: { profile: 'quick' } };
    const invalid = action(['--stage', 'draft']);
    const final = action(['--stage', 'final', '--canonical-authoring', '--json']);
    recordCheck(current, invalid, { exitCode: 1 });
    recordCheck(current, action(['--stage', 'page', '--page', 'p01.svg']), { exitCode: 0 });
    assert.throws(() => requireChecks(current, 'deck'), { code: 'PPT_MASTER_ACTION_INVALID' });
    requireChecks(current, 'deck', [final]);
    recordCheck(current, final, { exitCode: 0 });
    requireChecks(current, 'deck');
    assert.equal(current.failedChecks, undefined);
});

test('正式导出只受当前项目和导出模式的检查约束，创建模板仍核验选定类型', () => {
    const state = {}, project = 'report';
    const trial = { action: 'run', tool: 'check_svg', args: [project, '--quick-generate', '--canonical-authoring', '--stage', 'final'] };
    const candidate = { action: 'validate_template', path: project + '/templates/candidate', kind: 'style' };
    const styleCheck = { ...candidate, path: project };
    for (const action of [trial, candidate, styleCheck]) recordCheck(state, action, { exitCode: 1 });
    requireChecks(state, project, [], { exportArgs: [project] });
    assert.throws(() => requireChecks(state, project, [], { exportArgs: [project, '--quick-generate'] }), /重新通过/);
    assert.throws(() => requireChecks(state, project, [], { templateKind: 'style' }), /重新通过/);
    requireChecks(state, project, [], { templateKind: 'layout' });
    const formal = { ...trial, args: trial.args.filter(flag => flag !== '--quick-generate') };
    recordCheck(state, formal, { exitCode: 1 });
    assert.throws(() => requireChecks(state, project, [], { exportArgs: [project] }), /重新通过/);
    requireChecks(state, project, [formal], { exportArgs: [project] });
    recordCheck(state, formal, { exitCode: 0 });
    requireChecks(state, project, [], { exportArgs: [project] });
});

test('同批修复资源后插入的项目复检可解开旧失败，导出仍须通过实际复检', async () => {
    const managedProject = 'report', validation = { action: 'run', tool: 'project', args: ['validate', managedProject] };
    const current = { managedProject, request: { operation: 'generate', profile: 'default', draftFirst: true },
        review: { approvals: {} }, engine: { tools: ['project', 'export'] },
        projectPreparation: { files: { 'design_spec.md': 'a', 'spec_lock.md': 'b' }, validation: { signature: 'a:b', exitCode: 1, details: [] } } };
    recordDraftPlan(current, { project: managedProject, summary: '验收', pages: [{ title: '首页', values: [] }] });
    recordCheck(current, validation, { exitCode: 1 });
    const exportDeck = { action: 'run', tool: 'export', args: [managedProject] };
    const copy = { action: 'copy', path: 'report/templates/cover.svg', source: 'selected-template/cover.svg' };
    await assert.rejects(validateTurn({ actions: [exportDeck] }, current), /重新通过已失败的检查/);
    assert.deepEqual((await validateTurn({ actions: [copy, exportDeck] }, current)).actions, [copy, validation, exportDeck]);
    assert.throws(() => requireChecks(current, managedProject), /重新通过已失败的检查/);
});

test('空引文只能用明确来源的唯一原文补齐，未知来源进入逐项修复', async () => {
    const state = { request: { operation: 'generate', profile: 'quick', pageCount: 1,
        inputFiles: [{ path: 'inputs/material-1.md', kind: 'text' }] }, review: { approvals: {} } };
    const plan = path => ({ stage: 'design', question: '确认？', plan: { summary: '报告', project: 'project',
        pages: [{ title: '报告', values: [{ text: '收入120万元', source: { path, quote: '' } }] }] } });
    const verify = async () => '收入120万元。';
    const result = await normalizeStage(plan('inputs/material-1.md'), state, verify);
    assert.equal(result.plan.pages[0].values[0].source.quote, '收入120万元。');
    await assert.rejects(normalizeStage(plan('other.md'), state, verify), failure => failure.citationIssues?.[0]?.page === 1);
});

test('当前导出回执失效时只自动复检和重试一次，失败后保留诊断', async () => {
    const path = 'project/exports/result.pptx';
    const state = { messages: [], lastExport: { path, args: ['project', '--quick-generate', '-o', path] } };
    const delivery = { action: 'deliver', path }, actions = [];
    const stale = runtime.error('最终文件与最近成功的上游导出或当前源稿不一致。', 'PPT_MASTER_OPERATION_FAILED', 422);
    const execute = async action => {
        actions.push(action.tool || action.action);
        if (action.action === 'deliver' && actions.length === 1) throw stale;
        return action.action === 'deliver' ? { path } : { exitCode: 0, progressExport: path };
    };
    assert.deepEqual(await deliverWithRecovery(state, delivery, execute, hooks), { path });
    assert.deepEqual(actions, ['deliver', 'check_svg', 'export', 'deliver']);
    await assert.rejects(deliverWithRecovery(state, delivery, async () => { throw stale; }, hooks), stale);
    assert.match(state.messages.at(-1).content, /导出回执已失效/);
});

test('交付超时可无源包复验同一份 PPTX，旧执行器或模板源包仍保留原错误', async () => {
    const state = { engine: { optionalSourcePackage: 1 } }, delivery = { action: 'deliver', path: 'report/exports/final.pptx', checklist: [['首页', []]] };
    const timeout = runtime.error('请求超时', 'PPT_SERVICE_TIMEOUT', 504);
    const actions = [];
    const execute = async action => {
        actions.push(action);
        if (!action.skipSourcePackage) throw timeout;
        return { sourcePackageUnavailable: true, sha256: 'test' };
    };
    const result = await deliverWithRecovery(state, delivery, execute, hooks);
    assert.equal(result.sourcePackageUnavailable, true);
    assert.deepEqual(actions, [delivery, { ...delivery, skipSourcePackage: true }]);
    await assert.rejects(deliverWithRecovery({}, delivery, execute, hooks), { code: timeout.code });
    await assert.rejects(deliverWithRecovery(state, { action: 'deliver_template', path: 'report' }, execute, hooks), { code: timeout.code });
});

test('模型预检和创建可共享按操作划分的旧引擎能力门禁', () => {
    const available = { enabled: true, transport: 'service', checklistReady: true, currentExportReady: false };
    assert.throws(() => runtime.requireReady(available, 'generate'), { code: 'PPT_MASTER_CHECKLIST_UNVERIFIED' });
    runtime.requireReady(available, 'create_template');
});

test('显式关闭 DeepSeek 官方端点的思考同时覆盖两种协议', () => {
    const { applyAgentThinkingControls } = require('../server/services/agent-model');
    const { responsesRequest } = require('../server/services/agent-responses-protocol');
    const model = { url: 'https://api.deepseek.com/v1', model_name: 'deepseek-flash' };
    const options = { enableThinking: false, maxTokens: 120 };
    assert.deepEqual(applyAgentThinkingControls({}, model, options).thinking, { type: 'disabled' });
    assert.deepEqual(responsesRequest(model, [{ role: 'user', content: '合成验收' }], [], options).data.reasoning, { effort: 'none' });
    assert.equal(applyAgentThinkingControls({}, { ...model, url: 'https://example.invalid/v1' }, options).thinking, undefined);
});

test('首张 SVG 预检失败回显缺失清单原文，阶段指引和恢复提示常驻目标页清单', () => {
    const { authoringPageGuidance } = require(directory + 'authoring-pages');
    const { reviewRecoveryGuidance } = require(directory + 'review-plan');
    const state = {
        managedProject: 'report',
        request: { operation: 'generate', profile: 'default', draftFirst: true },
        engine: { tools: ['check_svg'], checklistDisplayEquivalence: 1, checklistGroupedValues: 1 },
        review: { approvals: { design: { plan: {
            project: 'report',
            pages: [{ title: '现实起点', values: [{ text: '数据待核对（第 1 项）' }] }]
        } } } },
        usageDiagnostics: [{ turnSummary: { actions: [{ action: 'write', pageCheck: { kind: 'source_content', page: 1 } }] } }]
    };
    const guidance = authoringPageGuidance(state);
    assert.match(guidance, /当前待写第 1 页已登记清单原文/);
    assert.match(guidance, /现实起点/);
    assert.match(guidance, /数据待核对（第 1 项）/);
    assert.throws(() => requirePageSource(state, {
        action: 'write', path: 'report/svg_output/slide_01.svg',
        text: '<svg xmlns="http://www.w3.org/2000/svg"><text>现实起点</text><text>未对齐正文</text></svg>'
    }), failure => {
        assert.match(failure.message, /数据待核对（第 1 项）/);
        assert.match(failure.publicMessage, /第 1 页缺少清单中的第 1 项正文/);
        assert.doesNotMatch(failure.publicMessage, /缺失的精确原文/);
        return true;
    });
    for (const code of ['PPT_MASTER_TOOL_REPEATED_FAILURE', 'PPT_MASTER_PHASE_LIMIT']) {
        const recovery = reviewRecoveryGuidance(state, code, '失败');
        assert.match(recovery, /第 1 页已登记清单原文/);
        assert.match(recovery, /数据待核对（第 1 项）/);
    }
});

test('演讲稿引文兼容 Markdown 与中文引号、非数字定性项不误降级、数字错引提供原文摘录且结构标题不被误伤', async () => {
    const { initializeReview } = require(directory + 'review-plan');
    const material = 'inputs/material-1.md';
    const raw = [
        '### 一、建设成效',
        '通过“一次采集、一库汇聚”，累计服务**320万人次**，治理效率提升**35%**。',
        '下一步形成“一本账”管理体系，落实三项核心机制。'
    ].join('\n');
    const state = {
        request: { operation: 'generate', profile: 'default', draftFirst: true, pageCount: 2, inputFiles: [{ path: material, kind: 'text' }] }
    };
    initializeReview(state);
    const read = async () => raw;
    const accepted = await normalizeStage({
        stage: 'design', question: '核对',
        plan: {
            project: 'report', summary: '演讲汇报',
            pages: [
                {
                    title: '建设成效：治理效率提升35%',
                    values: [
                        { text: '累计服务320万人次', source: { path: material, quote: '通过"一次采集、一库汇聚"，累计服务320万人次，治理效率提升35%。' } },
                        { text: '治理效率提升35%', source: { path: material, quote: '累计服务320万人次，治理效率提升35%。' } },
                        { text: '一次采集与多维比对闭环处置', source: { path: material, quote: '口语化概括未逐字连续出现' } }
                    ]
                },
                {
                    title: '实战机制：三项核心机制形成“一本账”',
                    values: []
                }
            ]
        }
    }, state, read);
    assert.equal(accepted.plan.pages[0].values[0].text, '累计服务320万人次');
    assert.equal(accepted.plan.pages[0].values[2].text, '一次采集与多维比对闭环处置');
    assert.equal(accepted.plan.pages[0].values[2].source, undefined);
    assert.equal(accepted.plan.pages[1].title, '实战机制：三项核心机制形成“一本账”');
    await assert.rejects(normalizeStage({
        stage: 'design', question: '核对',
        plan: {
            project: 'report', summary: '错数核查',
            pages: [
                { title: '建设成效', values: [{ text: '累计服务320万人次', source: { path: material, quote: '累计服务达到320万人次' } }] },
                { title: '下一步', values: [] }
            ]
        }
    }, state, read), failure => {
        assert.equal(failure.citationIssues.length, 1);
        assert.match(failure.citationIssues[0].excerpt || '', /320万人次/);
        return true;
    });
});

test('大窗口规范校验失败不折叠流程指引，非超时首张续跑不触发失忆归档且保留已校验状态', async t => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { phaseMessages } = require(directory + 'phase-context');
    const tasks = require(directory + 'tasks');
    const repo = require('../server/repositories/presentation-master-tasks');
    const taskStore = require('../server/services/tool-tasks');
    const generatePath = path.join(__dirname, '../docker/ppt-master/skill/workflows/generate-pptx.md');
    const guideText = fs.existsSync(generatePath) ? fs.readFileSync(generatePath, 'utf8').replace(/\r\n/g, '\n') : '默认制稿指引正文'.repeat(100);
    const state = {
        bootstrapped: true, managedProject: 'report', steps: 10, usedTokens: 50000, workflowPhaseFrom: 2,
        request: { operation: 'generate', profile: 'default', draftFirst: true, modelId: '1', maxSteps: 80, tokenBudget: 0, inputFiles: [] },
        review: { approvals: { design: { plan: { project: 'report', pages: [{ title: '首页', values: [] }] } } } },
        projectPreparation: { files: { 'design_spec.md': 'a'.repeat(64), 'spec_lock.md': 'b'.repeat(64) },
            validation: { signature: 'a'.repeat(64) + ':' + 'b'.repeat(64), exitCode: 1 } },
        messages: [
            { role: 'system', content: '宿主规则' },
            { role: 'user', content: JSON.stringify({ runtimeDocument: 'workflows/generate-pptx.md', text: guideText, offset: 0, nextOffset: null }) }
        ]
    };
    let sent;
    await runModelTurn({ id: 1 }, 'case', state, { context_window_tokens: 256000, max_tokens: 12000 }, hooks, {
        callModel: async (_model, messages) => { sent = messages; return '{}'; }
    });
    assert.equal(JSON.parse(sent[1].content).text !== undefined, true, '大窗口下校验失败不应折叠主流程指引');
    state.projectPreparation.validation.exitCode = 0;
    const resumedMessages = [...state.messages, { role: 'user', content: '宿主中断后从已保存检查点继续。沿用已确认写入的回执。' }];
    assert.equal(phaseMessages(resumedMessages, { ...state, messages: resumedMessages }).phase, 'validated_project');
    assert.match(workflowGuidance(state), /立即写入第 1 页源稿/);

    const checkpoint = { ...state, runtimeImage: '镜像', workflowProgress: { phase: 'first_page', calls: 16 } };
    const row = { status: 'failed', error_code: 'PPT_MASTER_PHASE_LIMIT', error_message: '达到阶段上限', result_json: { state: checkpoint } };
    t.mock.method(runtime, 'identity', async () => '镜像');
    t.mock.method(repo, 'read', async (_user, id) => ({ id, ...row }));
    t.mock.method(repo, 'admit', async (_user, accept) => accept());
    t.mock.method(repo, 'resume', async (_user, id, saved) => { row.status = 'working'; row.result_json.state = JSON.parse(JSON.stringify(saved)); return { id }; });
    t.mock.method(repo, 'claim', async () => null);
    t.mock.method(taskStore, 'getForUser', async () => ({ status: row.status }));
    await tasks.resume({ id: 1 }, 'phase-limit-resume');
    await new Promise(setImmediate);
    assert.equal(row.result_json.state.focusModelHistory, undefined, '非超时阶段上限续跑不应强制失忆归档');
});

test('执行锁非固定 schema 报错也能解析具体脱敏诊断，连续 4 轮只读即触发推进引导', () => {
    const { projectValidationDetails } = require(directory + 'project-validation-diagnostics');
    const result = {
        exitCode: 1,
        stdout: [
            '[ERROR]',
            '  - spec_lock.md slide count mismatch with design_spec.md (expected 8, found 7)',
            '  - spec_lock.md ## typography is missing field font_family',
            '  - spec_lock.md contains unresolved TODO placeholder in palette'
        ].join('\n')
    };
    const details = projectValidationDetails(result);
    assert.equal(details.length, 3);
    assert.match(details.join('；'), /页数定义不一致/);
    assert.match(details.join('；'), /typography/);
    assert.match(details.join('；'), /占位符/);
    const progress = createInspectionProgress([]);
    for (let i = 1; i <= 4; i++) {
        progress.evaluate([{ action: 'read_runtime', path: `references/doc-${i}.md` }],
            [{ action: 'read_runtime', result: { path: `references/doc-${i}.md`, text: '正文', offset: 0, nextOffset: null } }]);
    }
    assert.match(progress.guidance(), /停止逐轮单篇通读参考文档/);
});
