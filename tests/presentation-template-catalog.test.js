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
            if (!['cover', 'section', 'summary', 'closing-cta'].includes(layout.legacyLayoutId)) continue;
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
            for (const element of slide.elements.filter(item => item.type === 'text')) {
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
