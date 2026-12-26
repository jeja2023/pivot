'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readable, contrast, textBackground } = require('../client/chat/presentation-colors');
const { normalizePresentation, defaultPresentation } = require('../server/services/presentations/presentation-schema');
const { getBuiltInTemplate, listBuiltInTemplates } = require('../server/services/presentations/presentation-templates');
const { applyTemplateLayoutLayers } = require('../server/services/presentations/presentation-template-reflow');
const { runPresentationValidation } = require('../server/services/presentations/presentation-validation');
const { classify, runtimeTemplate } = require('../server/services/presentations/presentation-template-catalog');
const { buildLayoutExample } = require('../server/services/presentations/presentation-catalog-preview');

test('模板目录仅包含十套内置模板，旧历史主题自动映射到新模板以兼容存量文稿', () => {
    const templates = listBuiltInTemplates().map(classify);
    assert.equal(templates.length, 10);
    assert.equal(templates.filter(item => item.recommended).length, 10);
    assert.equal(templates.some(item => ['business-blue', 'forest-green'].includes(item.id)), false);
    for (const item of templates) { assert.ok(getBuiltInTemplate(item.id, item.version)); assert.equal(getBuiltInTemplate(item.id, item.version).snapshotDigest, item.snapshotDigest); }
    assert.ok(getBuiltInTemplate('executive-clean', 1));
    assert.equal(getBuiltInTemplate('executive-clean', 2).version, 2);
    assert.equal(getBuiltInTemplate('business-blue')?.id, 'executive-clean');
    assert.equal(getBuiltInTemplate('business-blue', 1)?.id, 'executive-clean');
    assert.equal(getBuiltInTemplate('forest-green')?.id, 'emerald-esg');
    assert.equal(getBuiltInTemplate('forest-green', 1)?.id, 'emerald-esg');
    assert.ok(runtimeTemplate('master-style-consulting-decision'));
    assert.equal(runtimeTemplate('../../secrets'), null);
    assert.ok(!classify({ id: 'private', ownerType: 'user', sourceAvailable: true, sourceFormat: 'pivot' }).supportedEngines.includes('master'));
    assert.deepStrictEqual(classify({ id: 'unit', ownerType: 'user', sourceAvailable: true, definition: { importMetadata: { sourceFormat: 'pptx' } } }).supportedEngines, ['structured']);
});

test('新版内置模板所有明确实色背景上的文字槽位和装饰达到4.5对比度，旧版仍可原样读取', () => {
    for (const template of listBuiltInTemplates()) for (const layout of template.layouts) {
        const master = template.masters.find(item => item.id === layout.masterId);
        const slide = { background: master?.background || { fill: template.theme.colors.background }, elements: [...(master?.decorations || []), ...(layout.decorations || [])] };
        const text = [...slide.elements.filter(item => item.type === 'text'), ...(layout.placeholders || []).filter(item => item.kind === 'text').map(item => ({ ...item, zIndex: 10 }))];
        for (const item of text) assert.ok(contrast(item.style.color, textBackground(slide, item)) >= 4.5, template.id + ':' + layout.id + ':' + item.id);
    }
});

test('显式换主题后按实际底色修复文字颜色，普通保存与历史读取不改自定义颜色', () => {
    const template = getBuiltInTemplate('executive-clean'), old = defaultPresentation({ title: '颜色验收' });
    old.slides = [normalizePresentation({ slides: [{ id: 'cover', layoutId: 'cover', background: { fill: '#FFFFFF' }, elements: [
        { id: 'title', type: 'text', x: 80, y: 160, width: 800, height: 160, content: { text: '深色封面清晰标题' }, style: { fontSize: 42, color: '#243746' } },
        { id: 'subtitle', role: 'subtitle', type: 'text', x: 90, y: 450, width: 700, height: 80, content: { text: '保留全部文字' }, style: { fontSize: 26, color: '#DFEBE5' } }
    ] }] }).slides[0]];
    const original = JSON.stringify(old), saved = applyTemplateLayoutLayers(old, template, { normalizePresentation });
    assert.equal(saved.slides[0].elements.find(item => item.id === 'subtitle').style.color, '#DFEBE5');
    const changed = applyTemplateLayoutLayers(old, template, { recolor: true, normalizePresentation });
    for (const text of changed.slides[0].elements.filter(item => item.type === 'text')) assert.ok(contrast(text.style.color, textBackground(changed.slides[0], text)) >= 4.5, text.id);
    const light = JSON.parse(JSON.stringify(template)); light.masters.forEach(master => { master.background.fill = '#FFFFFF'; }); light.layouts.forEach(layout => layout.placeholders.forEach(slot => { if (slot.style) slot.style.color = '#243746'; }));
    const lightCover = applyTemplateLayoutLayers(changed, light, { recolor: true, normalizePresentation });
    assert.equal(lightCover.slides[0].background.fill, '#FFFFFF');
    for (const text of lightCover.slides[0].elements.filter(item => item.type === 'text')) assert.ok(contrast(text.style.color, textBackground(lightCover.slides[0], text)) >= 4.5);
    assert.equal(changed.slides[0].elements.find(item => item.id === 'title').content.text, '深色封面清晰标题');
    assert.equal(JSON.stringify(old), original);
    assert.equal(readable('#FFFFFF', '#FFFFFF'), '#172B3A');
});

test('对比度检查考虑文字下面的实色卡片，拒绝白字白底且不误报白字深色卡片', () => {
    const content = normalizePresentation({ slides: [{ id: 'slide', background: { fill: '#FFFFFF' }, elements: [
        { id: 'card', type: 'shape', shapeType: 'rect', x: 80, y: 100, width: 600, height: 300, zIndex: 1, style: { fill: '#17324D', opacity: 1 } },
        { id: 'text', type: 'text', x: 100, y: 140, width: 500, height: 100, zIndex: 10, content: { text: '清晰文字' }, style: { color: '#FFFFFF', fontSize: 24 } },
        { id: 'bad', type: 'text', x: 800, y: 140, width: 300, height: 100, zIndex: 10, content: { text: '白底白字' }, style: { color: '#FFFFFF', fontSize: 24 } }
    ] }] });
    const issues = runPresentationValidation(content).issues.filter(item => item.code === 'LOW_CONTRAST');
    assert.deepEqual(issues.map(item => item.elementId), ['bad']);
});

test('PPT模板弹窗点击外部遮罩层不关闭，仅点击关闭按钮关闭（含数据分析已挂载场景）', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');

    const byId = new Map();
    const docListeners = {};
    const makeClassList = (initial = []) => {
        const set = new Set(initial);
        return {
            add: (...cls) => cls.forEach(c => set.add(c)),
            remove: (...cls) => cls.forEach(c => set.delete(c)),
            toggle: (c, force) => {
                if (force === undefined) set.has(c) ? set.delete(c) : set.add(c);
                else if (force) set.add(c);
                else set.delete(c);
            },
            contains: c => set.has(c)
        };
    };
    const makeNode = (tag, initialClasses = []) => {
        const listeners = {};
        let id = '';
        const node = {
            tagName: String(tag || 'div').toUpperCase(),
            classList: makeClassList(initialClasses),
            set className(val) { this.classList = makeClassList(String(val || '').split(/\s+/).filter(Boolean)); },
            get className() { return ''; },
            set id(val) { id = val; if (id) byId.set(id, this); },
            get id() { return id; },
            dataset: {},
            children: [],
            options: [],
            textContent: '',
            append(...items) { this.children.push(...items); },
            appendChild(item) { this.children.push(item); return item; },
            replaceChildren(...items) { this.children = [...items]; },
            setAttribute() {},
            toggleAttribute() {},
            querySelectorAll() { return []; },
            querySelector() { return null; },
            closest() { return null; },
            addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
            dispatchClick(target = this) {
                let stopped = false;
                const event = { target, preventDefault() {}, stopPropagation() { stopped = true; } };
                for (const fn of listeners.click || []) fn(event);
                if (!stopped) for (const fn of docListeners.click || []) fn(event);
            }
        };
        return node;
    };

    const daPanel = makeNode('div');
    daPanel.id = 'data-analysis-governance-panel';
    const daCalcModal = makeNode('div', ['modal-overlay', 'data-analysis-modal-overlay']);
    daCalcModal.id = 'data-analysis-calc-modal';

    const modules = {};
    const document = {
        body: makeNode('body'),
        getElementById: id => byId.get(id) || null,
        querySelectorAll: () => [],
        querySelector: () => null,
        createElement: tag => makeNode(tag),
        createElementNS: (_ns, tag) => makeNode(tag),
        addEventListener: (type, fn) => { (docListeners[type] ||= []).push(fn); }
    };
    const windowObj = {
        Pivot: {
            legacy: { PivotDataAnalysis: { state: {}, renderActiveTable() {} } },
            moduleApi: name => modules[name],
            exposeModule: (name, api) => { modules[name] = api; }
        }
    };
    const context = {
        window: windowObj,
        document,
        PivotSafeHtml: { setHtml(el, value) { el.innerHTML = value; } },
        Option: function (text, value) { return { text, value }; },
        Event: globalThis.Event,
        setTimeout
    };

    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../client/chat/data-analysis/extra-panels.js'), 'utf8'), context);
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../client/chat/apps-workbench-presentation-catalog.js'), 'utf8'), context);

    windowObj.Pivot.legacy.PivotDataAnalysis.mountDataAnalysisExtraPanels();
    modules['apps.presentations.catalog'].bind({}, {
        requestJson: async () => ({ templates: [], engine: { enabled: false }, canManageTemplates: false }),
        openCreateModal() {},
        toast() {}
    });

    await modules['apps.presentations.catalog'].open('all');
    const catalogModal = byId.get('presentation-catalog-modal');
    assert.equal(catalogModal.classList.contains('hidden'), false);

    // 点击模板弹窗外部遮罩层不应关闭弹窗
    catalogModal.dispatchClick(catalogModal);
    assert.equal(catalogModal.classList.contains('hidden'), false);

    // 点击数据分析自身遮罩层仍可正常关闭
    daCalcModal.dispatchClick(daCalcModal);
    assert.equal(daCalcModal.classList.contains('hidden'), true);

    // 仅点击模板弹窗关闭按钮才能关闭
    const closeBtn = catalogModal.children[0].children[0].children[0].children[1];
    assert.equal(closeBtn.textContent, '关闭');
    closeBtn.dispatchClick(closeBtn);
    assert.equal(catalogModal.classList.contains('hidden'), true);
});

test('模板库预览示例（封面/章节/总结/收尾）正确套用母版背景并保持高对比度', () => {
    for (const raw of listBuiltInTemplates()) {
        const template = {
            id: raw.id,
            name: raw.name,
            version: raw.version,
            aspectRatio: raw.aspectRatio || '16:9',
            snapshotDigest: raw.snapshotDigest,
            definition: raw.definition || raw
        };
        for (const layout of template.definition.layouts) {
            if (!['cover', 'section', 'summary', 'closing-cta', 'chart', 'table', 'image-focus', 'kpi-chart-split', 'timeline'].includes(layout.legacyLayoutId)) continue;
            const example = buildLayoutExample(template, layout.id);
            const slide = example.slides[0];
            const master = template.definition.masters.find(item => item.id === layout.masterId);
            if (master?.background?.fill) {
                assert.equal(
                    String(slide.background.fill).toUpperCase(),
                    String(master.background.fill).toUpperCase(),
                    `${template.id}/${layout.id} 预览应使用对应母版背景`
                );
            }
            const isDarkMaster = contrast(master?.background?.fill || template.definition.theme.colors.background, '#FFFFFF') >= 4.5;
            if (layout.legacyLayoutId === 'chart' || layout.legacyLayoutId === 'kpi-chart-split') {
                const chartEl = slide.elements.find(item => item.type === 'chart');
                assert.ok(chartEl, `${template.id}/${layout.id} 预览应渲染真实示例图表`);
                assert.equal(contrast(chartEl.options.background, '#FFFFFF') >= 4.5, isDarkMaster, `${template.id}/${layout.id} 图表底色应与母版明暗极性一致`);
                assert.ok(contrast(chartEl.options.textColor, chartEl.options.background) >= 4.5, `${template.id}/${layout.id} 图表文字对比度不足`);
            }
            if (layout.legacyLayoutId === 'table') {
                const tableEl = slide.elements.find(item => item.type === 'table');
                assert.ok(tableEl, `${template.id}/${layout.id} 预览应渲染真实示例表格`);
                assert.equal(contrast(tableEl.style.cellFill, '#FFFFFF') >= 4.5, isDarkMaster, `${template.id}/${layout.id} 表格底色应与母版明暗极性一致`);
            }
            if (layout.legacyLayoutId === 'image-focus') {
                const imgBg = slide.elements.find(item => /^sample_image_bg_/.test(item.id));
                assert.ok(imgBg, `${template.id}/${layout.id} 预览应渲染主题化配图示意区`);
                assert.notEqual(String(imgBg.style.fill).toUpperCase(), '#FFFFFF', `${template.id}/${layout.id} 配图示意底色不应退化为纯白大板`);
            }
            for (const shapeEl of slide.elements.filter(item => item.type === 'shape' && /^sample_frame_/.test(item.id))) {
                assert.equal(contrast(shapeEl.style.fill, '#FFFFFF') >= 4.5, isDarkMaster, `${template.id}/${layout.id} 占位框底色不应误变纯白`);
            }
            for (const element of slide.elements.filter(item => item.type === 'text')) {
                assert.equal(/示例内容/.test(element.content?.text || ''), false, `${template.id}/${layout.id}/${element.id} 不应残留通用“示例内容”`);
                const bg = textBackground(slide, element);
                const ratio = contrast(element.style?.color, bg);
                assert.ok(ratio >= 4.5, `${template.id}/${layout.id}/${element.id} 对比度不足: ${element.style?.color} on ${bg} (${ratio.toFixed(2)})`);
            }
        }
    }
});

test('十大主题模板具备互不重复的封面结构，且七套 Smart Layout 主题不泄露旧版 editorial 图层与越界图形', () => {
    const { listThemes, toLegacyEditorialPalette } = require('../server/services/presentations/themes');
    const { MVP_LAYOUT_TYPES, buildSmartLayout } = require('../server/services/presentations/smart-layouts');
    const editorialIds = new Set(['executive-clean', 'institutional-report', 'learning-studio']);
    const coverSignatures = new Set();
    const byId = new Map(listBuiltInTemplates().map(item => [item.id, item]));

    for (const theme of listThemes()) {
        const tpl = byId.get(theme.id);
        assert.ok(tpl, `缺少内置主题模板: ${theme.id}`);
        const cover = tpl.layouts.find(layout => layout.legacyLayoutId === 'cover');
        assert.ok(cover, `${theme.id} 缺少 cover 版式`);
        const sig = [...(cover.decorations || [])]
            .map(item => `${item.type}:${item.shapeType || ''}:${item.x},${item.y},${item.width}x${item.height}`)
            .sort()
            .join('|');
        assert.ok(!coverSignatures.has(sig), `${theme.id} 的封面几何结构与其他主题重复`);
        coverSignatures.add(sig);

        if (editorialIds.has(theme.id)) continue;
        for (const layout of tpl.layouts) {
            assert.equal(layout.editorial, undefined, `${theme.id}/${layout.id} 不应携带 editorial 标记以免注入旧版装饰层`);
        }

        const palette = toLegacyEditorialPalette(theme);
        for (const aspectRatio of ['16:9', '4:3']) {
            const maxW = aspectRatio === '4:3' ? 960 : 1280;
            for (const kind of MVP_LAYOUT_TYPES) {
                const built = buildSmartLayout(kind, palette, { aspectRatio, coverVariant: palette.coverVariant });
                const elements = [
                    ...(built.decorations || []),
                    ...(built.slots || []).map(slot => ({ ...slot, zIndex: slot.zIndex ?? 2 }))
                ];
                for (const item of elements) {
                    assert.ok(
                        item.x >= 0 && item.y >= 0 && item.x + item.width <= maxW && item.y + item.height <= 720,
                        `${theme.id}/${aspectRatio}/${kind}/${item.id} 超出画幅边界: (${item.x},${item.y},${item.width}x${item.height}) > ${maxW}x720`
                    );
                    if (item.type === 'text' || (item.kind === 'text' && item.style?.color)) {
                        const bg = textBackground({ background: built.background, elements }, item);
                        const ratio = contrast(item.style?.color, bg);
                        assert.ok(ratio >= 4.5, `${theme.id}/${aspectRatio}/${kind}/${item.id} 对比度不足: ${item.style?.color} on ${bg} (${ratio.toFixed(2)})`);
                    }
                }
            }
        }
    }
    assert.equal(coverSignatures.size, 10);
});

test('引用重点页：引号与对齐一致，且 wrapByWidth 禁则处理避免单独换行“」”', () => {
    const { wrapByWidth } = require('../server/services/presentations/presentation-text-metrics');
    const lines = wrapByWidth('「先对齐核心目标与度量口径，再选择最合适的推进路径。」', 25, text => text.length);
    assert.ok(lines.every(line => !/^[，。！？、；：）」』】》”’]/.test(line)), `不应出现行首孤立标点: ${JSON.stringify(lines)}`);
    const swiss = listBuiltInTemplates().find(item => item.id === 'swiss-editorial');
    const quote = swiss.layouts.find(item => item.id === 'design-quote');
    const glyph = quote.decorations.find(item => item.id === 'quote_glyph');
    assert.equal(glyph.style.align, 'center', '居中引用页的引号字形应与色条及正文居中对齐');
    assert.equal(Math.round(glyph.x + glyph.width / 2), 640);

    // 极夜科技 title-content 正文槽应避开右上角“核心解析”徽章
    const darkTech = listBuiltInTemplates().find(item => item.id === 'dark-tech');
    const tc = darkTech.layouts.find(item => item.id === 'design-title-content');
    const chip = tc.decorations.find(item => item.id === 'body_panel_corner');
    const bodySlot = tc.placeholders.find(item => item.role === 'body');
    assert.ok(chip.y + chip.height <= bodySlot.y, '极夜科技正文槽不应与核心解析徽章重叠');
});

test('4:3 模板库预览与编译零崩溃零溢出，且总结页/双栏/指标卡/表格具备升级装饰与垂直居中', async () => {
    const { compileDesignPlan } = require('../server/services/presentations/presentation-design-compiler');
    const { runRenderedPresentationQuality } = require('../server/services/presentations/presentation-render-quality');
    const { renderPresentation } = require('../server/services/presentations/presentation-renderer');

    for (const raw of listBuiltInTemplates()) {
        const tpl43 = { id: raw.id, name: raw.name, version: raw.version, aspectRatio: '4:3', snapshotDigest: raw.snapshotDigest, definition: raw };
        for (const kind of ['cover', 'title-content', 'key-metrics', 'chart', 'table', 'quote', 'summary']) {
            const layout = raw.layouts.find(item => item.legacyLayoutId === kind);
            if (!layout) continue;
            const ex = buildLayoutExample(tpl43, layout.id);
            assert.equal(ex.width, 960, `${raw.id}/${kind} 4:3 画幅宽度应为 960`);
            for (const el of ex.slides[0].elements.filter(item => item.type === 'text' && item.visible !== false)) {
                const bg = textBackground(ex.slides[0], el);
                assert.ok(contrast(el.style?.color, bg) >= 4.5, `${raw.id}/${kind}/${el.id} 4:3 对比度应 >= 4.5`);
            }
        }
    }

    // 4:3 封面胶囊文字应同步微缩字号，避免单字折行
    const slateRaw = getBuiltInTemplate('consulting-slate');
    const slateCover43 = buildLayoutExample({ id: slateRaw.id, name: slateRaw.name, version: slateRaw.version, aspectRatio: '4:3', snapshotDigest: slateRaw.snapshotDigest, definition: slateRaw }, 'design-cover');
    const badgeText = slateCover43.slides[0].elements.find(el => el.type === 'text' && el.content?.text === '石板智库 · 战略分析');
    assert.ok(badgeText && badgeText.style.fontSize <= 12, '4:3 石板智库封面胶囊文字字号应随画幅收敛');

    // 政务蓝金 4:3 多要点正文页序号（1）不再触发 TEXT_OVERFLOW
    const formal = getBuiltInTemplate('institutional-report');
    const compiled43 = await compileDesignPlan({
        title: '政务蓝金 4:3 核验',
        slides: [{ layout: 'title-content', title: '核心进展摘要', points: ['进展一：完成架构升级', '进展二：优化性能指标', '进展三：通过验收评审'] }]
    }, formal, [], { aspectRatio: '4:3' });
    const quality43 = await runRenderedPresentationQuality(compiled43.presentation);
    assert.equal(quality43.summary.blocking, 0, `政务蓝金 4:3 不应存在阻断问题: ${JSON.stringify(quality43.issues)}`);

    // Smart Layout 总结页、双栏页、指标图表页补齐分隔线与编号徽章
    const slate = getBuiltInTemplate('consulting-slate');
    assert.ok(slate.layouts.find(l => l.id === 'design-summary').decorations.some(d => d.id === 'summary_div_left'));
    assert.ok(slate.layouts.find(l => l.id === 'design-two-column').decorations.some(d => d.id === 'col_left_div'));
    assert.ok(slate.layouts.find(l => l.id === 'design-kpi-chart-split').decorations.some(d => d.id === 'kc_kpi_div_1'));

    // 表格 SVG 表头加粗且数据行垂直居中
    const tableEx = buildLayoutExample({ id: slate.id, name: slate.name, version: slate.version, aspectRatio: '16:9', snapshotDigest: slate.snapshotDigest, definition: slate }, 'design-table');
    const tableSvg = (await renderPresentation(tableEx, 'svg', { slideIndex: 0 })).buffer.toString('utf8');
    assert.ok(tableSvg.includes('font-weight="700"'), '表格表头应加粗渲染');
});

test('三条制作链路一致性回归：切换模板重着色图表表格、语义续写与改写同步装饰层、工作台手动新建合法且支持4:3', async () => {
    const { compileDesignPlan } = require('../server/services/presentations/presentation-design-compiler');
    const { applyTemplateLayoutLayers } = require('../server/services/presentations/presentation-template-reflow');
    const { normalizePresentation } = require('../server/services/presentations/presentation-schema');
    const { buildContinueMessages, buildSlidesMessages, compileRewriteProposal } = require('../server/services/presentations/presentation-ai');
    const { buildTemplateLayoutVariants } = require('../server/services/presentations/presentation-layout-variants');
    const { presentationToolDefinitions } = require('../server/services/agent-tools-presentations');

    // 1. 浅色模板切深色模板（theme-only）同步重着色图表、表格、图示，不再遗留纯白板
    const swiss = getBuiltInTemplate('swiss-editorial');
    const darkTech = getBuiltInTemplate('dark-tech');
    const lightDeck = (await compileDesignPlan({
        title: '换肤图表表格测试',
        slides: [
            { layout: 'cover', title: '换肤测试', points: ['副标题'] },
            { layout: 'chart', title: '趋势图', chart: { type: 'bar', columns: ['季度', '达成'], rows: [['Q1', 70], ['Q2', 88]] }, points: ['持续向好'] },
            { layout: 'table', title: '明细表', table: { columns: ['项目', '进度'], rows: [['一期', '完成'], ['二期', '推进']] }, points: ['按期交付'] }
        ]
    }, swiss, [])).presentation;
    const switched = applyTemplateLayoutLayers(lightDeck, darkTech, { reflow: false, recolor: true, templateChanged: true, normalizePresentation });
    const chartEl = switched.slides[1].elements.find(el => el.type === 'chart');
    const tableEl = switched.slides[2].elements.find(el => el.type === 'table');
    assert.ok(contrast(chartEl.options.background, '#FFFFFF') >= 4.5, '浅转深后图表底色应切为深色容器');
    assert.ok(contrast(chartEl.options.textColor, chartEl.options.background) >= 4.5, '浅转深后图表文字对比度应达标');
    assert.ok(contrast(tableEl.style.cellFill, '#FFFFFF') >= 4.5, '浅转深后表格单元格底色应切为深色容器');
    assert.equal(tableEl.style.headerFill, darkTech.theme.colors.primary, '浅转深后表格表头应同步目标模板主色');

    // 2. 语义续写与改写切换版式：提示词包含全部新版式且改写换版式同步更新 pivotTemplate_* 装饰层
    const slidePrompt = buildSlidesMessages({ template: darkTech, topic: '测试', outline: { title: '测试', outline: [] } })[1].content;
    assert.ok(slidePrompt.includes('matrix-2x2') && slidePrompt.includes('funnel-cycle'), 'AI 生成提示词应包含新版 Smart Layout');
    const contPrompt = buildContinueMessages({ template: darkTech, presentation: switched, additionalSlideCount: 2 })[1].content;
    assert.ok(contPrompt.includes('不要输出 elements'), 'design-* 模板续写应使用语义契约');
    const createTool = presentationToolDefinitions().find(tool => tool.name === 'presentation.create');
    assert.ok(createTool.input_schema.properties.slides.items.properties.layout.enum.includes('matrix-2x2'));

    const origSlide = (await compileDesignPlan({ title: '改写测试', slides: [{ layout: 'title-content', title: '原页', points: ['要点一', '要点二'] }] }, darkTech, [])).presentation.slides[0];
    origSlide.elements.push({ id: 'pivotBrand_footer', type: 'text', x: 64, y: 672, width: 400, height: 24, locked: true, visible: true, zIndex: 990, content: { text: '组织页脚' }, style: { fontSize: 10, color: '#CBD5E1' } });
    const rewritten = await compileRewriteProposal(JSON.stringify({
        title: '改写测试',
        slides: [{ layout: 'two-column', title: '改写双栏页', left: ['左侧内容'], right: ['右侧内容'] }]
    }), { templateId: darkTech.id, template: { ...darkTech, definition: darkTech }, slide: origSlide });
    const nextSlide = rewritten.proposal.presentation.slides[0];
    assert.equal(nextSlide.layoutId, 'design-two-column');
    assert.ok(nextSlide.elements.some(el => el.id === 'pivotBrand_footer' && el.locked), '换版式改写应保留组织品牌锁定元素');
    assert.ok(nextSlide.elements.some(el => el.id.includes('design-two-column')), '换版式改写应同步更新新版式模板装饰层');
    assert.equal(nextSlide.elements.some(el => el.id.includes('design-title-content')), false, '换版式改写不应残留旧版式装饰层');

    // 3. 模板感知版式方案同步装饰层
    const variants = buildTemplateLayoutVariants(origSlide, { template: { ...darkTech, definition: darkTech }, presentation: { title: '测试', aspectRatio: '16:9', width: 1280, height: 720, theme: darkTech.theme, slides: [origSlide] } });
    assert.ok(variants.length >= 2 && variants.every(v => v.id.startsWith('template-')), '设计模板版式方案应直接基于模板版式重排');

    // 4. 工作台手动 buildEmptySlide：4:3 缩放不越界、无非法 transparent 颜色且深色主题文字对比度达标
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');
    const modules = {};
    const colorsMod = require('../client/chat/presentation-colors');
    modules['apps.presentations.colors'] = colorsMod;
    const context = {
        window: { Pivot: { moduleApi: name => modules[name], exposeModule: (name, api) => { modules[name] = api; } } },
        document: { getElementById: () => null, createElement: () => ({ classList: { toggle() {}, add() {} }, setAttribute() {}, style: { setProperty() {} }, append() {}, appendChild() {}, replaceChildren() {} }) }
    };
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../client/chat/apps-workbench-presentations-templates.js'), 'utf8'), context);
    const tplApi = modules['apps.presentations.templates'];
    const textElement = (id, x, y, width, height, text, style) => ({ id, type: 'text', x, y, width, height, zIndex: 10, locked: false, visible: true, sourceRefs: [], content: { text }, style });
    const state43 = {
        active: { template: { id: 'dark-tech' }, templateDefinition: darkTech, content: { title: '4:3 手动测试', width: 960, height: 720, aspectRatio: '4:3', theme: darkTech.theme, slides: [] } },
        templates: [{ ...darkTech, definition: darkTech }]
    };
    const chartSlide43 = tplApi.buildEmptySlide(1, 'design-chart', state43, { templateById: () => ({ ...darkTech, definition: darkTech }), textElement });
    const normalized43 = normalizePresentation({ title: '4:3 手动测试', aspectRatio: '4:3', theme: darkTech.theme, template: { id: 'dark-tech', version: darkTech.version }, slides: [chartSlide43] });
    assert.equal(normalized43.width, 960);
    const surface = tplApi.resolveSlideThemeSurface(state43, chartSlide43);
    assert.equal(surface.isDark, true);
    assert.ok(contrast(surface.cardSurface, '#FFFFFF') >= 4.5, '深色模板工作台工具栏默认卡片底色应为深色');
    assert.ok(contrast(surface.textColor, surface.slideBg) >= 4.5, '深色模板工作台手动插入文字应具备高对比度');
});
