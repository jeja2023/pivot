/* global document -- Playwright 页面上下文执行 DOM 测量。 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright');
const {
    MAIN_WINDOW_DESIGN_CONTENT_HEIGHT,
    MAIN_WINDOW_DESIGN_HEIGHT,
    MAIN_WINDOW_DESIGN_WIDTH,
    MAIN_WINDOW_MIN_HEIGHT,
    MAIN_WINDOW_MIN_WIDTH,
    MAIN_WINDOW_MIN_ZOOM,
    MAIN_WINDOW_TITLEBAR_HEIGHT,
    resolveMainWindowLayout
} = require('../desktop/window-bounds');

const root = path.resolve(__dirname, '..');
const read = relPath => fs.readFileSync(path.join(root, relPath), 'utf8');

test('桌面端默认窗口在 1080p 及 2K 标准工作区下以 100% 原生比例完整呈现页面', () => {
    for (const workArea of [
        { x: 0, y: 0, width: 1920, height: 1040 },
        { x: 0, y: 0, width: 1920, height: 1032 },
        { x: 0, y: 0, width: 2048, height: 1112 },
        { x: 0, y: 0, width: 2560, height: 1400 }
    ]) {
        const layout = resolveMainWindowLayout(workArea);
        assert.equal(layout.width, MAIN_WINDOW_DESIGN_WIDTH);
        assert.equal(layout.height, MAIN_WINDOW_DESIGN_HEIGHT);
        assert.equal(layout.zoomFactor, 1);
        assert.equal(layout.minWidth, MAIN_WINDOW_MIN_WIDTH);
        assert.equal(layout.minHeight, MAIN_WINDOW_MIN_HEIGHT);
        assert.ok(layout.x >= workArea.x && layout.x + layout.width <= workArea.x + workArea.width);
        assert.ok(layout.y >= workArea.y && layout.y + layout.height <= workArea.y + workArea.height);
    }
});

test('桌面端默认窗口在 125%/150% DPI 缩放及较小屏幕下按比例缩放并保持完整内容视口', () => {
    const displays = [
        { name: '1920x1080@125% (Win11)', workArea: { x: 0, y: 0, width: 1536, height: 816 } },
        { name: '1920x1080@150% (Win11)', workArea: { x: 0, y: 0, width: 1280, height: 672 } },
        { name: '1440x900@100%', workArea: { x: 0, y: 0, width: 1440, height: 860 } },
        { name: '1366x768@100%', workArea: { x: 0, y: 0, width: 1366, height: 728 } },
        { name: '左侧任务栏偏移工作区', workArea: { x: 64, y: 32, width: 1472, height: 808 } }
    ];

    for (const { name, workArea } of displays) {
        const layout = resolveMainWindowLayout(workArea);
        assert.ok(layout.width <= workArea.width, `${name}: width 不应超出工作区`);
        assert.ok(layout.height <= workArea.height, `${name}: height 不应超出工作区`);
        assert.ok(layout.x >= workArea.x && layout.x + layout.width <= workArea.x + workArea.width, `${name}: 水平居中边界越界`);
        assert.ok(layout.y >= workArea.y && layout.y + layout.height <= workArea.y + workArea.height, `${name}: 垂直居中边界越界`);
        assert.ok(layout.minWidth <= layout.width, `${name}: minWidth 不应超过默认宽度`);
        assert.ok(layout.minHeight <= layout.height, `${name}: minHeight 不应超过默认高度`);
        assert.ok(layout.zoomFactor >= MAIN_WINDOW_MIN_ZOOM && layout.zoomFactor < 1, `${name}: 应按比例缩小 zoomFactor`);

        const effectiveCssWidth = layout.width / layout.zoomFactor;
        const effectiveCssContentHeight = (layout.height - MAIN_WINDOW_TITLEBAR_HEIGHT) / layout.zoomFactor;
        assert.ok(
            effectiveCssWidth >= MAIN_WINDOW_DESIGN_WIDTH - 2,
            `${name}: 缩放后 CSS 宽度 ${effectiveCssWidth.toFixed(1)} 应接近基准宽度 ${MAIN_WINDOW_DESIGN_WIDTH}`
        );
        assert.ok(
            effectiveCssContentHeight >= MAIN_WINDOW_DESIGN_CONTENT_HEIGHT,
            `${name}: 缩放后内容区高度 ${effectiveCssContentHeight.toFixed(1)} 应不少于 ${MAIN_WINDOW_DESIGN_CONTENT_HEIGHT}`
        );
    }
});

test('桌面端默认窗口在异常或极小工作区输入下安全降级', () => {
    const fallback = resolveMainWindowLayout(null);
    assert.equal(fallback.width, MAIN_WINDOW_DESIGN_WIDTH);
    assert.equal(fallback.height, MAIN_WINDOW_DESIGN_HEIGHT);
    assert.equal(fallback.zoomFactor, 1);

    const tiny = resolveMainWindowLayout({ x: 0, y: 0, width: 800, height: 600 });
    assert.ok(tiny.width <= 800 && tiny.height <= 600);
    assert.ok(tiny.minWidth <= tiny.width && tiny.minHeight <= tiny.height);
    assert.equal(tiny.zoomFactor, MAIN_WINDOW_MIN_ZOOM);
});

test('桌面主进程与样式接入按工作区比例计算的默认窗口、缩放及标题栏高度适配', () => {
    const mainJs = read('desktop/main.js');
    const preloadJs = read('desktop/preload.js');
    const modalsCss = read('client/chat/styles/base/modals-forms.css');

    assert.match(mainJs, /const\s*\{[^}]*\bscreen\b[^}]*\}\s*=\s*require\('electron'\)/);
    assert.match(mainJs, /require\('\.\/window-bounds'\)/);
    assert.match(mainJs, /resolveMainWindowLayout\(workArea\)/);
    assert.match(mainJs, /useContentSize:\s*true/);
    assert.match(mainJs, /zoomFactor:\s*windowLayout\.zoomFactor/);
    assert.match(mainJs, /setZoomFactor\(windowLayout\.zoomFactor\)/);
    assert.match(preloadJs, /--pivot-desktop-titlebar-height:\s*max\(30px,\s*env\(titlebar-area-height,\s*30px\)\)/);
    assert.match(modalsCss, /--pivot-desktop-titlebar-height:\s*max\(30px,\s*env\(titlebar-area-height,\s*30px\)\)/);
});

test('默认窗口在标准 1080p 与 125% 缩放屏下打开个人工作台满载内容不出现垂直与水平滚动条', async () => {
    const themeCss = read('client/common/styles/theme.css');
    const shellCss = read('client/chat/chat.shell.css');
    const personalHtml = read('client/chat/partials/workspaces/personal.html');

    const browser = await chromium.launch();
    try {
        const page = await browser.newPage({ viewport: { width: 1600, height: 990 } });
        await page.setContent(
            `<!doctype html><html><head><style>${themeCss}\n${shellCss}</style></head>`
            + `<body class="pivot-desktop-runtime is-main-workspace-full">`
            + `<div class="desktop-window-drag-region"></div>`
            + `<div id="app"><main class="chat-container" data-active-workspace="personal">${personalHtml}</main></div>`
            + `</body></html>`
        );
        await page.evaluate(() => {
            document.getElementById('personal-workbench-modal').classList.remove('hidden');
            const shortcuts = document.getElementById('personal-shortcuts-list');
            for (let i = 0; i < 6; i += 1) {
                shortcuts.innerHTML += `<button class="personal-shortcut"><span class="personal-shortcut-icon"></span><span class="personal-shortcut-info"><span class="personal-shortcut-title">入口${i + 1}</span><span class="personal-shortcut-hint">常用功能入口说明</span></span></button>`;
            }
            const recent = document.getElementById('personal-recent-list');
            for (let i = 0; i < 8; i += 1) {
                recent.innerHTML += `<button class="personal-row personal-recent-row"><span class="personal-row-icon-box"></span><span class="personal-row-copy"><strong class="personal-row-title">最近工作 ${i + 1}</strong><span class="personal-row-meta">对话 · 刚刚</span></span></button>`;
            }
            const attention = document.getElementById('personal-attention-list');
            for (let i = 0; i < 8; i += 1) {
                attention.innerHTML += `<div class="personal-attention-item"><button class="personal-row personal-attention-row"><span class="personal-dot personal-dot-warning"></span><span class="personal-row-copy"><strong class="personal-row-title">待处理事项 ${i + 1}</strong><span class="personal-row-meta">等待处理 · 刚刚</span></span><span class="personal-pill-badge personal-pill-warning">待查看</span></button></div>`;
            }
            const automation = document.getElementById('personal-automation-list');
            automation.innerHTML =
                '<section class="personal-automation-group"><header class="personal-automation-heading"><h4>即将运行的计划</h4></header>'
                + '<div class="personal-automation-row"><button class="personal-row"><strong class="personal-row-title">周报汇总</strong><span class="personal-row-meta">1 小时后</span></button></div>'
                + '<div class="personal-automation-row"><button class="personal-row"><strong class="personal-row-title">指标巡检</strong><span class="personal-row-meta">3 小时后</span></button></div>'
                + '</section>'
                + '<section class="personal-automation-group"><header class="personal-automation-heading"><h4>我发布的工作流</h4></header>'
                + '<div class="personal-automation-row"><button class="personal-row"><strong class="personal-row-title">经营周报流</strong><span class="personal-row-meta">已发布版本 2</span></button></div>'
                + '<div class="personal-automation-row"><button class="personal-row"><strong class="personal-row-title">合规核查流</strong><span class="personal-row-meta">已发布版本 1</span></button></div>'
                + '</section>'
                + '<section class="personal-automation-group"><header class="personal-automation-heading"><h4>最近运行记录</h4></header>'
                + '<button class="personal-row personal-automation-run-row"><span class="personal-row-copy"><strong class="personal-row-title">周报执行 #1</strong><span class="personal-row-meta">工作流 · 刚刚</span></span><span class="personal-pill-badge personal-pill-success">已完成</span></button>'
                + '<button class="personal-row personal-automation-run-row"><span class="personal-row-copy"><strong class="personal-row-title">周报执行 #2</strong><span class="personal-row-meta">工作流 · 5 分钟前</span></span><span class="personal-pill-badge personal-pill-success">已完成</span></button>'
                + '</section>';
        });

        for (const workArea of [
            { width: 1920, height: 1032 },
            { width: 1536, height: 816 },
            { width: 1280, height: 672 }
        ]) {
            const layout = resolveMainWindowLayout(workArea);
            const cssWidth = Math.floor(layout.width / layout.zoomFactor);
            const cssHeight = Math.floor(layout.height / layout.zoomFactor);
            const cssTitlebar = Math.ceil(MAIN_WINDOW_TITLEBAR_HEIGHT / layout.zoomFactor);
            await page.setViewportSize({ width: cssWidth, height: cssHeight });
            await page.evaluate(tb => {
                document.body.style.setProperty('--pivot-desktop-titlebar-height', `${tb}px`);
            }, cssTitlebar);
            const metrics = await page.evaluate(() => {
                const scrollEl = document.querySelector('.personal-workbench-scroll');
                return {
                    scrollHeight: scrollEl.scrollHeight,
                    clientHeight: scrollEl.clientHeight,
                    scrollWidth: scrollEl.scrollWidth,
                    clientWidth: scrollEl.clientWidth
                };
            });
            assert.ok(
                metrics.scrollHeight <= metrics.clientHeight,
                `工作区 ${workArea.width}x${workArea.height} 对应默认窗口(${layout.width}x${layout.height}, zoom=${layout.zoomFactor})不应出现垂直滚动条: ${JSON.stringify(metrics)}`
            );
            assert.ok(
                metrics.scrollWidth <= metrics.clientWidth + 1,
                `工作区 ${workArea.width}x${workArea.height} 不应出现水平滚动条: ${JSON.stringify(metrics)}`
            );
        }
    } finally {
        await browser.close();
    }
});
