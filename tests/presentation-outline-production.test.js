'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { preview, templateSnapshot } = require('../server/services/presentations/master/outline-plans');
const { driveOutline, outlineProgress, retryOutlinePage } = require('../server/services/presentations/master/outline-production');
const { createPageRenderer, designFromSpec, projectFiles } = require('../server/services/presentations/master/outline-layout');
const { initializeReview } = require('../server/services/presentations/master/review-plan');
const { legacyPageProgress } = require('../server/services/presentations/master/authoring-pages');
const { projectValidationDetails } = require('../server/services/presentations/master/project-validation-diagnostics');
const { sha256 } = require('../server/services/presentations/presentation-evidence');
const { checkpointProgressView } = require('../server/services/presentations/master/checkpoint-progress');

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
    assert.equal(result.pages[0].title, '第 1 页（数据待核对）');
    assert.equal(result.pages[3].points[0], '第 1 项数据待核对');
    assert.equal(result.evidence[0].quote, '年度确认收入120万元。');
    assert.equal(result.evidence[0].sourceDigest, sha256(source));
});

test('部署检查标题、条件和 GPU 型号保留原文，实测结果、数量和性能仍须核证', () => {
    const slides = [
        { title: '本次测试的三项关键检查', keyPoints: ['三项均通过后', '三项检查均通过后即可继续部署', '部署依赖3个前置条件'] },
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
        const variants = [[8, template.id]];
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
                if (count === 8) {
                    const slide5 = await zip.file('ppt/slides/slide5.xml').async('string');
                    assert.match(slide5, /后续工作安排/u);
                    assert.match(slide5, /<a:noAutofit\s*\/>/u);
                    if (process.env.PIVOT_TEST_OUTLINE_OUTPUT) {
                        await require('node:fs/promises').writeFile(process.env.PIVOT_TEST_OUTLINE_OUTPUT, buffer);
                    }
                }
            });
        }
    } finally {
        await run('docker', ['rm', '-fv', name]).catch(() => {});
    }
});
