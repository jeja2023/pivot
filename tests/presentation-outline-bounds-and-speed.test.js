'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DOMParser } = require('@xmldom/xmldom');

const { inspectPageSource } = require('../server/services/presentations/master/authoring-pages');
const { normalizeAuthoringSvg } = require('../server/services/presentations/master/outline-ai-svg-normalizer');
const { driveOutline, outlineProgress } = require('../server/services/presentations/master/outline-production');
const { prepareGenerationMaterials } = require('../server/services/presentations/presentation-generation-coverage');
const { prepareAvailableOutlineRewrite } = require('../server/services/presentations/master/available-outline-rewrite');
const { normalizeMaterials } = require('../server/services/presentations/presentation-evidence');
const { buildOutlineMessages } = require('../server/services/presentations/presentation-ai');
const { sha256 } = require('../server/services/presentations/presentation-evidence');
const { canonicalJson } = require('../server/services/canonical-json');
const { runtimeTemplate } = require('../server/services/presentations/presentation-template-catalog');

test('首行无定位粗体 tspan 自动折行，且相邻模块锁死高度时在可读字号下限内逐档回退收口', () => {
    const palette = {
        bg: '#0B1220',
        surface: '#131F36',
        surfaceAlt: '#1B2A47',
        text: '#F1F5F9',
        muted: '#94A3B8',
        primary: '#38BDF8',
        accent: '#F5A623',
        border: '#243B5E'
    };
    const contract = {
        page: 2,
        title: '关键指标进展',
        values: [
            { text: '集群推理稳定性优化：围绕内网无外网环境完成节点健康巡检与自动切换机制落地，确保高峰期核心业务持续稳定运行。' },
            { text: '第二卡片要点保持独立模块位置' }
        ]
    };
    // 卡片 1 紧贴卡片 2 上方（bounds y=140..300，卡片 2 在 y=308..520），首行 tspan 无 x/y/dy 且粗体超宽、字号 32px
    const rawSvg = `<svg xmlns="http://www.w3.org/2000/svg" id="p2" width="1280" height="720" viewBox="0 0 1280 720" lang="zh-CN" font-family="Noto Sans CJK SC" data-pptx-page-role="content">
<rect id="bg" x="0" y="0" width="1280" height="720" fill="#0B1220" data-pptx-role="background"/>
<g id="heading" data-pptx-bounds="80 48 1120 72"><text x="80" y="102" font-size="36" font-weight="bold" fill="#F1F5F9">关键指标进展</text></g>
<g id="card-1" data-pptx-bounds="80 140 420 160">
  <rect id="card-1-bg" x="80" y="140" width="420" height="160" rx="10" fill="#131F36" stroke="#243B5E" data-pptx-role="decoration"/>
  <text x="100" y="182" font-size="32" fill="#F1F5F9">
    <tspan font-weight="bold" fill="#38BDF8">集群推理稳定性优化：围绕内网无外网环境完成节点健康巡检与自动切换机制落地，</tspan>
    <tspan x="100" dy="46" font-size="32" fill="#F1F5F9">确保高峰期核心业务持续稳定运行。</tspan>
  </text>
</g>
<g id="card-2" data-pptx-bounds="80 308 420 212">
  <rect id="card-2-bg" x="80" y="308" width="420" height="212" rx="10" fill="#131F36" stroke="#243B5E" data-pptx-role="decoration"/>
  <text x="100" y="362" font-size="24" fill="#F1F5F9">第二卡片要点保持独立模块位置</text>
</g>
</svg>`;

    const normalized = normalizeAuthoringSvg(rawSvg, {
        page: { id: 'p2', page: 2 },
        defaultPageRole: 'content',
        contract,
        palette,
        minBodyPx: 24,
        totalPages: 4
    });
    const doc = new DOMParser().parseFromString(normalized, 'image/svg+xml');
    const card1 = Array.from(doc.getElementsByTagName('g')).find(el => el.getAttribute('id') === 'card-1');
    const card2 = Array.from(doc.getElementsByTagName('g')).find(el => el.getAttribute('id') === 'card-2');
    const [b1x, b1y, b1w, b1h] = card1.getAttribute('data-pptx-bounds').split(/\s+/u).map(Number);
    const [, b2y] = card2.getAttribute('data-pptx-bounds').split(/\s+/u).map(Number);
    assert.ok(b1y + b1h <= b2y, `卡片 1 下边界 (${b1y + b1h}) 不应与卡片 2 上边界 (${b2y}) 重叠`);
    assert.ok(b1x >= 0 && b1w > 0, '卡片 1 声明边界应有效');

    const card1Text = card1.getElementsByTagName('text')[0];
    const tspans = Array.from(card1Text.getElementsByTagName('tspan'));
    assert.ok(tspans.length >= 4, `首行无定位粗体 tspan 应被拆为多行，实际 ${tspans.length} 行`);
    const textSize = Number(card1Text.getAttribute('font-size'));
    assert.ok(textSize >= 24 && textSize < 32, `卡住高度时应在下限内降档字号（期望 24..28，实际 ${textSize}）`);
    for (const span of tspans) {
        const sz = Number(span.getAttribute('font-size') || textSize);
        assert.ok(sz >= 24, `任何正文 tspan 字号不得低于可读下限 24px，实际 ${sz}`);
    }
});

test('pruneExtraText 删除独立多余文字后移除空顶层组并将残留纯图形外壳标记为装饰层', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
<g id="eyebrow-only" data-pptx-bounds="80 20 260 32"><text x="80" y="42" font-size="16">EXECUTIVE SUMMARY</text></g>
<g id="tag-pill" data-pptx-bounds="900 20 200 36"><rect x="900" y="20" width="200" height="36" rx="18" fill="#131F36"/><text x="920" y="44" font-size="16">内部绝密</text></g>
<g id="heading" data-pptx-bounds="80 64 1120 72"><text x="80" y="114" font-size="44">总体方案</text></g>
<g id="body" data-pptx-bounds="80 180 1120 200"><text x="80" y="228" font-size="24">完成核心服务升级</text></g>
</svg>`;
    const result = inspectPageSource(svg, {
        page: 1,
        title: '总体方案',
        values: [{ text: '完成核心服务升级' }]
    }, { checklistDisplayEquivalence: 1, checklistGroupedValues: 1 }, {
        verifyClosedText: true,
        totalPages: 3,
        pruneExtraText: true
    });
    assert.equal(result.unexpectedText, false);
    assert.ok(result.cleanedSvg);
    const doc = new DOMParser().parseFromString(result.cleanedSvg, 'image/svg+xml');
    const groups = Array.from(doc.getElementsByTagName('g'));
    assert.equal(groups.some(g => g.getAttribute('id') === 'eyebrow-only'), false, '删除唯一多余文字后空顶层 <g> 应被移除');
    const pill = groups.find(g => g.getAttribute('id') === 'tag-pill');
    assert.equal(pill?.getAttribute('data-pptx-role'), 'decoration', '仅剩背景图形的旧标签组应标记为 decoration');
});

test('多页 AI 精排在首页面探针通过后并发生成，同时严格串行化工作区执行避免 PPT_SERVICE_BUSY', async () => {
    const template = runtimeTemplate('master-style-consulting-decision');
    const pages = Array.from({ length: 5 }, (_, index) => ({
        page: index + 1,
        id: `p${index + 1}`,
        title: `第${index + 1}页主题`,
        points: [`第${index + 1}页核心要点内容`],
        layoutHint: index === 0 ? 'cover' : 'content'
    }));
    const outline = {
        title: '并发提速验证',
        pages,
        issues: [],
        template: { id: template.id, name: template.name, version: template.version },
        visualReviewVersion: 0
    };
    outline.digest = sha256(canonicalJson(outline));
    const state = {
        request: {
            title: outline.title,
            modelId: 'model-1',
            operation: 'generate',
            profile: 'default',
            draftFirst: true,
            template: { id: template.id, name: template.name },
            outlinePlan: { id: 'plan-concurrent', revision: 1, digest: outline.digest, templateVersion: template.version }
        },
        outline,
        review: { approvals: {} },
        steps: 0,
        usedTokens: 0
    };
    let captureCount = 0;
    const hooks = {
        ensureCurrent: async () => {},
        checkpoint: async () => {},
        captureProgress: async () => { captureCount++; }
    };

    let activeAuthor = 0, maxAuthor = 0;
    let activeExecute = 0, maxExecute = 0;
    let activePrepare = 0, maxPrepare = 0;
    let page1Finished = false;
    let laterStartedBeforePage1 = false;
    const files = new Map();

    const makeSvg = (page, title, point) => `<svg xmlns="http://www.w3.org/2000/svg" id="${page.id}" width="1280" height="720" viewBox="0 0 1280 720" lang="zh-CN" font-family="Noto Sans CJK SC" data-pptx-page-role="${page.page === 1 ? 'cover' : 'content'}"><rect id="bg" x="0" y="0" width="1280" height="720" fill="#FFFFFF" data-pptx-role="background"/><g id="heading" data-pptx-bounds="80 60 1120 90"><text x="80" y="118" font-size="44" fill="#17324D">${title}</text></g><g id="body" data-pptx-bounds="80 200 1120 200"><text x="80" y="250" font-size="24" fill="#17324D">${point}</text></g></svg>`;

    await driveOutline({ id: 1 }, 'tooltask_concurrent_speed_verify_1234567890', state, hooks, {
        concurrency: 3,
        planVisualSystem: async () => {
            activePrepare++;
            maxPrepare = Math.max(maxPrepare, activePrepare);
            try {
                await new Promise(resolve => setTimeout(resolve, 40));
                return null;
            } finally {
                activePrepare--;
            }
        },
        authorPage: async ({ page }) => {
            if (page.page > 1 && !page1Finished) laterStartedBeforePage1 = true;
            activeAuthor++;
            maxAuthor = Math.max(maxAuthor, activeAuthor);
            try {
                await new Promise(resolve => setTimeout(resolve, 40));
                return makeSvg(page, page.title, page.points[0]);
            } finally {
                activeAuthor--;
            }
        },
        execute: async (_user, _id, action) => {
            activeExecute++;
            maxExecute = Math.max(maxExecute, activeExecute);
            const isInstall = action.action === 'run' && action.tool === 'apply_template';
            if (isInstall) {
                activePrepare++;
                maxPrepare = Math.max(maxPrepare, activePrepare);
            }
            try {
                await new Promise(resolve => setTimeout(resolve, isInstall ? 40 : 10));
                const specText = '# Template\n**Preferred Visual Style**: swiss-minimal\n**Preferred Mode**: briefing\n';
                if (action.action === 'health') {
                    return { status: 'ready', managedProject: 1, currentExport: 1, deliveryChecklist: 1, checklistDisplayEquivalence: 1, checklistGroupedValues: 1, actions: ['write', 'run', 'list', 'copy_template', 'validate_template', 'deliver'] };
                }
                if (isInstall) {
                    return { exitCode: 0, templateSpecDigest: sha256(specText) };
                }
                if (action.action === 'run' && action.tool === 'project' && action.args?.[0] === 'init') {
                    files.set('pivot_authoring/validation/workflow.log', 'ok');
                    return { exitCode: 0, stdout: '' };
                }
                if (action.action === 'list') {
                    return { files: [...files.keys()].map(path => ({ path, sha256: sha256(files.get(path)) })) };
                }
                if (action.action === 'copy_template') {
                    files.set('selected-template/SKILL.md', specText);
                    return { exitCode: 0 };
                }
                if (action.action === 'read' || action.action === 'read_runtime') {
                    return { text: files.get(action.path) || specText };
                }
                if (action.action === 'write') {
                    files.set(action.path, action.text);
                    if (action.path.endsWith('P01.svg')) page1Finished = true;
                    return { path: action.path, sha256: sha256(action.text) };
                }
                if (action.action === 'deliver') {
                    return {
                        packageCheck: {
                            checklistDigest: sha256(JSON.stringify(action.checklist)),
                            slideCount: pages.length,
                            checkedPages: pages.length,
                            checkedValues: action.checklist.reduce((sum, row) => sum + row[1].length, 0),
                            templateSpecDigest: sha256(specText)
                        }
                    };
                }
                return { exitCode: 0, stdout: '' };
            } finally {
                if (isInstall) activePrepare--;
                activeExecute--;
            }
        }
    });

    assert.equal(maxPrepare, 2, '准备阶段模板安装与全稿视觉规划应并行执行');
    assert.equal(laterStartedBeforePage1, false, '首页面探针未完成前不得并发启动后续页面');
    assert.equal(maxAuthor, 2, `首页面通过后后续页应按至多 2 路并发 AI 精排，实际最大并发 ${maxAuthor}`);
    assert.equal(maxExecute, 1, `同一任务的工作区 execute 调用必须严格串行，实际最大并发 ${maxExecute}`);
    // 5 页逐页通过时按每 3 页 + 尾页共触发 2 次源包快照，加上导出后 1 次快照，总共 3 次（远少于旧版 6 次）。
    assert.equal(captureCount, 3, `5 页整稿进度快照应节流为 3 次（2 次逐页 + 1 次导出），实际 ${captureCount}`);
    const progress = outlineProgress(state);
    assert.deepEqual(progress.map(item => [item.status, item.renderMode]), Array(5).fill(['passed', 'ai']));
});

test('三张纵向卡片紧邻重叠时触发链式整体顺移，保持画布内零重叠', () => {
    const rawSvg = `<svg xmlns="http://www.w3.org/2000/svg" id="p3" width="1280" height="720" viewBox="0 0 1280 720" lang="zh-CN" font-family="Noto Sans CJK SC" data-pptx-page-role="content">
<rect id="bg" x="0" y="0" width="1280" height="720" fill="#FFFFFF" data-pptx-role="background"/>
<g id="card-1" data-pptx-bounds="80 120 960 110"><text x="100" y="164" font-size="24" fill="#17324D">卡片一首行</text><text x="100" y="210" font-size="24" fill="#17324D">卡片一末行</text></g>
<g id="card-2" data-pptx-bounds="80 210 960 110"><text x="100" y="264" font-size="24" fill="#17324D">卡片二正文</text></g>
<g id="card-3" data-pptx-bounds="80 326 960 110"><text x="100" y="380" font-size="24" fill="#17324D">卡片三正文</text></g>
</svg>`;
    const normalized = normalizeAuthoringSvg(rawSvg, { page: { id: 'p3', page: 3 }, defaultPageRole: 'content', totalPages: 4 });
    const doc = new DOMParser().parseFromString(normalized, 'image/svg+xml');
    const boundsOf = id => Array.from(doc.getElementsByTagName('g')).find(g => g.getAttribute('id') === id).getAttribute('data-pptx-bounds').split(/\s+/u).map(Number);
    const b1 = boundsOf('card-1'), b2 = boundsOf('card-2'), b3 = boundsOf('card-3');
    assert.ok(b1[1] + b1[3] <= b2[1], `卡片 1 下沿 (${b1[1] + b1[3]}) 不应重叠卡片 2 上沿 (${b2[1]})`);
    assert.ok(b2[1] + b2[3] <= b3[1], `卡片 2 下沿 (${b2[1] + b2[3]}) 不应重叠卡片 3 上沿 (${b3[1]})`);
    assert.ok(b3[1] + b3[3] <= 680, `卡片 3 顺移后应保持在安全底线内，实际 ${b3[1] + b3[3]}`);
});

test('长材料分段摘录在首段探针后受控并发执行并按原顺序拼回', async () => {
    const markers = ['首段实测指标101项', '二段实测指标202项', '三段实测指标303项', '四段实测指标404项'];
    const source = normalizeMaterials([{ text: markers.map(m => m + '甲'.repeat(18000 - m.length)).join('') }]);
    const model = { context_window_tokens: 256000 };
    const build = materials => buildOutlineMessages({ topic: '并发分段验证', materials });

    let active = 0, maxActive = 0, firstDone = false, ranEarly = false;
    const progressLog = [];
    const prepared = await prepareGenerationMaterials(source, model, build, 2600, async messages => {
        const payload = JSON.parse(messages[1].content);
        if (payload.start > 0 && !firstDone) ranEarly = true;
        active++;
        maxActive = Math.max(maxActive, active);
        try {
            await new Promise(resolve => setTimeout(resolve, payload.start === 0 ? 15 : 35));
            const hit = markers.find(m => payload.text.includes(m));
            if (payload.start === 0) firstDone = true;
            return { content: JSON.stringify({ quotes: hit ? [hit] : [] }) };
        } finally {
            active--;
        }
    }, '并发分段验证', {
        saveSegment: async (_key, _excerpts, processed) => { progressLog.push(processed); }
    });

    assert.equal(ranEarly, false, '首段探针完成前不得并发启动后续分段');
    assert.equal(maxActive, 2, `首段通过后后续分段应按至多 2 路并发摘录，实际最大并发 ${maxActive}`);
    assert.deepEqual(progressLog, [1, 2, 3, 4], '分段检查点进度应严格按序递增');
    const text = prepared.materials[0].text;
    const positions = markers.map(m => text.indexOf(m));
    assert.ok(positions.every(p => p >= 0), '全部 4 段原文证据均应保留');
    assert.deepEqual([...positions], [...positions].sort((a, b) => a - b), '合并后的摘录必须保持原文先后顺序');
});

test('多批次大纲现有材料改写在首批探针后并发执行并按原序合并', async () => {
    const labels = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸', '子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申'];
    const slides = labels.map(label => ({
        title: `专题推进规划${label}`,
        keyPoints: [
            `节点集群${label}在线率达到98%`,
            `网关调度${label}吞吐量增长42%`,
            `边缘缓存${label}延迟下降35%`,
            `容灾演练${label}已完成全部验收`
        ]
    }));
    const rewrite = prepareAvailableOutlineRewrite({
        outline: { title: '系统推进汇报', slides },
        materials: [{ id: 'doc-1', text: '本次汇报围绕节点集群、网关调度、边缘缓存与容灾演练推进方向展开讨论。' }]
    });
    assert.equal(rewrite.needed, true);

    let active = 0, maxActive = 0, firstDone = false, ranEarly = false, batchCalls = 0;
    const result = await rewrite.generate(async messages => {
        const batch = JSON.parse(messages[1].content);
        const isFirstBatch = batch[0]?.id === 1;
        if (!isFirstBatch && !firstDone) ranEarly = true;
        batchCalls++;
        active++;
        maxActive = Math.max(maxActive, active);
        try {
            await new Promise(resolve => setTimeout(resolve, isFirstBatch ? 15 : 40));
            const items = batch.map(target => ({ id: target.id, kind: 'focus', subject: '' }));
            if (isFirstBatch) firstDone = true;
            return { content: JSON.stringify({ items }) };
        } finally {
            active--;
        }
    });

    assert.equal(batchCalls, 4, '76 条待改写项应拆分为 4 个批次（24+24+24+4）');
    assert.equal(ranEarly, false, '首批探针完成前不得并发启动后续批次');
    assert.equal(maxActive, 2, `首批通过后后续批次应按至多 2 路并发改写，实际最大并发 ${maxActive}`);
    assert.equal(result.changes.length, 76, '全部 76 条待改写项均应按原序完成改写');
    assert.equal(result.evidence.issues.filter(item => item.field !== 'visual').length, 0, '改写后应无未核证文字问题');
});
