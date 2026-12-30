/* global window, document, getComputedStyle, Event, KeyboardEvent, URL, Blob, Uint8Array, atob */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');

test('标准 PPT 画布选中文字不缩字、支持就地编辑且页面对象下拉框布局紧凑', async t => {
    const cssTheme = fs.readFileSync('client/common/styles/theme.css', 'utf8');
    const cssApps = fs.readFileSync('client/chat/chat.workspace.apps.css', 'utf8');
    const jsEditing = fs.readFileSync('client/chat/apps-workbench-presentation-editing.js', 'utf8');
    const jsStudio = fs.readFileSync('client/chat/apps-workbench-presentation-studio.js', 'utf8');

    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(`<!doctype html><html><head><style>${cssTheme}\n${cssApps}</style></head>
        <body>
            <div id="presentation-editor">
                <div id="presentation-stage-scroll">
                    <div id="presentation-stage" class="presentation-stage" style="position:relative;width:800px;height:450px;background:#ffffff;"></div>
                </div>
                <aside class="presentation-inspector" style="width:280px;">
                    <div id="presentation-properties-panel">
                        <label class="presentation-object-selector" for="presentation-object-select"><span>页面对象</span><select class="form-input" id="presentation-object-select"></select></label>
                        <textarea id="presentation-element-text" class="form-input"></textarea>
                    </div>
                </aside>
            </div>
        </body></html>`);

    const result = await page.evaluate(({ jsEditing, jsStudio }) => {
        const modules = new Map();
        window.Pivot = {
            exposeModule: (name, api) => modules.set(name, api),
            moduleApi: name => modules.get(name)
        };
        new Function(jsEditing)();
        new Function(jsStudio)();

        const state = {
            zoom: 1,
            selectedElementId: '',
            selectedElementIds: [],
            history: [],
            historyIndex: -1,
            active: {
                id: 'doc1',
                content: {
                    width: 800,
                    height: 450,
                    slides: [{
                        id: 's1',
                        review: { status: 'draft' },
                        elements: [{
                            id: 't1',
                            type: 'text',
                            visible: true,
                            locked: false,
                            x: 40,
                            y: 60,
                            width: 600,
                            height: 120,
                            content: { text: '主题定位：面向开放式集宿区、公寓楼、宿舍园区的智能视觉解析与人员行为研判平台' },
                            style: { fontFamily: 'Microsoft YaHei', fontSize: 24, fontWeight: 400, color: '#1F2937', align: 'left', lineHeight: 1.35, padding: 0 }
                        }]
                    }]
                }
            }
        };

        const activeSlide = () => state.active.content.slides[0];
        const selectedElement = () => activeSlide().elements.find(item => item.id === state.selectedElementId) || null;
        let historyCalls = 0;
        let saveCalls = 0;

        const renderStage = () => {
            const stage = document.getElementById('presentation-stage');
            stage.replaceChildren();
            const el = activeSlide().elements[0];
            const node = document.createElement('div');
            node.className = `presentation-canvas-element presentation-canvas-text${state.selectedElementIds.includes(el.id) ? ' is-selected' : ''}`;
            node.dataset.presentationElementId = el.id;
            node.style.left = el.x + 'px';
            node.style.top = el.y + 'px';
            node.style.width = el.width + 'px';
            node.style.height = el.height + 'px';
            node.style.fontFamily = el.style.fontFamily;
            node.style.fontSize = el.style.fontSize + 'px';
            node.style.fontWeight = String(el.style.fontWeight);
            node.style.color = el.style.color;
            node.style.lineHeight = String(el.style.lineHeight);
            node.style.flexDirection = 'column';
            node.textContent = el.content.text;
            stage.appendChild(node);
            modules.get('apps.presentations.studio').fitStageText(stage);
        };

        const editing = modules.get('apps.presentations.editing').create(state, {
            activeSlide,
            selectedElement,
            canMutateSlide: () => true,
            canEdit: () => true,
            editorTarget: () => () => true,
            recordHistory: () => { historyCalls += 1; },
            renderEditor: () => { renderStage(); editing.objects(); },
            setSaveState: () => {},
            toast: () => {},
            presenter: () => ({}),
            restoreHistory: () => {},
            select: id => { state.selectedElementId = id; state.selectedElementIds = id ? [id] : []; renderStage(); editing.objects(); },
            switchPanel: () => {},
            requestJson: async () => ({}),
            scheduleSave: () => { saveCalls += 1; }
        });

        renderStage();
        editing.objects();
        const beforeSelectSize = parseFloat(getComputedStyle(document.querySelector('[data-presentation-element-id="t1"]')).fontSize);

        // 选中元素后再次执行 fitStageText，字号必须保持不变
        state.selectedElementId = 't1';
        state.selectedElementIds = ['t1'];
        renderStage();
        const afterSelectNode = document.querySelector('[data-presentation-element-id="t1"]');
        const afterSelectSize = parseFloat(getComputedStyle(afterSelectNode).fontSize);
        const afterRect = getComputedStyle(afterSelectNode, '::after');
        const afterBottom = afterRect.bottom;
        const afterRight = afterRect.right;
        const selectedScrollOverflow = afterSelectNode.scrollHeight - afterSelectNode.clientHeight;

        // 触发画布内就地编辑
        editing.editText('t1');
        const inlineTextarea = document.querySelector('.presentation-inline-text-editor');
        const inlineFontSize = inlineTextarea ? parseFloat(getComputedStyle(inlineTextarea).fontSize) : 0;
        if (inlineTextarea) {
            inlineTextarea.value = '直接修改后的标题文字';
            inlineTextarea.dispatchEvent(new Event('input', { bubbles: true }));
            inlineTextarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
        }

        // 检查页面对象下拉框布局样式
        const picker = document.getElementById('presentation-object-select');
        const pickerStyle = getComputedStyle(picker);
        const option = picker.options[1];

        return {
            beforeSelectSize,
            afterSelectSize,
            afterBottom,
            afterRight,
            selectedScrollOverflow,
            inlineFound: Boolean(inlineTextarea),
            inlineFontSize,
            updatedText: activeSlide().elements[0].content.text,
            panelSyncedText: document.getElementById('presentation-element-text').value,
            historyCalls,
            saveCalls,
            pickerHeight: parseFloat(pickerStyle.height),
            pickerMarginBottom: parseFloat(pickerStyle.marginBottom),
            pickerFontSize: parseFloat(pickerStyle.fontSize),
            optionLabelLength: option.textContent.length,
            optionHasTitle: Boolean(option.title && option.title.includes('直接修改后的标题文字'))
        };
    }, { jsEditing, jsStudio });

    assert.equal(result.afterSelectSize, result.beforeSelectSize, '选中文本框后字号不应缩小');
    assert.equal(result.afterBottom, '2px');
    assert.equal(result.afterRight, '2px');
    assert.ok(result.selectedScrollOverflow <= 1, `选中指示点不应撑大 scrollHeight，实际溢出: ${result.selectedScrollOverflow}px`);
    assert.equal(result.inlineFound, true, '应直接在画布内创建内联文本框');
    assert.equal(result.inlineFontSize, result.beforeSelectSize, '内联编辑字号必须与渲染字号一致');
    assert.equal(result.updatedText, '直接修改后的标题文字');
    assert.equal(result.panelSyncedText, '直接修改后的标题文字');
    assert.ok(result.historyCalls >= 1);
    assert.ok(result.saveCalls >= 1);
    assert.equal(result.pickerHeight, 32);
    assert.equal(result.pickerMarginBottom, 0);
    assert.ok(result.pickerFontSize <= 13);
    assert.ok(result.optionLabelLength <= 25, `下拉选项文案应紧凑截断，实际长度: ${result.optionLabelLength}`);
    assert.equal(result.optionHasTitle, true);
});

test('历史演示文稿只读查看器使用居中卡片网格、鉴权快照加载、大图预览与令牌下载', async t => {
    const cssTheme = fs.readFileSync('client/common/styles/theme.css', 'utf8');
    const cssApps = fs.readFileSync('client/chat/chat.workspace.apps.css', 'utf8');
    const jsLegacy = fs.readFileSync('client/chat/apps-workbench-presentation-legacy-viewer.js', 'utf8');

    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(`<!doctype html><html><head><style>${cssTheme}\n${cssApps}</style></head><body></body></html>`);

    const result = await page.evaluate(async ({ jsLegacy }) => {
        const modules = new Map();
        const requests = [];
        const revoked = [];
        const originalRevoke = URL.revokeObjectURL.bind(URL);
        URL.revokeObjectURL = url => { revoked.push(url); return originalRevoke(url); };

        const onePxPng = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), c => c.charCodeAt(0));
        window.Pivot = {
            exposeModule: (name, api) => modules.set(name, api),
            moduleApi: name => modules.get(name),
            legacy: {
                showToast: () => {},
                apiFetch: async url => {
                    requests.push(url);
                    if (url.endsWith('/master/tasks/task_demo')) {
                        return { ok: true, json: async () => ({ task: { id: 'task_demo', status: 'completed', title: '离线机房测试', result: { files: [{ format: 'pptx', renditionId: 99, filename: '离线机房测试.pptx' }] } } }) };
                    }
                    if (url.endsWith('/review-pages')) {
                        return { ok: true, json: async () => ({ pages: [{ page: 1, title: '封面页', file: 'p1.png' }, { page: 2, title: '缺失页', file: 'p2.png' }] }) };
                    }
                    if (url.endsWith('/p1.png')) {
                        return { ok: true, blob: async () => new Blob([onePxPng], { type: 'image/png' }) };
                    }
                    if (url.endsWith('/p2.png')) {
                        return { ok: false, status: 404 };
                    }
                    if (url.endsWith('/download-token')) {
                        return { ok: true, json: async () => ({ token: 'tok_abc' }) };
                    }
                    if (url.includes('/download?token=tok_abc')) {
                        return { ok: true, blob: async () => new Blob(['pptx-bytes']) };
                    }
                    return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
                }
            }
        };

        new Function(jsLegacy)();
        const viewer = modules.get('apps.presentations.legacyViewer');
        await viewer.openLegacyMaster('task_demo');
        await new Promise(r => setTimeout(r, 80));

        const dialog = document.querySelector('.presentation-legacy-dialog');
        const preview = document.querySelector('.presentation-legacy-preview');
        const dialogWidth = parseFloat(getComputedStyle(dialog).width);
        const previewDisplay = getComputedStyle(preview).display;
        const firstImg = document.querySelector('.presentation-legacy-slide-img');
        const firstImgIsBlob = Boolean(firstImg?.src?.startsWith('blob:'));
        const hasFallbackForFailedSlide = Boolean(document.querySelector('.presentation-legacy-slide-frame.is-unavailable'));

        // 点击已加载幻灯片进入大图预览
        document.querySelector('.presentation-legacy-slide.is-zoomable')?.click();
        const lightboxOpen = Boolean(document.getElementById('presentation-legacy-lightbox'));

        // 点击下载按钮走 download-token + download
        document.querySelector('.presentation-legacy-actions .btn-primary')?.click();
        await new Promise(r => setTimeout(r, 40));

        viewer.closeViewer();
        return {
            dialogWidth,
            previewDisplay,
            firstImgIsBlob,
            hasFallbackForFailedSlide,
            lightboxOpen,
            usedTokenDownload: requests.some(u => u.endsWith('/api/agents/renditions/99/download-token'))
                && requests.some(u => u.includes('/api/agents/renditions/99/download?token=tok_abc')),
            revokedCount: revoked.length,
            modalRemoved: !document.getElementById('presentation-legacy-viewer-modal')
        };
    }, { jsLegacy });

    assert.ok(result.dialogWidth > 0 && result.dialogWidth <= 1060);
    assert.equal(result.previewDisplay, 'grid');
    assert.equal(result.firstImgIsBlob, true, '预览图必须通过鉴权请求转换为 blob URL');
    assert.equal(result.hasFallbackForFailedSlide, true, '失败快照应降级为占位提示');
    assert.equal(result.lightboxOpen, true, '点击幻灯片卡片应打开大图预览');
    assert.equal(result.usedTokenDownload, true, '下载原 PPTX 应走 download-token 流程');
    assert.ok(result.revokedCount >= 1, '关闭弹窗应回收 blob URL');
    assert.equal(result.modalRemoved, true);
});

test('renderSlideList 跳过模板装饰文字层并优先使用正文标题', () => {
    const vm = require('node:vm');
    const source = fs.readFileSync('client/chat/apps-workbench-presentation-canvas.js', 'utf8');
    const list = {
        children: [],
        replaceChildren(...nodes) { this.children = nodes; },
        appendChild(node) { this.children.push(node); }
    };
    const makeEl = tag => ({
        tag,
        className: '',
        textContent: '',
        dataset: {},
        style: {},
        children: [],
        append(...nodes) { this.children.push(...nodes); },
        appendChild(node) { this.children.push(node); }
    });
    const modules = new Map([
        ['apps.presentations.colors', { readable: (_bg, fg) => fg }]
    ]);
    const context = {
        window: { Pivot: { exposeModule: (name, api) => modules.set(name, api), moduleApi: name => modules.get(name) } },
        document: {
            getElementById: id => (id === 'presentation-slide-list' ? list : null),
            createElement: makeEl
        },
        WeakMap
    };
    vm.runInNewContext(source, context);
    modules.get('apps.presentations.canvas').renderSlideList({
        selectedSlideId: 's1',
        active: {
            content: {
                slides: [{
                    id: 's1',
                    layoutId: 'cover',
                    background: { fill: '#EDE8DF' },
                    elements: [
                        { id: 'pivotTemplate_master_hero_design-cover_1_2', visible: true, type: 'text', style: { fontSize: 96, color: '#FFFFFF' }, content: { text: '01' } },
                        { id: 'title', visible: true, type: 'text', style: { fontSize: 52, color: '#141417' }, content: { text: '瑞士红黑真实标题' } }
                    ]
                }]
            }
        }
    }, { layoutLabel: () => '封面' });
    const titleEl = list.children[0].children[1].children[0];
    assert.equal(titleEl.textContent, '瑞士红黑真实标题');
    assert.equal(titleEl.style.color, '#141417');
});
