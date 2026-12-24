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

const emptyImageTable = '## VIII. Image Resource List\n| Filename | Image pattern | Crop Policy | Acquire Via |\n| --- | --- | --- | --- |\n| none | none | | |\n';
const imageFailure = { exitCode: 1, stdout: "  Errors (2):\n    [planned_image_invalid_crop_policy] none has invalid Design Spec VIII Crop Policy ''; use adaptive or no-crop.\n    [planned_image_invalid_acquisition] none has invalid Acquire Via ''." };

test('自主制稿保留正文和图片，修正标识与相近字号，保留明确的大标题层次', () => {
    const { state } = scenario(1);
    const action = write(1);
    state.projectPreparation = { sizes: [24, 32, 44] };
    action.text = action.text.replace('<g id="heading">', '<rect data-pptx-role="background" width="1280" height="720"/><g id="heading">')
        .replace('font-size="44"', 'font-size="45px"')
        .replace('</svg>', '<image href="images/logo.png"/><text x="80" y="500" font-size="68">大标题</text></svg>');
    require('../server/services/presentations/master/autonomous-production').prepareSource(state, action);
    assert.match(action.text, /id="background-1"/u);
    assert.match(action.text, /font-size="44"/u);
    assert.match(action.text, /font-size="68"/u);
    assert.match(action.text, /href="images\/logo.png"/u);
    assert.doesNotThrow(() => requirePageSource(state, action));
});

test('旧执行器写入前合回同一要点的相邻行，禁止跨组、跨列、隐藏和拼数', () => {
    const { prepareSource } = require('../server/services/presentations/master/autonomous-production');
    const { inspectPageSource } = require('../server/services/presentations/master/authoring-pages');
    const { extractSvg } = require('../server/services/presentations/master/outline-ai-page-author');
    const { state } = scenario(1);
    const line = (y, text, x = 90) => `<text x="${x}" y="${y}" font-size="24" fill="#17324D">${text}</text>`;
    const check = (first, next, separator = '', target = '设备记录分散，复核耗时') => {
        const action = write(1);
        action.text = action.text.replace('</svg>', '<g>' + first + separator + next + '</g></svg>');
        const page = { title: '标题1', values: [], keyPoints: [target] };
        recordDraftPlan(state, { project, summary: '汇报', pages: [page] });
        const precision = extractSvg({ svg: action.text }, { page: 1, id: 'p1' }, {
            singleTextObject: true, contract: { title: page.title, values: [{ text: target }] }
        });
        prepareSource(state, action);
        return [precision, action.text].map(text => inspectPageSource(text, page).missingValues);
    };
    const first = line(210, '设备记录分散，'), second = line(246, '复核耗时');
    assert.deepEqual(check(first, second), [[], []]);
    assert.deepEqual(check(first, second, '</g><g>'), [[1], [1]]);
    assert.deepEqual(check(first, line(246, '复核耗时', 640)), [[1], [1]]);
    assert.deepEqual(check(first, second.replace('<text ', '<text visibility="hidden" ')), [[1], [1]]);
    assert.deepEqual(check(line(210, '总额 1'), line(246, '50 万元'), '', '总额 150 万元'), [[1], [1]]);
});

test('图片清单只归一明确空行，不删除真实图片、用户说明与其它章节', () => {
    const clean = text => repairSpecText('design_spec.md', text, 1);
    assert.equal(clean(emptyImageTable + '## IX. Content Outline\n'), '## VIII. Image Resource List\n无。\n## IX. Content Outline\n');
    for (const row of ['| cover.jpg | hero | | |', '| none | 指定插画 | | |', '| none | none | | user |']) {
        const real = emptyImageTable.replace('| none | none | | |', row);
        assert.equal(clean(real), real);
    }
    assert.equal(clean('## III. Visual Theme\n| none | none | | |'), '## III. Visual Theme\n| none | none | | |');
    const { normalizeImageResources } = require('../server/services/presentations/master/project-image-resources');
    assert.throws(() => normalizeImageResources(emptyImageTable.replace('none', 'hero.jpg'), { preflight: true }),
        { code: 'PPT_MASTER_PROJECT_SPEC_REVIEW_REQUIRED' });
    assert.equal(clean(emptyImageTable.replace('| none | none | | |', '| none | — | — | — |')), '## VIII. Image Resource List\n无。\n');
});

test('旧检查点锁定的无图占位表仅由宿主按原摘要修复，复检前不可交付，修复不重画已通过页', async () => {
    const sample = scenario(2);
    const { state, turns, actions, deps } = sample;
    const old = fixture.spec().replace(/## VIII\.[\s\S]*?(?=## IX\.)/u, emptyImageTable);
    const { execute } = deps;
    turns.push({ actions: [write(1), write(2)] });
    let locked, checks = 0;
    deps.execute = async (...args) => {
        const op = args[2];
        if (op.tool === 'check_svg' && op.args.includes('final')) {
            checks++;
            if (checks === 1) {
                locked = globalThis.structuredClone(state);
                throw new Error('模拟工作区中断');
            }
            if (checks === 2) return imageFailure;
        }
        if (op.action === 'read') return { path: op.path, offset: 0, nextOffset: null, text: old };
        return execute(...args);
    };
    await assert.rejects(sample.run());
    const prep = locked.projectPreparation;
    prep.files['design_spec.md'] = digest(old);
    prep.validation.signature = locked.authoringPages.lock = Object.values(prep.files).join(':');
    locked.authoringPages.finishBlocked = true;
    locked.failedChecks = [{ action: 'run', tool: 'check_svg', args: [project, '--canonical-authoring', '--stage', 'final', '--json'] }];
    locked.steps = locked.request.maxSteps;
    const changed = globalThis.structuredClone(locked);
    changed.authoringPages.imageRepair = { from: digest(old) };
    await assert.rejects(drive({ id: 1 }, 'test', changed, hooks, {
        ...deps, execute: async (_user, _id, op) => {
            assert.equal(op.action, 'read');
            return { path: op.path, offset: 0, nextOffset: null, text: old + '工作区已变化' };
        }
    }), { code: 'PPT_MASTER_PROJECT_SPEC_REVIEW_REQUIRED' });
    actions.length = 0;
    const result = await drive({ id: 1 }, 'test', locked, hooks, deps);
    assert.equal(result.receipt.packageCheck.checkedPages, 2);
    assert.equal(checks, 3);
    assert.deepEqual(actions.filter(a => a.action === 'write').map(a => a.path), ['report/design_spec.md']);
    assert.ok(actions.some(a => a.tool === 'project' && a.args[0] === 'validate'));
    assert.equal(locked.authoringPages.lock, locked.projectPreparation.validation.signature);
    assert.equal(locked.failedChecks, undefined);
});

test('已覆盖范围重新切片不算进展，相同的整稿错误穿插读取仍须暂停', () => {
    const progress = require('../server/services/presentations/master/inspection-progress').createInspectionProgress([]);
    const read = (offset, length) => progress.evaluate([{ action: 'read', path: 'report/design_spec.md', offset }],
        [{ action: 'read', result: { offset, nextOffset: offset + length, text: '文'.repeat(length) } }]);
    assert.ok(read(0, 500).progressed);
    assert.equal(read(100, 120).progressed, false);
    assert.ok(read(450, 100).progressed);
    assert.equal(read(350, 200).progressed, false);
    const final = { action: 'run', tool: 'check_svg', args: [project, '--canonical-authoring', '--stage', 'final', '--json'] };
    for (let i = 0; i < 3; i++) {
        progress.evaluate([final], [{ action: 'run', result: imageFailure, error: '整稿检查失败' }]);
        read(550 + 100 * i, 100);
        assert.equal(progress.failed(), i === 2);
    }
});

test('正文中的技术标识、已核实数字和未核实数字分流，保留原始引用与否定语境', async () => {
    const current = () => ({ request: { operation: 'generate', profile: 'default', draftFirst: true, pageCount: 1, requireOutlineContent: true },
        review: { approvals: {} }, managedProject: project });
    const quote = '营业收入120万元。';
    const claim = { text: '营业收入120万元', source: { path: 'instruction', quote } };
    const check = (keyPoints, values = [], source = quote, state = current()) => normalizeStage({ stage: 'design', plan: {
        project, summary: '经营汇报', pages: [{ title: '方案', keyPoints, values }] } }, state, async () => source);
    const points = ['兼容 Windows 11 和 Office 365', '支持 Python 3.11 和 Node.js 22', '采用16:9宽屏布局',
        '服务层采用 .NET 10 WebAPI', '两项均不含施工与税费'];
    const normalized = await check([...points, claim.text], [claim]);
    assert.deepEqual(normalized.plan.pages[0], { title: '方案', keyPoints: points, values: [claim] });
    assert.deepEqual((await check([claim.text])).plan.pages[0].values, [claim]);
    const ambiguous = current();
    ambiguous.request.inputFiles = [{ kind: 'text', path: 'inputs/material-1.md' }];
    await assert.rejects(check([claim.text], [], quote, ambiguous), err => err.citationIssues?.[0]?.text === claim.text);
    for (const text of ['Windows 11 台', '支持 Python 3.11，累计节约20万元', '营业收入120万元', '客户比例16:9',
        '.NET 10 万元', '.NET 10 服务已部署 5 台', '两项均不含税费 5 万元', '两项均已通过']) {
        await assert.rejects(check(['定性说明', text], [], '计划营业收入120万元。'), err => {
            assert.equal(err.citationIssues[0].page, 1);
            assert.equal(err.citationIssues[0].text, text);
            assert.deepEqual(err.citationDraft.plan.pages[0].keyPoints, ['定性说明']);
            return true;
        });
    }
});

function layoutScenario(profile = 'default') {
    const sample = scenario(3, profile);
    const { state, deps, turns } = sample;
    Object.assign(state.request, { title: '项目说明', modelId: 'fixture', productionProfile: { minimumBodyFontPt: 18 },
        pageStrategy: profile === 'quick' ? 'components' : 'precision', requireOutlineContent: true });
    state.engine.status = 'ready';
    state.review.approvals = {};
    const pages = ['实施方案', '试点范围', '推广目标'].map(title => ({ title, keyPoints: ['核对范围', '保留记录'], layout: 'grid', values: [] }));
    turns.length = 0;
    turns.push({ planPages: { offset: 0, project, summary: '项目说明', pages } });
    const execute = deps.execute;
    deps.execute = async (...args) => {
        const result = await execute(...args);
        if (result.packageCheck) result.packageCheck.checkedValues = 6;
        return result;
    };
    return sample;
}

test('自主精排忽略组件捷径，首页两次残缺只保底该页，重排沿用视觉方案和其余页', async () => {
    const { state, deps, actions, run } = layoutScenario();
    const original = deps.callModel, attempts = [];
    let plans = 0, broken = true;
    deps.callModel = async (model, messages, options) => {
        if (!state.outline) return original(model, messages, options);
        const input = JSON.parse(messages[1].content);
        if (input.outlinePages) {
            plans++;
            return { themeName: '深青', palette: { bg: '#F3F7F5', text: '#17324D', primary: '#104B48', accent: '#843C19' },
                pageBlueprints: input.outlinePages.map(({ page }) => ({ page, layout: 'grid' })) };
        }
        const number = input.page.page;
        attempts.push(number);
        if (number === 1 && broken) return { svg: '<svg>' };
        const render = await require('../server/services/presentations/master/outline-layout').createPageRenderer(state.outlineProduction.design);
        return { svg: render(state.outline.pages[number - 1], 0, 'grid') };
    };
    await run();
    const { outlineProgress, retryOutlinePage } = require('../server/services/presentations/master/outline-production');
    assert.equal(plans, 1);
    assert.deepEqual(attempts, [1, 1, 2, 3]);
    assert.deepEqual(outlineProgress(state).map(page => page.renderMode), ['fallback', 'ai', 'ai']);
    assert.ok(outlineProgress(state)[0].fallbackReason);
    const rounds = usageDiagnosticsView(state);
    assert.equal(rounds.filter(item => item.visualPlan).length, 1);
    assert.equal(rounds.filter(item => item.precisionPage === 1 && item.pageRejected).length, 2);
    assert.equal(rounds.at(-1).cumulativeTokens, state.usedTokens);
    const boundary = actions.length;
    broken = false;
    retryOutlinePage(state, 1);
    await run();
    assert.equal(plans, 1);
    assert.deepEqual(attempts.slice(4), [1]);
    assert.deepEqual(actions.slice(boundary).filter(a => a.action === 'write' && a.path.endsWith('.svg')).map(a => a.path), [path(1)]);
    assert.ok(outlineProgress(state).every(page => page.renderMode === 'ai'));
});

test('密集首页在侧栏放不下时改用通栏，折行同时满足字体度量和导出字宽', async () => {
    const { designFromSpec, createPageRenderer } = require('../server/services/presentations/master/outline-layout');
    const { paletteFor } = require('../server/services/presentations/master/outline-visual-contract');
    const { estimateWidth } = require('../server/services/presentations/master/outline-ai-svg-readability-normalizer');
    const { parse } = require('../server/services/presentations/presentation-pptx-xml');
    const base = designFromSpec('', 'master-style-solution-proposal');
    const palette = paletteFor(base, base.palette);
    const page = { id: 'slide_01', page: 1, title: '服务升级：从人工登记到数据+智能双驱动', points: [
        '试点于2025年3月5日采用"边试用、边改进"方式，已在2025年9月完成首轮验收',
        '需求登记、进度查询、材料核对、反馈跟踪四项核心服务功能已投入试点使用',
        '面向服务大厅与线上办事场景，建设统一服务平台',
        '构建业务功能、智能服务、基础管理三大能力板块',
        '打造信息汇聚-业务办理-智能分析-闭环反馈-质量管理一体化体系',
        '四项核心服务功能已投入试点，其余功能已完成建设'
    ] };
    for (const minimumBodyFontPt of [18, 20]) {
        const render = await createPageRenderer({ ...base, ...palette, palette, componentLayoutVersion: 2,
            productionProfile: { minimumBodyFontPt } });
        for (const variant of [0, 1, 2]) {
            const doc = parse(render(page, variant, 'template'));
            if (!variant) assert.match(doc.documentElement.getAttribute('data-outline-composition'), /^opening(-columns)?$/u);
            for (const [index, point] of page.points.entries()) {
                const group = doc.getElementById('point-' + (index + 1));
                assert.equal(group.textContent, point);
                const width = Number(group.getAttribute('data-pptx-bounds').split(' ')[2]);
                const text = group.getElementsByTagName('text')[0];
                const size = Number(text.getAttribute('font-size'));
                assert.ok(size * 0.75 >= minimumBodyFontPt);
                const spans = Array.from(text.getElementsByTagName('tspan'));
                for (const line of spans.length ? spans : [text]) assert.ok(estimateWidth(line.textContent, size) <= width);
            }
        }
        assert.throws(() => render({ ...page, points: Array(20).fill('正文'.repeat(60)) }, 2, 'template'),
            { code: 'PPT_MASTER_OUTLINE_LAYOUT_OVERFLOW' });
    }
});

test('自主保底遇到模块越界后重折行，已耗尽的旧检查点只允许一次单页程序修复', async () => {
    const { outlineProgress, retryOutlinePage } = require('../server/services/presentations/master/outline-production');
    const { state, actions, deps, turns, run } = layoutScenario();
    const points = [
        '项目建设期间同步收集各地使用反馈，按计划调整页面并核对需求清单',
        '需求登记、进度查询、材料核对、反馈跟踪等核心服务功能已投入试点使用',
        '面向服务大厅与线上办事场景，建设统一服务平台',
        '构建业务功能、智能服务、基础管理等能力板块',
        '梳理信息汇聚-业务办理-智能分析-闭环反馈-质量管理一体化体系',
        '按工作流程明确责任和验收标准并持续跟进问题'
    ];
    turns[0].planPages.pages[0].keyPoints = points;
    deps.planVisualSystem = null;
    deps.authorPage = async ({ page, design }) => {
        if (page.page === 1) return '<svg xmlns="http://www.w3.org/2000/svg"><text>未确认的候选稿' + state.steps + '</text></svg>';
        const render = await require('../server/services/presentations/master/outline-layout').createPageRenderer(design);
        return render(page, 0, 'grid');
    };
    const execute = deps.execute;
    let rejected = 0;
    deps.execute = async (...args) => {
        const action = args[2];
        if (action.tool === 'check_svg' && action.args.includes(path(1)) && rejected++ < 2) {
            return { exitCode: 1, stdout: '[ERROR] P01.svg - Failed\n  [ERROR] text exceeds point-1 data-pptx-bounds on the horizontal axis\n' };
        }
        const result = await execute(...args);
        if (result.packageCheck) result.packageCheck.checkedValues = 10;
        return result;
    };
    await run();
    const first = state.outlineProduction.pages[0];
    assert.equal(first.renderMode, 'fallback');
    assert.equal(first.aiAttempts, 3);
    const writes = actions.filter(action => action.path === path(1)).map(action => action.text);
    assert.equal(new Set(writes).size, 3);
    assert.match(writes[1], /data-outline-composition="opening-split"/u);
    assert.match(writes[2], /data-outline-composition="opening"/u);

    // 第六次用完自动检查，单页重试仅剩一次模型调用和一次保底。
    first.status = 'needs_attention';
    delete first.renderMode;
    retryOutlinePage(state, 1);
    await run();
    assert.equal(first.attempts, 8);
    assert.equal(first.aiAttempts, 4);
    assert.equal(actions.findLast(action => action.path === path(1)).text, writes[2]);

    // 模拟旧版将最后一次保底浪费在首档，且未保存重折行标记的检查点。
    first.status = 'needs_attention';
    first.failures = [{ code: 'PPT_MASTER_OUTLINE_LAYOUT_OVERFLOW', run: 8 }];
    delete first.renderMode;
    first.componentReflow = false;
    const priorOverflow = { code: 'PPT_MASTER_OUTLINE_PAGE_LAYOUT', message: '页面版式未通过矢量检查。文字超出页面模块边界', run: 6 };
    first.failures.unshift(priorOverflow);
    assert.equal(outlineProgress(state)[0].canRetry, false);
    delete first.componentReflow;
    first.failures.shift();
    assert.equal(outlineProgress(state)[0].canRetry, false);
    first.failures.unshift(priorOverflow);
    assert.equal(outlineProgress(state)[0].canRetry, true);
    const boundary = actions.length, steps = state.steps;
    deps.authorPage = async () => assert.fail('旧页重排不应再次请求模型');
    retryOutlinePage(state, 1);
    await run();
    assert.equal(state.steps, steps + 1);
    assert.equal(first.attempts, 9);
    assert.equal(first.aiAttempts, 4);
    assert.equal(first.renderMode, 'fallback');
    assert.deepEqual(actions.slice(boundary).filter(action => action.path?.endsWith('.svg')).map(action => action.path), [path(1)]);
    assert.ok(state.deliveryReceipt);
    first.status = 'needs_attention';
    assert.equal(outlineProgress(state)[0].canRetry, false);
    assert.throws(() => retryOutlinePage(state, 1), { code: 'PPT_MASTER_OUTLINE_PAGE_RETRY_UNAVAILABLE' });
});

test('自主精排的预算与鉴权错误暂停整稿，已通过页不改写，分批诊断不暴露原始回复', async () => {
    const { state, actions, deps, turns, run } = layoutScenario();
    turns.unshift({ planPages: { offset: 1, pages: [{ title: '错误批次的原始内容' }] } });
    deps.concurrency = 1;
    const original = deps.callModel;
    deps.callModel = async (model, messages, options) => {
        if (!state.outline) return original(model, messages, options);
        const input = JSON.parse(messages[1].content);
        if (input.outlinePages) return { themeName: '项目说明', palette: input.selectedTemplate.fallbackPalette };
        if (input.page.page === 2) throw Object.assign(new Error('鉴权失败'), { status: 401 });
        const render = await require('../server/services/presentations/master/outline-layout').createPageRenderer(state.outlineProduction.design);
        return { svg: render(state.outline.pages[0], 0, 'grid') };
    };
    await assert.rejects(run(), { code: 'PPT_MASTER_MODEL_AUTH' });
    const diagnostics = usageDiagnosticsView(state);
    assert.equal(diagnostics[0].batchIssue, 'range');
    assert.ok(!JSON.stringify(diagnostics).includes('错误批次的原始内容'));
    assert.equal(diagnostics.at(-1).errorCode, 'PPT_MASTER_MODEL_AUTH');
    assert.equal(state.outlineProduction.pages[0].renderMode, 'ai');
    assert.equal(state.outlineProduction.pages[1].status, 'pending');
    state.request.tokenBudget = state.usedTokens;
    await assert.rejects(run(), { code: 'PPT_MASTER_BUDGET_EXHAUSTED' });
    assert.deepEqual(actions.filter(a => a.path?.endsWith('.svg')).map(a => a.path), [path(1)]);
    assert.ok(!actions.some(a => a.tool === 'export'));
});

test('快速初稿只调用模型收集清单，使用快速校验和导出，不写规范锁', async () => {
    const { state, actions, views, run } = layoutScenario('quick');
    await run();
    assert.equal(views.length, 1);
    assert.ok(state.outlineProduction.pages.every(page => page.renderMode === 'structured' && !page.aiAttempts));
    assert.ok(!actions.some(a => a.tool === 'finalize' || a.path?.endsWith('spec_lock.md')));
    assert.ok(actions.filter(a => ['check_svg', 'export'].includes(a.tool)).every(a => a.args.includes('--quick-generate')));
});

test('已选模板的八页分批清单仅补缺失正文，自动编制规范、排版、逐页核验并保留全部讲稿', async () => {
    const { state, actions, turns, views, run, deps } = scenario(8);
    state.request.requireOutlineContent = true;
    state.request.template = { id: 'master-style-solution-proposal', type: 'runtime' };
    state.templateSpec = { id: state.request.template.id, text: '模板', digest: digest('模板'), path: 'templates/test' };
    state.installedTemplateProject = project;
    state.review.approvals = {};
    const pages = Array.from({ length: 8 }, (_, i) => ({ title: '标题' + (i + 1), keyPoints: i === 5 ? [] : ['核对交付成果'],
        layout: i % 2 ? 'linear' : 'split', values: [] }));
    turns.length = 0;
    turns.push({ planPages: { offset: 0, project, summary: '工作进展', pages: pages.slice(0, 4) } },
        { planPages: { offset: 4, pages: pages.slice(4) } }, { repairBody: [{ page: 6, keyPoints: ['补齐后再核对'] }] });
    const execute = deps.execute;
    deps.execute = async (...args) => {
        const result = await execute(...args);
        if (args[2].action === 'deliver') {
            result.packageCheck.templateSpecDigest = state.templateSpec.digest;
            result.packageCheck.checkedValues = 8;
        }
        return result;
    };
    const result = await run();
    assert.equal(views.length, 3);
    assert.match(views.at(-1)[0].content, /repairBody/u);
    assert.equal(state.productionStats.componentPages, 8);
    assert.equal(state.projectPreparation.components.design.componentLayoutVersion, 2);
    assert.equal(actions.filter(a => a.tool === 'project').length, 1);
    assert.equal(actions.filter(a => a.path?.includes('/notes/')).length, 8);
    assert.equal(actions.filter(a => a.tool === 'check_svg').length, 9);
    assert.ok(actions.some(a => a.path?.endsWith('slide_06.svg') && a.text.includes('补齐后再核对')));
    assert.equal(result.receipt.packageCheck.checkedValues, 8);
    const { componentOutline, retryComponentOverflow } = require('../server/services/presentations/master/component-production');
    assert.deepEqual(componentOutline(state).pages[5].points, ['补齐后再核对']);
    assert.equal(componentOutline(state).visualReviewVersion, 1);
    assert.deepEqual(componentOutline(state).componentPalette, state.projectPreparation.components.design.palette);
    const overflow = { componentOverflow: true, pageNumber: 6 };
    const before = globalThis.structuredClone(state.authoringPages.proofs);
    assert.ok(retryComponentOverflow(state, overflow));
    assert.equal(state.deliveryReceipt, undefined);
    assert.equal(state.lastExport, undefined);
    const boundary = actions.length;
    await run();
    const replay = actions.slice(boundary);
    assert.deepEqual(replay.filter(a => a.action === 'write' && a.path.endsWith('.svg')).map(a => a.path), ['report/svg_output/slide_06.svg']);
    assert.equal(replay.filter(a => a.tool === 'check_svg').length, 2);
    assert.equal(replay.filter(a => a.tool === 'export').length, 1);
    assert.deepEqual(state.authoringPages.proofs[5], before[5]);
    assert.equal(retryComponentOverflow(state, overflow), false);
    assert.ok(componentOutline(state));
    state.authoringPages.proofs[6].digest = digest('已替换');
    assert.equal(componentOutline(state), undefined);
});

test('已保存的纯文字清单可在不调用模型的情况下恢复测算条件、按方案分组的表格和重复改写', async () => {
    const path = 'inputs/material-1.md';
    const scope = '以下预算按单个园区约 150 台终端测算。';
    const requirement = '若采用集中部署，建议预留至 6 周，以完成联调。';
    const time = '这样在人员配置齐备、现场配合顺畅的情况下，可将完整建设周期控制在约 4 周。';
    const row = '| **设备合计** | 含备件预留 | **16.50 万元** |';
    const caveat = '设备价格仅为参考价，最终以采购询价为准。';
    const source = [scope + caveat, '### 1. 方案甲：集中部署', '| 设备项 | 说明 | 小计 |', '| --- | --- | --- |', row, time, requirement].join('\n');
    const value = (text, quote) => ({ text, ...(quote ? { source: { path, quote } } : {}) });
    const pages = [
        { title: '建设范围', layout: 'template', values: [value('按单个园区约 150 台终端测算', scope), value('按约150台终端测算，价格仅为参考价')] },
        { title: '预算对比', layout: 'split', values: [value('16.50 万元', row), value('方案甲集中部署，设备合计16.50万元')] },
        { title: '实施计划', layout: 'steps', values: [value('建议预留至 6 周', requirement), value('可将完整建设周期控制在约 4 周', time),
            value('人员配置齐备且现场配合顺畅时，完整建设周期可控制在约 4 周')] }
    ];
    for (const resume of [true, false]) {
        const { state, deps, run, turns, views } = scenario(3);
        state.review.approvals = {};
        state.request.template = { id: 'master-style-solution-proposal', type: 'runtime' };
        state.templateSpec = { id: state.request.template.id, text: '模板', digest: digest('模板'), path: 'templates/test' };
        state.installedTemplateProject = project;
        Object.assign(state.request, { requireOutlineContent: true, inputFiles: [{ path, kind: 'text' }], materials: [{ path, digest: digest(source) }] });
        const batches = [{ planPages: { offset: 0, project, summary: '建设说明', pages: pages.slice(0, 1) } },
            { planPages: { offset: 1, pages: pages.slice(1) } }];
        turns.length = 0;
        if (resume) {
            state.planBatch = (await validateTurn(batches[0], state, async () => source)).planBatch;
            await assert.rejects(validateTurn(batches[1], state, async () => source), failure => {
                state.citationDraft = failure.citationDraft;
                state.citationRepair = failure.citationIssues;
                state.citationFacts = failure.citationFacts;
                return state.citationRepair.length === 6 && state.citationRepair.some(issue =>
                    issue.page === 3 && issue.item === 2 && issue.reason.includes('原文口径'));
            });
            delete state.planBatch;
            state.savedSourcesOnly = true;
            state.usedTokens = 54321;
            deps.resolveModel = async () => assert.fail('不应请求制作模型');
        } else turns.push(...batches);
        deps.inputBuffer = async () => Buffer.from(source);
        const execute = deps.execute;
        deps.execute = async (...args) => {
            const result = await execute(...args);
            if (args[2].action === 'deliver') {
                result.packageCheck.templateSpecDigest = state.templateSpec.digest;
                result.packageCheck.checkedValues = 6;
            }
            return result;
        };
        await run();
        assert.equal(views.length, resume ? 0 : 2);
        if (resume) assert.equal(state.usedTokens, 54321);
        const checklist = exportReview(state, project).checklist;
        assert.deepEqual(checklist.map(item => item[1]), [[scope.slice(0, -1), caveat.slice(0, -1)], ['方案甲：集中部署', '设备合计 含备件预留 16.50 万元'],
            [requirement.slice(0, -1), time.slice(0, -1)]]);
        assert.equal(state.restoredCitations.length, 6);
        assert.deepEqual(state.draftCitationIssues, []);
    }
});

test('原材料复核拒绝错误主体、重复出处、改动过的快照和不同方案的同额数据', async () => {
    const { recoverCitations } = require('../server/services/presentations/master/citation-recovery');
    const path = 'inputs/material-1.md', quote = '| 设备合计 | 备件 | 15 万元 |';
    const source = '### 方案甲：集中采购\n' + quote;
    const { state } = scenario(1);
    state.review.approvals = {};
    Object.assign(state.request, { template: { type: 'runtime', id: 'master-style-solution-proposal' }, requireOutlineContent: true,
        inputFiles: [{ path, kind: 'text' }], materials: [{ path, digest: digest(source) }] });
    function recover(text, raw = source) {
        const page = { title: '投资预算', layout: 'split', values: [{ text: '15 万元', source: { path, quote } }, { text }] };
        const failure = { citationDraft: { stage: 'design', plan: { project, pages: [page] } }, citationIssues: [{ page: 1, item: 2, text }] };
        return recoverCitations(state, failure, async () => raw);
    }
    const match = '方案甲集中采购，设备合计15万元';
    for (const value of ['方案乙设备合计15万元', '方案甲材料合计15万元', '方案甲设备合计15亿元', '方案甲设备合计15万元，另加3万元']) {
        assert.equal(await recover(value), null);
    }
    await assert.rejects(recover(match, source + '。'), { code: 'PPT_MASTER_INPUT_CHANGED' });
    const duplicate = source + '\n### 方案乙：分批采购\n' + quote;
    state.request.materials[0].digest = digest(duplicate);
    assert.equal(await recover(match, duplicate), null);
});

test('旧检查点的版本号、范围说明、周计划和分方案预算可一起复核，按原表拆回阶段且不追加模型调用', async () => {
    const { canRecheckDraft } = require('../server/services/presentations/master/citation-recovery');
    const { state, run, deps, views } = scenario(3);
    const path = 'inputs/material-1.md';
    const duration = '**投入充足时可按 6 周试点；正式交付建议预留 9-10 周。**';
    const total = '| **设备合计** | 含备件 | **16.50 万元** |';
    const phases = ['需求确认', '基础部署', '终端联调', '检索验证', '报表开发', '业务规则配置', '交接培训'];
    const weeks = ['1', '2-3', '3-4', '4-5', '5-6', '7-8', '9'];
    const rows = phases.map((name, index) => '| ' + name + ' | 第 ' + weeks[index] + ' 周 | ' + (index === 5 ? '完成阈值校准' : '复核记录') + ' |');
    const raw = ['### 方案甲：统一采购', total, '### 实施计划', duration, '', '| 阶段 | 周期 | 主要任务 |', '| --- | --- | --- |', ...rows].join('\n');
    const cited = (text, quote) => ({ text, source: { path, quote } });
    const pages = [
        { title: '技术架构', layout: 'template', values: [{ text: '采用 .NET 10 WebAPI' }] },
        { title: '分阶段实施', layout: 'steps', values: [cited('投入充足时可按 6 周试点', duration), cited('正式交付建议预留 9-10 周', duration),
            ...['第 1 周确认需求', '第 2 至 4 周完成基础部署和终端联调', '第 4 至 6 周完成检索验证和报表开发',
                '第 7 至 8 周配置业务规则', '第 9 周交接培训'].map(text => ({ text }))] },
        { title: '采购口径', layout: 'split', values: [cited('16.50 万元', total), { text: '方案甲统一采购，设备合计16.50万元' },
            { text: '两项均不含施工与税费' }] }
    ];
    state.review.approvals = {};
    state.request.template = { id: 'master-style-solution-proposal', type: 'runtime' };
    state.templateSpec = { id: state.request.template.id, text: '模板', digest: digest('模板'), path: 'templates/test' };
    state.installedTemplateProject = project;
    Object.assign(state.request, { pageStrategy: 'precision', requireOutlineContent: true,
        inputFiles: [{ path, kind: 'text' }], materials: [{ path, digest: digest(raw) }] });
    state.savedSourcesOnly = state.savedRecheckFailed = true;
    state.citationDraft = { kind: 'confirmation', question: '登记页面清单', stage: 'design', plan: { project, summary: '建设说明', pages } };
    state.citationRepair = pages.flatMap((page, index) => page.values.flatMap(({ text, source }, item) => source ? []
        : [{ page: index + 1, item: item + 1, title: page.title, text, path: '' }]));
    state.citationFacts = state.citationRepair.map(issue => ({ ...issue, key: digest(JSON.stringify([issue.text.replace(/\s/gu, '').normalize('NFKC')])) }));
    assert.equal(canRecheckDraft(state), true);
    deps.inputBuffer = async () => Buffer.from(raw);
    deps.resolveModel = async () => assert.fail('空白续作不应调用模型');
    const execute = deps.execute;
    deps.execute = async (...args) => {
        const result = await execute(...args);
        if (args[2].action === 'deliver') {
            result.packageCheck.templateSpecDigest = state.templateSpec.digest;
            result.packageCheck.checkedValues = 12;
        }
        return result;
    };
    await run();
    assert.equal(views.length, 0);
    assert.deepEqual(exportReview(state, project).checklist.map(item => item[1]), [
        ['采用 .NET 10 WebAPI'], [duration.slice(2, -3), ...phases.map((name, index) => name + ' 第 ' + weeks[index] + ' 周')],
        ['方案甲：统一采购', '设备合计 含备件 16.50 万元', '两项均不含施工与税费']
    ]);
    assert.deepEqual(state.review.approvals.design.plan.pages[1].values.slice(1).map(v => v.source.quote), rows);
    assert.deepEqual(state.draftCitationIssues, []);
});

test('周计划不接受同周异事、周期缺口、歧义来源、条件遗漏或完成断言', () => {
    const { restoreSchedule } = require('../server/services/presentations/master/citation-schedule');
    const { sourceLineContexts } = require('../server/services/presentations/master/outline-evidence-context');
    const table = '| 阶段 | 周期 | 任务 |\n| --- | --- | --- |\n| 现场部署 | 第 1-2 周 | 安装 |\n| 终端联调 | 第 3-4 周 | 联调 |';
    const text = '第 1 至 4 周现场部署与终端联调';
    const restore = (raw, claim = text) => restoreSchedule(new Map([['inputs/material-1.md', sourceLineContexts(raw)]]), [{ text: claim }]);
    assert.equal(restore(table).groups[0].values.length, 2);
    for (const raw of [table + '\n\n' + table, table.replace('现场部署', '仓库部署'), table.replace('3-4', '4'),
        table.replace('3-4', '3-5'), table.replace('安装', '若已批准'), table.replace('安装', '待确认'),
        table.replace('任务', '适用条件'), table.replace('3-4 周', '3-4 月'), table + '\n| 交接 | 第 5 周 | 演练 |']) {
        assert.equal(restore(raw), null);
    }
    for (const claim of [text + '已完成', text + '，节省 5 万元', text.replace('4 周', '5 周')]) {
        assert.equal(restore(table, claim), null);
    }
});

test('空白续作只保留本轮复核成功的替换，缺少依据的条目按新项号暂停且不再重复空跑', async () => {
    const { canRecheckDraft } = require('../server/services/presentations/master/citation-recovery');
    const { state, deps, run, views } = scenario(1);
    const path = 'inputs/material-1.md';
    const raw = '| 阶段 | 周期 |\n| --- | --- |\n| 环境部署 | 第 1 周 |\n| 终端测试 | 第 2 周 |';
    const values = [{ text: '第 1 至 2 周环境部署与终端测试' }, { text: '新增订单 123 笔' }];
    const page = { title: '试点安排', layout: 'steps', values };
    state.review.approvals = {};
    Object.assign(state.request, { requireOutlineContent: true, template: { type: 'runtime', id: 'master-style-solution-proposal' },
        inputFiles: [{ path, kind: 'text' }], materials: [{ path, digest: digest(raw) }] });
    state.templateSpec = { id: state.request.template.id, text: '模板', digest: digest('模板'), path: 'templates/test' };
    state.installedTemplateProject = project;
    state.savedSourcesOnly = true;
    const requestInput = { kind: 'confirmation', stage: 'design', question: '登记页面清单', plan: { project, summary: '安排', pages: [page] } };
    await assert.rejects(validateTurn({ requestInput }, state, async () => raw), failure => {
        state.citationDraft = failure.citationDraft;
        state.citationRepair = failure.citationIssues;
        state.citationFacts = failure.citationFacts;
        return state.citationRepair.length === 2;
    });
    deps.inputBuffer = async () => Buffer.from(raw);
    await assert.rejects(run(), { code: 'PPT_MASTER_CITATION_REVIEW_REQUIRED' });
    assert.equal(views.length, 0);
    assert.equal(state.citationRepair.length, 1);
    assert.equal(state.citationRepair[0].item, 3);
    assert.equal(state.citationFacts[0].text, values[1].text);
    assert.equal(state.citationDraft.plan.pages[0].values[1].source.quote, '| 终端测试 | 第 2 周 |');
    assert.equal(canRecheckDraft(state), false);
    assert.equal(state.review.approvals.design, undefined);
});

function textDraft(pages, raw, profile = 'default') {
    const fixture = scenario(pages.length, profile);
    const { state, turns, deps } = fixture;
    const path = 'inputs/material-1.md';
    state.review.approvals = {};
    state.engine.status = 'ready';
    Object.assign(state.request, { title: '项目简报', pageStrategy: profile === 'quick' ? 'components' : 'precision',
        requireOutlineContent: true, template: null, inputFiles: [{ path, kind: 'text' }], materials: [{ path, digest: digest(raw) }] });
    turns.length = 0;
    turns.push({ planPages: { offset: 0, project, summary: '项目说明', pages: pages.slice(0, 1) } });
    if (pages.length > 1) turns.push({ planPages: { offset: 1, pages: pages.slice(1) } });
    deps.inputBuffer = async () => Buffer.from(raw);
    deps.planVisualSystem = null;
    deps.authorPage = async ({ page, design }) => {
        const render = await require('../server/services/presentations/master/outline-layout').createPageRenderer(design);
        return render(page, 0, pages[page.page - 1].layout);
    };
    const execute = deps.execute;
    deps.execute = async (...args) => {
        const result = await execute(...args);
        if (args[2].action === 'deliver') result.packageCheck.checkedValues = args[2].checklist.reduce((n, [, values]) => n + values.length, 0);
        return result;
    };
    return fixture;
}

test('自由设计和快速初稿分批齐页后从唯一原句补齐引文、测算口径和有条件的时间区间', async () => {
    const path = 'inputs/material-1.md';
    const scope = '以下预算按单个园区约 320 台终端测算。';
    const duration = '若场地就绪，交付周期为 12-15 天。';
    const raw = [scope, '复核说明。' + duration + '否则另行排期。', '服务费为 6 万元。'].join('\n');
    const pages = [
        { title: '预算依据', layout: 'grid', values: [
            { text: '预算按320台终端测算', source: { path, quote: '约 320 台终端' } }, { text: '服务费为6万元' }
        ] },
        { title: '交付安排', layout: 'linear', values: [{ text: '交付周期为 12-15 天', source: { path, quote: '交付周期为 12-15 天' } }] }
    ];
    for (const profile of ['default', 'quick']) {
        const { state, views, run } = textDraft(pages, raw, profile);
        await run();
        assert.equal(views.length, 2);
        assert.deepEqual(state.draftCitationIssues, []);
        assert.deepEqual(state.restoredCitations.map(item => item.line), [1, 3, 2]);
        const [budget, schedule] = state.review.approvals.design.plan.pages;
        assert.equal(budget.values[0].source.quote, scope);
        assert.deepEqual(budget.values[1].source, { path, quote: '服务费为 6 万元。' });
        assert.equal(schedule.values[0].source.quote, duration);
        assert.deepEqual(exportReview(state, project).checklist.map(([, items]) => items),
            [[scope.slice(0, -1), '服务费为6万元'], [duration.slice(0, -1)]]);
        assert.deepEqual(state.outlineProduction.pages.map(page => page.renderMode),
            pages.map(() => profile === 'quick' ? 'structured' : 'ai'), state.outlineProduction.pages.map(p => p.fallbackReason).join(' '));
    }
});

test('原稿复核可在正文满额时匹配唯一标题原句，不挤掉正文，不从另一个方案借用同额数据', async () => {
    const path = 'inputs/material-1.md';
    const title = '甲方服务费用为 15 万元';
    const raw = title + '。\n乙方服务费用为 15 万元。';
    const values = Array.from('甲乙丙丁戊己庚辛', name => ({ text: name + '组进度' }));
    const page = { title, layout: 'grid', values };
    const { state } = textDraft([page], raw);
    const check = async title => {
        const plan = { project, summary: '进展', pages: [{ ...page, title }] };
        const failure = await normalizeStage({ stage: 'design', plan }, state, async () => raw).catch(err => err);
        assert.equal(failure.citationIssues[0].titleClaim, true);
        return require('../server/services/presentations/master/citation-recovery').recoverCitations(state, failure, async () => raw);
    };
    const recovered = (await check(title)).requestInput.plan.pages[0];
    assert.deepEqual(recovered.titleSource, { path, quote: title + '。' });
    assert.deepEqual(recovered.values, values);
    assert.equal(await check('丙方服务费用为 15 万元'), null);
    assert.equal(await check('服务费用为 15 万元'), null);
});

test('原稿复核拒绝跨来源歧义、单位混用、区间变化、错配指标与已变化的快照', async () => {
    const { recoverCitations, canRecheckDraft } = require('../server/services/presentations/master/citation-recovery');
    const path = 'inputs/material-1.md', second = 'inputs/material-2.md';
    const raw = '若审批通过，采购周期为 15-18 天。\n已签合同 60 份。';
    const pages = [{ title: '交付说明', layout: 'grid', values: [] }];
    const { state } = textDraft(pages, raw);
    const check = async (text, quote) => {
        const values = [{ text, ...(quote ? { source: { path, quote } } : {}) }];
        const plan = { project, summary: '项目说明', pages: [{ ...pages[0], values }] };
        const failure = await normalizeStage({ stage: 'design', plan }, state, async () => raw).catch(err => err);
        assert.equal(failure.citationIssues.length, 1);
        assert.equal(canRecheckDraft(state, failure.citationDraft), false);
        assert.equal(await recoverCitations(state, failure, async () => raw), null);
    };
    for (const claim of ['采购周期为15-18周', '采购周期为15-19天', '采购周期为18天', '交付周期为15-18天', '采购周期已缩短到15-18天']) {
        await check(claim, '15-18 天');
    }
    state.request.inputFiles.push({ path: second, kind: 'text' });
    state.request.materials.push({ path: second, digest: digest(raw) });
    await check('已签合同60份');
    const stale = textDraft([{ ...pages[0], values: [{ text: '已签合同 60 份', source: { path, quote: '已签合同 60 份' } }] }], raw);
    stale.deps.inputBuffer = async () => Buffer.from(raw + '已变更');
    await assert.rejects(stale.run(), { code: 'PPT_MASTER_INPUT_CHANGED' });
    assert.equal(stale.state.review.approvals.design, undefined);
});

test('少量无依据数据仅保留对应占位，仍逐页精排和回读，清单外核对提示继续阻断', async () => {
    const { outlineProgress, outlineCompletionMessage, driveOutline } = require('../server/services/presentations/master/outline-production');
    const path = 'inputs/material-1.md';
    const raw = '已签合同 60 份。';
    const missing = { text: '已到账 88 万元', source: { path, quote: raw } };
    const pages = [{ title: '合同情况', layout: 'grid', values: [{ text: '已签合同 60 份' }, missing] }];
    const { state, views, turns, actions, run, deps } = textDraft(pages, raw);
    turns.push({ repairCitations: [{ page: 1, item: 2, text: missing.text, ...missing.source }] });
    await run();
    assert.equal(views.length, 2);
    assert.deepEqual(state.outline.pages[0].points, ['已签合同 60 份', '数据待核对（第 2 项）']);
    assert.deepEqual(actions.at(-1).checklist[0][1], state.outline.pages[0].points);
    assert.equal(state.outlineProduction.pages[0].renderMode, 'ai');
    assert.deepEqual(outlineProgress(state)[0].evidenceIssues.map(issue => issue.item), [2]);
    assert.equal(outlineProgress(state)[0].evidenceIssues[0].text, missing.text);
    assert.match(outlineCompletionMessage(state), /1 处数据待核对/u);
    assert.ok(!actions.some(action => action.text?.includes(missing.text)));
    state.outline.pages[0].points[0] = '数据待核对（第 1 项）';
    await assert.rejects(driveOutline({}, 'test', state, hooks, deps), { code: 'PPT_MASTER_OUTLINE_EVIDENCE_REQUIRED' });
});

test('组件稿混排保持带空格的金额与单位、技术术语完整', () => {
    const { wrapByWidth } = require('../server/services/presentations/presentation-text-metrics');
    const text = '硬件合计 25.30 万元，支持 C++ 和 3D/2D 切换';
    const lines = wrapByWidth(text, 10, value => value.length, { office: true });
    assert.equal(lines.join(''), text);
    for (const token of ['25.30 万元', 'C++', '3D/2D']) assert.ok(lines.some(line => line.includes(token)));
});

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
