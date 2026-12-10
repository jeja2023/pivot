const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('客户端关于弹窗启用透明无边框窗口并按内容高度自适应防底部留白', () => {
    const mainJs = read('desktop/main.js');
    const fnMatch = mainJs.match(/function showAboutDialog\(\)\s*\{[\s\S]*?\n\}/);
    assert.ok(fnMatch, '未找到 showAboutDialog 实现');
    const body = fnMatch[0];
    assert.match(body, /frame:\s*false/);
    assert.match(body, /transparent:\s*true/);
    assert.match(body, /hasShadow:\s*false/);
    assert.match(body, /backgroundColor:\s*['"]#00000000['"]/);
    assert.match(body, /setContentSize\(aboutWidth,\s*targetHeight\)/);
});

test('客户端关于弹窗页面具备四角圆角、深色模式适配及关闭交互', () => {
    const html = read('desktop/about.html');
    assert.match(html, /@media\s*\(prefers-color-scheme:\s*dark\)/);
    assert.match(html, /background:\s*transparent;/);
    assert.match(html, /\.dialog\s*\{[\s\S]*?border-radius:\s*14px;[\s\S]*?overflow:\s*hidden;/);
    assert.match(html, /data-close/);
    assert.match(html, /event\.key\s*===\s*["']Escape["']/);
    assert.doesNotMatch(html, /\.meta-card\.wide/);
});
