/* global document, getComputedStyle -- 浏览器回调在页面上下文运行。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const postcss = require('postcss');
const { minifyCss, buildAllChatCss, collectCss, resolveBundle } = require('../scripts/build_chat_css');
const theme = fs.readFileSync(path.resolve(__dirname, '../client/common/styles/theme.css'), 'utf8');
const bundles = buildAllChatCss();

test('重复构建不改写相同样式，变化以完整文件替换', () => {
    const os = require('node:os');
    const {writeBundleIfChanged}=require('../scripts/build_chat_css');
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'pivot-css-build-')),target=path.join(root,'bundle.css');
    try{
        assert.equal(writeBundleIfChanged(target,'body{color:red}'),true);
        const old=new Date(Date.now()-86400000);fs.utimesSync(target,old,old);
        const stamp=fs.statSync(target).mtimeMs;
        assert.equal(writeBundleIfChanged(target,'body{color:red}'),false);
        assert.equal(fs.statSync(target).mtimeMs,stamp);
        assert.equal(writeBundleIfChanged(target,'body{color:blue}'),true);
        assert.equal(fs.readFileSync(target,'utf8'),'body{color:blue}');
        assert.deepEqual(fs.readdirSync(root),['bundle.css']);
    }finally{assert.equal(path.dirname(path.resolve(root)),fs.realpathSync(os.tmpdir()));fs.rmSync(root,{recursive:true,force:true});}
});

test('样式压缩保留 calc 中的变量名、负号和运算符间距', () => {
    const output = minifyCss('.sidebar.collapsed { margin-left: calc(var(--sidebar-width) * -1); width: calc(100% - 32px); }');
    assert.match(output, /calc\(var\(--sidebar-width\) \* -1\)/);
    assert.match(output, /calc\(100% - 32px\)/);
    assert.doesNotMatch(output, /var\(\s*-\s+-/);
});

test('嵌套计算与变量回退不因压缩变成非法标识符', () => {
    const output = minifyCss('.panel { width: calc(100% - var(--panel-gap, 16px)); height: min(400px, calc(100vh - 20px)); }');
    assert.match(output, /var\(--panel-gap,16px\)/);
    assert.match(output, /min\(400px,calc\(100vh - 20px\)\)/);
});

test('所有生成样式包保留完整 CSS 变量标识符', () => {
    assert.equal(Object.keys(bundles).length, 6);
    for (const [name, source] of Object.entries(bundles)) assert.doesNotMatch(source, /var\(\s*-\s+-/, name);
    assert.match(bundles.shell, /\.sidebar\.collapsed\{margin-left:calc\(var\(--sidebar-width\) \* -1\)/);
});

test('混色仅在能力检测通过时生效，构建保留原始混色声明和关键帧', () => {
    const viewer = fs.readFileSync(path.resolve(__dirname, '../client/common/sandbox-model-viewer.css'), 'utf8');
    function mixedDeclarations(sheet) {
        const values = [];
        sheet.walkDecls(decl => {
            if (decl.value.includes('color-mix(')) values.push([decl.parent.selector, decl.toString()]);
        });
        return values;
    }
    for (const [name, css] of Object.entries({ theme, viewer, ...bundles })) {
        const root = postcss.parse(css);
        if (bundles[name]) {
            const source = minifyCss(collectCss(resolveBundle(name).entryPath));
            assert.deepEqual(mixedDeclarations(root), mixedDeclarations(postcss.parse(source)), name);
        }
        root.walkAtRules('supports', rule => {
            if (minifyCss(rule.params) !== '(color:color-mix(in srgb,red,blue))') return;
            assert.notEqual(rule.parent.name, 'keyframes', name);
            rule.remove();
        });
        assert.deepEqual(mixedDeclarations(root), [], name);
    }
});

test('不支持混色时全局控件、首屏和按需工作区仍能计算背景、边框和阴影', async () => {
    const browser = await chromium.launch();
    try {
        const page = await browser.newPage();
        const classes = ['personal-card', 'modeling-guide-strip', 'agent-run-detail-notice',
            'knowledge-selection-summary', 'mcp-diagnostics-panel', 'model-capability-invalidate-bar'];
        await page.setContent('<!doctype html><div class="thinking-popover"></div>'
            + classes.map(name => `<div class="${name}"></div>`).join(''));
        // 未知函数保留 var() 的延迟求值行为，单纯删除混色声明无法复现旧内核的失效。
        const css = [theme, ...Object.values(bundles)].join('\n').replaceAll('color-mix(', 'unsupported-mix(');
        await page.addStyleTag({ content: css });
        for (const mode of ['light-mode', 'dark-mode']) {
            const styles = await page.evaluate(mode => {
                document.body.className = mode;
                return [...document.body.children].map(element => {
                    const style = getComputedStyle(element);
                    return { name: element.className, background: style.backgroundColor, border: style.borderTopStyle, shadow: style.boxShadow };
                });
            }, mode);
            for (const style of styles) {
                const label = `${mode} .${style.name}`;
                assert.notEqual(style.background, 'rgba(0, 0, 0, 0)', label);
                assert.notEqual(style.border, 'none', label);
                if (['personal-card', 'thinking-popover'].includes(style.name)) assert.notEqual(style.shadow, 'none', label);
            }
        }
    } finally {
        await browser.close();
    }
});

test('旧内核登录页保留品牌区间距、功能卡片样式和可见的登录表单', async () => {
    const browser = await chromium.launch();
    try {
        const page = await browser.newPage({ reducedMotion: 'reduce' });
        const markup = fs.readFileSync(path.resolve(__dirname, '../client/chat/partials/pre-app-modals.html'), 'utf8');
        const css = (theme + bundles.shell).replaceAll('color-mix(', 'unsupported-mix(').replaceAll('dvh', 'unsupportedvh');
        await page.setContent(`<!doctype html><style>${css}</style><body class="auth-active light-mode">${markup}</body>`);
        for (const [width, height] of [[1366, 768], [390, 844]]) {
            await page.setViewportSize({ width, height });
            const layout = await page.evaluate(() => {
                const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
                const card = getComputedStyle(document.querySelector('.auth-feature-node'));
                return {
                    gap: rect('.auth-showcase-copy h1').top - rect('.auth-showcase-brand').bottom,
                    cardVisible: rect('.auth-feature-node').width > 0,
                    border: card.borderTopStyle,
                    shadow: card.boxShadow,
                    controls: ['#username', '#password', '#auth-submit'].map(rect)
                };
            });
            assert.equal(layout.cardVisible, width > 980);
            if (layout.cardVisible) {
                assert.ok(layout.gap > 12, `品牌与标题间距仅 ${layout.gap}px`);
                assert.equal(layout.border, 'solid');
                assert.notEqual(layout.shadow, 'none');
            }
            for (const [index, rect] of layout.controls.entries()) {
                assert.ok(rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.right <= width);
                assert.ok(rect.top >= (layout.controls[index - 1]?.bottom ?? 0) && rect.bottom <= height);
            }
        }
    } finally {
        await browser.close();
    }
});
