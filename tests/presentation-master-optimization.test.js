'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Zip = require('jszip');

const { driveOutline, outlineProgress } = require('../server/services/presentations/master/outline-production');
const { verifyOutlinePackage } = require('../server/services/presentations/master/outline-package-review');
const { assertReadableOutlineSvg } = require('../server/services/presentations/master/outline-readable-svg');
const { preview } = require('../server/services/presentations/master/outline-plans');
const { inspectPageSource } = require('../server/services/presentations/master/authoring-pages');
const { runtimeTemplate } = require('../server/services/presentations/presentation-template-catalog');
const { compensateTransientRetry, progressFor } = require('../server/services/presentations/master/workflow-progress');
const { recoverProjectSpecs } = require('../server/services/presentations/master/project-preparation');

const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');

test('模板样张与组件稿共用主色，遵守深色偏好和模板明确指定的色值', async () => {
    const { buildStyleExample } = require('../server/services/presentations/presentation-style-examples');
    const { designFromSpec, createPageRenderer, projectFiles } = require('../server/services/presentations/master/outline-layout');
    const { paletteFor } = require('../server/services/presentations/master/outline-visual-contract');
    const { contrast } = require('../client/chat/presentation-colors');
    for (const { id } of require('../config/ppt-master-templates.json').templates) {
        const sample = buildStyleExample(id).slides[0];
        const base = designFromSpec('- **Preferred Visual Style**: sketch-notes', id);
        const palette = paletteFor(base, base.palette);
        assert.ok(sample.background.fill === palette.primary || sample.elements.some(item => item.style.color === palette.primary), id);
        const profile = { colorTone: 'dark' };
        const darkBase = designFromSpec('', id, profile);
        const dark = paletteFor(darkBase, darkBase.palette, profile);
        assert.ok(contrast('#FFFFFF', dark.bg) >= 7);
        for (const colors of [palette, dark]) {
            assert.notEqual(colors.primary, colors.accent, id);
            assert.equal(new Set([colors.bg, colors.surface, colors.surfaceAlt]).size, 3, id);
            for (const ink of [colors.text, colors.primary, colors.accent, colors.muted]) {
                for (const paper of [colors.bg, colors.surface, colors.surfaceAlt]) assert.ok(contrast(ink, paper) >= 4.5, id);
            }
        }
    }
    const base = designFromSpec('### Fallback Color Scheme\n| background | #0E1B2E |\n| body_text | #DCE6F0 |\n| accent | #D8F04A |', 'master-style-workshop-teaching');
    const palette = paletteFor(base, base.palette);
    assert.equal(palette.bg, '#0E1B2E');
    const design = { ...base, ...palette, palette, componentLayoutVersion: 1 };
    const render = await createPageRenderer(design);
    const page = { id: 'slide_02', page: 2, title: '架构说明', points: ['展示：Three.js 和 ECharts 结合 3D/2D 视图', '存储：分层归档', '部署：分步交付'] };
    const svg = render(page, 0, 'template');
    assert.match(svg, /data-outline-composition="sections"/u);
    assert.doesNotMatch(svg, /point-card/u);
    assert.match(svg, /3D\/2D/u);
    assert.equal(inspectPageSource(svg, { ...page, values: page.points.map(text => ({ text })) }).missingValues.length, 0);
    const lock = projectFiles({ pages: [page], template: { name: '示例' } }, design)['spec_lock.md'];
    for (const value of Object.values(palette)) assert.ok(lock.includes(value));
    assert.match(render({ ...page, page: 1, points: ['这是一份简报'] }, 0, 'template'), /data-outline-composition="cover"/u);
    assert.match(render({ ...page, layoutHint: 'process' }, 0, 'template'), /data-outline-composition="sequence"/u);
    assert.match(render({ ...page, points: ['预算金额', '费用说明'], valueCount: 1 }, 0, 'template'), /data-outline-composition="metrics"/u);
});

test('色表按角色分别读取，缺少强调色仍保留模板底色和正文色', () => {
    const { designFromSpec } = require('../server/services/presentations/master/outline-layout');
    const { paletteFor } = require('../server/services/presentations/master/outline-visual-contract');
    const template = rows => {
        const base = designFromSpec('### Fallback Color Scheme\n' + rows, 'master-style-solution-proposal');
        return paletteFor(base, base.palette);
    };
    const field = template('| Field | #FAFAFA |\n| Body | #333333 |\n| Dominant | #051C2C |\n| Hairline | #B7B7B7 |');
    assert.deepEqual([field.bg, field.text, field.primary, field.border], ['#FAFAFA', '#333333', '#051C2C', '#B7B7B7']);
    const dark = template('| background | #0E1B2E |\n| body_text | #DCE6F0 |\n| secondary_bg | #1A2C46 |\n| divider | #2A3F5C |');
    assert.deepEqual([dark.bg, dark.text, dark.surface, dark.border], ['#0E1B2E', '#DCE6F0', '#1A2C46', '#2A3F5C']);
});

test('新版组件按页面用途铺设背景并保留明暗偏好、锁定色和旧检查点版式', async () => {
    const { designFromSpec, createPageRenderer } = require('../server/services/presentations/master/outline-layout');
    const { paletteFor } = require('../server/services/presentations/master/outline-visual-contract');
    const { reviewRenderedPage } = require('../server/services/presentations/master/outline-render-review');
    const sharp = require('sharp');
    const { parse } = require('../server/services/presentations/presentation-pptx-xml');
    for (const tone of ['template', 'light', 'dark']) {
        const profile = { minimumBodyFontPt: 18, colorTone: tone };
        const base = designFromSpec('', 'master-style-solution-proposal', profile);
        const palette = paletteFor(base, base.palette, profile);
        const design = { ...base, ...palette, palette, productionProfile: profile, componentLayoutVersion: 2 };
        const render = await createPageRenderer(design);
        const points = ['核对流程', '明确分工', '组织试用', '复核结果'];
        const data = { id: 'slide_01', page: 1, title: '试点实施方案', points };
        const legacy = await createPageRenderer({ ...design, componentLayoutVersion: 1 });
        assert.match(legacy(data, 0, 'template'), /id="title-band"/u);
        for (const [page, kind, fills] of [
            [1, 'template', { 'title-panel': tone === 'template' ? palette.primary : palette.surfaceAlt }],
            [2, 'split', { 'panel-0': palette.surface, 'panel-1': palette.surfaceAlt, 'panel-rule-1': palette.accent }],
            [3, 'steps', { 'step-rail': tone === 'template' ? palette.primary : palette.surfaceAlt }],
            [4, 'grid', { 'panel-2': palette.surface, 'heading-line': palette.accent }]
        ]) {
            const current = { ...data, page, points: kind === 'grid' ? points.slice(0, 3) : points };
            const svg = render(current, 0, kind);
            const doc = parse(svg);
            for (const [id, fill] of Object.entries({ background: palette.bg, ...fills })) {
                assert.equal(doc.getElementById(id)?.getAttribute('fill'), fill, tone + '/' + id);
            }
            const contract = { ...current, values: current.points.map(text => ({ text })) };
            assert.equal(inspectPageSource(svg, contract).missingValues.length, 0);
            await assertReadableOutlineSvg(svg, { page: contract, profile, palette, totalPages: 4 });
            const png = await sharp(Buffer.from(svg)).png().toBuffer();
            await reviewRenderedPage(png, tone, page, { strictTone: true, frames: [], palette });
        }
    }
    const base = designFromSpec('', 'master-style-science-explainer');
    const palette = paletteFor(base, base.palette);
    const render = await createPageRenderer({ ...base, ...palette, palette, componentLayoutVersion: 2 });
    const doc = parse(render({ id: 'slide_02', page: 2, title: '试点运行方案', points: ['梳理流程', '跟进反馈'] }, 0, 'steps'));
    for (const id of ['heading', 'index-1']) {
        assert.equal(doc.getElementById(id).getElementsByTagName('text')[0].getAttribute('fill'), palette.text);
    }
});

test('终稿检查区分空白边距、分隔线、越界文字和色板偏移', async () => {
    const sharp = require('sharp');
    const { reviewRenderedPage } = require('../server/services/presentations/master/outline-render-review');
    const frames = [{ x: 0.25, y: 0.25, w: 0.5, h: 0.5 }];
    const palette = { bg: '#FFFFFF', primary: '#123456' };
    const image = async extra => sharp(Buffer.from(`<svg width="1280" height="720">
        <rect width="1280" height="720" fill="white"/><rect x="320" y="200" width="300" height="45"/>
        <rect x="968" y="180" width="3" height="360"/>${extra}</svg>`)).png().toBuffer();
    const valid = await image('');
    await reviewRenderedPage(valid, 'template', 3, { frames, palette });
    await assert.rejects(reviewRenderedPage(valid, 'template', 3, { frames, palette: { bg: '#000000' } }), /底色/u);
    for (const mark of ['<rect x="971" y="220" width="9" height="15"/>', '<rect x="420" y="538" width="12" height="13"/>']) {
        const png = await image(mark);
        await reviewRenderedPage(png, 'template', 3);
        await assert.rejects(reviewRenderedPage(png, 'template', 3, { frames, palette }),
            { code: 'PPT_MASTER_OUTLINE_FINAL_REVIEW_REQUIRED', componentOverflow: true, pageNumber: 3 });
    }
});

function sampleSvg(id, title, points, { bodySize = 24, bodyFill = '#F1F5F9', bg = '#0B1220', cardBg = '#131F36', extra = '' } = {}) {
    return `<svg xmlns="http://www.w3.org/2000/svg" id="${id}" width="1280" height="720" viewBox="0 0 1280 720" lang="zh-CN" font-family="Noto Sans CJK SC" data-pptx-page-role="content">`
        + `<rect id="bg" x="0" y="0" width="1280" height="720" fill="${bg}" data-pptx-role="background"/>`
        + `<g id="title-box" data-pptx-bounds="80 56 1120 72"><text x="80" y="108" font-size="36" fill="${bodyFill}">${title}</text></g>`
        + points.map((pt, i) => `<g id="card-${i + 1}" data-pptx-bounds="80 ${156 + i * 74} 1120 62"><rect x="80" y="${156 + i * 74}" width="1120" height="62" fill="${cardBg}"/><text x="104" y="${196 + i * 74}" font-size="${bodySize}" fill="${bodyFill}">${pt}</text></g>`).join('')
        + extra
        + '</svg>';
}

test('PPT_SERVICE_CAPACITY 临时满载不锁死准备阶段，视觉规划失败自动降级并支持 author_page_batch 与耗时统计', async () => {
    const template = runtimeTemplate('master-style-consulting-decision');
    const outline = {
        id: 'tooltask_' + 'a'.repeat(32),
        digest: 'b'.repeat(64),
        title: '提速与容错回归',
        template: { id: template.id, version: template.version, name: template.name },
        visualReviewVersion: 1,
        pages: [
            { page: 1, id: 'p1', title: '总体概览', points: ['核心架构平稳运行'], layoutHint: 'cover' },
            { page: 2, id: 'p2', title: '交付进展', points: ['系统完成灰度发布'], layoutHint: 'content' }
        ],
        issues: []
    };
    const makeState = () => ({
        request: {
            operation: 'generate', profile: 'default', title: outline.title, modelId: 'model-1',
            template: { type: 'runtime', id: template.id },
            outlinePlan: { id: outline.id, revision: 1, digest: outline.digest, templateVersion: template.version },
            tokenBudget: 0, maxSteps: 80
        },
        outline,
        review: { version: 1, approvals: {} },
        steps: 0,
        usedTokens: 0
    });

    // 1. 准备阶段遇到 PPT_SERVICE_CAPACITY 不得把 production.projectError 永久写死
    const busyState = makeState();
    const hooks = { ensureCurrent: async () => {}, checkpoint: async () => {} };
    await assert.rejects(
        driveOutline({ id: 1 }, 'task-busy', busyState, hooks, {
            execute: async (_u, _id, action) => {
                if (action.action === 'health') return { status: 'ready', managedProject: 1, currentExport: 1, deliveryChecklist: 1, actions: ['write', 'run'] };
                throw Object.assign(new Error('制作服务繁忙'), { code: 'PPT_SERVICE_CAPACITY', expose: true });
            }
        }),
        { code: 'PPT_SERVICE_CAPACITY' }
    );
    assert.equal(busyState.outlineProduction.projectError, undefined, '429 PPT_SERVICE_CAPACITY 属于临时服务错误，不应写死 projectError');

    // 2. 视觉规划偶发报错优雅降级到模板默认视觉系统 + 批量单页动作 author_page_batch 生效 + 记录 phaseTimings
    const runState = makeState();
    const executedActions = [];
    const specText = '# 咨询决策模板\n## II. Palette\n- bg: #F8FAFC\n- text: #0F172A\n- accent: #2563EB\n';
    const batchDeps = {
        planVisualSystem: async () => { throw Object.assign(new Error('模型返回格式异常'), { code: 'PPT_MASTER_MODEL_OUTPUT_INVALID', expose: true }); },
        authorPage: async ({ page }) => sampleSvg(page.id, page.title, page.points, { bg: '#F8FAFC', cardBg: '#FFFFFF', bodyFill: '#0F172A' }),
        execute: async (_u, _id, action) => {
            executedActions.push(action.action);
            if (action.action === 'health') {
                return { status: 'ready', managedProject: 1, currentExport: 1, deliveryChecklist: 1, selectedTemplateRecovery: 1, authorPageBatch: 1, actions: ['write', 'run'] };
            }
            if (action.action === 'list') return { files: [{ path: 'pivot_authoring/validation/workflow.log' }] };
            if (action.action === 'read' || action.action === 'read_runtime') return { path: action.path, text: specText, offset: 0, nextOffset: null, totalChars: specText.length };
            if (action.action === 'run' && action.tool === 'apply_template') return { exitCode: 0, stdout: '', templateSpecDigest: sha256(specText) };
            if (action.action === 'write') return { path: action.path, sha256: sha256(action.text) };
            if (action.action === 'author_page_batch') {
                return {
                    written: { path: action.svgPath, sha256: sha256(action.svgText) },
                    check: { exitCode: 0, stdout: '' },
                    notes: { path: action.notesPath, sha256: sha256(action.notesText) }
                };
            }
            if (action.action === 'deliver') {
                return {
                    path: 'delivery/presentation.pptx',
                    sha256: 'c'.repeat(64),
                    byteSize: 1024,
                    packageCheck: {
                        status: 'passed',
                        slideCount: 2,
                        checkedPages: 2,
                        checkedValues: 2,
                        checklistDigest: sha256(JSON.stringify(action.checklist)),
                        currentExportSha256: 'c'.repeat(64),
                        templateSpecDigest: sha256(specText)
                    }
                };
            }
            return { exitCode: 0, stdout: '' };
        }
    };
    await driveOutline({ id: 1 }, 'task-ok', runState, hooks, batchDeps);
    assert.equal(executedActions.filter(name => name === 'author_page_batch').length, 2, '支持 authorPageBatch 时每页应合并为一次批量调用');
    assert.ok(runState.outlineProduction.qualityWarnings?.some(w => w.code === 'VISUAL_PLAN_FALLBACK'), '视觉规划失败后应降级并记录 VISUAL_PLAN_FALLBACK 提示');
    assert.ok(Number.isFinite(runState.phaseTimings?.preparingMs) && Number.isFinite(runState.phaseTimings?.svgCheckMs), '应记录各阶段耗时明细');
    assert.deepEqual(outlineProgress(runState).map(item => item.status), ['passed', 'passed']);
    const staleNotes = makeState();
    await assert.rejects(driveOutline({ id: 1 }, 'task-stale-notes', staleNotes, hooks, {
        ...batchDeps,
        execute: async (user, id, action) => {
            assert.notEqual(action.action, 'deliver');
            const result = await batchDeps.execute(user, id, action);
            if (action.action === 'author_page_batch') result.notes.sha256 = '0'.repeat(64);
            return result;
        }
    }), { code: 'PPT_MASTER_OUTLINE_PAGES_PENDING' });
    assert.ok(staleNotes.outlineProduction.pages.every(page => page.status === 'needs_attention'
        && page.failures.some(failure => failure.code === 'PPT_MASTER_OUTLINE_WRITE_UNVERIFIED')));
});

test('闭集文本校验在 SVG 与 PPTX 终稿两端一致兼容项目符号、句尾句号与短英文眉标', async () => {
    const page = { page: 1, id: 'p1', title: '项目总结', points: ['系统完成上线部署'], speakerNotes: '项目总结 讲稿' };
    const contract = { page: 1, title: page.title, values: page.points.map(text => ({ text })) };
    const svg = sampleSvg('p1', '项目总结', ['• 系统完成上线部署。'], {
        extra: '<g id="eyebrow" data-pptx-bounds="80 20 200 28"><text x="80" y="42" font-size="16" fill="#94A3B8">SUMMARY</text></g>'
    });
    const svgDiff = inspectPageSource(svg, contract, { checklistDisplayEquivalence: 1, checklistGroupedValues: 1 }, { verifyClosedText: true, totalPages: 3 });
    assert.equal(svgDiff.unexpectedText, false, 'SVG 核验应放行单个项目符号、句尾句号与标准短英文眉标');

    const zip = new Zip();
    zip.file('ppt/presentation.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>');
    zip.file('ppt/_rels/presentation.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>');
    const textSp = (id, y, str) => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="t${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="500000" y="${y}"/><a:ext cx="8000000" cy="600000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:rPr sz="2400"/><a:t>${str}</a:t></a:r></a:p></p:txBody></p:sp>`;
    zip.file('ppt/slides/slide1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>${textSp(1, 100000, 'SUMMARY')}${textSp(2, 500000, '项目总结')}${textSp(3, 1500000, '• 系统完成上线部署。')}</p:spTree></p:cSld></p:sld>`);
    zip.file('ppt/slides/_rels/slide1.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>');
    zip.file('ppt/notesSlides/notesSlide1.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>项目总结 讲稿</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>');
    const pkg = await verifyOutlinePackage(await zip.generateAsync({ type: 'nodebuffer' }), {
        title: '项目总结',
        pages: [page]
    });
    assert.ok(pkg, 'PPTX 终稿包核验应与 SVG 保持一致放行项目符号、句尾句号与短英文眉标');
});

test('高密度页自适应正文字号下限、中等对比度降级告警、常规定性概括放行且保留严格模式', async () => {
    const densePoints = [
        '第一项任务围绕核心集群升级完成多节点联动演练并保留完整回退方案',
        '第二项任务完善跨区域容灾切换机制确保核心业务持续稳定对外服务',
        '第三项任务建立自动化巡检指标看板覆盖主机网络存储全链路状态监测',
        '第四项任务梳理数据权限隔离边界并落实关键操作审批审计留痕规范',
        '第五项任务组织团队开展全流程桌面推演并固化应急响应处置操作手册'
    ];
    const denseContract = { page: 2, title: '高密度实施清单', values: densePoints.map(text => ({ text })) };
    const denseSvg = sampleSvg('p2', denseContract.title, densePoints, { bodySize: 20 });
    const readable = await assertReadableOutlineSvg(denseSvg, {
        page: denseContract,
        profile: { minimumBodyFontPt: 18 },
        totalPages: 4
    });
    assert.ok(readable.warnings.some(w => w.code === 'READABILITY_DENSE_FONT'), '高密度页使用 20px 正文时应自适应放行并输出字号告警');

    // 大纲常规模式允许合理精炼的定性总结，严格模式仍要求逐子句匹配，且无根据/否定语境始终拦截
    const materials = [{
        id: 'm1', title: '项目月报',
        text: '核心调度系统已于十月顺利完成灰度上线部署并保持稳定运行。\n暂无资料证明该方案可以彻底消除人工复核。'
    }];
    const outline = {
        title: '月度汇报',
        slides: [{ title: '系统进展', keyPoints: ['调度系统已完成灰度上线部署并稳定运行', '该方案可以彻底消除人工复核'] }]
    };
    const standardRes = preview({ materials, outline });
    assert.deepEqual(standardRes.pages[0].points, ['调度系统已完成灰度上线部署并稳定运行'], '常规模式应放行原文支持的合理概括并拦截否定语境');
    const strictRes = preview({ materials, outline, evidenceMode: 'strict' });
    assert.deepEqual(strictRes.pages[0].points, [], '严格模式应要求定性结果与原文子句逐字匹配');
});

test('自主制作瞬态重试补偿阶段上限，规范连续失败两轮后由宿主自动生成合规脚手架', async () => {
    const state = {
        request: { operation: 'generate', profile: 'default', draftFirst: true, title: '测试汇报', pageCount: 2 },
        engine: { managedProject: 1, tools: ['project', 'check_svg'] },
        managedProject: 'pivot_authoring',
        review: {
            version: 1,
            approvals: {
                design: {
                    plan: {
                        project: 'pivot_authoring',
                        summary: '测试汇报',
                        pages: [{ title: '封面', values: [] }, { title: '方案', values: [{ text: '核心方案' }] }]
                    }
                }
            }
        },
        templateSpec: { text: '# 模板\n- bg: #F8FAFC\n- text: #0F172A\n- accent: #2563EB\n' },
        workflowProgress: { phase: 'first_page', calls: 15 },
        projectPreparation: {
            files: { 'design_spec.md': '1'.repeat(64), 'spec_lock.md': '2'.repeat(64) },
            validation: { signature: '1'.repeat(64) + ':' + '2'.repeat(64), exitCode: 1, kinds: ['design', 'lock'], details: ['字段不合规'] },
            recoveryRounds: 2
        }
    };
    const beforeLimit = progressFor(state).limit;
    compensateTransientRetry(state);
    assert.equal(progressFor(state).limit, beforeLimit + 1, '兼容/瞬态重发应顺延阶段上限 1 轮避免误触 PHASE_LIMIT');

    const turn = await recoverProjectSpecs(state, async () => { throw new Error('跳过读取'); });
    assert.ok(turn?.actions?.some(a => a.action === 'write' && a.path.endsWith('/design_spec.md')), '连续两轮规范校验失败后应由宿主补齐 design_spec.md');
    assert.ok(turn?.actions?.some(a => a.action === 'write' && a.path.endsWith('/spec_lock.md')), '连续两轮规范校验失败后应由宿主补齐 spec_lock.md');
    assert.ok(turn?.actions?.some(a => a.action === 'run' && a.tool === 'project' && a.args[0] === 'validate'), '补齐规范后应自动附带项目校验动作');
});
