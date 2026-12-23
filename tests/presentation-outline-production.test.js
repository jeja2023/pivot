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
const { legacyPageProgress, inspectPageSource } = require('../server/services/presentations/master/authoring-pages');
const { projectValidationDetails } = require('../server/services/presentations/master/project-validation-diagnostics');
const { sha256 } = require('../server/services/presentations/presentation-evidence');
const { checkpointProgressView } = require('../server/services/presentations/master/checkpoint-progress');
const { prepareAvailableOutlineRewrite } = require('../server/services/presentations/master/available-outline-rewrite');

const source = '年度确认收入120万元。\n当年预算上限70万元。';
const input = {
    outline: {
        title: '经营情况', slides: [
            { title: '新增客户92人', keyPoints: ['持续改进工作'] },
            { title: '工作原则', keyPoints: ['按计划推进工作，并在每次阶段检查结束后整理记录和补充说明，将材料归档后交给项目负责人复核，以便统一回看处理过程和实际交付结果'] },
            { title: '年度确认收入120万元', keyPoints: ['当年预算上限70万元'] },
            { title: '预算执行', keyPoints: ['当年预算上限60万元'] },
            { title: '后续工作安排', keyPoints: ['整理资料', '核对工作进度'] },
            { title: '服务覆盖1200人', keyPoints: [] },
            { title: '服务覆盖1500人；新增客户35人；追加预算40万元', keyPoints: ['季度利润提升25%'] },
            { title: '总结', keyPoints: ['复核主要工作'] }
        ]
    },
    materials: [{ id: 'summary', title: '经营材料', text: source }]
};
const template = templateSnapshot();

function stateFor(body = input, chosen = template) {
    const digest = sha256(JSON.stringify(body));
    const outline = { ...preview(body), digest, template: chosen };
    const state = {
        request: {
            operation: 'generate', profile: 'default', outlinePlan: { digest, templateVersion: chosen.version },
            draftFirst: outline.issues.length > 0, template: { type: 'runtime', id: chosen.id }
        }, outline, steps: 0, usedTokens: 0
    };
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
    const body = {
        outline: {
            title: '运行状况', outline: [{
                section: '技术', slides: [
                    { id: 'page_1', title: '设备在线率达到97%', keyPoints: ['收入120万元，预算60万元', '检查输入文件'], layoutHint: 'two-column', sourceRefs: ['source'] },
                    { id: 'page_2', title: '原样保留的页面', keyPoints: ['记录下一步安排'] }
                ]
            }]
        }, materials: [{ id: 'source', title: '运行材料', text: '收入120万元。' }]
    };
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
    const body = {
        outline: {
            title: '运行状况', slides: [{
                title: '部署进展', keyPoints: [
                    '收入120万元，同比增加35%', '收入120万元；设备信息待核对'
                ]
            }]
        }, materials: [{ id: 'source', title: '统计', text: '收入120万元。成本同比增加35%。' }]
    };
    const rewrite = prepareAvailableOutlineRewrite(body);
    const result = rewrite.apply([{ id: 1, kind: 'verify', subject: '' }, { id: 2, kind: 'check', subject: '设备信息' }]);
    assert.deepEqual(result.outline.slides[0].keyPoints, ['收入120万元，验证相关指标及统计口径', '收入120万元；核验设备信息']);
    assert.equal(result.evidence.evidence.length, 2);
    assert.deepEqual(result.evidence.issues, []);
});

test('按现有材料核对无数字的完成结论，保留材料支持的结果与操作指令', () => {
    const body = {
        outline: {
            title: '验收情况', slides: [{
                title: '系统已通过验收', keyPoints: [
                    '驱动已安装，设备运行稳定', '核验驱动是否已安装', '检查通过后再导入镜像'
                ]
            }]
        }, materials: [{ id: 'source', title: '检查报告', text: '驱动已安装。若设备运行稳定，再记录结果。' }]
    };
    assert.deepEqual(preview(body).issues.map(issue => issue.text), ['系统已通过验收', '设备运行稳定']);
    assert.deepEqual(preview({ ...body, availableMaterials: true }).issues.map(issue => issue.text), ['系统已通过验收', '设备运行稳定']);
    const result = prepareAvailableOutlineRewrite(body).apply([
        { id: 1, kind: 'plan', subject: '系统' }, { id: 2, kind: 'verify', subject: '设备运行' }
    ]);
    assert.deepEqual(result.outline.slides[0], {
        title: '安排系统相关工作', keyPoints: [
            '驱动已安装，验证设备运行', '核验驱动是否已安装', '检查通过后再导入镜像'
        ]
    });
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
        const body = {
            ...input, outline: {
                title: '制作样本', slides: Array.from({ length: count }, (_, index) =>
                    ({ id: 'item_' + index, title: '阶段总结', keyPoints: ['逐项整理经授权的资料并回看执行情况'] }))
            }
        };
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
    assert.deepEqual(projectValidationDetails({
        exitCode: 1,
        stdout: "[ERROR]\n  - spec_lock.md schema: condition 'custom-mode' requires field 'mode_behavior' in section 'mode'\n\n[WARN]"
    }),
        ['spec_lock.md mode 中的 mode_behavior 缺失']);
    assert.throws(() => preview({ ...input, outline: { title: '越界', slides: [{ title: '资料汇总', keyPoints: ['文'.repeat(121)] }] } }), {
        code: 'PPT_MASTER_OUTLINE_INVALID'
    });
});

test('第五页候选重复失败时保留其它七页，重启后只重试选中页才继续交付', async () => {
    const state = stateFor(), all = [], writes = [];
    const project = 'pivot_authoring_20261202';
    const spec = '- **Preferred Mode**: pyramid\n- **Preferred Visual Style**: swiss-minimal';
    const hooks = { ensureCurrent: async () => { }, checkpoint: async () => { }, signal: new AbortController().signal };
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
            if (action.action === 'deliver') return {
                packageCheck: {
                    checklistDigest: sha256(JSON.stringify(action.checklist)), slideCount: 8,
                    checkedPages: 8, checkedValues: action.checklist.reduce((sum, row) => sum + row[1].length, 0), templateSpecDigest: sha256(spec)
                }
            };
            return { exitCode: 0 };
        }
    };
    await assert.rejects(driveOutline({}, 'fixture', state, hooks, deps), { code: 'PPT_MASTER_OUTLINE_PAGES_PENDING' });
    assert.equal(writes.filter(path => path.endsWith('.svg')).length, 7);
    assert.equal(all.some(action => action.action === 'deliver'), false);
    const checkpointCopy = value => JSON.parse(JSON.stringify(value));
    const persisted = checkpointCopy(state);
    await assert.rejects(driveOutline({}, 'fixture', persisted, hooks, deps), { code: 'PPT_MASTER_OUTLINE_PAGES_PENDING' });
    const failed = outlineProgress(persisted)[4];
    assert.equal(failed.attempts, 3);
    assert.equal(failed.failures[0].missingTitle, true);
    assert.ok(failed.failures[0].actual.includes('错误标题'));
    assert.equal(outlineProgress(persisted).filter(page => page.status === 'passed').length, 7);
    retryOutlinePage(persisted, 5);
    let written, source;
    await driveOutline({}, 'fixture', persisted, { ...hooks, checkpoint: async current => {
        if (current.outlineProduction?.pages[4]?.status === 'written') written = checkpointCopy(current);
    } }, { ...deps, createPageRenderer, execute: async (user, id, action) => {
        if (action.action === 'write' && action.path.endsWith('P05.svg')) source = action.text;
        return deps.execute(user, id, action);
    } });
    assert.deepEqual(writes.slice(-2), [project + '/svg_output/P05.svg', project + '/notes/P05.md']);
    assert.ok(persisted.deliveryReceipt);
    // 模拟最后一次机会写入成功后进程退出，恢复只读源稿、补核版式并重写备注。
    const interrupted = written.outlineProduction.pages[4];
    interrupted.retryUntil = interrupted.attempts;
    const restart = (current, text) => driveOutline({}, 'fixture', current, hooks, {
        ...deps, createPageRenderer, execute: (user, id, action) => action.action === 'read'
            ? { path: action.path, offset: 0, text, totalChars: Array.from(text).length, nextOffset: null }
            : deps.execute(user, id, action)
    });
    const resumed = checkpointCopy(written);
    writes.length = 0;
    await restart(resumed, source);
    assert.ok(resumed.deliveryReceipt);
    assert.deepEqual(writes, [project + '/notes/P05.md']);
    assert.equal(resumed.steps, written.steps);
    for (const status of ['written', 'checking']) {
        const changed = checkpointCopy(written);
        const page = changed.outlineProduction.pages[4];
        page.status = status;
        delete page.pendingWrite;
        if (status === 'checking') delete page.candidateDigest;
        await assert.rejects(restart(changed, source + ' '), { code: 'PPT_MASTER_OUTLINE_PAGES_PENDING' });
        assert.equal(outlineProgress(changed)[4].canRetry, true);
        assert.equal(page.status, 'needs_attention');
        retryOutlinePage(changed, 5);
        assert.equal(page.retryUntil, 6);
        assert.equal(page.status, 'pending');
    }
});

test('旧检查点按页展示已有失败历史和证据问题，不推断未保存的缺项', () => {
    const pages = preview(input).pages;
    const failure = { action: 'write', pageCheck: { page: 5, kind: 'source_content' } };
    const state = {
        review: { approvals: { design: { plan: { pages } } } },
        usageDiagnostics: Array.from({ length: 19 }, () => ({ turnSummary: { actions: [failure] } })),
        draftCitationIssues: preview(input).issues
    };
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
    const hooks = { ensureCurrent: async () => { }, checkpoint: async () => { }, signal: new AbortController().signal };

    // 场景 1：Step 1 规划深海暗夜视觉系统写入 spec_lock.md -> Step 2 按该视觉系统逐页精排，支持 JSON 字符串解包、核验修正与单页保底
    const state = stateFor(richOutline);
    state.request.modelId = 'model-1';
    const calls = [], writtenFiles = new Map();
    let firstFallbackOverflow = true;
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
            return JSON.stringify({ svg: makeSvg(id, requiredTitle, requiredPoints, `ai-p3-bad-${calls.length}`), composition: 'p3' });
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
                if (firstFallbackOverflow && pagePath.endsWith('/P03.svg') && currentSvg.includes('data-outline-composition=')) {
                    firstFallbackOverflow = false;
                    return { exitCode: 1, stdout: '[ERROR] P03.svg - Failed\n  [ERROR] text exceeds card-1 data-pptx-bounds on the horizontal axis\n' };
                }
                return { exitCode: 0 };
            }
            if (action.action === 'deliver') {
                return {
                    packageCheck: {
                        checklistDigest: sha256(JSON.stringify(action.checklist)), slideCount: 3,
                        checkedPages: 3, checkedValues: action.checklist.reduce((sum, row) => sum + row[1].length, 0), templateSpecDigest: sha256(narrativeSpec)
                    }
                };
            }
            return { exitCode: 0 };
        }
    };
    const { receipt } = await driveOutline({ id: 1 }, 'fixture-ai', state, hooks, deps);
    assert.ok(receipt);
    assert.equal(calls.length, 8); // 1 次全稿视觉规划 + 7 次单页调用（P1 2次 + P2 2次 + P3 3次后切换保底）
    assert.equal(state.usedTokens, 9600);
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
    assert.equal(progress[2].attempts, 5);
    assert.match(progress[2].failures.at(-1).message, /文字超出页面模块边界/u);

    const planned = stateFor(richOutline);
    planned.request.modelId = 'model-1';
    planned.outline.visualReviewVersion = 1;
    let plannedCalls = 0;
    const plannedDeps = {
        ...deps,
        callModel: async () => {
            plannedCalls++;
            return { ...visualSystemPlan, pageBlueprints: visualSystemPlan.pageBlueprints.map(item => ({
                ...item, layout: item.page === 2 ? 'sequence' : 'template'
            })) };
        }
    };
    await driveOutline({ id: 1 }, 'fixture-layout', planned, hooks, plannedDeps);
    assert.equal(plannedCalls, 1);
    assert.deepEqual(outlineProgress(planned).map(item => item.renderMode), ['structured', 'structured', 'structured']);
    assert.match(writtenFiles.get(project + '/svg_output/P02.svg'), /data-outline-composition="sequence"/u);
    retryOutlinePage(planned, 2);
    await driveOutline({ id: 1 }, 'fixture-layout', planned, hooks, {
        ...deps, callModel: async (_model, msgs) => {
            const { page } = JSON.parse(msgs[1].content);
            assert.equal(page.page, 2);
            return { svg: makeSvg(page.id, page.requiredTitle, page.requiredPoints) };
        }
    });
    assert.equal(outlineProgress(planned)[1].renderMode, 'ai');

    const broken = stateFor(richOutline);
    broken.request.modelId = 'model-1';
    const attempts = [];
    await driveOutline({ id: 1 }, 'fixture-incomplete', broken, hooks, {
        ...deps, resolveModel: async () => ({ context_window_tokens: 128000, max_tokens: 18000 }),
        callModel: async (_model, msgs, opts) => {
            if (JSON.parse(msgs[1].content).outlinePages) return visualSystemPlan;
            attempts.push({ tokens: opts.maxTokens, length: JSON.stringify(msgs).length });
            opts.usageRef.truncated = attempts.length > 1;
            return '{"svg":"<svg>';
        }
    });
    assert.deepEqual(attempts.map(a => a.tokens), [10240, 4096]);
    assert.ok(attempts[1].length < attempts[0].length);
    assert.deepEqual(outlineProgress(broken).map(item => item.renderMode), ['fallback', 'fallback', 'fallback']);
    assert.ok(broken.outlineProduction.qualityWarnings.some(w => w.code === 'SVG_GENERATION_STOPPED'));
    assert.equal(outlineProgress(broken)[0].aiAttempts, 2);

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

    const retryState = stateFor(richOutline);
    retryState.request.modelId = 'model-1';
    await driveOutline({ id: 1 }, 'fixture-compact-retry', retryState, hooks, {
        ...deps,
        callModel: async (_model, messages, { usageRef }) => {
            const payload = JSON.parse(messages[1].content);
            if (payload.outlinePages) return JSON.stringify(visualSystemPlan);
            const { page, id, requiredTitle, requiredPoints } = payload.page;
            if (page === 1 && !payload.retryFeedback) {
                usageRef.truncated = true;
                return '{"svg":"<svg>';
            }
            if (page === 2 && !payload.retryFeedback) throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
            if (page < 3) {
                assert.equal(payload.retryFeedback[page === 1 ? 'truncated' : 'timedOut'], true);
                assert.ok(payload.compactSvgRule);
            }
            if (page === 1 && !payload.retryFeedback.missingTitle) {
                return JSON.stringify({ svg: makeSvg(id, '错误标题', requiredPoints, 'compact-bad') });
            }
            return JSON.stringify({ svg: makeSvg(id, requiredTitle, requiredPoints, 'compact-ok') });
        }
    });
    const retried = outlineProgress(retryState);
    assert.deepEqual(retried.map(item => [item.renderMode, item.attempts]), [['ai', 3], ['ai', 2], ['ai', 1]]);
    assert.deepEqual(retried.slice(0, 2).map(item => item.failures[0].code),
        ['PPT_MASTER_OUTLINE_AI_SVG_TRUNCATED', 'PPT_MASTER_MODEL_TIMEOUT']);

    // 场景 3：自动清理独立的多余文字，在无法独立清理时带上具体差异重试。
    const evidenceState = stateFor(richOutline);
    evidenceState.request.modelId = 'model-1';
    evidenceState.outline.availableMaterials = true;
    let sawClosedRule = false, sawUnexpectedFeedback = false;
    const retryStates = [];
    await driveOutline({ id: 1 }, 'fixture-confirmed-text', evidenceState, {
        ...hooks, checkpoint: async (current, progress) => {
            if (progress.message === '第 2 页正在自动调整。') retryStates.push(outlineProgress(current)[1].status);
        }
    }, {
        ...deps,
        callModel: async (_model, messages) => {
            const payload = JSON.parse(messages[1].content);
            if (payload.outlinePages) {
                assert.equal(payload.closedTextMode, true);
                return JSON.stringify(visualSystemPlan);
            }
            assert.equal(payload.pageBlueprint.eyebrow, '');
            assert.match(payload.closedTextRule, /模板示例、栏目标签/u);
            assert.equal(payload.page.previousPageTitle, undefined);
            sawClosedRule = true;
            if (payload.page.page === 1) {
                return JSON.stringify({ svg: makeSvg(payload.page.id, payload.page.requiredTitle,
                    [...payload.page.requiredPoints.map(point => '• ' + point + '。'), '内部汇报 · 总体概述'], 'unconfirmed-label') });
            }
            if (payload.page.page === 2 && !payload.retryFeedback) {
                return JSON.stringify({ svg: makeSvg(payload.page.id, payload.page.requiredTitle, payload.page.requiredPoints
                    .map((point, index) => index === 0 ? point + '，凭空增加99%' : point), 'unconfirmed-text') });
            }
            if (payload.page.page === 2 && payload.retryFeedback?.unexpectedText) {
                assert.deepEqual(payload.retryFeedback.unexpectedItems, [payload.page.requiredPoints[0] + '，凭空增加99%']);
                sawUnexpectedFeedback = true;
            }
            return JSON.stringify({ svg: makeSvg(payload.page.id, payload.page.requiredTitle, payload.page.requiredPoints, 'closed-ok') });
        },
        execute: async (_user, _id, action) => action.tool === 'check_svg' ? { exitCode: 0 } : deps.execute(_user, _id, action)
    });
    assert.equal(sawClosedRule, true);
    assert.equal(sawUnexpectedFeedback, true);
    assert.deepEqual(retryStates, ['checking']);
    const [cleanedPage, guardedPage] = outlineProgress(evidenceState);
    assert.equal(cleanedPage.attempts, 1);
    assert.equal(cleanedPage.renderMode, 'ai');
    assert.deepEqual(cleanedPage.failures, []);
    assert.match(writtenFiles.get(project + '/svg_output/P01.svg'), /• 聚焦无网环境 GPU 推理落地。/u);
    assert.doesNotMatch(writtenFiles.get(project + '/svg_output/P01.svg'), /内部汇报/u);
    assert.equal(guardedPage.attempts, 2);
    assert.equal(guardedPage.failures[0].code, 'PPT_MASTER_PAGE_SOURCE_REVIEW_REQUIRED');
    assert.equal(guardedPage.failures[0].unexpectedItems.length, 1);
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

test('SVG 契约规范化、结构徽标放行、初稿降级消息透传、输出截断收敛与 response_format 兼容回退', async () => {
    const { authorOutlinePage, pageRoleFor } = require('../server/services/presentations/master/outline-ai-page-author');
    const { checkIssues } = require('../server/services/presentations/master/repair-check-diagnostics');
    const { outlineCompletionMessage } = require('../server/services/presentations/master/outline-production');

    // 1. pageRoleFor 收尾页与议程页标准枚举
    assert.equal(pageRoleFor({ page: 1, title: '首页' }, 6), 'cover');
    assert.equal(pageRoleFor({ page: 2, title: '汇报议程' }, 6), 'toc');
    assert.equal(pageRoleFor({ page: 6, title: '总结与下一步' }, 6), 'ending');

    // 2. extractSvg 确定性修复：缺 id 的 role 节点、缺 bounds 的顶层装饰组、closing 角色归一、基线越界包络扩展、超宽单行中文自动折行、HTML 实体与裸 &、直线渐变降级与分拆冒号补齐
    const contract = {
        page: 2,
        title: '三项前置检查 & 推进节奏',
        values: [
            { text: '显卡环境核查：确认 RTX 2080 Ti 驱动状态与离线容器运行库兼容性并完成本地签名核验以确保服务稳定启动' },
            { text: '镜像仓库校验：核对本地离线仓库完整性' }
        ]
    };
    const dirtyAiSvg = `<svg viewBox="0 0 1280 720" data-pptx-page-role="closing" fill="#0B1220" data-pptx-master="legacy">
<linearGradient id="lineGrad"><stop offset="0%" stop-color="#38BDF8"/><stop offset="100%" stop-color="#F5A623"/></linearGradient>
<rect x="0" y="0" width="1280" height="720" fill="#0B1220" data-pptx-role="background"/>
<g data-pptx-role="decoration" style="fill:none; line-height: 1.5">
  <circle cx="1060" cy="120" r="68" stroke="#38BDF8" stroke-opacity="0.3"/>
  <line x1="80" y1="148" x2="620" y2="148" stroke="url(#lineGrad)" stroke-width="2" data-pptx-role="decoration"/>
</g>
<g id="dup" data-pptx-bounds="80 56 1120 72">
  <text x="80" y="72" font-size="43px" font-weight="bold" fill="#F1F5F9">三项前置检查 &nbsp;& 推进节奏</text>
</g>
<g id="dup" data-pptx-bounds="80 176 540 240">
  <rect x="80" y="176" width="540" height="240" rx="12" fill="#131F36" stroke="#243B5E"/>
  <text x="108" y="218" font-size="15px" fill="#38BDF8">01</text>
  <text x="108" y="264" font-size="22" fill="#F1F5F9">显卡环境核查：确认 RTX 2080 Ti 驱动状态与离线容器运行库兼容性并完成本地签名核验以确保服务稳定启动</text>
</g>
<g data-pptx-bounds="660 176 540 240">
  <rect x="660" y="176" width="540" height="240" rx="12" fill="#131F36" stroke="#243B5E"/>
  <text x="688" y="224" font-size="22" font-weight="bold" fill="#38BDF8">镜像仓库校验</text>
  <text x="688" y="268" font-size="20" fill="#F1F5F9">核对本地离线仓库完整性</text>
</g>
</svg>`;
    const normalizedSvg = extractSvg({ svg: dirtyAiSvg }, { id: 'p2', page: 2 }, { defaultPageRole: 'content', totalPages: 3, contract });
    assert.match(normalizedSvg, /data-pptx-page-role="ending"/u);
    assert.doesNotMatch(normalizedSvg, /data-pptx-master=/u);
    assert.doesNotMatch(normalizedSvg, /line-height/u);
    assert.doesNotMatch(normalizedSvg, /&nbsp;/u);
    assert.match(normalizedSvg, /<defs><linearGradient id="lineGrad"/u);
    assert.doesNotMatch(normalizedSvg, /stroke="url\(#lineGrad\)"/u);
    assert.match(normalizedSvg, /font-size="44"/u);
    assert.match(normalizedSvg, /font-size="16"/u);
    assert.match(normalizedSvg, /<tspan x="108" dy="0">/u);

    // 3. inspectPageSource 闭合文本模式放行纯结构序号徽章、连接符、精确页码及同组双 text 拼接，严格拦截未确认业务词句和数值
    const closedEngine = { checklistDisplayEquivalence: 1, checklistGroupedValues: 1 };
    const closedPass = inspectPageSource(normalizedSvg, contract, closedEngine, { verifyClosedText: true, totalPages: 3 });
    assert.equal(closedPass.missingTitle, false);
    assert.deepEqual(closedPass.missingValues, []);
    assert.equal(closedPass.unexpectedText, false);
    const separatedCopy = normalizedSvg.replace('</svg>', '<text x="100" y="500">镜像仓库校验：</text></svg>');
    assert.deepEqual(inspectPageSource(separatedCopy, contract, closedEngine,
        { verifyClosedText: true, totalPages: 3 }).unexpectedItems, ['镜像仓库校验：']);

    const withPageBadge = normalizedSvg.replace('</svg>', '<g id="pg" data-pptx-bounds="1140 676 60 28"><text x="1144" y="696" font-size="16" fill="#94A3B8">02 / 03</text></g></svg>');
    assert.equal(inspectPageSource(withPageBadge, contract, closedEngine, { verifyClosedText: true, totalPages: 3 }).unexpectedText, false);
    assert.deepEqual(inspectPageSource(withPageBadge.replace('02 / 03', '02 / 08'), contract, closedEngine,
        { verifyClosedText: true, totalPages: 3 }).unexpectedItems, ['02 / 08']);

    const withWrongPageOrClaim = normalizedSvg.replace('</svg>', '<g id="pg-bad" data-pptx-bounds="960 676 240 28"><text x="964" y="696" font-size="16" fill="#94A3B8">可用率 99.9%</text></g></svg>');
    const rejectedClosed = inspectPageSource(withWrongPageOrClaim, contract, closedEngine, { verifyClosedText: true, totalPages: 3 });
    assert.equal(rejectedClosed.unexpectedText, true);
    assert.deepEqual(rejectedClosed.unexpectedItems, ['可用率 99.9%']);

    // 4. checkIssues 新增错误分类
    const diag = checkIssues({
        exitCode: 1,
        stdout: [
            '[ERROR] P01.svg - Failed',
            '  [ERROR] <rect> with data-pptx-role requires a stable id',
            '  [ERROR] <text> exceeds the root viewBox on the horizontal axis',
            '  [ERROR] <text> contains a nested <tspan> with dy',
            '  [ERROR] <g> uses unsupported inline style property \'line-height\''
        ].join('\n')
    }, ['proj/svg_output/P01.svg']);
    assert.deepEqual(diag[0].reasons, [
        '装饰或结构元素缺少唯一标识',
        '文字或模块超出画布边界',
        '嵌套文本分段包含不支持的换行坐标',
        '使用了受限的 SVG 样式属性'
    ]);

    // 5. Item 3：outlinePlan && draftFirst 完成消息必须保留 AI 精排与保底页统计，不能掩盖降级提示
    const message = outlineCompletionMessage({
        request: { draftFirst: true },
        outlineProduction: {
            pages: [
                { contract: { page: 1 }, status: 'passed', renderMode: 'ai' },
                { contract: { page: 2 }, status: 'passed', renderMode: 'fallback' }
            ]
        }
    });
    assert.match(message, /待核对初稿已生成/u);
    assert.match(message, /1 页完成 AI 模板精排。1 页使用保底版式（第 2 页）/u);

    // 6. Item 4：response_format HTTP 400 自动回退无 response_format，且截断重试自动启用 compactSvgRule
    let formatAttempts = 0;
    const modelCache = {};
    const smallModel = { id: 'm-tight', name: '紧凑模型', context_window: 32000, max_tokens: 3600 };
    const baseState = { request: { modelId: 'm-tight' }, usedTokens: 0 };
    const hooks = { ensureCurrent: async () => { }, signal: new AbortController().signal };
    const outline = { title: '测试汇报', pages: [{ id: 's1', page: 1, title: '首页标题', points: ['核心结论'] }] };
    const pageContract = { page: 1, title: '首页标题', values: [{ text: '核心结论' }] };
    const design = { visualStyle: 'swiss-minimal', mode: 'pyramid', bg: '#0B1220', text: '#F1F5F9', accent: '#F5A623' };

    const fallbackFormatSvg = await authorOutlinePage({
        user: { id: 1 }, state: baseState, outline, page: outline.pages[0], contract: pageContract, design,
        visualSystem: null, templateSpec: { id: 't1', text: 'spec' }, retryFeedback: null, hooks, modelCache,
        deps: {
            resolveModel: async () => smallModel,
            callModel: async (_m, messages, opts) => {
                formatAttempts++;
                const userObj = JSON.parse(messages[1].content);
                assert.ok(userObj.compactSvgRule, '输出上限 <= 4500 时应自动注入紧凑矢量预算提示');
                if (opts.responseFormat) {
                    throw Object.assign(new Error('response_format json_object is not supported'), { status: 400 });
                }
                return '```json\n{"svg":"<svg><rect x=\\"0\\" y=\\"0\\" width=\\"1280\\" height=\\"720\\" fill=\\"#0B1220\\" data-pptx-role=\\"background\\"/><g data-pptx-bounds=\\"80 80 800 120\\"><text x=\\"80\\" y=\\"140\\" font-size=\\"44\\" fill=\\"#F1F5F9\\">首页标题</text></g><g data-pptx-bounds=\\"80 240 800 100\\"><text x=\\"80\\" y=\\"290\\" font-size=\\"24\\" fill=\\"#F1F5F9\\">核心结论</text></g></svg>"}\n```';
            }
        }
    });
    assert.equal(formatAttempts, 2);
    assert.equal(modelCache.disableJsonResponseFormat, true);
    assert.match(fallbackFormatSvg, /id="background-1"/u);

    await assert.rejects(authorOutlinePage({
        user: { id: 1 }, state: baseState, outline, page: outline.pages[0], contract: pageContract, design,
        visualSystem: null, templateSpec: { id: 't1', text: 'spec' }, retryFeedback: null, hooks, modelCache,
        deps: {
            resolveModel: async () => smallModel,
            callModel: async (_m, _messages, opts) => {
                opts.usageRef.truncated = true;
                return '{"svg":"<svg><rect width=\\"1280\\"';
            }
        }
    }), { code: 'PPT_MASTER_OUTLINE_AI_SVG_TRUNCATED' });
});

const fsSync = require('node:fs');
const pathMod = require('node:path');
const { spawnSync } = require('node:child_process');
const checkerScript = pathMod.resolve(__dirname, '../artifacts/ppt-master-runtime/skill/scripts/svg_quality_checker.py');
const finalizeScript = pathMod.resolve(__dirname, '../artifacts/ppt-master-runtime/skill/scripts/finalize_svg.py');
const projectScript = pathMod.resolve(__dirname, '../artifacts/ppt-master-runtime/skill/scripts/project_manager.py');
const pythonBin = (() => {
    if (!fsSync.existsSync(checkerScript)) return '';
    for (const cmd of ['python', 'python3']) {
        const probe = spawnSync(cmd, ['--version'], { encoding: 'utf8' });
        if (probe.status === 0) return cmd;
    }
    return '';
})();

test('真实执行器逐页检查、定稿、导出及回读四类 AI 版式与保底页', { skip: !pythonBin }, async t => {
    const fsp = require('node:fs/promises');
    const os = require('node:os');
    const storylineModel = require('../scripts/test_support/ppt_storyline_model');

    const tmpRoot = await fsp.mkdtemp(pathMod.join(os.tmpdir(), 'pivot-svg-gate-'));
    try {
        const projDir = pathMod.join(tmpRoot, 'proj');
        await fsp.mkdir(pathMod.join(projDir, 'svg_output'), { recursive: true });

        const sampleOutline = {
            ...preview({
                outline: {
                    title: '离线机房 AI 部署汇报',
                    slides: [
                        { id: 'cover', title: '离线机房 AI 部署汇报', keyPoints: ['聚焦无网环境 GPU 推理落地与容器化交付'] },
                        { id: 'checks', title: '三项前置检查', keyPoints: ['显卡环境核查：确认 RTX 2080 Ti 驱动状态与离线容器运行库兼容性并完成本地签名核验', '导入离线镜像包并完成本地仓库签名核验'] },
                        { id: 'compare', title: '部署路径对比', keyPoints: ['标准方式：使用统一镜像', '离线方式：使用本地仓库'] },
                        { id: 'fallback', title: '巡检与跟踪', keyPoints: ['形成标准化巡检清单', '推进算力节点联调', '建立离线回滚预案', '持续跟踪推理服务稳定性'] },
                        { id: 'summary', title: '阶段结论与下一步安排', keyPoints: ['落实巡检责任', '持续记录联调进度'] }
                    ]
                },
                materials: []
            }),
            template
        };
        const darkDesign = {
            ...designFromSpec('- **Preferred Mode**: pyramid\n- **Preferred Visual Style**: swiss-minimal'),
            bg: '#0B1220', text: '#F1F5F9', accent: '#F5A623', primary: '#38BDF8',
            palette: { bg: '#0B1220', surface: '#131F36', text: '#F1F5F9', primary: '#38BDF8', accent: '#F5A623', border: '#243B5E' },
            themeName: '深海智算视觉'
        };
        for (const [name, content] of Object.entries(projectFiles(sampleOutline, darkDesign))) {
            await fsp.writeFile(pathMod.join(projDir, name), content, 'utf8');
        }

        // P01：故意包含典型大模型违规项（无 id 的 background/decoration、无 bounds 的顶层装饰组、基线偏高、直线渐变）
        const rawCover = `<svg viewBox="0 0 1280 720" data-pptx-page-role="cover">
<defs><linearGradient id="g1"><stop offset="0%" stop-color="#38BDF8"/><stop offset="100%" stop-color="#F5A623"/></linearGradient></defs>
<rect x="0" y="0" width="1280" height="720" fill="#0B1220" data-pptx-role="background"/>
<g data-pptx-role="decoration">
  <circle cx="980" cy="360" r="180" fill="none" stroke="#38BDF8" stroke-opacity="0.25" stroke-width="1.5"/>
  <circle cx="980" cy="360" r="110" fill="none" stroke="#F5A623" stroke-opacity="0.4" stroke-width="2"/>
</g>
<g id="hero-left" data-pptx-bounds="80 140 620 420">
  <line x1="80" y1="145" x2="160" y2="145" stroke="url(#g1)" stroke-width="4" data-pptx-role="decoration"/>
  <text x="80" y="152" fill="#38BDF8" font-size="16" font-weight="bold">OFFLINE AI ENVIRONMENT</text>
  <text x="80" y="236" fill="#F1F5F9" font-size="48" font-weight="bold">离线机房 AI 部署汇报</text>
  <rect x="80" y="296" width="580" height="104" rx="12" fill="#131F36" stroke="#243B5E" stroke-width="1"/>
  <text x="108" y="356" fill="#F1F5F9" font-size="22">聚焦无网环境 <tspan fill="#F5A623" font-weight="bold">GPU 推理</tspan>落地与容器化交付</text>
</g>
</svg>`;
        const p01 = extractSvg({ svg: rawCover }, sampleOutline.pages[0], {
            defaultPageRole: 'cover',
            totalPages: 5,
            contract: { page: 1, title: sampleOutline.pages[0].title, values: sampleOutline.pages[0].points.map(text => ({ text })) }
        });
        await fsp.writeFile(pathMod.join(projDir, 'svg_output/P01.svg'), p01, 'utf8');

        // P02：由 E2E storyline 模拟模型生成后经 extractSvg 规范化
        const p02Turn = storylineModel.turn([
            { role: 'system', content: '单页视觉精排' },
            {
                role: 'user', content: JSON.stringify({
                    visualSystem: { palette: darkDesign.palette },
                    page: { page: 2, id: 'checks', role: 'content', requiredTitle: sampleOutline.pages[1].title, requiredPoints: sampleOutline.pages[1].points }
                })
            }
        ]);
        const p02 = extractSvg(p02Turn, sampleOutline.pages[1], {
            defaultPageRole: 'content',
            totalPages: 5,
            contract: { page: 2, title: sampleOutline.pages[1].title, values: sampleOutline.pages[1].points.map(text => ({ text })) }
        });
        await fsp.writeFile(pathMod.join(projDir, 'svg_output/P02.svg'), p02, 'utf8');

        const comparison = sampleOutline.pages[2], ending = sampleOutline.pages[4];
        const paletteBackground = '<rect width="1280" height="720" fill="#0B1220" data-pptx-role="background"/>';
        const text = (x, y, size, value) => '<text x="' + x + '" y="' + y + '" fill="#F1F5F9" font-size="' + size + '">' + value + '</text>';
        const module = (x, y, w, h, children) => '<g data-pptx-bounds="' + [x, y, w, h].join(' ') + '">' + children + '</g>';
        const card = (x, y, w, h, content) => module(x, y, w, h, '<rect x="' + x + '" y="' + y + '" width="' + w
            + '" height="' + h + '" rx="12" fill="#131F36" stroke="#243B5E"/>' + content);
        const header = page => module(80, 56, 1120, 96, text(96, 126, 36, page.title));
        const comparisonSvg = '<svg>' + paletteBackground + header(comparison)
            + card(80, 180, 540, 400, text(104, 240, 18, 'STEP 01') + text(104, 312, 28, '标准方式') + text(104, 366, 22, '使用统一镜像'))
            + card(660, 180, 540, 400, text(684, 240, 18, 'STEP 02') + text(684, 312, 28, '离线方式') + text(684, 366, 22, '使用本地仓库'))
            + '</svg>';
        const endingSvg = '<svg data-pptx-page-role="closing">' + paletteBackground + card(160, 128, 960, 172, text(190, 228, 48, ending.title))
            + card(160, 352, 460, 162, text(186, 444, 28, ending.points[0]))
            + card(660, 352, 460, 162, text(686, 444, 28, ending.points[1]))
            + module(1050, 610, 150, 42, text(1080, 640, 16, '05 / 05')) + '</svg>';
        for (const [name, raw, page] of [['P03.svg', comparisonSvg, comparison], ['P05.svg', endingSvg, ending]]) {
            const contract = { page: page.page, title: page.title, values: page.points.map(text => ({ text })) };
            const svg = extractSvg({ svg: raw }, page, { totalPages: 5, contract });
            const verification = inspectPageSource(svg, contract, { checklistDisplayEquivalence: 1, checklistGroupedValues: 1 },
                { verifyClosedText: true, totalPages: 5 });
            assert.deepEqual([verification.missingTitle, verification.missingValues, verification.unexpectedText], [false, [], false]);
            await fsp.writeFile(pathMod.join(projDir, 'svg_output', name), svg, 'utf8');
        }

        const fallbackRenderer = await createPageRenderer(darkDesign);
        const fallbackSvg = fallbackRenderer(sampleOutline.pages[3], 0);
        assert.match(fallbackSvg, /id="point-card-1"/u);
        await fsp.writeFile(pathMod.join(projDir, 'svg_output/P04.svg'), fallbackSvg, 'utf8');

        const runPy = args => spawnSync(pythonBin, args, { encoding: 'utf8' });
        const validated = runPy([projectScript, 'validate', projDir]);
        assert.equal(validated.status, 0, validated.stdout + '\n' + validated.stderr);

        const sourceFiles = ['P01.svg', 'P02.svg', 'P03.svg', 'P04.svg', 'P05.svg'];
        for (const file of sourceFiles) {
            const pageRes = runPy([checkerScript, projDir, '--canonical-authoring', '--stage', 'page', '--page', pathMod.join(projDir, 'svg_output', file), '--json']);
            assert.equal(pageRes.status, 0, `${file} 单页校验失败:\n${pageRes.stdout}\n${pageRes.stderr}`);
        }
        const finalRes = runPy([checkerScript, projDir, '--canonical-authoring', '--stage', 'final', '--json']);
        assert.equal(finalRes.status, 0, `终稿校验失败:\n${finalRes.stdout}\n${finalRes.stderr}`);

        const finalized = runPy([finalizeScript, projDir]);
        assert.equal(finalized.status, 0, `finalize_svg 失败:\n${finalized.stdout}\n${finalized.stderr}`);
        for (const file of sourceFiles) assert.equal(fsSync.existsSync(pathMod.join(projDir, 'svg_final', file)), true);
        const hasExporter = runPy(['-c', 'import pptx']).status === 0;
        await t.test('将五页导为原生 PPTX 并回读已确认文字', { skip: hasExporter ? false : '本机 Python 未安装 PPT Master 导出依赖' }, () => {
            const output = pathMod.join(tmpRoot, 'checked.pptx');
            const exported = runPy([pathMod.join(pathMod.dirname(checkerScript), 'svg_to_pptx.py'), projDir, '--no-notes', '-o', output]);
            assert.equal(exported.status, 0, exported.stdout + '\n' + exported.stderr);
            const checklist = sampleOutline.pages.map(page => [page.title, page.points]);
            const reader = [
                'import json, re, sys, zipfile',
                'sys.path.insert(0, sys.argv[1])',
                'from delivery_checklist import verify_checklist',
                'with zipfile.ZipFile(sys.argv[2]) as archive:',
                '    slides = [name for name in archive.namelist() if re.fullmatch(r"ppt/slides/slide\\d+\\.xml", name)]',
                '    print(json.dumps(verify_checklist(archive, slides, json.loads(sys.argv[3]))))'
            ].join('\n');
            const result = runPy(['-c', reader, pathMod.resolve(__dirname, '../docker/ppt-master'), output, JSON.stringify(checklist)]);
            assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
            const receipt = JSON.parse(result.stdout);
            assert.equal(receipt.checkedPages, 5);
            assert.equal(receipt.checkedValues, 11);
        });
    } finally {
        await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => { });
    }
});

test('普通智能制作拦截额外结论、编号以外的数值、实际深色卡片上的低对比及未登记图表', async () => {
    const { assertReadableOutlineSvg } = require('../server/services/presentations/master/outline-readable-svg');
    const contract = { page: 2, title: '部署核验', values: [{ text: '核验设备运行情况' }] };
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">'
        + '<rect width="1280" height="720" fill="#0B1220"/><rect x="65" y="150" width="900" height="140" fill="#131F36"/>'
        + '<text x="86" y="125" fill="#F1F5F9" font-size="44">部署核验</text>'
        + '<text x="90" y="220" fill="#F1F5F9" font-size="24">核验设备运行情况</text></svg>';
    await assertReadableOutlineSvg(svg, { page: contract });
    const rejected = svg.replace('</svg>', '<text x="100" y="350" fill="#F1F5F9" font-size="24">实测可用率达99.9%</text></svg>');
    assert.deepEqual(inspectPageSource(rejected, contract, {}, { verifyClosedText: true }).unexpectedItems, ['实测可用率达99.9%']);
    const lowContrast = svg.replace('fill="#F1F5F9" font-size="24"', 'fill="#182236" font-size="24"');
    await assert.rejects(assertReadableOutlineSvg(lowContrast, { page: contract }), { code: 'PPT_MASTER_OUTLINE_PAGE_READABILITY' });
    const injected = svg.replace('</svg>', '<g data-pptx-replace-with="chart"><metadata>{}</metadata></g></svg>');
    await assert.rejects(assertReadableOutlineSvg(injected, { page: contract }), { code: 'PPT_MASTER_OUTLINE_PAGE_READABILITY' });
});

test('只清除角落的孤立装饰空环，保留成组图示和数据圆点', () => {
    const raw = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">'
        + '<g id="empty-corner" data-pptx-role="decoration"><circle cx="1120" cy="96" r="44" fill="none" stroke="#38BDF8"/></g>'
        + '<g id="diagram" data-pptx-role="decoration"><circle cx="1120" cy="96" r="30" fill="none" stroke="#38BDF8"/>'
        + '<line x1="1120" y1="96" x2="1180" y2="96" stroke="#38BDF8"/></g>'
        + '<circle id="data-point" cx="1100" cy="72" r="5" fill="#F5A623"/></svg>';
    const normalized = extractSvg({ svg: raw }, { id: 'page1', page: 1 });
    assert.doesNotMatch(normalized, /id="empty-corner"/u);
    assert.match(normalized, /id="diagram"/u);
    assert.match(normalized, /id="data-point"/u);
});

test('图表只绑定完整来源句与同一指标的数据，拒绝目标值、截取否定句与替换过的数字', () => {
    const { confirmedOutlineChart } = require('../server/services/presentations/master/outline-chart');
    const rows = [{ label: '第一周', value: '80', quote: '第一周设备数80台' }, { label: '第二周', value: '110', quote: '第二周设备数110台' }];
    const chart = { type: 'column', measure: '设备数', unit: '台', sourceId: 'mat', rows };
    const sources = texts => [{ id: 'mat', title: '材料', lines: texts.map((text, index) => ({ text, line: index + 1 })) }];
    assert.equal(confirmedOutlineChart(chart, sources(rows.map(item => item.quote))).rows[1].line, 2);
    const punctuated = { ...chart, rows: rows.map(row => ({ ...row, quote: row.quote + '。' })) };
    assert.equal(confirmedOutlineChart(punctuated, sources(punctuated.rows.map(item => item.quote))).rows[0].line, 1);
    assert.equal(confirmedOutlineChart(chart, sources(['目标第一周设备数80台', rows[1].quote])), null);
    assert.equal(confirmedOutlineChart(chart, sources(['资料中并没有第一周设备数80台', rows[1].quote])), null);
    assert.equal(confirmedOutlineChart({ ...chart, rows: [{ ...rows[0], value: '90' }, rows[1]] }, sources(rows.map(item => item.quote))), null);
    const tableChart = {
        ...chart, headerQuote: '周次｜设备数（台）',
        rows: rows.map(row => ({ ...row, quote: row.label + '｜' + row.value }))
    };
    const tableSource = sources([tableChart.headerQuote, ...tableChart.rows.map(row => row.quote)]);
    assert.equal(confirmedOutlineChart(tableChart, tableSource).headerLine, 1);
    assert.equal(confirmedOutlineChart(tableChart, sources([tableChart.headerQuote, '另一份表', ...tableChart.rows.map(row => row.quote)])), null);
});

test('大纲和图表保留原文中的目标、待确认和定性判断的语境', () => {
    const materials = [{
        id: 'mat', title: '试点材料', text: [
            '报告中“通过率99%”是目标设定，实际通过率尚未统计。',
            '没有确认第一周设备数80台', '没有确认第二周设备数96台',
            '暂无资料证明流程可以消除人工复核。', '',
            '目标数据：', '周次｜设备数（台）', '第一周｜80', '第二周｜96', '',
            '实测数据：', '第三周设备数110台', '第四周设备数130台', '目标为投诉率3%，实际投诉率2%'
        ].join('\n')
    }];
    const chart = (type, entries, headerQuote) => ({
        type, measure: '设备数', unit: '台', sourceId: 'mat',
        rows: entries.map(([label, value, quote]) => ({ label, value, quote })), headerQuote
    });
    const unconfirmed = chart('column', [['第一周', '80', '没有确认第一周设备数80台'], ['第二周', '96', '没有确认第二周设备数96台']]);
    const targetTable = chart('column', [['第一周', '80', '第一周｜80'], ['第二周', '96', '第二周｜96']], '周次｜设备数（台）');
    const observed = chart('line', [['第三周', '110', '第三周设备数110台'], ['第四周', '130', '第四周设备数130台']]);
    const result = preview({
        materials, outline: {
            title: '试点记录', slides: [
                { title: '通过率99%', keyPoints: ['流程可以消除人工复核', '客户对方案高度认可'], chart: unconfirmed },
                { title: '各周设备情况', keyPoints: ['第一周设备数80台'], chart: targetTable },
                { title: '按周记录设备数', keyPoints: ['第三周设备数110台', '投诉率2%'], chart: observed }
            ]
        }
    });
    assert.deepEqual(result.pages.map(page => Boolean(page.chart)), [false, false, true]);
    assert.deepEqual(result.pages.map(page => page.points), [[], [], ['第三周设备数110台', '投诉率2%']]);
    assert.equal(result.pages[0].title, '第 1 页内容');
    assert.equal(result.issues.filter(issue => issue.field === 'visual').length, 2);
    assert.ok(result.issues.some(issue => issue.text === '客户对方案高度认可'));
});

test('制作风格和明暗随确认设置保留，候选页拒绝越出色板和经缩放变小的正文', async () => {
    const { fromRequest } = require('../server/services/presentations/presentation-production-profile');
    const { paletteFor } = require('../server/services/presentations/master/outline-visual-contract');
    const { assertReadableOutlineSvg } = require('../server/services/presentations/master/outline-readable-svg');
    const profile = fromRequest({ style: '浅色咨询汇报', productionProfile: { minimumBodyFontPt: 24, colorTone: 'light' } });
    assert.equal(profile.style, '浅色咨询汇报');
    const palette = paletteFor({ bg: '#0B1220' }, { bg: '#0B1220', text: '#FFFFFF' }, profile);
    assert.equal(palette.bg, '#F8FAFC');
    const slide = '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">'
        + '<rect width="1280" height="720" fill="' + palette.bg + '"/><text x="80" y="120" font-size="44" fill="' + palette.text
        + '">验收流程</text><text x="80" y="210" font-size="36" fill="' + palette.text + '">核对清单</text></svg>';
    const options = { profile, palette, page: { page: 1, title: '验收流程' } };
    await assertReadableOutlineSvg(slide, options);
    await assert.rejects(assertReadableOutlineSvg(slide.replace('font-size="36"', 'font-size="36" transform="scale(.5)"'), options), /字号/u);
    await assert.rejects(assertReadableOutlineSvg(slide.replace('font-size="36" fill="' + palette.text, 'font-size="36" fill="#781D11'), options), /色板/u);
});

test('最终画面检查拒绝空白和不符明暗的页面，跨用途相同版式被定位到具体页', async () => {
    const sharp = require('sharp');
    const { reviewRenderedPage } = require('../server/services/presentations/master/outline-render-review');
    const { repeatedComposition } = require('../server/services/presentations/master/outline-composition-review');
    const blank = await sharp({ create: { width: 1280, height: 720, channels: 3, background: '#FFFFFF' } }).png().toBuffer();
    const dark = await sharp(Buffer.from('<svg width="1280" height="720"><rect width="1280" height="720" fill="#000000"/><rect x="90" y="100" width="350" height="120" fill="#FFFFFF"/></svg>')).png().toBuffer();
    await assert.rejects(reviewRenderedPage(blank, 'template', 2), /第 2 页.*空白/u);
    const toneWarned = await reviewRenderedPage(dark, 'light', 3);
    assert.equal(toneWarned.page, 3);
    assert.ok(toneWarned.warnings?.some(item => item.code === 'RENDER_TONE_ADVISORY'), '非严格模式下明暗偏差应降级为告警而非阻断交付');
    await assert.rejects(reviewRenderedPage(dark, 'light', 3, { strictTone: true }), /第 3 页.*配色/u);
    assert.equal((await reviewRenderedPage(dark, 'dark', 3)).page, 3);
    const slides = [{ page: 1, family: 'cover', signature: 'same', regions: 3 },
    { page: 2, family: 'cover', signature: 'same', regions: 3 },
    { page: 3, family: 'comparison', signature: 'same', regions: 3 }];
    assert.deepEqual(repeatedComposition(slides), { page: 3, previousPage: 2 });
});

test('浅色主题自动修正低对比主色与强调色，SVG 规范化兼容滤镜、色板外颜色、过小正文字号与外层卡片包裹并通过真实核验', async () => {
    const fsSync = require('node:fs');
    const fsp = require('node:fs/promises');
    const os = require('node:os');
    const pathMod = require('node:path');
    const { spawnSync } = require('node:child_process');
    const { contrast } = require('../client/chat/presentation-colors');
    const { fromRequest } = require('../server/services/presentations/presentation-production-profile');
    const { paletteFor, minimumBodyPx } = require('../server/services/presentations/master/outline-visual-contract');
    const { assertReadableOutlineSvg } = require('../server/services/presentations/master/outline-readable-svg');
    const { authorOutlinePage } = require('../server/services/presentations/master/outline-ai-page-author');
    const { projectFiles } = require('../server/services/presentations/master/outline-layout');

    // 1. 校验 paletteFor 对浅色/深色主题 primary 与 accent 的可读对比度约束。
    const lightProfile = fromRequest({ style: '浅色咨询汇报', productionProfile: { minimumBodyFontPt: 18, colorTone: 'light' } });
    const lightPalette = paletteFor(
        { bg: '#F8FAFC', text: '#172B3A' },
        { bg: '#F8FAFC', surface: '#FFFFFF', surfaceAlt: '#EAF0F7', text: '#172B3A', primary: '#38BDF8', accent: '#F5A623' },
        lightProfile
    );
    for (const surface of [lightPalette.bg, lightPalette.surface, lightPalette.surfaceAlt]) {
        assert.ok(contrast(surface, lightPalette.primary) >= 4.5, `浅色主色对比不足: ${lightPalette.primary} on ${surface}`);
        assert.ok(contrast(surface, lightPalette.accent) >= 4.5, `浅色强调色对比不足: ${lightPalette.accent} on ${surface}`);
    }
    assert.notEqual(lightPalette.primary, '#38BDF8');
    assert.notEqual(lightPalette.accent, '#F5A623');

    const darkProfile = fromRequest({ style: '深色发布会', productionProfile: { minimumBodyFontPt: 18, colorTone: 'dark' } });
    const darkPalette = paletteFor(
        { bg: '#0B1220', text: '#F1F5F9' },
        { bg: '#0B1220', surface: '#131F36', surfaceAlt: '#1B2A47', text: '#F1F5F9', primary: '#38BDF8', accent: '#F5A623' },
        darkProfile
    );
    assert.equal(darkPalette.primary, '#38BDF8');
    assert.equal(darkPalette.accent, '#F5A623');

    // 2. 校验包含滤镜、pattern、越界颜色、低对比文本、过小正文字号与外层多卡 <g> 的模型输出会被自动修复并通过全部门禁。
    const contract = {
        page: 2,
        id: 'p2',
        title: '双栏方案对比分析',
        values: [
            { text: '原有流程：人工逐页整理耗时较长且易遗漏' },
            { text: '新方案：自动校验版式与文字并保留可编辑性' }
        ]
    };
    const messyAiSvg = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">',
        '<defs>',
        '  <filter id="card-shadow"><feDropShadow dx="0" dy="4" stdDeviation="6"/></filter>',
        '  <pattern id="bg-grid" width="24" height="24" patternUnits="userSpaceOnUse"><path d="M24 0L0 0 0 24" stroke="#CBD5E1" fill="none"/></pattern>',
        '</defs>',
        '<rect id="bg" x="0" y="0" width="1280" height="720" fill="url(#bg-grid)" data-pptx-role="background"/>',
        '<g id="hdr"><text x="72" y="108" font-size="44" font-weight="bold" fill="#111111">双栏方案对比分析</text></g>',
        '<g id="cards-wrap">',
        '  <g id="left-card" filter="url(#card-shadow)">',
        '    <rect x="72" y="168" width="548" height="390" rx="12" fill="white" stroke="rgba(23,90,145,0.28)" stroke-width="1"/>',
        '    <rect x="72" y="168" width="548" height="5" fill="#175A91"/>',
        '    <rect x="96" y="196" width="44" height="30" rx="6" fill="#175A91"/>',
        '    <text x="118" y="217" text-anchor="middle" font-size="16" font-weight="bold" fill="white">01</text>',
        '    <text x="96" y="276" style="font-size:20" fill="#CED9E5">',
        '      <tspan x="96" dy="0" font-size="22" font-weight="bold" fill="#2563EB">原有流程：</tspan>',
        '      <tspan x="96" dy="26" font-size="20" fill="#222222">人工逐页整理耗时较长且易遗漏</tspan>',
        '    </text>',
        '  </g>',
        '  <g id="right-card">',
        '    <rect x="660" y="168" width="548" height="390" rx="12" fill="#FFFFFF" stroke="rgba(154,74,26,0.3)" stroke-width="1"/>',
        '    <rect x="660" y="168" width="548" height="5" fill="#9A4A1A"/>',
        '    <rect x="684" y="196" width="44" height="30" rx="6" fill="#9A4A1A"/>',
        '    <text x="706" y="217" text-anchor="middle" font-size="16" font-weight="bold" fill="#FFFFFF">02</text>',
        '    <text x="684" y="276" font-size="20" fill="#333333">',
        '      <tspan x="684" dy="0" font-size="22" font-weight="bold" fill="#9A4A1A">新方案：</tspan>',
        '      <tspan x="684" dy="26" font-size="20" fill="#333333">自动校验版式与文字并保留可编辑性</tspan>',
        '    </text>',
        '  </g>',
        '</g>',
        '<g id="pg" data-pptx-role="page-number"><text x="1180" y="672" text-anchor="end" font-size="16" fill="#475569">02/06</text></g>',
        '</svg>'
    ].join('');

    const normalized = extractSvg({ svg: messyAiSvg }, { id: 'p2', page: 2, layoutHint: '双栏对比' }, {
        defaultPageRole: 'content',
        totalPages: 6,
        contract,
        palette: lightPalette,
        minBodyPx: minimumBodyPx(lightProfile)
    });
    assert.doesNotMatch(normalized, /<filter|<feDropShadow|<pattern|filter="url|url\(#bg-grid\)/iu);
    assert.doesNotMatch(normalized, /id="cards-wrap"/u);
    assert.match(normalized, /<g[^>]*id="left-card"[^>]*data-pptx-bounds="/u);
    assert.match(normalized, /<g[^>]*id="right-card"[^>]*data-pptx-bounds="/u);
    assert.match(normalized, /<text[^>]*fill="#FFFFFF"[^>]*>01<\/text>/u);
    assert.doesNotMatch(normalized, /font-size="20"|font-size="22"/u);

    const diff = inspectPageSource(normalized, contract, {}, { verifyClosedText: true, totalPages: 6 });
    assert.equal(diff.missingTitle, false);
    assert.deepEqual(diff.missingValues, []);
    assert.equal(diff.unexpectedText, false);
    await assertReadableOutlineSvg(normalized, {
        page: contract,
        profile: lightProfile,
        palette: lightPalette,
        totalPages: 6
    });

    // 若本机存在 Python 与 svg_quality_checker.py，同步执行真实矢量质检。
    const checkerScript = pathMod.resolve(__dirname, '../artifacts/ppt-master-runtime/skill/scripts/svg_quality_checker.py');
    const pythonBin = ['python', 'python3'].find(bin => spawnSync(bin, ['--version'], { encoding: 'utf8' }).status === 0);
    if (pythonBin && fsSync.existsSync(checkerScript)) {
        const tmpRoot = await fsp.mkdtemp(pathMod.join(os.tmpdir(), 'pivot-readability-check-'));
        try {
            const projDir = pathMod.join(tmpRoot, 'proj');
            await fsp.mkdir(pathMod.join(projDir, 'svg_output'), { recursive: true });
            const miniPlan = {
                title: '双栏对比验证',
                template: { id: template.id, name: template.name },
                productionProfile: lightProfile,
                pages: [{ page: 1, id: 'p2', title: contract.title, points: contract.values.map(v => v.text), layoutHint: '双栏对比' }]
            };
            const files = projectFiles(miniPlan, { visualStyle: 'swiss-minimal', mode: 'briefing', ...lightPalette, palette: lightPalette });
            for (const [name, content] of Object.entries(files)) await fsp.writeFile(pathMod.join(projDir, name), content, 'utf8');
            const pageFile = pathMod.join(projDir, 'svg_output', 'P01.svg');
            await fsp.writeFile(pageFile, normalized, 'utf8');
            const res = spawnSync(pythonBin, [checkerScript, projDir, '--canonical-authoring', '--stage', 'page', '--page', pageFile, '--json'], { encoding: 'utf8' });
            assert.equal(res.status, 0, `规范化后真实 svg_quality_checker 未通过:\n${res.stdout}\n${res.stderr}`);
        } finally {
            await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => { });
        }
    }

    // 3. 校验 authorOutlinePage 系统提示词按 productionProfile 动态对齐最低正文字号与锁定色板规则。
    const capturedPrompts = [];
    for (const pt of [18, 24]) {
        const profile = fromRequest({ style: '浅色咨询汇报', productionProfile: { minimumBodyFontPt: pt, colorTone: 'light' } });
        const outlineObj = {
            title: '提示词字号对齐验证',
            template: { id: template.id, name: template.name },
            productionProfile: profile,
            pages: [{ page: 2, id: 'p2', title: contract.title, points: contract.values.map(v => v.text), layoutHint: '双栏对比' }]
        };
        await authorOutlinePage({
            user: { id: 1 },
            state: { request: {}, budget: { tokens: 0, limit: 200000 } },
            outline: outlineObj,
            page: outlineObj.pages[0],
            contract,
            design: { visualStyle: 'swiss-minimal', mode: 'briefing', ...lightPalette, palette: lightPalette },
            visualSystem: { themeName: '测试主题', palette: lightPalette, motifs: ['圆角卡片'], pageBlueprints: [] },
            templateSpec: { id: template.id, text: '# spec' },
            hooks: { ensureCurrent: async () => { }, signal: new AbortController().signal },
            deps: {
                resolveModel: async () => ({ id: 'mock', maxOutputTokens: 8192, contextWindow: 64000 }),
                callModel: async (_model, messages) => {
                    capturedPrompts.push(messages[0].content);
                    return JSON.stringify({ svg: normalized, composition: '双栏对比' });
                }
            }
        });
    }
    assert.match(capturedPrompts[0], /至少 24/u);
    assert.match(capturedPrompts[1], /至少 32/u);
    assert.doesNotMatch(capturedPrompts[0], /正文至少20|font-size="20"/u);
    assert.match(capturedPrompts[0], /8 个精确 HEX/u);
    assert.match(capturedPrompts[0], /<filter>/u);
    assert.match(capturedPrompts[0], /直接子级 <g>/u);
});

test('矢量检查识别的字距超宽和绝对行坐标越界可在模块内修复', async t => {
    const fs = require('node:fs/promises');
    const os = require('node:os');
    const { DOMParser } = require('@xmldom/xmldom');
    const design = designFromSpec('');
    const title = '模块内文字检查';
    const points = ['持续核对项目进展并记录变更内容', '保留右侧说明', '保留绝对坐标排版文字', '相邻模块'];
    const raw = [
        '<svg xmlns="http://www.w3.org/2000/svg" id="page-1" width="1280" height="720" viewBox="0 0 1280 720" font-family="Noto Sans CJK SC" data-pptx-page-role="content">',
        '<g id="heading" data-pptx-bounds="80 40 1120 100"><text x="104" y="102" font-size="44">' + title + '</text></g>',
        '<g id="left" data-pptx-bounds="80 180 423 180" letter-spacing="8"><text x="104" y="240" font-size="24">' + points[0] + '</text></g>',
        '<g id="right" data-pptx-bounds="520 180 680 180"><text x="544" y="240" font-size="24">' + points[1] + '</text></g>',
        '<g id="fixed-lines" data-pptx-bounds="80 400 1120 146"><text x="104" y="436" font-size="24"><tspan x="104" y="500">保留绝对坐标</tspan><tspan x="104" y="583">排版文字</tspan></text></g>',
        '<g id="neighbor" data-pptx-bounds="80 562 1120 100"><text x="104" y="620" font-size="24">' + points[3] + '</text></g>',
        '</svg>'
    ].join('');
    const page = { page: 1, id: 'page-1', title, points };
    const contract = { ...page, values: points.map(text => ({ text })) };
    const fixed = extractSvg({ svg: raw }, page, { contract });
    assert.match(fixed, /letter-spacing="8"><text[^>]*><tspan/u);
    assert.deepEqual(inspectPageSource(fixed, contract, {}, { verifyClosedText: true }).missingValues, []);
    assert.equal(inspectPageSource(fixed, contract, {}, { verifyClosedText: true }).unexpectedText, false);
    const document = new DOMParser().parseFromString(fixed, 'image/svg+xml');
    const fixedLines = document.getElementById('fixed-lines');
    const [, top, , height] = fixedLines.getAttribute('data-pptx-bounds').split(/\s+/u).map(Number);
    const textElement = fixedLines.getElementsByTagName('text')[0];
    const shift = Number(textElement.getAttribute('transform').match(/translate\(0 (-?\d+(?:\.\d+)?)\)/u)?.[1] ?? 0);
    const baselines = Array.from(textElement.getElementsByTagName('tspan'), line => Number(line.getAttribute('y')) + shift);
    assert.equal(baselines.length, 2);
    assert.ok(baselines.every(y => y > top && y < top + height), `绝对行基线越出模块：${baselines.join('、')}`);
    if (!pythonBin) {
        t.diagnostic('当前环境缺少 Python 或 PPT Master 矢量检查器，已验证 SVG 折行、坐标与正文保真。');
        return;
    }
    const project = await fs.mkdtemp(pathMod.join(os.tmpdir(), 'pivot-module-bounds-'));
    try {
        for (const [name, content] of Object.entries(projectFiles({ title, template, pages: [page] }, design))) {
            await fs.writeFile(pathMod.join(project, name), content);
        }
        const sourceDir = pathMod.join(project, 'svg_output');
        await fs.mkdir(sourceDir);
        const file = pathMod.join(sourceDir, 'P01.svg');
        const check = async svg => {
            await fs.writeFile(file, svg);
            return spawnSync(pythonBin, [checkerScript, project, '--canonical-authoring', '--stage', 'page', '--page', file, '--json'], { encoding: 'utf8' });
        };
        const before = await check(raw);
        assert.equal(before.status, 1, before.error?.message || before.stdout + before.stderr);
        assert.match(before.stdout, /exceeds .*left.*data-pptx-bounds.*horizontal axis/u);
        assert.match(before.stdout, /exceeds .*fixed-lines.*data-pptx-bounds.*vertical axis/u);
        const after = await check(fixed);
        assert.equal(after.status, 0, after.stdout + after.stderr);
        if (spawnSync(pythonBin, ['-c', 'import pptx']).status === 0) {
            const finalCheck = spawnSync(pythonBin, [checkerScript, project, '--canonical-authoring', '--stage', 'final', '--json'], { encoding: 'utf8' });
            assert.equal(finalCheck.status, 0, finalCheck.stdout + finalCheck.stderr);
            const finalize = spawnSync(pythonBin, [finalizeScript, project], { encoding: 'utf8' });
            assert.equal(finalize.status, 0, finalize.stdout + finalize.stderr);
            const output = pathMod.join(project, 'checked.pptx');
            const exported = spawnSync(pythonBin, [pathMod.join(pathMod.dirname(checkerScript), 'svg_to_pptx.py'), project, '--no-notes', '-o', output], { encoding: 'utf8' });
            assert.equal(exported.status, 0, exported.stdout + exported.stderr);
            const archive = await require('jszip').loadAsync(await fs.readFile(output));
            const slide = await archive.file('ppt/slides/slide1.xml').async('string');
            const texts = Array.from(slide.matchAll(/<a:t>([^<]+)<\/a:t>/gu), ([, content]) => content).join('');
            for (const text of [title, ...points]) assert.ok(texts.includes(text), text);
        }
    } finally {
        await fs.rm(project, { recursive: true, force: true });
    }
});

test('全面质量优化：多行tspan抬字号自动重折行、单页构图预检、自然语言图表引文与双栏图表、深色标准编译与导出页脚对比度', async () => {
    const fsSync = require('node:fs');
    const fsp = require('node:fs/promises');
    const os = require('node:os');
    const pathMod = require('node:path');
    const { spawnSync } = require('node:child_process');
    const { contrast } = require('../client/chat/presentation-colors');
    const { fromRequest } = require('../server/services/presentations/presentation-production-profile');
    const { paletteFor, minimumBodyPx } = require('../server/services/presentations/master/outline-visual-contract');
    const { assertReadableOutlineSvg } = require('../server/services/presentations/master/outline-readable-svg');
    const { assertPageCompositionIntent } = require('../server/services/presentations/master/outline-ai-svg-readability-normalizer');
    const { confirmedOutlineChart } = require('../server/services/presentations/master/outline-chart');
    const { DECLARED_TYPOGRAPHY, createPageRenderer, projectFiles } = require('../server/services/presentations/master/outline-layout');
    const { compileDesignPlan } = require('../server/services/presentations/presentation-design-compiler');
    const { listEditorialTemplates } = require('../server/services/presentations/presentation-editorial-templates');
    const { preparePresentationForExport } = require('../server/services/presentations/presentation-export-service');

    // 1. 补齐 32px 字号档位
    assert.equal(DECLARED_TYPOGRAPHY.body_large, 32);

    // 2. 多行 tspan 抬升字号后自动在卡片边界内重折行并顺延卡片高度
    const profile = fromRequest({ style: '浅色咨询汇报', productionProfile: { minimumBodyFontPt: 18, colorTone: 'light' } });
    const palette = paletteFor({ bg: '#F8FAFC', text: '#172B3A' }, {}, profile);
    const wrapContract = {
        page: 2,
        id: 'p2',
        title: '双栏方案对比分析',
        values: [
            { text: '现有方案：人工逐页核对材料数据与版式规范导致交付周期拉长并且容易产生遗漏风险' },
            { text: '优化方案：全自动核验原文出处与版式边界并实时保留原生对象可编辑性' }
        ]
    };
    const tightTspanSvg = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">',
        `<rect id="bg" x="0" y="0" width="1280" height="720" fill="${palette.bg}" data-pptx-role="background"/>`,
        `<g id="hdr"><text x="72" y="108" font-size="44" font-weight="bold" fill="${palette.text}">双栏方案对比分析</text></g>`,
        '<g id="left-card">',
        `  <rect x="72" y="168" width="540" height="220" rx="12" fill="${palette.surface}" stroke="${palette.border}" stroke-width="1"/>`,
        `  <text x="96" y="220" font-size="20" fill="${palette.text}">`,
        `    <tspan x="96" dy="0" font-size="20" font-weight="bold" fill="${palette.primary}">现有方案：</tspan>`,
        `    <tspan x="96" dy="26" font-size="20" fill="${palette.text}">人工逐页核对材料数据与版式规范导致交付周期拉长并且容易产生遗漏风险</tspan>`,
        '  </text>',
        '</g>',
        '<g id="right-card">',
        `  <rect x="668" y="168" width="540" height="220" rx="12" fill="${palette.surface}" stroke="${palette.border}" stroke-width="1"/>`,
        `  <text x="692" y="220" font-size="20" fill="${palette.text}">`,
        `    <tspan x="692" dy="0" font-size="20" font-weight="bold" fill="${palette.accent}">优化方案：</tspan>`,
        `    <tspan x="692" dy="26" font-size="20" fill="${palette.text}">全自动核验原文出处与版式边界并实时保留原生对象可编辑性</tspan>`,
        '  </text>',
        '</g>',
        '</svg>'
    ].join('');
    const wrappedSvg = extractSvg({ svg: tightTspanSvg }, { id: 'p2', page: 2, layoutHint: '双栏对比' }, {
        defaultPageRole: 'content', totalPages: 4, contract: wrapContract, palette, minBodyPx: minimumBodyPx(profile)
    });
    const tspanCount = (wrappedSvg.match(/<tspan\b/gu) || []).length;
    assert.ok(tspanCount >= 6, `多行 tspan 抬字号后应自动拆行，当前仅 ${tspanCount} 个 tspan`);
    const wrapDiff = inspectPageSource(wrappedSvg, wrapContract, {}, { verifyClosedText: true, totalPages: 4 });
    assert.equal(wrapDiff.missingTitle, false);
    assert.deepEqual(wrapDiff.missingValues, []);
    assert.equal(wrapDiff.unexpectedText, false);
    await assertReadableOutlineSvg(wrappedSvg, { page: wrapContract, profile, palette, totalPages: 4 });

    // 3. 单页构图意图预检：并列与上下双卡对比均放行，单组混排全部对比项时提前拦截
    assertPageCompositionIntent(wrappedSvg, { page: 2, title: wrapContract.title, points: wrapContract.values.map(v => v.text), layoutHint: '双栏对比' }, 4);
    const stackedComparison = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">',
        `<g id="a" data-pptx-bounds="80 180 1100 120"><text x="96" y="230" font-size="24">${wrapContract.values[0].text}</text></g>`,
        `<g id="b" data-pptx-bounds="80 340 1100 120"><text x="96" y="390" font-size="24">${wrapContract.values[1].text}</text></g>`,
        '</svg>'
    ].join('');
    assert.doesNotThrow(
        () => assertPageCompositionIntent(stackedComparison, { page: 2, title: wrapContract.title, points: wrapContract.values.map(v => v.text), layoutHint: '双栏对比' }, 4)
    );
    const mergedComparison = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">',
        `<g id="single" data-pptx-bounds="80 180 1100 300"><text x="96" y="230" font-size="24">${wrapContract.values[0].text}</text><text x="96" y="310" font-size="24">${wrapContract.values[1].text}</text></g>`,
        '</svg>'
    ].join('');
    assert.throws(
        () => assertPageCompositionIntent(mergedComparison, { page: 2, title: wrapContract.title, points: wrapContract.values.map(v => v.text), layoutHint: '双栏对比' }, 4),
        { code: 'PPT_MASTER_OUTLINE_PAGE_COMPOSITION' }
    );

    // 4. 自然语言图表引文核验 + 3 条长要点双栏图表页渲染与真实矢量检查
    const naturalSources = [{
        id: 'mat1',
        title: '季度报告',
        lines: [
            { line: 1, text: 'Q1实现营收达到1.2亿元，Q2实现营收增长至1.8亿元，Q3累计营收突破2.4亿元。' },
            { line: 2, text: '目标Q4实现营收3.0亿元。' }
        ]
    }];
    const confirmedChart = confirmedOutlineChart({
        type: 'column', measure: '营收', unit: '亿元', sourceId: 'mat1',
        rows: [
            { label: 'Q1', value: '1.2', quote: 'Q1实现营收达到1.2亿元' },
            { label: 'Q2', value: '1.8', quote: 'Q2实现营收增长至1.8亿元' },
            { label: 'Q3', value: '2.4', quote: 'Q3累计营收突破2.4亿元' }
        ]
    }, naturalSources);
    assert.ok(confirmedChart, '自然语言连接词的实测图表数据应通过核验');
    assert.equal(confirmedChart.rows.length, 3);
    // 目标语境仍必须拦截
    assert.equal(confirmedOutlineChart({
        type: 'column', measure: '营收', unit: '亿元', sourceId: 'mat1',
        rows: [
            { label: 'Q1', value: '1.2', quote: 'Q1实现营收达到1.2亿元' },
            { label: 'Q4', value: '3.0', quote: '目标Q4实现营收3.0亿元' }
        ]
    }, naturalSources), null);

    const chartDesign = { visualStyle: 'swiss-minimal', mode: 'briefing', ...palette, palette, productionProfile: profile, totalPages: 4 };
    const renderFallback = await createPageRenderer(chartDesign);
    const chartPageData = {
        page: 3, id: 'p3', title: '季度营收趋势与关键洞察',
        points: [
            '第一季度：区域试点启动并实现稳定收入基数',
            '第二季度：核心客户批量上线带动营收显著增长',
            '第三季度：规模化复制持续放量并保持稳健态势'
        ],
        chart: confirmedChart
    };
    const chartSvg = renderFallback(chartPageData, 0);
    await assertReadableOutlineSvg(chartSvg, {
        chart: true,
        page: {
            page: 3,
            title: chartPageData.title,
            extraText: ['营收（亿元）', 'Q1', '1.2', 'Q2', '1.8', 'Q3', '2.4']
        },
        profile,
        palette,
        totalPages: 4
    });

    // 若本机存在 Python 与 svg_quality_checker.py，校验多行重折行页 + 双栏图表页均通过真实质检
    const checkerScript = pathMod.resolve(__dirname, '../artifacts/ppt-master-runtime/skill/scripts/svg_quality_checker.py');
    const pythonBin = ['python', 'python3'].find(bin => spawnSync(bin, ['--version'], { encoding: 'utf8' }).status === 0);
    if (pythonBin && fsSync.existsSync(checkerScript)) {
        const tmpRoot = await fsp.mkdtemp(pathMod.join(os.tmpdir(), 'pivot-full-opt-check-'));
        try {
            const projDir = pathMod.join(tmpRoot, 'proj');
            await fsp.mkdir(pathMod.join(projDir, 'svg_output'), { recursive: true });
            const miniPlan = {
                title: '综合质量验证',
                template: { id: template.id, name: template.name },
                productionProfile: profile,
                pages: [
                    { page: 1, id: 'p2', title: wrapContract.title, points: wrapContract.values.map(v => v.text), layoutHint: '双栏对比' },
                    { page: 2, id: 'p3', title: chartPageData.title, points: chartPageData.points, chart: confirmedChart }
                ]
            };
            const files = projectFiles(miniPlan, chartDesign);
            for (const [name, content] of Object.entries(files)) await fsp.writeFile(pathMod.join(projDir, name), content, 'utf8');
            const p1 = pathMod.join(projDir, 'svg_output', 'P01.svg');
            const p2 = pathMod.join(projDir, 'svg_output', 'P02.svg');
            await fsp.writeFile(p1, wrappedSvg, 'utf8');
            await fsp.writeFile(p2, chartSvg, 'utf8');
            for (const file of [p1, p2]) {
                const res = spawnSync(pythonBin, [checkerScript, projDir, '--canonical-authoring', '--stage', 'page', '--page', file, '--json'], { encoding: 'utf8' });
                assert.equal(res.status, 0, `${pathMod.basename(file)} 真实 svg_quality_checker 未通过:\n${res.stdout}\n${res.stderr}`);
            }
        } finally {
            await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => { });
        }
    }

    // 5. 标准 AI 编译支持深色配色、自定义最小正文字号、>90字已确认大纲标题兼容及高对比导出页脚
    const editorialTemplate = listEditorialTemplates().find(item => item.id === 'executive-clean');
    const longConfirmedTitle = '针对跨区域算力基础设施建设与离线运维协同体系在二〇二六年度的阶段性推进计划及各业务条线资源协同配置总体说明方案汇报';
    assert.ok(longConfirmedTitle.length > 50 && longConfirmedTitle.length <= 180);
    const darkStandardProfile = fromRequest({ productionProfile: { colorTone: 'dark', minimumBodyFontPt: 22 } });
    const compiled = await compileDesignPlan({
        title: '深色标准演示测试',
        productionProfile: darkStandardProfile,
        slides: [
            { title: longConfirmedTitle, layout: 'cover', points: ['核心主题摘要'] },
            { title: '执行安排', layout: 'content', points: ['第一阶段：完成基础环境部署与安全核验', '第二阶段：推进业务迁移与持续观测'], sourceRefs: ['src_1'] }
        ]
    }, editorialTemplate, [{ id: 'src_1', title: '内部方案文档', text: '第一阶段完成基础环境部署，第二阶段推进业务迁移。' }]);
    assert.equal(compiled.presentation.theme.colors.background, '#0B1220');
    const contentSlide = compiled.presentation.slides[1];
    const bodyEl = contentSlide.elements.find(el => el.type === 'text' && !el.locked && el.id !== 'title');
    assert.ok(bodyEl.style.fontSize >= Math.ceil(22 / 0.75), `自定义 22pt 正文下限应生效，当前 ${bodyEl.style.fontSize}px`);

    const exportedContent = preparePresentationForExport(compiled.presentation, { showSourceRefs: true });
    const footerEl = exportedContent.slides[1].elements.find(el => el.id === 'pivotExport_sources');
    assert.ok(footerEl, '应生成导出页脚来源条');
    assert.ok(footerEl.style.fontSize >= 11);
    assert.ok(contrast(exportedContent.slides[1].background?.fill || exportedContent.theme.colors.background, footerEl.style.color) >= 4.5);

    // 6. 深色标准模板下的图表与表格渲染（SVG + 原生 PPTX）高对比适配、单页 designSpec 精简与保底页单页重排
    const { chartSvg: renderGraphicsChartSvg } = require('../client/chat/presentation-graphics');
    const { renderPresentation } = require('../server/services/presentations/presentation-renderer');
    const { retryOutlinePage, outlineProgress } = require('../server/services/presentations/master/outline-production');
    const { authorOutlinePage } = require('../server/services/presentations/master/outline-ai-page-author');
    const Zip = require('jszip');

    const darkDataDeck = await compileDesignPlan({
        title: '深色图表与表格适配测试',
        productionProfile: darkStandardProfile,
        slides: [
            { title: '深色数据总览', layout: 'cover', points: ['季度实测汇报'] },
            { title: '季度营收趋势', layout: 'chart', points: ['持续稳健增长'], chart: { type: 'bar', columns: ['季度', '营收'], rows: [['Q1', 120], ['Q2', 180], ['Q3', 240]] } },
            { title: '分项指标明细', layout: 'table', points: ['核心指标核对'], table: { columns: ['指标', '数值'], rows: [['节点数', '64台'], ['可用率', '99.5%']] } }
        ]
    }, editorialTemplate, []);
    const darkChartEl = darkDataDeck.presentation.slides[1].elements.find(el => el.type === 'chart');
    const darkTableEl = darkDataDeck.presentation.slides[2].elements.find(el => el.type === 'table');
    assert.equal(darkChartEl.options.background, '#131F36');
    assert.equal(darkChartEl.options.textColor, '#F1F5F9');
    const renderedChartSvg = renderGraphicsChartSvg(darkChartEl, 600, 360);
    assert.match(renderedChartSvg, /fill="#131F36"/u);
    assert.doesNotMatch(renderedChartSvg, /<rect[^>]*fill="#FFFFFF"/u);
    assert.equal(darkTableEl.style.cellFill, '#131F36');
    assert.ok(contrast(darkTableEl.style.headerFill, darkTableEl.style.headerColor) >= 4.5);
    assert.ok(contrast(darkTableEl.style.cellFill, darkTableEl.style.cellColor) >= 4.5);

    const pptxRendered = await renderPresentation(darkDataDeck.presentation, 'pptx');
    const pptxZip = await Zip.loadAsync(pptxRendered.buffer);
    const chartXmlFile = Object.keys(pptxZip.files).find(name => /^ppt\/charts\/chart\d+\.xml$/u.test(name));
    assert.ok(chartXmlFile, '深色 PPTX 应包含原生图表 XML');
    const chartXml = await pptxZip.file(chartXmlFile).async('string');
    assert.match(chartXml, /F1F5F9/iu);

    // 验证单页精排过滤掉无关 CLI/目录章节并收敛 designSpec 体积
    const verboseSpec = [
        '# Style Spec',
        '## Visual Style & Layout\n使用现代双栏卡片与强对比层级。',
        '## Project Initialization\n' + 'init script line '.repeat(400),
        '## CLI Commands\n' + 'python scripts/export.py '.repeat(400),
        '## Typography\n主标题 44px，正文 24px。'
    ].join('\n\n');
    let capturedUserPayload = null;
    await authorOutlinePage({
        user: { id: 1 },
        state: { request: {}, budget: { tokens: 0, limit: 200000 } },
        outline: { title: '精简规范测试', template: { id: template.id, name: template.name }, productionProfile: profile,
            pages: [{ page: 2, id: 'p2', title: wrapContract.title, points: wrapContract.values.map(v => v.text), layoutHint: '双栏对比' }] },
        page: { page: 2, id: 'p2', title: wrapContract.title, points: wrapContract.values.map(v => v.text), layoutHint: '双栏对比' },
        contract: wrapContract,
        design: chartDesign,
        visualSystem: { themeName: '测试主题', palette, motifs: [], pageBlueprints: [] },
        templateSpec: { id: template.id, text: verboseSpec },
        hooks: { ensureCurrent: async () => { }, signal: new AbortController().signal },
        deps: {
            resolveModel: async () => ({ id: 'mock', maxOutputTokens: 8192, contextWindow: 64000 }),
            callModel: async (_model, messages) => {
                capturedUserPayload = JSON.parse(messages[1].content);
                return JSON.stringify({ svg: wrappedSvg, composition: '双栏对比' });
            }
        }
    });
    assert.ok(capturedUserPayload.selectedTemplate.designSpec.length < 5000);
    assert.doesNotMatch(capturedUserPayload.selectedTemplate.designSpec, /Project Initialization|CLI Commands/u);
    assert.match(capturedUserPayload.selectedTemplate.designSpec, /Visual Style & Layout/u);

    // 验证已完成任务中的保底版式页允许单页重新 AI 精排，而正常 AI 精排页不可误重试
    const oldFallbackReason = ' 页面包含已确认大纲之外的文字, 请请仅使用确认后的标题和要点！\n';
    const completedState = {
        deliveryReceipt: { sha256: 'a'.repeat(64) },
        outline: {
            issues: [],
            pages: [
                { page: 1, id: 'p1', title: '封面', points: ['摘要'] },
                { page: 2, id: 'p2', title: '降级页', points: ['要点一'] }
            ]
        },
        outlineProduction: {
            aiWindow: true,
            pages: [
                { contract: { page: 1 }, status: 'passed', renderMode: 'ai', attempts: 1, retryUntil: 4, failures: [] },
                { contract: { page: 2 }, status: 'passed', renderMode: 'fallback', fallbackReason: oldFallbackReason, attempts: 4, retryUntil: 4,
                    failures: [{ message: oldFallbackReason, actual: ['候选文字'] }] }
            ]
        }
    };
    const progressBefore = outlineProgress(completedState);
    assert.equal(progressBefore[0].canRetry, false);
    assert.equal(progressBefore[1].canRetry, true);
    assert.equal(progressBefore[1].fallbackReason, 'AI 候选稿包含未确认的文字。');
    assert.deepEqual(progressBefore[1].failures, [{ message: 'AI 候选稿包含未确认的文字。', actual: ['候选文字'] }]);
    assert.equal(completedState.outlineProduction.pages[1].fallbackReason, oldFallbackReason);
    completedState.outlineProduction.visualReview = { pages: [{ page: 2 }] };
    retryOutlinePage(completedState, 2);
    assert.equal(outlineProgress(completedState)[1].finalVisual, undefined);
    assert.equal(completedState.outlineProduction.visualReview, undefined);
    assert.equal(completedState.outlineProduction.pages[1].status, 'pending');
    assert.equal(completedState.outlineProduction.pages[1].renderMode, undefined);
    assert.equal(completedState.deliveryReceipt, undefined);
    assert.throws(() => retryOutlinePage(completedState, 1), { code: 'PPT_MASTER_OUTLINE_PAGE_RETRY_UNAVAILABLE' });
});

test('已确认大纲生成可编辑初稿时保留每页逐页叙事 intent（职责与阶段），避免编辑页读取 slides[0].intent 为 undefined', async () => {
    const { createAvailableMaterialsDraft } = require('../server/services/presentations/master/available-outline-rewrite');
    const { getBuiltInTemplate } = require('../server/services/presentations/presentation-templates');
    const editorialTemplate = getBuiltInTemplate('executive-clean');
    const resolvedTemplate = { id: editorialTemplate.id, version: editorialTemplate.version, definition: editorialTemplate };
    const plan = {
        id: 'plan_intent_test',
        title: '无独立引擎时继续制作',
        standardTemplateId: 'executive-clean',
        materials: [{ id: 'source_1', title: '材料一', type: '用户输入', locator: '正文', text: '本阶段围绕流程在线化与标准协同展开说明。' }],
        productionProfile: { audience: '管理层', purpose: '说明在线化进展', consumptionMode: 'presentation', targetDurationSeconds: 600, minimumBodyFontPt: 18 },
        pages: [
            { id: 'page_1', title: '无独立引擎时继续制作', purpose: '开场明确汇报主题', points: ['流程在线化与标准协同'], sourceRefs: ['source_1'], layoutHint: 'cover' },
            { id: 'page_2', title: '核心进展概览', purpose: '拆解主要业务模块', points: ['围绕流程在线化展开说明'], sourceRefs: ['source_1'], layoutHint: 'title-content' },
            { id: 'page_3', title: '后续推进建议', purpose: '收束并明确下一步', points: ['持续推进标准协同'], sourceRefs: ['source_1'], layoutHint: 'summary' }
        ]
    };
    let savedPayload = null;
    const result = await createAvailableMaterialsDraft({ id: 1 }, plan, {
        presentationService: {
            resolveTemplateForUser: async () => resolvedTemplate,
            createPresentation: async (_user, payload) => {
                savedPayload = payload;
                return { id: 'draft_intent_1', ...payload };
            }
        }
    });
    assert.equal(result.draftId, 'draft_intent_1');
    assert.equal(savedPayload.content.slides.length, 3);
    assert.deepEqual(savedPayload.content.slides.map(slide => slide.intent), [
        { purpose: '开场明确汇报主题', takeaway: '', stage: 'opening', relation: 'none', bridgeToNext: '', durationSeconds: 0 },
        { purpose: '拆解主要业务模块', takeaway: '', stage: 'content', relation: 'none', bridgeToNext: '', durationSeconds: 0 },
        { purpose: '收束并明确下一步', takeaway: '', stage: 'closing', relation: 'none', bridgeToNext: '', durationSeconds: 0 }
    ]);
});

const engineImage = process.env.PIVOT_TEST_OUTLINE_ENGINE_IMAGE;
test('独立执行器完成模板制作并返回 PPTX 回读核验', { skip: !engineImage, timeout: 660000 }, async t => {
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
        // 与构建验收一致，为执行器的五分钟冷启动自检保留完整时间。
        const readyBy = Date.now() + 330000;
        while (!listening && Date.now() < readyBy) {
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
        const execute = async (actor, taskId, action) => {
            const response = await client.execute(actor, taskId, action, { env });
            assert.equal(response.ok, true, response.error);
            return response.result;
        };
        for (const quick of [true, false]) await t.test(quick ? '快速初稿无规范锁导出程序排版页' : '默认自主制作先规划再精排，保留单页保底', async () => {
            const { drive } = require('../server/services/presentations/master/driver');
            const pages = ['项目说明', '工作目标'].map(title => ({ title, keyPoints: ['核对范围', '保留记录'], layout: 'grid' }));
            const user = { id: 1 }, id = 'tooltask_' + randomBytes(24).toString('base64url');
            const state = { steps: 0, usedTokens: 0, request: { title: '项目情况', instruction: '按所给主题制作简报',
                operation: 'generate', profile: quick ? 'quick' : 'default', draftFirst: true, requireOutlineContent: true,
                pageStrategy: quick ? 'components' : 'precision', modelId: 'fixture', productionProfile: { minimumBodyFontPt: 18 },
                template: quick ? null : { type: 'runtime', id: 'master-style-solution-proposal' },
                inputFiles: [], pageCount: pages.length, maxSteps: 20, tokenBudget: 0 } };
            initializeReview(state);
            const { receipt } = await drive(user, id, state, {
                ensureCurrent: async () => {}, checkpoint: async () => {}, signal: new AbortController().signal
            }, {
                execute, resolveModel: async () => ({ context_window_tokens: 256000, max_tokens: 12000 }),
                callModel: async (_model, messages) => {
                    if (!state.outline) return { planPages: { offset: 0, summary: '项目简报', pages } };
                    const input = JSON.parse(messages[1].content);
                    if (input.outlinePages) return { themeName: '项目简报', palette: input.selectedTemplate.fallbackPalette,
                        pageBlueprints: pages.map((page, i) => ({ page: i + 1, layout: page.layout })) };
                    if (input.page.page === 2) return { svg: '<svg>' };
                    const render = await createPageRenderer(state.outlineProduction.design);
                    return { svg: render(state.outline.pages[0], 0, 'template') };
                }
            });
            assert.equal(receipt.packageCheck.checkedValues, 4);
            assert.deepEqual(state.outlineProduction.pages.map(page => page.renderMode), quick ? ['structured', 'structured'] : ['ai', 'fallback']);
            const bytes = await client.file(user, id, 'outputs', 'presentation.pptx', 60 * 1024 * 1024, env);
            const composition = await require('../server/services/presentations/master/outline-package-review').verifyOutlinePackage(bytes, state.outline);
            const { checklist } = require('../server/services/presentations/master/review-plan').exportReview(state, state.managedProject);
            const review = await require('../server/services/presentations/master/outline-render-review').verifyRenderedOutline(user, id, {
                exportPath: state.lastExport.path, digest: receipt.sha256, checklist, outline: state.outline, composition
            }, { execute, readOutput: (actor, taskId, file, max) => client.file(actor, taskId, 'outputs', file, max, env) });
            assert.equal(review.pages.length, 2);
            assert.deepEqual(state.outline.componentPages, quick ? [1, 2] : [2]);
        });
        await t.test('自主制作八页，修复边界和规范后自动复检并回读交付文件', async () => {
            const fixture = require('../scripts/test_support/ppt_master_default_model');
            const { drive } = require('../server/services/presentations/master/driver');
            const { actionSummary } = require('../server/services/presentations/master/observations');
            const pages = ['项目说明', '工作目标', '组织安排', '技术准备', '实施步骤', '质量检查', '风险提示', '后续计划']
                .map(title => ({ title, fact: '请核对' + title + '并保留工作记录' }));
            const user = { id: 1 }, id = 'tooltask_' + randomBytes(24).toString('base64url');
            const state = { steps: 0, usedTokens: 0, request: { title: '项目情况', instruction: '按八页主题制作简报',
                operation: 'generate', profile: 'default', draftFirst: true, requireOutlineContent: true,
                inputFiles: [], pageCount: pages.length, maxSteps: 60, tokenBudget: 0 } };
            initializeReview(state);
            let modelCalls = 0;
            const calls = [];
            const hooks = { ensureCurrent: async () => {}, checkpoint: async () => {}, signal: new AbortController().signal };
            const { receipt } = await drive(user, id, state, hooks, {
                execute: async (actor, taskId, action) => {
                    calls.push(action.tool || action.action);
                    return execute(actor, taskId, action);
                },
                resolveModel: async () => ({ context_window_tokens: 256000, max_tokens: 12000 }),
                callModel: async () => {
                    const project = state.managedProject;
                    const call = modelCalls++;
                    if (!call) return { requestInput: { kind: 'confirmation', stage: 'design', question: '核对清单',
                        plan: { project, summary: '八页项目简报', pages: pages.map(page => ({ title: page.title, keyPoints: [page.fact], values: [] })) } } };
                    if (call === 1) return { actions: [
                        { action: 'write', path: project + '/design_spec.md', text: fixture.spec(pages).replace('| Page Count | 3 |', '| Page Count | 8 |') },
                        { action: 'write', path: project + '/spec_lock.md', text: fixture.lock().replace('- body: 32', '- body："32 px"')
                            .replace('- P03: anchor', pages.slice(2).map((_, i) => '- P0' + (i + 3) + ': anchor').join('\n')) }
                    ] };
                    assert.ok(call < 5, '完成全部源页后无需模型调度检查与导出。' + JSON.stringify(state.usageDiagnostics.at(-1)?.turnSummary));
                    const start = [0, 0, 0, 1, 5][call];
                    const actions = pages.slice(start, call === 2 ? 1 : start + 4).map((page, i) => ({
                        action: 'write', path: project + '/svg_output/P0' + (start + i + 1) + '.svg',
                        text: fixture.slide(page).replace(' data-pptx-bounds="88 60 1104 110"', '')
                            .replace('88 220 1104 300', '88 220 360 300')
                    }));
                    if (call === 2) actions.push({ action: 'run', tool: 'check_svg',
                        args: [project, '--canonical-authoring', '--stage', 'page', '--page', actions[0].path, '--json'] });
                    return { actions };
                }
            });
            assert.equal(modelCalls, 5);
            assert.equal(actionSummary(state.messages).pageRewrites, 0);
            assert.equal(calls.filter(tool => tool === 'check_svg').length, 9);
            assert.equal(receipt.packageCheck.checkedPages, 8);
            assert.equal(receipt.packageCheck.checkedValues, 8);
            const bytes = await client.file(user, id, 'outputs', 'presentation.pptx', 60 * 1024 * 1024, env);
            assert.equal(sha256(bytes), receipt.sha256);
            const zip = await Zip.loadAsync(bytes);
            for (const [index, page] of pages.entries()) {
                const xml = await zip.file('ppt/slides/slide' + (index + 1) + '.xml').async('string');
                const text = [...xml.matchAll(/<a:t>([^<]+)<\/a:t>/gu)].map(match => match[1]).join('');
                assert.ok(text.includes(page.title) && text.includes(page.fact));
            }
        });
        await t.test('八页模板稿按两批结构化清单生成，纠正第二批偏移后回读全部正文和讲稿', async () => {
            const { drive } = require('../server/services/presentations/master/driver');
            const { componentOutline } = require('../server/services/presentations/master/component-production');
            const pages = ['项目说明', '工作目标', '组织安排', '技术准备', '实施步骤', '质量检查', '风险提示', '后续计划']
                .map((title, i) => ({ title, keyPoints: ['核对' + title + '的范围', '保留交付记录'],
                    layout: ['template', 'linear', 'grid', 'split', 'sequence', 'steps', 'grid', 'linear'][i] }));
            const user = { id: 1 }, id = 'tooltask_' + randomBytes(24).toString('base64url');
            const state = { steps: 0, usedTokens: 0, request: { title: '项目情况', instruction: '按八页主题制作简报',
                operation: 'generate', profile: 'default', draftFirst: true, requireOutlineContent: true,
                template: { type: 'runtime', id: 'master-style-solution-proposal' },
                inputFiles: [], pageCount: pages.length, maxSteps: 60, tokenBudget: 0 } };
            initializeReview(state);
            let calls = 0;
            const { receipt } = await drive(user, id, state, {
                ensureCurrent: async () => {}, checkpoint: async () => {}, signal: new AbortController().signal
            }, {
                execute, resolveModel: async () => ({ context_window_tokens: 256000, max_tokens: 12000 }),
                callModel: async (_model, messages) => {
                    calls++;
                    if (calls === 1) return { planPages: { offset: 0, summary: '项目简报', pages: pages.slice(0, 4) } };
                    if (calls === 2) return { planPages: { offset: 5, pages: pages.slice(4) } };
                    assert.equal(calls, 3);
                    assert.match(messages[0].content, /收到 offset=5.*下一 offset=4/u);
                    return { planPages: { pages: pages.slice(4) } };
                }
            });
            assert.equal(calls, 3);
            assert.equal(state.actionRetries, 1);
            assert.equal(receipt.packageCheck.checkedValues, 16);
            const bytes = await client.file(user, id, 'outputs', 'presentation.pptx', 60 * 1024 * 1024, env);
            assert.equal(sha256(bytes), receipt.sha256);
            const approved = componentOutline(state);
            const composition = await require('../server/services/presentations/master/outline-package-review').verifyOutlinePackage(bytes, approved);
            const { checklist } = require('../server/services/presentations/master/review-plan').exportReview(state, state.managedProject);
            const review = await require('../server/services/presentations/master/outline-render-review').verifyRenderedOutline(user, id, {
                exportPath: state.lastExport.path, digest: receipt.sha256, checklist, outline: approved, composition
            }, { execute, readOutput: (actor, taskId, file, max) => client.file(actor, taskId, 'outputs', file, max, env) });
            assert.equal(review.pages.length, 8);
            assert.equal(review.pptxDigest, receipt.sha256);
        });
        await t.test('正负混合、全负、全零图表导出并回读原生数据', async () => {
            const materials = [], slides = [];
            for (const [type, name, values] of [['column', '季度对比', [-150, 120]], ['bar', '经营亏损', [-150, -60]], ['line', '收支平衡', [0, 0]]]) {
                const sourceId = 'src_' + type;
                const headerQuote = '| 季度 | 净利润(万元) |';
                const rows = values.map((v, i) => ({ label: 'Q' + (i + 1), value: String(v), quote: '| Q' + (i + 1) + ' | ' + v + ' |' }));
                materials.push({ id: sourceId, title: name, text: [headerQuote, ...rows.map(row => row.quote)].join('\n') });
                slides.push({ id: 'page_' + type, title: name, keyPoints: [], layoutHint: 'chart',
                    chart: { type, sourceId, measure: '净利润', unit: '万元', headerQuote, rows } });
            }
            const state = stateFor({ outline: { title: '季度经营情况', slides }, materials });
            state.outline.sources = materials;
            assert.deepEqual(state.outline.issues, []);
            const user = { id: 1 }, id = 'tooltask_' + randomBytes(24).toString('base64url');
            const { receipt } = await driveOutline(user, id, state, { ensureCurrent: async () => {}, checkpoint: async () => {} }, { execute });
            assert.equal(receipt.packageCheck.checkedPages, 3);
            const bytes = await client.file(user, id, 'outputs', 'presentation.pptx', 60 * 1024 * 1024, env);
            assert.equal(sha256(bytes), receipt.sha256);
            await require('../server/services/presentations/master/outline-package-review').verifyOutlinePackage(bytes, state.outline);
        });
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
                const hooks = { ensureCurrent: async () => { }, checkpoint: async () => { }, signal: new AbortController().signal };
                const { receipt } = await driveOutline(user, id, state, hooks, { execute });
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
        await run('docker', ['rm', '-fv', name]).catch(() => { });
    }
});

test('保底版式全用途零构图碰撞、AI SVG 变换底色与卡片分隔符规范化及瞬态错误隔离', async () => {
    const fsSync = require('node:fs');
    const fsp = require('node:fs/promises');
    const os = require('node:os');
    const pathMod = require('node:path');
    const { spawnSync } = require('node:child_process');
    const { fromRequest } = require('../server/services/presentations/presentation-production-profile');
    const { paletteFor, minimumBodyPx } = require('../server/services/presentations/master/outline-visual-contract');
    const { createPageRenderer, projectFiles } = require('../server/services/presentations/master/outline-layout');
    const { describeSvgComposition, repeatedComposition } = require('../server/services/presentations/master/outline-composition-review');
    const { extractSvg } = require('../server/services/presentations/master/outline-ai-page-author');
    const { inspectPageSource } = require('../server/services/presentations/master/authoring-pages');
    const { assertReadableOutlineSvg } = require('../server/services/presentations/master/outline-readable-svg');

    // 1. 八页全用途保底版式互不发生跨用途构图碰撞，且通过真实 svg_quality_checker 终稿校验
    const profile = fromRequest({ style: '浅色咨询汇报', productionProfile: { minimumBodyFontPt: 18, colorTone: 'light' } });
    const palette = paletteFor({ bg: '#F8FAFC', text: '#172B3A' }, {}, profile);
    const pages = [
        { page: 1, id: 'p1', title: '年度数字化转型汇报', layoutHint: '封面', points: ['聚焦组织协同与架构演进'] },
        { page: 2, id: 'p2', title: '汇报目录与结构', layoutHint: '目录', points: ['背景与现状评估', '核心推进路径', '重点风险防控'] },
        { page: 3, id: 'p3', title: '第一部分：现状诊断', layoutHint: '章节过渡', points: ['梳理业务瓶颈与能力短板', '明确阶段性治理目标'] },
        { page: 4, id: 'p4', title: '新旧架构核心差异', layoutHint: '双栏对比', points: ['传统方案：系统耦合度高且维护成本偏高', '目标架构：模块化拆分提升扩展弹性'] },
        { page: 5, id: 'p5', title: '四阶段实施路线图', layoutHint: '流程步骤', points: ['调研梳理', '试点上线', '全面推广', '持续优化'] },
        { page: 6, id: 'p6', title: '三项核心风险与应对', layoutHint: 'three-card', points: ['进度风险：建立双周里程碑评审', '数据风险：全链路校核与容灾演练', '协同风险：设立跨部门联合推进组'] },
        { page: 7, id: 'p7', title: '关键保障举措说明', layoutHint: '正文要点', points: ['组织保障：成立专项工作组', '制度保障：完善变更评审规范', '技术保障：建设自动化观测体系', '培训保障：开展分层实操演练'] },
        { page: 8, id: 'p8', title: '总结与下一步行动', layoutHint: '总结结尾', points: ['按季度复盘阶段成果并动态校准资源投入'] }
    ];
    const design = { visualStyle: 'swiss-minimal', mode: 'briefing', ...palette, palette, productionProfile: profile, totalPages: pages.length };
    const renderFallback = await createPageRenderer(design);
    const renderedSvgs = pages.map(page => renderFallback(page, 0));
    const compositions = renderedSvgs.map((svg, idx) => describeSvgComposition(svg, pages[idx], pages.length));
    assert.equal(repeatedComposition(compositions), null, '不同用途保底版式不应出现跨用途构图碰撞');
    // grid 与 content 同属通用内容卡片组不误判，但 process 与 comparison 同构图仍须拦截
    assert.equal(repeatedComposition([
        { page: 5, family: 'grid', signature: 'sig-body', regions: 4 },
        { page: 6, family: 'content', signature: 'sig-body', regions: 4 }
    ]), null);
    assert.deepEqual(repeatedComposition([
        { page: 5, family: 'process', signature: 'sig-same', regions: 4 },
        { page: 6, family: 'comparison', signature: 'sig-same', regions: 4 }
    ]), { page: 6, previousPage: 5 });

    // 2. AI SVG 含 transform 卡片、标题/正文间分隔线、结构徽标（步骤 1 / VS / P2/6）及居中长文抬字号后均通过核验
    const darkProfile = fromRequest({ style: '深海科技', productionProfile: { minimumBodyFontPt: 18, colorTone: 'dark' } });
    const darkPalette = paletteFor({ bg: '#0B1220', text: '#F1F5F9' }, { bg: '#0B1220', surface: '#142038', surfaceAlt: '#1C2C4A', text: '#F1F5F9', primary: '#67D5F5', accent: '#F5B84B', border: '#37516F' }, darkProfile);
    const aiContract = {
        page: 2,
        title: '双栏方案对比分析',
        values: [
            { text: '传统方式：人工逐项核对耗时且易遗漏边界细节' },
            { text: '智能引擎：自动完成原文出处核对与矢量边界防重叠排版' }
        ]
    };
    const aiSvgRaw = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">',
        `<rect id="bg" x="0" y="0" width="1280" height="720" fill="${darkPalette.bg}" data-pptx-role="background"/>`,
        `<g id="heading" data-pptx-bounds="80 48 1120 76"><text x="640" y="102" text-anchor="middle" font-size="44" font-weight="bold" fill="${darkPalette.text}">双栏方案对比分析</text></g>`,
        `<g id="card-1" transform="translate(80 168)" data-pptx-bounds="80 168 510 380">`,
        `<rect x="0" y="0" width="510" height="380" rx="12" fill="${darkPalette.surface}" stroke="${darkPalette.border}" data-pptx-role="decoration"/>`,
        `<rect x="24" y="20" width="96" height="34" rx="17" fill="${darkPalette.primary}" data-pptx-role="decoration"/>`,
        `<text x="72" y="44" text-anchor="middle" font-size="16" font-weight="bold" fill="#FFFFFF">步骤 1</text>`,
        `<text x="24" y="104" font-size="20" font-weight="bold" fill="${darkPalette.primary}">传统方式</text>`,
        `<line x1="24" y1="122" x2="486" y2="122" stroke="${darkPalette.border}" stroke-width="1" data-pptx-role="decoration"/>`,
        `<text x="24" y="162" font-size="20" fill="${darkPalette.text}">人工逐项核对耗时且易遗漏边界细节</text>`,
        '</g>',
        `<g id="vs-badge" data-pptx-bounds="610 320 60 44"><text x="640" y="350" text-anchor="middle" font-size="20" font-weight="bold" fill="${darkPalette.accent}">VS</text></g>`,
        `<g id="card-2" transform="translate(690 168)" data-pptx-bounds="690 168 510 380">`,
        `<rect x="0" y="0" width="510" height="380" rx="12" fill="${darkPalette.surface}" stroke="${darkPalette.border}" data-pptx-role="decoration"/>`,
        `<text x="255" y="104" text-anchor="middle" font-size="20" fill="${darkPalette.text}">智能引擎：自动完成原文出处核对与矢量边界防重叠排版</text>`,
        '</g>',
        `<g id="page-num" data-pptx-role="page-number" data-pptx-bounds="1140 676 70 30"><text x="1150" y="698" font-size="16" fill="${darkPalette.muted}">P2/6</text></g>`,
        '</svg>'
    ].join('');
    const normalizedAiSvg = extractSvg({ svg: aiSvgRaw }, { id: 'p2', page: 2, layoutHint: '双栏对比' }, {
        defaultPageRole: 'content', totalPages: 6, contract: aiContract, palette: darkPalette, minBodyPx: minimumBodyPx(darkProfile)
    });
    const diff = inspectPageSource(normalizedAiSvg, aiContract, { checklistGroupedValues: 1 }, { verifyClosedText: true, totalPages: 6 });
    assert.equal(diff.missingTitle, false);
    assert.deepEqual(diff.missingValues, []);
    assert.equal(diff.unexpectedText, false);
    await assertReadableOutlineSvg(normalizedAiSvg, { page: aiContract, profile: darkProfile, palette: darkPalette, totalPages: 6 });

    const checkerScript = pathMod.resolve(__dirname, '../artifacts/ppt-master-runtime/skill/scripts/svg_quality_checker.py');
    const pythonBin = ['python', 'python3'].find(bin => spawnSync(bin, ['--version'], { encoding: 'utf8' }).status === 0);
    if (pythonBin && fsSync.existsSync(checkerScript)) {
        const tmpRoot = await fsp.mkdtemp(pathMod.join(os.tmpdir(), 'pivot-fallback-ai-check-'));
        try {
            const projDir = pathMod.join(tmpRoot, 'proj');
            await fsp.mkdir(pathMod.join(projDir, 'svg_output'), { recursive: true });
            const files = projectFiles({ title: '八页全用途验证', template: { id: template.id, name: template.name }, productionProfile: profile, pages }, design);
            for (const [name, content] of Object.entries(files)) await fsp.writeFile(pathMod.join(projDir, name), content, 'utf8');
            for (let i = 0; i < renderedSvgs.length; i++) {
                await fsp.writeFile(pathMod.join(projDir, 'svg_output', `P${String(i + 1).padStart(2, '0')}.svg`), renderedSvgs[i], 'utf8');
            }
            const finalRes = spawnSync(pythonBin, [checkerScript, projDir, '--canonical-authoring', '--stage', 'final', '--json'], { encoding: 'utf8' });
            assert.equal(finalRes.status, 0, `八页保底版式真实终稿质检未通过:\n${finalRes.stdout}\n${finalRes.stderr}`);
            const aiFile = pathMod.join(projDir, 'svg_output', 'P02.svg');
            await fsp.writeFile(aiFile, normalizedAiSvg, 'utf8');
            const aiRes = spawnSync(pythonBin, [checkerScript, projDir, '--canonical-authoring', '--stage', 'page', '--page', aiFile, '--json'], { encoding: 'utf8' });
            assert.equal(aiRes.status, 0, `AI 规范化页面真实质检未通过:\n${aiRes.stdout}\n${aiRes.stderr}`);
        } finally {
            await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => { });
        }
    }

    // 3. 单页瞬态限流（429）仅降级当前页并关闭预取，不误杀后续页 AI 精排；单页构图碰撞在制作中即触发重排
    const threePagePlan = {
        ...input,
        outline: {
            title: '瞬态与构图预检验证',
            slides: [
                { id: 's1', title: '总体方案封面', layoutHint: 'cover', keyPoints: ['核心目标概述'] },
                { id: 's2', title: '方案双栏对比', layoutHint: 'comparison', keyPoints: ['方案甲：低成本稳态部署', '方案乙：弹性扩展架构'] },
                { id: 's3', title: '三步落地流程', layoutHint: 'process', keyPoints: ['步骤准备', '灰度发布', '全面验收'] }
            ]
        }
    };
    const transientState = stateFor(threePagePlan);
    transientState.request.modelId = 'model-1';
    const hooks = { ensureCurrent: async () => { }, checkpoint: async () => { } };
    const written = new Map();
    const specText = '# Template Spec\n- **Preferred Mode**: briefing\n- **Preferred Visual Style**: swiss-minimal\n';
    const mockExec = async (_user, _id, action) => {
        if (action.action === 'health') return { status: 'ready', managedProject: 1, currentExport: 1, deliveryChecklist: 1, checklistGroupedValues: 1 };
        if (action.action === 'list') return { files: [{ path: 'pivot_authoring/validation/workflow.log' }] };
        if (action.action === 'read_runtime' || action.action === 'read') return { text: specText };
        if (action.action === 'copy_template') return { ok: true };
        if (action.action === 'validate_template') return { exitCode: 0 };
        if (action.action === 'write') { written.set(action.path, action.text); return { path: action.path, sha256: sha256(action.text) }; }
        if (action.tool === 'apply_template') return { exitCode: 0, templateSpecDigest: sha256(specText) };
        if (action.action === 'run') return { exitCode: 0 };
        if (action.action === 'deliver') {
            return {
                packageCheck: {
                    checklistDigest: sha256(JSON.stringify(action.checklist)),
                    slideCount: 3,
                    checkedPages: 3,
                    checkedValues: action.checklist.reduce((sum, row) => sum + row[1].length, 0),
                    templateSpecDigest: sha256(specText)
                }
            };
        }
        return {};
    };
    const buildOkSvg = (id, title, pts, variant) => {
        const yTitle = variant === 'process' ? 76 : 68;
        const xTitle = variant === 'process' ? 128 : 92;
        const cards = pts.map((pt, idx) => {
            const left = variant === 'process' ? 76 + idx * 380 : 92 + idx * 560;
            const width = variant === 'process' ? 356 : 520;
            return `<g id="pt-${idx + 1}" data-pptx-bounds="${left} 190 ${width} 220"><rect x="${left}" y="190" width="${width}" height="220" rx="10" fill="#FFFFFF" stroke="#CED9E5" data-pptx-role="decoration"/><text x="${left + 20}" y="246" font-size="24" fill="#172B3A">${pt}</text></g>`;
        }).join('');
        return `<svg xmlns="http://www.w3.org/2000/svg" id="${id}" width="1280" height="720" viewBox="0 0 1280 720" font-family="Noto Sans CJK SC" data-pptx-page-role="${variant === 'cover' ? 'cover' : 'content'}"><rect id="bg" x="0" y="0" width="1280" height="720" fill="#F8FAFC" data-pptx-role="background"/><g id="hd" data-pptx-bounds="${xTitle} ${yTitle} 1024 72"><text x="${xTitle}" y="${yTitle + 48}" font-size="44" font-weight="bold" fill="#172B3A">${title}</text></g>${cards}</svg>`;
    };
    await driveOutline({ id: 1 }, 'fixture-transient-isolation', transientState, hooks, {
        resolveModel: async () => ({ id: 'model-1', context_window_tokens: 128000, max_tokens: 8192 }),
        planVisualSystem: null,
        execute: mockExec,
        callModel: async (_model, messages) => {
            const payload = JSON.parse(messages[1].content);
            if (payload.page.page === 2) throw Object.assign(new Error('rate limited'), { status: 429 });
            return JSON.stringify({ svg: buildOkSvg(payload.page.id, payload.page.requiredTitle, payload.page.requiredPoints, payload.page.page === 1 ? 'cover' : 'process') });
        }
    });
    assert.deepEqual(outlineProgress(transientState).map(p => p.renderMode), ['ai', 'fallback', 'ai']);

    // 验证单页构图预检：P3 首轮返回与 P2 相同几何时被单页拦截并携带反馈重排通过
    const dupState = stateFor(threePagePlan);
    dupState.request.modelId = 'model-1';
    dupState.outline.visualReviewVersion = 1;
    let sawDupFeedback = false;
    const candidateOrder = [];
    let releaseThirdCandidate;
    const thirdCandidate = new Promise(resolve => { releaseThirdCandidate = resolve; });
    await driveOutline({ id: 1 }, 'fixture-single-page-dup', dupState, hooks, {
        concurrency: 2,
        resolveModel: async () => ({ id: 'model-1', context_window_tokens: 128000, max_tokens: 8192 }),
        planVisualSystem: null,
        execute: mockExec,
        callModel: async (_model, messages) => {
            const payload = JSON.parse(messages[1].content);
            const { page, id, requiredTitle, requiredPoints } = payload.page;
            if (page === 1) return JSON.stringify({ svg: buildOkSvg(id, requiredTitle, requiredPoints, 'cover') });
            if (page === 2) {
                await thirdCandidate;
                await delay(60);
                candidateOrder.push(page);
                return JSON.stringify({ svg: buildOkSvg(id, requiredTitle, requiredPoints, 'comparison') });
            }
            if (!payload.retryFeedback) {
                // 故意用与 P2 完全相同的双栏位置返回 P3（仅放前 2 张相同位置卡片加第 3 项并入第 2 张）
                candidateOrder.push(page);
                releaseThirdCandidate();
                return JSON.stringify({ svg: buildOkSvg(id, requiredTitle, [requiredPoints[0], requiredPoints[1] + ' ' + requiredPoints[2]], 'comparison').replace(requiredPoints[1] + ' ' + requiredPoints[2], requiredPoints[1] + '</text><text x="672" y="310" font-size="24" fill="#172B3A">' + requiredPoints[2]) });
            }
            if (/过于相似|构图/u.test(payload.retryFeedback.previousError || '')) sawDupFeedback = true;
            return JSON.stringify({ svg: buildOkSvg(id, requiredTitle, requiredPoints, 'process') });
        }
    });
    assert.deepEqual(candidateOrder, [3, 2]);
    assert.equal(sawDupFeedback, false, '跨用途同构图应记录为告警而非打断单页精排循环');
    assert.ok(outlineProgress(dupState).some(p => p.warnings?.some(w => w.code === 'COMPOSITION_SIMILAR')), '跨用途同构图应产出 COMPOSITION_SIMILAR 提示');
    assert.deepEqual(outlineProgress(dupState).map(p => p.renderMode), ['ai', 'ai', 'ai']);
});

test('P0-P2 终稿空装饰跳过、SVG 裁剪与内联折行、多列表格图表及非对称底色放行', async () => {
    const { normalizeAuthoringSvg } = require('../server/services/presentations/master/outline-ai-svg-normalizer');
    const { stripUnsupportedInspectableNodes } = require('../server/services/presentations/master/outline-ai-svg-readability-normalizer');
    const { confirmedOutlineChart } = require('../server/services/presentations/master/outline-chart');
    const { verifyOutlinePackage } = require('../server/services/presentations/master/outline-package-review');
    const { reviewRenderedPage } = require('../server/services/presentations/master/outline-render-review');
    const { DOMParser } = require('@xmldom/xmldom');
    const sharp = require('sharp');
    const Zip = require('jszip');

    // 1. SVG 规范化：<clipPath> 剥离（allowImage=false）、pt 字号转换、CSS4 rgb、内联 tspan 折行与卡片扩高
    const palette = { bg: '#F8FAFC', surface: '#FFFFFF', ink: '#172B3A', muted: '#4A5F73', primary: '#1E5B9A', accent: '#0F766E' };
    const rawClipSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
        <defs><clipPath id="c1"><rect x="0" y="0" width="1280" height="720"/></clipPath></defs>
        <rect x="0" y="0" width="1280" height="720" fill="rgb(248 250 252 / 1)" data-pptx-role="background"/>
        <g id="card" transform="translate(80, 140)" clip-path="url(#c1)" data-pptx-bounds="80 140 360 90">
            <rect x="0" y="0" width="360" height="90" fill="#FFFFFF" stroke="#CBD5E1" data-pptx-role="decoration"/>
            <text x="16" y="34" font-size="18pt" fill="#172B3A" opacity="0.65"><tspan font-weight="bold">关键结论：</tspan><tspan>跨区域协同交付周期显著缩短并覆盖全部生产业务核心节点与重点客户</tspan></text>
        </g>
    </svg>`;
    const normSvg = normalizeAuthoringSvg(rawClipSvg, {
        palette,
        contract: { page: 2, title: '关键结论', values: [{ text: '关键结论：跨区域协同交付周期显著缩短并覆盖全部生产业务核心节点与重点客户' }] }
    });
    assert.doesNotMatch(normSvg, /<clipPath|clip-path=/iu, '大纲纯矢量精排应剥离 clipPath 与 clip-path');
    assert.doesNotMatch(normSvg, /font-size="18pt"/iu, 'pt 字号应统一换算为 px');
    assert.match(normSvg, /opacity="1"/u, '低不透明度正文应自动提亮');
    const normDoc = new DOMParser().parseFromString(normSvg, 'image/svg+xml');
    const cardRect = Array.from(normDoc.getElementsByTagName('rect')).find(r => r.getAttribute('data-pptx-role') === 'decoration');
    assert.ok(Number(cardRect.getAttribute('height')) > 90, '折行后装饰卡片高度应自动向下扩展避免文字溢出');

    // allowImage=true 时保留 <image> 与 <clipPath>
    const imgDoc = new DOMParser().parseFromString(
        '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><defs><clipPath id="p"><rect x="0" y="0" width="200" height="200"/></clipPath></defs><image href="a.png" x="0" y="0" width="200" height="200" clip-path="url(#p)"/></svg>',
        'image/svg+xml'
    );
    const modifiedImg = stripUnsupportedInspectableNodes(imgDoc.documentElement, palette, { allowImage: true });
    assert.equal(modifiedImg, false, 'allowImage=true 且无禁用滤镜/遮罩时不应改写 SVG');
    assert.equal(imgDoc.getElementsByTagName('image').length, 1);
    assert.equal(imgDoc.getElementsByTagName('clipPath').length, 1);

    // 2. 多列表格图表校验支持 3 列定位、负数、千分位与自然句中性“的”
    const tableLines = [
        { line: 1, text: '| 季度 | 营收(万元) | 净利润(万元) |' },
        { line: 2, text: '| --- | --- | --- |' },
        { line: 3, text: '| Q1 | 1,200 | -150 |' },
        { line: 4, text: '| Q2 | 1,850 | 320 |' },
        { line: 5, text: '| Q3 | 2,400 | 1,080 |' },
        { line: 8, text: '- 华东区的净利润为 1,080 万元。' },
        { line: 9, text: '- 华南区的净利润为 -150 万元。' }
    ];
    const chartMaterials = [{ id: 'src_1', lines: tableLines }];
    const tableChart = confirmedOutlineChart({
        type: 'column', measure: '净利润', unit: '万元', sourceId: 'src_1',
        headerQuote: tableLines[0].text,
        rows: [
            { label: 'Q1', value: '-150', quote: tableLines[2].text },
            { label: 'Q2', value: '320', quote: tableLines[3].text },
            { label: 'Q3', value: '1,080', quote: tableLines[4].text }
        ]
    }, chartMaterials);
    assert.ok(tableChart, '3 列表格含负数与千分位时应正确通过图表核验');
    assert.deepEqual(tableChart.rows.map(r => r.value), ['-150', '320', '1080']);

    const proseChart = confirmedOutlineChart({
        type: 'bar', measure: '净利润', unit: '万元', sourceId: 'src_1',
        rows: [
            { label: '华东区', value: '1,080', quote: tableLines[5].text },
            { label: '华南区', value: '-150', quote: tableLines[6].text }
        ]
    }, chartMaterials);
    assert.ok(proseChart, '带列表前缀、中性“的”、负数与千分位的自然句图表引文应通过核验');

    // 3. 终稿包核验：两个相邻文本之间夹着空装饰形状时仍能拼回完整批准文本，未授权新词仍被拦截
    const makeSlideXml = (shapesXml) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
<p:cSld><p:spTree>${shapesXml}</p:spTree></p:cSld></p:sld>`;
    const textSp = (id, x, y, w, h, str) => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="t${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:rPr sz="2400"/><a:t>${str}</a:t></a:r></a:p></p:txBody></p:sp>`;
    const emptyDecorSp = (id) => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="d${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr></p:sp>`;
    const zipOk = new Zip();
    zipOk.file('ppt/presentation.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>');
    zipOk.file('ppt/_rels/presentation.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>');
    zipOk.file('ppt/slides/slide1.xml', makeSlideXml(
        textSp(1, 500000, 300000, 8000000, 600000, '核心架构说明')
        + textSp(2, 500000, 1400000, 4000000, 500000, '第一阶段完成基础')
        + emptyDecorSp(3)
        + textSp(4, 500000, 2000000, 4000000, 500000, '部署与上线验收')
    ));
    zipOk.file('ppt/slides/_rels/slide1.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>');
    zipOk.file('ppt/notesSlides/notesSlide1.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>核心架构说明 讲稿摘要</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>');
    const pkgPass = await verifyOutlinePackage(await zipOk.generateAsync({ type: 'nodebuffer' }), {
        title: '核心架构说明',
        pages: [{ page: 1, id: 'p1', title: '核心架构说明', role: 'content', points: ['第一阶段完成基础部署与上线验收'], speakerNotes: '核心架构说明 讲稿摘要' }]
    });
    assert.ok(pkgPass, '空装饰形状间隔相邻拆分文本不应触发 unapprovedText');

    // 4. 终稿渲染检查：非对称封面（浅色顶部横幅+右侧竖栏遮挡 3 个边角，主体深蓝占 60%+）经直方图判定通过深色底色检查
    const coverPng = await sharp({ create: { width: 1280, height: 720, channels: 3, background: { r: 15, g: 23, b: 42 } } })
        .composite([
            { input: await sharp({ create: { width: 1280, height: 80, channels: 3, background: { r: 248, g: 250, b: 252 } } }).png().toBuffer(), left: 0, top: 0 },
            { input: await sharp({ create: { width: 320, height: 720, channels: 3, background: { r: 248, g: 250, b: 252 } } }).png().toBuffer(), left: 960, top: 0 }
        ])
        .png().toBuffer();
    await assert.doesNotReject(() => reviewRenderedPage(coverPng, 'dark', 1), '3 个边角被浅色装饰遮挡但主体深色占比超 45% 的封面应通过明暗校验');
});
