'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { preview, templateSnapshot, requiresOutlineReconfirmation } = require('../server/services/presentations/master/outline-plans');
const { driveOutline, outlineProgress, retryOutlinePage } = require('../server/services/presentations/master/outline-production');
const { createPageRenderer, designFromSpec, projectFiles } = require('../server/services/presentations/master/outline-layout');
const { extractSvg, sanitizeVisualSystem } = require('../server/services/presentations/master/outline-ai-page-author');
const { buildOutlineMessages } = require('../server/services/presentations/presentation-ai');
const { initializeReview } = require('../server/services/presentations/master/review-plan');
const { legacyPageProgress } = require('../server/services/presentations/master/authoring-pages');
const { projectValidationDetails } = require('../server/services/presentations/master/project-validation-diagnostics');
const { sha256 } = require('../server/services/presentations/presentation-evidence');
const { checkpointProgressView } = require('../server/services/presentations/master/checkpoint-progress');
const { prepareAvailableOutlineRewrite } = require('../server/services/presentations/master/available-outline-rewrite');

const source = '年度确认收入120万元。\n当年预算上限70万元。';
const input = {
    outline: { title: '经营情况', slides: [
        { title: '新增客户92人', keyPoints: ['持续改进工作'] },
        { title: '工作原则', keyPoints: ['按计划推进工作，并在每次阶段检查结束后整理记录和补充说明，将材料归档后交给项目负责人复核，以便统一回看处理过程和实际交付结果'] },
        { title: '年度确认收入120万元', keyPoints: ['当年预算上限70万元'] },
        { title: '预算执行', keyPoints: ['当年预算上限60万元'] },
        { title: '后续工作安排', keyPoints: ['整理资料', '核对工作进度'] },
        { title: '服务覆盖1200人', keyPoints: [] },
        { title: '服务覆盖1500人；新增客户35人；追加预算40万元', keyPoints: ['季度利润提升25%'] },
        { title: '总结', keyPoints: ['复核主要工作'] }
    ] },
    materials: [{ id: 'summary', title: '经营材料', text: source }]
};
const template = templateSnapshot();

function stateFor(body = input, chosen = template) {
    const digest = sha256(JSON.stringify(body));
    const outline = { ...preview(body), digest, template: chosen };
    const state = { request: { operation: 'generate', profile: 'default', outlinePlan: { digest, templateVersion: chosen.version },
        draftFirst: outline.issues.length > 0, template: { type: 'runtime', id: chosen.id } }, outline, steps: 0, usedTokens: 0 };
    initializeReview(state);
    return state;
}

test('核查八页样本时分别定位五项标题数字与两项正文引用，保留原文与制作标题', () => {
    const result = preview(input);
    assert.deepEqual(result.issues.map(({ page, field }) => [page, field]), [
        [1, 'title'], [4, 'point-1'], [6, 'title'], [7, 'title'], [7, 'title'], [7, 'title'], [7, 'point-1']
    ]);
    assert.equal(result.pages[4].title, '后续工作安排');
    assert.equal(result.pages[0].originalTitle, '新增客户92人');
    assert.equal(result.pages[0].title, '第 1 页内容');
    assert.deepEqual(result.pages[3].points, []);
    assert.equal(result.issues[1].original, '当年预算上限60万元');
    assert.equal(result.issues[1].replacement, '不写入 PPTX');
    assert.equal(requiresOutlineReconfirmation(result), false);
    assert.equal(requiresOutlineReconfirmation({ ...result, pages: [{ ...result.pages[0], title: '第 1 页（数据待核对）' }] }), true);
    assert.equal(result.evidence[0].quote, '年度确认收入120万元。');
    assert.equal(result.evidence[0].sourceDigest, sha256(source));
});

test('模型给出的核对提示也不会作为正文写入，旧版带提示的制作清单需重新确认', () => {
    const result = preview({ outline: { title: '部署验收', slides: [{ title: '运行情况（数据待核对）', keyPoints: ['数据待核对', '核实环境'] }] } });
    assert.equal(result.issues.length, 2);
    assert.deepEqual(result.pages[0].points, ['核实环境']);
    assert.equal(result.pages[0].title, '第 1 页内容');
    assert.equal(requiresOutlineReconfirmation(result), false);
});

test('按现有材料只改写未核证的分句，保留有依据的数据、顺序及页面属性', async () => {
    const body = { outline: { title: '运行状况', outline: [{ section: '技术', slides: [
        { id: 'page_1', title: '设备在线率达到97%', keyPoints: ['收入120万元，预算60万元', '检查输入文件'], layoutHint: 'two-column', sourceRefs: ['source'] },
        { id: 'page_2', title: '原样保留的页面', keyPoints: ['记录下一步安排'] }
    ] }] }, materials: [{ id: 'source', title: '运行材料', text: '收入120万元。' }] };
    const first = body.outline.outline[0].slides[0], rewrite = prepareAvailableOutlineRewrite(body);
    const result = await rewrite.generate(async messages => {
        const data = JSON.parse(messages[1].content);
        assert.deepEqual(data.map(item => item.source), ['设备在线率达到97%', '预算60万元']);
        return { content: JSON.stringify({ items: [{ id: 1, kind: 'verify', subject: '设备在线率' }, { id: 2, kind: 'check', subject: '预算' }] }) };
    });
    assert.deepEqual(result.outline.outline[0].slides, [{ ...first, title: '验证设备在线率', keyPoints: ['收入120万元，核验预算', '检查输入文件'] }, body.outline.outline[0].slides[1]]);
    assert.deepEqual(result.evidence.issues, []);
    assert.equal(result.evidence.evidence[0].quote, '收入120万元。');
    assert.equal(result.changes.length, 2);
    assert.equal(first.title, '设备在线率达到97%');
    for (const subject of ['设备在线率99%', '未提供的供应商', '已完成验收', '数据待核对']) {
        assert.throws(() => rewrite.apply([{ id: 1, kind: 'verify', subject }, { id: 2, kind: 'check', subject: '预算' }]), { code: 'PPT_MASTER_OUTLINE_REWRITE_INVALID' });
    }
    assert.throws(() => rewrite.apply([{ id: 1, kind: 'verify', subject: '' }, { id: 1, kind: 'verify', subject: '' }]), { code: 'PPT_MASTER_OUTLINE_REWRITE_INVALID' });
});

test('改写复合结论保留可独立核证的数值，移除未核证的变化值与核对提示', () => {
    const body = { outline: { title: '运行状况', slides: [{ title: '部署进展', keyPoints: [
        '收入120万元，同比增加35%', '收入120万元；设备信息待核对'
    ] }] }, materials: [{ id: 'source', title: '统计', text: '收入120万元。成本同比增加35%。' }] };
    const rewrite = prepareAvailableOutlineRewrite(body);
    const result = rewrite.apply([{ id: 1, kind: 'verify', subject: '' }, { id: 2, kind: 'check', subject: '设备信息' }]);
    assert.deepEqual(result.outline.slides[0].keyPoints, ['收入120万元，验证相关指标及统计口径', '收入120万元；核验设备信息']);
    assert.equal(result.evidence.evidence.length, 2);
    assert.deepEqual(result.evidence.issues, []);
});

test('按现有材料核对无数字的完成结论，保留材料支持的结果与操作指令', () => {
    const body = { outline: { title: '验收情况', slides: [{ title: '系统已通过验收', keyPoints: [
        '驱动已安装，设备运行稳定', '核验驱动是否已安装', '检查通过后再导入镜像'
    ] }] }, materials: [{ id: 'source', title: '检查报告', text: '驱动已安装。若设备运行稳定，再记录结果。' }] };
    assert.deepEqual(preview(body).issues, []);
    assert.deepEqual(preview({ ...body, availableMaterials: true }).issues.map(issue => issue.text), ['系统已通过验收', '设备运行稳定']);
    const result = prepareAvailableOutlineRewrite(body).apply([
        { id: 1, kind: 'plan', subject: '系统' }, { id: 2, kind: 'verify', subject: '设备运行' }
    ]);
    assert.deepEqual(result.outline.slides[0], { title: '安排系统相关工作', keyPoints: [
        '驱动已安装，验证设备运行', '核验驱动是否已安装', '检查通过后再导入镜像'
    ] });
    assert.equal(result.evidence.evidence[0].quote, '驱动已安装。若设备运行稳定，再记录结果。');
    assert.deepEqual(result.evidence.issues, []);
});

test('无材料或短材料生成大纲时源头禁止编造数据，现有材料改写支持自然定性汇报表述', () => {
    const noMaterialPrompt = buildOutlineMessages({ topic: '离线机房 AI 环境建设方案', pageCount: 6, guidedOutline: true, materials: [] })[1].content;
    assert.match(noMaterialPrompt, /严禁在页面标题和要点中编造具体业务数字/u);
    assert.match(noMaterialPrompt, /不要在页面正文中输出“待核对”占位/u);

    const shortMaterialPrompt = buildOutlineMessages({
        topic: '离线机房 AI 环境建设方案', pageCount: 6, guidedOutline: true,
        materials: [{ id: 'm1', title: '简短说明', text: '需要在离线机房部署 GPU 推理环境。' }]
    })[1].content;
    assert.match(shortMaterialPrompt, /材料未提供的指标、金额、比例或验收结果严禁自行估算或补全/u);

    const body = {
        outline: {
            title: 'AI 平台建设推进汇报',
            slides: [{
                title: '平台可用率达到99.9%',
                keyPoints: ['核心服务已完成全部验收', '推理吞吐提升3倍', '预算投入控制在200万元以内', '交付周期缩短50%']
            }]
        },
        materials: [{ id: 'm1', title: '背景', text: '围绕平台可用率、核心服务、推理吞吐与项目推进展开介绍。' }]
    };
    const rewrite = prepareAvailableOutlineRewrite(body);
    const result = rewrite.apply([
        { id: 1, kind: 'focus', subject: '平台可用率' },
        { id: 2, kind: 'review', subject: '核心服务' },
        { id: 3, kind: 'track', subject: '推理吞吐' },
        { id: 4, kind: 'define', subject: '' },
        { id: 5, kind: 'define', subject: '交付周期' }
    ]);
    assert.equal(result.outline.slides[0].title, '聚焦平台可用率建设重点');
    assert.deepEqual(result.outline.slides[0].keyPoints, [
        '梳理核心服务关键要点',
        '持续跟踪推理吞吐表现',
        '明确阶段推进路径与关键举措',
        '明确交付周期推进路径'
    ]);
    assert.deepEqual(result.evidence.issues, []);
    assert.throws(() => rewrite.apply([
        { id: 1, kind: 'focus', subject: '平台可用率99%' },
        { id: 2, kind: 'review', subject: '核心服务' },
        { id: 3, kind: 'track', subject: '推理吞吐' },
        { id: 4, kind: 'define', subject: '' },
        { id: 5, kind: 'define', subject: '交付周期' }
    ]), { code: 'PPT_MASTER_OUTLINE_REWRITE_INVALID' });
});

test('现有材料改写兼容型号与斜杠术语，拦截完成结论回归，并支持定向重试、安全收敛与长度保护', async () => {
    // 1. 允许带型号、年份、斜杠与空格差异的合法原文术语，同时在 apply 层继续拦截完成结论与包装后触碰数值规则的短语
    const techBody = {
        outline: {
            title: 'AI 基础设施规划',
            slides: [{
                title: 'RTX 2080 Ti 连续运行24小时',
                keyPoints: [
                    'CI/CD 流水线部署耗时缩短50%',
                    'GPU 推理速度提升3倍',
                    '设备运行稳定',
                    '系统已部署',
                    '已完成三项检查'
                ]
            }]
        },
        materials: []
    };
    const techRewrite = prepareAvailableOutlineRewrite(techBody);
    const techApplied = techRewrite.apply([
        { id: 1, kind: 'track', subject: 'RTX 2080 Ti 连续运行' },
        { id: 2, kind: 'focus', subject: 'CI/CD 流水线' },
        { id: 3, kind: 'track', subject: 'GPU推理速度' },
        { id: 4, kind: 'track', subject: '设备运行' },
        { id: 5, kind: 'focus', subject: '系统' },
        { id: 6, kind: 'check', subject: '' }
    ]);
    assert.equal(techApplied.outline.slides[0].title, '持续跟踪RTX 2080 Ti 连续运行表现');
    assert.deepEqual(techApplied.outline.slides[0].keyPoints, [
        '聚焦CI/CD 流水线建设重点',
        '持续跟踪GPU推理速度表现',
        '持续跟踪设备运行表现',
        '聚焦系统建设重点',
        '核验相关情况并记录结果'
    ]);
    assert.deepEqual(techApplied.evidence.issues, []);
    for (const [badIndex, badItem] of [
        [3, { id: 4, kind: 'track', subject: '设备运行稳定' }],
        [4, { id: 5, kind: 'focus', subject: '系统已部署' }],
        [5, { id: 6, kind: 'check', subject: '三项检查' }]
    ]) {
        const items = [
            { id: 1, kind: 'track', subject: 'RTX 2080 Ti 连续运行' },
            { id: 2, kind: 'focus', subject: 'CI/CD 流水线' },
            { id: 3, kind: 'track', subject: 'GPU推理速度' },
            { id: 4, kind: 'track', subject: '设备运行' },
            { id: 5, kind: 'focus', subject: '系统' },
            { id: 6, kind: 'check', subject: '' }
        ];
        items[badIndex] = badItem;
        assert.throws(() => techRewrite.apply(items), { code: 'PPT_MASTER_OUTLINE_REWRITE_INVALID' });
    }

    // 2. generate 自动规范化字符串 id、大小写 kind、引号包裹与 null subject，无需额外重试
    let normalizedCalls = 0;
    const normalizedBody = {
        outline: { title: '运行汇总', slides: [{ title: '在线率达到97%', keyPoints: ['预算投入200万元'] }] },
        materials: []
    };
    const normalizedResult = await prepareAvailableOutlineRewrite(normalizedBody).generate(async () => {
        normalizedCalls += 1;
        return { content: JSON.stringify({ items: [{ id: '1', kind: 'Focus', subject: '「在线率」' }, { id: '2', kind: 'define', subject: null }] }) };
    });
    assert.equal(normalizedCalls, 1);
    assert.equal(normalizedResult.outline.slides[0].title, '聚焦在线率建设重点');
    assert.deepEqual(normalizedResult.outline.slides[0].keyPoints, ['明确阶段推进路径与关键举措']);
    assert.deepEqual(normalizedResult.evidence.issues, []);

    // 3. 部分条目首轮不合规时仅定向重试失败项；重试仍失败时安全截取原分句前缀或回退定性兜底，绝不编造事实
    const retryBody = {
        outline: {
            title: '验收汇报',
            slides: [{
                title: '核心服务已完成全部验收',
                keyPoints: ['设备运行稳定', '已完成三项检查', '设备在线率达到97%']
            }]
        },
        materials: []
    };
    const retryPayloads = [];
    const retryResult = await prepareAvailableOutlineRewrite(retryBody).generate(async messages => {
        const batch = JSON.parse(messages[1].content);
        retryPayloads.push({ batch, hasFeedback: messages.length > 2 });
        if (retryPayloads.length === 1) {
            return {
                content: JSON.stringify({
                    items: [
                        { id: 1, kind: 'review', subject: '核心服务验收' },
                        { id: 2, kind: 'track', subject: '设备运行稳定' },
                        { id: 3, kind: 'check', subject: '三项检查' },
                        { id: 4, kind: 'verify', subject: '未提供的供应商' }
                    ]
                })
            };
        }
        // 模拟模型二次仍部分不合规，验证安全收敛与兜底
        return {
            content: JSON.stringify({
                items: [
                    { id: 1, kind: 'review', subject: '核心服务验收' },
                    { id: 2, kind: 'track', subject: '设备运行稳定' },
                    { id: 3, kind: 'check', subject: '三项检查' },
                    { id: 4, kind: 'verify', subject: '未提供的供应商' }
                ]
            })
        };
    });
    assert.equal(retryPayloads.length, 2);
    assert.equal(retryPayloads[1].hasFeedback, true);
    assert.equal(retryPayloads[1].batch.length, 4);
    assert.equal(retryResult.outline.slides[0].title, '梳理核心服务关键要点');
    assert.deepEqual(retryResult.outline.slides[0].keyPoints, [
        '持续跟踪设备表现',
        '核验相关情况并记录结果',
        '验证相关指标及统计口径'
    ]);
    assert.deepEqual(retryResult.evidence.issues, []);

    // 4. 模型两轮均未返回结构化 items 数组时继续报错，不静默覆盖原大纲
    await assert.rejects(
        prepareAvailableOutlineRewrite(normalizedBody).generate(async () => ({ content: JSON.stringify({ wrong: true }) })),
        { code: 'PPT_MASTER_OUTLINE_REWRITE_INVALID' }
    );

    // 5. 兼容小标点与接近 120 字上限的要点改写不溢出且通过复检
    const boundaryBody = {
        outline: {
            title: '边界验证',
            slides: [{
                title: '预算﹕项目投入100万元',
                keyPoints: ['一'.repeat(110) + '，达99%']
            }]
        },
        materials: []
    };
    const boundaryResult = await prepareAvailableOutlineRewrite(boundaryBody).generate(async messages => {
        const batch = JSON.parse(messages[1].content);
        return { content: JSON.stringify({ items: batch.map(item => ({ id: item.id, kind: 'focus', subject: '' })) }) };
    });
    assert.ok(boundaryResult.outline.slides[0].keyPoints[0].length <= 120);
    assert.deepEqual(boundaryResult.evidence.issues, []);
});

test('部署检查标题、条件和 GPU 型号保留原文，实测结果、数量和性能仍须核证', () => {
    const slides = [
        { title: '本次测试的三项关键检查', keyPoints: ['三项均通过后', '三项检查均通过后即可继续部署', '部署依赖3个前置条件', '不进入下一项依赖验证'] },
        { title: '完成三项检查', keyPoints: ['可搭建带 RTX 2080 Ti 加速的现代化 AI 运行环境', '支持 GeForce RTX 4070 SUPER'] },
        { title: '已完成三项检查', keyPoints: ['RTX 2080 Ti 连续运行24小时', '使用两张 RTX 2080 Ti', '关键检查通过率100%', '三个前置条件均通过'] },
        { title: '成本120万元', keyPoints: ['收入120万元'] }
    ];
    const body = { outline: { title: '离线部署测试', slides }, materials: [{ id: 'summary', title: '材料', text: '成本1200000元。' }] };
    const result = preview(body);
    assert.deepEqual(result.pages.slice(0, 2).map(({ title, points }) => ({ title, keyPoints: points })), slides.slice(0, 2));
    assert.deepEqual(result.issues.map(({ page, field }) => [page, field]), [[3, 'title'], [3, 'point-1'], [3, 'point-2'], [3, 'point-3'], [3, 'point-4'], [4, 'point-1']]);
    assert.equal(result.pages[3].title, '成本120万元');
    assert.equal(result.evidence[0].quote, '成本1200000元。');
    const checkpoint = checkpointProgressView({ ...stateFor(body), bootstrapped: true });
    assert.deepEqual(checkpoint.plans[0].pages[1], slides[1]);
});

test('主题演讲与咨询决策对相同内容使用不同构图，演讲正文没有固定页脚', async () => {
    const page = { id: 'one', page: 1, title: '离线环境部署', points: ['核对本地环境', '准备所需材料'] };
    const keynote = await createPageRenderer(designFromSpec('- **Preferred Mode**: narrative\n- **Preferred Visual Style**: editorial'));
    const consulting = await createPageRenderer(designFromSpec('- **Preferred Mode**: pyramid\n- **Preferred Visual Style**: swiss-minimal'));
    assert.match(keynote(page, 0), /data-outline-composition="statement"/u);
    assert.match(keynote({ ...page, page: 2 }, 0), /id="split-rule"/u);
    assert.doesNotMatch(keynote(page, 0), /id="footer-rule"/u);
    assert.match(consulting(page, 0), /data-outline-composition="linear"/u);
    assert.match(consulting(page, 0), /id="footer-rule"/u);
});

test('规范与执行锁覆盖一至三十页并声明关系与受控字体字号', async () => {
    const design = designFromSpec('- **Preferred Mode**: pyramid\n- **Preferred Visual Style**: swiss-minimal');
    const render = await createPageRenderer(design);
    for (const count of [1, 3, 8, 16, 30]) {
        const body = { ...input, outline: { title: '制作样本', slides: Array.from({ length: count }, (_, index) =>
            ({ id: 'item_' + index, title: '阶段总结', keyPoints: ['逐项整理经授权的资料并回看执行情况'] })) } };
        const plan = { ...preview(body), template };
        const project = projectFiles(plan, design);
        assert.equal((project['design_spec.md'].match(/\*\*Relationships\*\*/gu) || []).length, count);
        assert.equal((project['spec_lock.md'].match(/^\s*- P\d\d: anchor/gmu) || []).length, count);
        const svg = render(plan.pages.at(-1), 0);
        assert.match(svg, /data-pptx-frame="92 54 1094 /u);
        assert.match(svg, /font-size="44"/u);
    }
    assert.equal(preview({ ...input, needsCharts: true }).issues.at(-1).field, 'visual');
    const custom = designFromSpec(['- **Preferred Mode**: custom', '- **Mode Behavior**: 保持论证顺序。', '- **Preferred Visual Style**: custom',
        '- **Visual Style Behavior**: 用色强调重要信息。', '### Fallback Color Scheme', '| background | #0E1B2E | 背景 |',
        '| body_text | #DCE6F0 | 正文 |', '| accent | #D8F04A | 强调色 |'].join('\n'));
    const locked = projectFiles(stateFor().outline, custom)['spec_lock.md'];
    assert.match(locked, /- mode_behavior: 保持论证顺序。/u);
    assert.match(locked, /- visual_style_behavior: 用色强调重要信息。/u);
    assert.match(locked, /- bg: #0E1B2E/u);
    assert.deepEqual(projectValidationDetails({ exitCode: 1,
        stdout: "[ERROR]\n  - spec_lock.md schema: condition 'custom-mode' requires field 'mode_behavior' in section 'mode'\n\n[WARN]" }),
    ['spec_lock.md mode 中的 mode_behavior 缺失']);
    assert.throws(() => preview({ ...input, outline: { title: '越界', slides: [{ title: '资料汇总', keyPoints: ['文'.repeat(121)] }] } }), {
        code: 'PPT_MASTER_OUTLINE_INVALID'
    });
});

test('第五页候选重复失败时保留其它七页，重启后只重试选中页才继续交付', async () => {
    const state = stateFor(), all = [], writes = [];
    const project = 'pivot_authoring_20261202';
    const spec = '- **Preferred Mode**: pyramid\n- **Preferred Visual Style**: swiss-minimal';
    const hooks = { ensureCurrent: async () => {}, checkpoint: async () => {}, signal: new AbortController().signal };
    const deps = {
        createPageRenderer: async design => {
            const render = await createPageRenderer(design);
            return (page, variant) => render(page.page === 5 ? { ...page, title: '错误标题' } : page, variant);
        },
        execute: async (_user, _id, action) => {
            all.push(action);
            if (action.action === 'health') return { status: 'ready', managedProject: 1, currentExport: 1, deliveryChecklist: 1 };
            if (action.action === 'list') return { files: [{ path: project + '/validation/workflow.log' }] };
            if (action.action === 'read_runtime') return { text: spec };
            if (action.action === 'write') { writes.push(action.path); return { path: action.path, sha256: sha256(action.text) }; }
            if (action.tool === 'apply_template') return { exitCode: 0, templateSpecDigest: sha256(spec) };
            if (action.action === 'deliver') return { packageCheck: { checklistDigest: sha256(JSON.stringify(action.checklist)), slideCount: 8,
                checkedPages: 8, checkedValues: action.checklist.reduce((sum, row) => sum + row[1].length, 0), templateSpecDigest: sha256(spec) } };
            return { exitCode: 0 };
        }
    };
    await assert.rejects(driveOutline({}, 'fixture', state, hooks, deps), { code: 'PPT_MASTER_OUTLINE_PAGES_PENDING' });
    assert.equal(writes.filter(path => path.endsWith('.svg')).length, 7);
    assert.equal(all.some(action => action.action === 'deliver'), false);
    const persisted = JSON.parse(JSON.stringify(state));
    await assert.rejects(driveOutline({}, 'fixture', persisted, hooks, deps), { code: 'PPT_MASTER_OUTLINE_PAGES_PENDING' });
    const failed = outlineProgress(persisted)[4];
    assert.equal(failed.attempts, 3);
    assert.equal(failed.failures[0].missingTitle, true);
    assert.ok(failed.failures[0].actual.includes('错误标题'));
    assert.equal(outlineProgress(persisted).filter(page => page.status === 'passed').length, 7);
    retryOutlinePage(persisted, 5);
    await driveOutline({}, 'fixture', persisted, hooks, { ...deps, createPageRenderer });
    assert.deepEqual(writes.slice(-1), [project + '/svg_output/P05.svg']);
    assert.ok(persisted.deliveryReceipt);
});

test('旧检查点按页展示已有失败历史和证据问题，不推断未保存的缺项', () => {
    const pages = preview(input).pages;
    const failure = { action: 'write', pageCheck: { page: 5, kind: 'source_content' } };
    const state = { review: { approvals: { design: { plan: { pages } } } },
        usageDiagnostics: Array.from({ length: 19 }, () => ({ turnSummary: { actions: [failure] } })),
        draftCitationIssues: preview(input).issues };
    const progress = legacyPageProgress(state);
    assert.equal(progress[4].failures.length, 19);
    assert.equal(progress[4].status, 'needs_attention');
    assert.deepEqual(progress[4].failures[0], { message: '当轮页面源稿的标题或正文与清单不一致。', historical: true });
    assert.equal(progress[1].status, 'unknown');
    assert.equal(progress.flatMap(page => page.evidenceIssues).length, 7);
});

test('方案 A：两步法全稿视觉规划 + 逐页精排、故障明示不静默降级、闭环文本与 JSON 转义解包', async () => {
    const richOutline = {
        outline: {
            title: '离线机房 AI 部署汇报',
            slides: [
                { id: 'cover', title: '离线机房 AI 部署汇报', keyPoints: ['聚焦无网环境 GPU 推理落地'] },
                { id: 'checks', title: '三项前置检查', keyPoints: ['核对显卡驱动状态', '导入离线镜像包'] },
                { id: 'summary', title: '阶段结论与安排', keyPoints: ['完成基础环境验收'] }
            ]
        },
        materials: []
    };
    // 故意模拟 narrative-keynote / solution-proposal：规范中不包含固定 Fallback Color Scheme 表
    const narrativeSpec = [
        '- **Preferred Mode**: narrative',
        '- **Preferred Visual Style**: editorial',
        '## Visual Rules',
        '按主题气质定制深色科技或高对比配色，使用圆角发光卡片、坐标网格与编号徽章。'
    ].join('\n');
    const visualSystemPlan = {
        themeName: '深海暗夜科技',
        palette: {
            bg: '#0B1220',
            surface: '#131F36',
            surfaceAlt: '#1B2A47',
            text: '#F1F5F9',
            muted: '#94A3B8',
            primary: '#38BDF8',
            accent: '#F5A623',
            border: '#243B5E'
        },
        motifs: {
            backgroundLayer: '低透明度青色坐标网格',
            coverVisual: '右侧同心雷达圆环与核心节点',
            cardStyle: '12px 圆角卡片配 1px 细边框与顶部强调色条',
            headerStyle: '强调色短横线与大号粗体标题',
            highlightRule: '在单 text 内用 tspan 琥珀金高亮关键术语'
        },
        pageBlueprints: [
            { page: 1, role: 'cover', archetype: 'asymmetric-hero-radar', eyebrow: 'OFFLINE AI ENVIRONMENT', visualElement: '右侧雷达环', emphasisNote: '高亮 GPU 推理' },
            { page: 2, role: 'content', archetype: 'two-step-cards', eyebrow: 'PRE-FLIGHT CHECKS', visualElement: '双步卡片与流程箭头', emphasisNote: '高亮驱动与镜像' },
            { page: 3, role: 'closing', archetype: 'summary-banner', eyebrow: 'DEPLOYMENT SUMMARY', visualElement: '核心结论横幅', emphasisNote: '高亮验收闭环' }
        ]
    };
    const makeSvg = (id, title, points, marker = 'ai-card') => `<svg xmlns="http://www.w3.org/2000/svg" id="${id}" width="1280" height="720" viewBox="0 0 1280 720" lang="zh-CN" font-family="Noto Sans CJK SC" data-pptx-page-role="content" data-test-marker="${marker}">
<rect x="0" y="0" width="1280" height="720" fill="#0B1220" data-pptx-role="background"/>
<g id="heading" data-pptx-bounds="80 60 1120 72"><text x="80" y="110" fill="#F1F5F9" font-size="44" font-weight="bold">${title}</text></g>
${points.map((text, idx) => `<g id="card-${idx + 1}" data-pptx-bounds="80 ${180 + idx * 120} 1120 96"><rect x="80" y="${180 + idx * 120}" width="1120" height="96" rx="12" fill="#131F36"/><text x="108" y="${236 + idx * 120}" fill="#F1F5F9" font-size="24">${text}</text></g>`).join('\n')}
</svg>`;
    const project = 'pivot_authoring_20261202';
    const hooks = { ensureCurrent: async () => {}, checkpoint: async () => {}, signal: new AbortController().signal };

    // 场景 1：Step 1 规划深海暗夜视觉系统写入 spec_lock.md -> Step 2 按该视觉系统逐页精排，支持 JSON 字符串解包、核验修正与单页保底
    const state = stateFor(richOutline);
    state.request.modelId = 'model-1';
    const calls = [], writtenFiles = new Map();
    const deps = {
        resolveModel: async () => ({ id: 'model-1', name: '演示模型', context_window: 128000, max_tokens: 8192 }),
        callModel: async (_model, messages, options) => {
            const payload = JSON.parse(messages[1].content);
            calls.push(payload);
            if (options?.usageRef) options.usageRef.usage = { prompt_tokens: 800, completion_tokens: 400, total_tokens: 1200 };
            if (payload.outlinePages) {
                assert.ok(payload.selectedTemplate.designSpec.includes('圆角发光卡片'));
                return JSON.stringify(visualSystemPlan);
            }
            const { page, id, requiredTitle, requiredPoints } = payload.page;
            assert.equal(payload.visualSystem.palette.bg, '#0B1220');
            assert.equal(payload.visualSystem.palette.accent, '#F5A623');
            assert.equal(payload.pageBlueprint.page, page);
            if (page === 1 && !payload.retryFeedback) {
                return JSON.stringify({ svg: makeSvg(id, requiredTitle, ['漏掉原要点的占位句'], 'ai-p1-bad'), composition: 'bad' });
            }
            if (page === 1) {
                assert.equal(payload.retryFeedback.missingPoints.length, 1);
                assert.equal(payload.retryFeedback.missingPoints[0].text, '聚焦无网环境 GPU 推理落地');
                return JSON.stringify({ svg: makeSvg(id, requiredTitle, requiredPoints, 'ai-p1-fixed'), composition: 'cover-radar' });
            }
            if (page === 2 && !payload.retryFeedback) {
                return JSON.stringify({ svg: makeSvg(id, requiredTitle, requiredPoints, 'ai-p2-overlap'), composition: 'overlap' });
            }
            if (page === 2) {
                assert.match(payload.retryFeedback.svgDiagnostics, /data-pptx-bounds overlaps/u);
                return JSON.stringify({ svg: makeSvg(id, requiredTitle, requiredPoints, 'ai-p2-fixed'), composition: 'two-step' });
            }
            return JSON.stringify({ svg: makeSvg(id, requiredTitle, requiredPoints, `ai-p3-bad-${payload.retryFeedback ? 2 : 1}`), composition: 'p3' });
        },
        execute: async (_user, _id, action) => {
            if (action.action === 'health') return { status: 'ready', managedProject: 1, currentExport: 1, deliveryChecklist: 1 };
            if (action.action === 'list') return { files: [{ path: project + '/validation/workflow.log' }] };
            if (action.action === 'read_runtime') return { text: narrativeSpec };
            if (action.action === 'write') {
                writtenFiles.set(action.path, action.text);
                return { path: action.path, sha256: sha256(action.text) };
            }
            if (action.tool === 'apply_template') return { exitCode: 0, templateSpecDigest: sha256(narrativeSpec) };
            if (action.tool === 'check_svg' && action.args.includes('page')) {
                const pagePath = action.args[action.args.indexOf('--page') + 1];
                const currentSvg = writtenFiles.get(pagePath) || '';
                if (currentSvg.includes('ai-p2-overlap') || currentSvg.includes('ai-p3-bad')) {
                    return { exitCode: 1, stdout: `[ERROR] ${pagePath.split('/').at(-1)} - Failed\n  [ERROR] data-pptx-bounds overlaps between card-1 and card-2\n` };
                }
                return { exitCode: 0 };
            }
            if (action.action === 'deliver') {
                return { packageCheck: { checklistDigest: sha256(JSON.stringify(action.checklist)), slideCount: 3,
                    checkedPages: 3, checkedValues: action.checklist.reduce((sum, row) => sum + row[1].length, 0), templateSpecDigest: sha256(narrativeSpec) } };
            }
            return { exitCode: 0 };
        }
    };
    const { receipt } = await driveOutline({ id: 1 }, 'fixture-ai', state, hooks, deps);
    assert.ok(receipt);
    assert.equal(calls.length, 7); // 1 次全稿视觉规划 + 6 次单页调用
    assert.equal(state.usedTokens, 8400);
    assert.match(writtenFiles.get(project + '/spec_lock.md'), /- bg: #0B1220/u);
    assert.match(writtenFiles.get(project + '/spec_lock.md'), /- accent: #F5A623/u);
    assert.match(writtenFiles.get(project + '/design_spec.md'), /深海暗夜科技/u);
    assert.match(writtenFiles.get(project + '/svg_output/P01.svg'), /ai-p1-fixed/u);
    assert.match(writtenFiles.get(project + '/svg_output/P02.svg'), /ai-p2-fixed/u);
    // 第 3 页保底版式也继承了 Step 1 规划的深海暗夜配色，而不是单调米黄
    assert.match(writtenFiles.get(project + '/svg_output/P03.svg'), /data-outline-composition=/u);
    assert.match(writtenFiles.get(project + '/svg_output/P03.svg'), /#0B1220/u);
    const progress = outlineProgress(state);
    assert.deepEqual(progress.map(item => item.renderMode), ['ai', 'ai', 'fallback']);
    assert.ok(progress[2].fallbackReason);

    // 场景 2：模型服务在首阶段或第 1 页就熔断/无额度时必须明确中断报错，严禁静默生成整份低配保底稿
    const outageState = stateFor(richOutline);
    outageState.request.modelId = 'model-1';
    const outageSvgs = [];
    await assert.rejects(driveOutline({ id: 1 }, 'fixture-outage', outageState, hooks, {
        ...deps,
        callModel: async () => {
            throw Object.assign(new Error('模型端点已触发熔断保护'), { code: 'AI_ENDPOINT_CIRCUIT_OPEN', status: 503 });
        },
        execute: async (_user, _id, action) => {
            if (action.action === 'write' && action.path.endsWith('.svg')) outageSvgs.push(action.path);
            return deps.execute(_user, _id, action);
        }
    }), { code: 'AI_ENDPOINT_CIRCUIT_OPEN' });
    assert.equal(outageSvgs.length, 0);
    assert.equal(outageState.outlineProduction.projectError, undefined);

    // 场景 2b：第 1 页 AI 精排已成功、第 2 页中途触发熔断时，保留第 1 页 AI 精排并对后续页清晰标注保底降级原因
    const midOutageState = stateFor(richOutline);
    midOutageState.request.modelId = 'model-1';
    await driveOutline({ id: 1 }, 'fixture-mid-outage', midOutageState, hooks, {
        ...deps,
        callModel: async (_model, messages) => {
            const payload = JSON.parse(messages[1].content);
            if (payload.outlinePages) return JSON.stringify(visualSystemPlan);
            if (payload.page.page === 1) {
                return JSON.stringify({ svg: makeSvg(payload.page.id, payload.page.requiredTitle, payload.page.requiredPoints, 'ai-p1-ok') });
            }
            throw Object.assign(new Error('upstream 502'), { status: 502 });
        },
        execute: async (_user, _id, action) => action.tool === 'check_svg' ? { exitCode: 0 } : deps.execute(_user, _id, action)
    });
    const midProgress = outlineProgress(midOutageState);
    assert.deepEqual(midProgress.map(item => item.renderMode), ['ai', 'fallback', 'fallback']);
    assert.match(midProgress[1].fallbackReason, /502|暂不可用/u);
    assert.match(midProgress[2].fallbackReason, /502|暂不可用/u);

    // 场景 3：严格闭合文本模式（availableMaterials: true）屏蔽眉标、拦截新增文字并回传 unexpectedText 反馈修正
    const evidenceState = stateFor(richOutline);
    evidenceState.request.modelId = 'model-1';
    evidenceState.outline.availableMaterials = true;
    let sawClosedRule = false, sawUnexpectedFeedback = false;
    await driveOutline({ id: 1 }, 'fixture-confirmed-text', evidenceState, hooks, {
        ...deps,
        callModel: async (_model, messages) => {
            const payload = JSON.parse(messages[1].content);
            if (payload.outlinePages) {
                assert.equal(payload.closedTextMode, true);
                return JSON.stringify(visualSystemPlan);
            }
            assert.equal(payload.pageBlueprint.eyebrow, '');
            assert.ok(payload.closedTextRule);
            sawClosedRule = true;
            if (payload.page.page === 2 && !payload.retryFeedback) {
                return JSON.stringify({ svg: makeSvg(payload.page.id, payload.page.requiredTitle, [...payload.page.requiredPoints, '凭空增加99%，数据待核对'], 'unconfirmed-text') });
            }
            if (payload.page.page === 2 && payload.retryFeedback?.unexpectedText) {
                sawUnexpectedFeedback = true;
            }
            return JSON.stringify({ svg: makeSvg(payload.page.id, payload.page.requiredTitle, payload.page.requiredPoints, 'closed-ok') });
        },
        execute: async (_user, _id, action) => action.tool === 'check_svg' ? { exitCode: 0 } : deps.execute(_user, _id, action)
    });
    assert.equal(sawClosedRule, true);
    assert.equal(sawUnexpectedFeedback, true);
    const guardedPage = outlineProgress(evidenceState)[1];
    assert.equal(guardedPage.attempts, 2);
    assert.equal(guardedPage.failures[0].code, 'PPT_MASTER_PAGE_SOURCE_REVIEW_REQUIRED');
    assert.doesNotMatch(writtenFiles.get(project + '/svg_output/P02.svg'), /99%|待核对/u);

    // 场景 4：extractSvg 解包 JSON 字符串、拒绝脚本/受限标签并提取围栏内合法 SVG；sanitizeVisualSystem 兜底低对比配色
    assert.throws(() => extractSvg({ svg: '<svg><script>alert(1)</script></svg>' }, { id: 'p1' }), { code: 'PPT_MASTER_OUTLINE_AI_SVG_FORBIDDEN' });
    const fromJsonString = extractSvg(JSON.stringify({ svg: '<svg><rect width="1280" height="720" fill="#0B1220"/></svg>', composition: 'test' }), { id: 'p1' });
    assert.match(fromJsonString, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/u);
    assert.match(fromJsonString, /fill="#0B1220"/u);
    assert.doesNotMatch(fromJsonString, /\\"/u);
    const extracted = extractSvg({ svg: '```svg\n<svg><rect width="1280" height="720"/></svg>\n```' }, { id: 'p1' });
    assert.match(extracted, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/u);
    assert.match(extracted, /id="p1"/u);
    assert.match(extracted, /viewBox="0 0 1280 720"/u);
    const safeVisual = sanitizeVisualSystem({ themeName: '低对比测试', palette: { bg: '#0B1220', text: '#141D2E', accent: 'invalid' } }, designFromSpec(narrativeSpec), state.outline);
    assert.equal(safeVisual.palette.bg, '#0B1220');
    assert.equal(safeVisual.palette.text, '#F1F5F9');
});

const engineImage = process.env.PIVOT_TEST_OUTLINE_ENGINE_IMAGE;
test('独立执行器完成模板制作并返回 PPTX 回读核验', { skip: !engineImage, timeout: 480000 }, async t => {
    const client = require('../server/services/presentations/master/service-client');
    const { run } = require('../scripts/lib/ppt_master_release');
    const Zip = require('jszip');
    const name = 'ppt-outline-acceptance-' + randomBytes(6).toString('hex');
    const token = randomBytes(32).toString('hex');
    await run('docker', ['run', '-d', '--pull', 'never', '--name', name, '--read-only', '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges', '--user', '65532:65532', '--publish', '127.0.0.1::8502',
        '--tmpfs', '/tmp:size=512m,mode=1777', '--tmpfs', '/data:size=256m,mode=1777', '--env', 'PPT_MASTER_TOKEN=' + token, engineImage]);
    try {
        const port = (await run('docker', ['port', name, '8502/tcp'])).stdout.trim().split(':').at(-1);
        const env = { PIVOT_PPT_MASTER_SERVICE_URL: 'http://127.0.0.1:' + port, PIVOT_PPT_MASTER_SERVICE_TOKEN: token };
        let listening = false;
        for (let count = 0; count < 240 && !listening; count++) {
            listening = await fetch(env.PIVOT_PPT_MASTER_SERVICE_URL + '/v1/info', { signal: AbortSignal.timeout(1000) })
                .then(response => response.status === 401).catch(() => false);
            if (!listening) await delay(500);
        }
        if (!listening) {
            const logs = await run('docker', ['logs', name]);
            assert.fail('独立执行器启动超时。\n' + logs.stderr + logs.stdout);
        }
        const health = await client.info({ env });
        assert.ok(health.managedProject);
        const variants = [[8, template.id], [8, 'master-style-narrative-keynote']];
        const firstSlides = [];
        if (process.env.PIVOT_TEST_OUTLINE_MATRIX === 'true') {
            variants.push([3, 'master-style-duty-manual'], [16, 'master-style-product-launch'], [30, 'master-style-operating-review']);
        }
        for (const [count, templateId] of variants) {
            await t.test(`${count} 页 · ${templateId}`, async () => {
                const slides = Array.from({ length: count }, (_, index) => ({ ...input.outline.slides[index % 8], id: 'page_' + (index + 1) }));
                const state = stateFor({ ...input, outline: { ...input.outline, slides } }, templateSnapshot(templateId));
                const user = { id: 1 }, id = 'tooltask_' + randomBytes(24).toString('base64url');
                const hooks = { ensureCurrent: async () => {}, checkpoint: async () => {}, signal: new AbortController().signal };
                const { receipt } = await driveOutline(user, id, state, hooks, {
                    execute: async (actor, taskId, action) => {
                        const response = await client.execute(actor, taskId, action, { env });
                        assert.equal(response.ok, true, response.error);
                        return response.result;
                    }
                });
                assert.equal(receipt.packageCheck.status, 'passed');
                assert.equal(receipt.packageCheck.checkedPages, count);
                const buffer = await client.file(user, id, 'outputs', 'presentation.pptx', 60 * 1024 * 1024, env);
                assert.equal(sha256(buffer), receipt.sha256);
                const zip = await Zip.loadAsync(buffer);
                assert.equal(Object.keys(zip.files).filter(file => /^ppt\/slides\/slide\d+\.xml$/u.test(file)).length, count);
                const firstSlide = await zip.file('ppt/slides/slide1.xml').async('string');
                assert.doesNotMatch(firstSlide, /新增客户92人|数据待核对/u);
                firstSlides.push(firstSlide);
                if (count === 8) {
                    const slide5 = await zip.file('ppt/slides/slide5.xml').async('string');
                    assert.match(slide5, /后续工作安排/u);
                    assert.match(slide5, /<a:noAutofit\s*\/>/u);
                    if (process.env.PIVOT_TEST_OUTLINE_OUTPUT && templateId === 'master-style-narrative-keynote') {
                        await require('node:fs/promises').writeFile(process.env.PIVOT_TEST_OUTLINE_OUTPUT, buffer);
                    }
                }
            });
        }
        const positions = xml => [...xml.matchAll(/<a:off x="(\d+)" y="(\d+)"/gu)].map(match => match.slice(1));
        if (firstSlides.length >= 2) assert.notDeepEqual(positions(firstSlides[0]), positions(firstSlides[1]));
    } finally {
        await run('docker', ['rm', '-fv', name]).catch(() => {});
    }
});
