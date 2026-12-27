'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

test('A5: typescript 移入 devDependencies 且桌面打包排除 Python 缓存字节码', () => {
    const pkg = JSON.parse(read('package.json'));
    const lock = JSON.parse(read('package-lock.json'));
    assert.equal(pkg.dependencies.typescript, undefined);
    assert.ok(pkg.devDependencies.typescript);
    assert.equal(lock.packages[''].dependencies.typescript, undefined);
    assert.ok(lock.packages[''].devDependencies.typescript);
    assert.equal(lock.packages['node_modules/typescript']?.dev, true);
    assert.ok(pkg.build.files.includes('!desktop/**/__pycache__/**'));
    assert.ok(pkg.build.files.includes('!desktop/**/*.pyc'));
    assert.equal(fs.existsSync(path.join(root, 'desktop/__pycache__/blender-runner.cpython-312.pyc')), false);
});

test('A6: run-error-handler 已移除退役的 BLENDER_CANCELLED 分支', () => {
    const src = read('server/services/agent-runtime/run-error-handler.js');
    assert.doesNotMatch(src, /BLENDER_CANCELLED/);
    assert.doesNotMatch(src, /modelingScene/);
});

test('F2: 聊天附件扫描版 PDF 渲染页数对齐视觉图片预算上限并下沉至服务层', () => {
    const routeSrc = read('server/routes/attachments.js');
    const serviceSrc = read('server/services/chat-presentation-materials.js');
    assert.match(routeSrc, /renderScannedPdfAttachmentPages/);
    assert.doesNotMatch(routeSrc, /\brenderPdfPages\s*\(/);
    assert.match(serviceSrc, /getMaxImagesPerMessage/);
    assert.match(serviceSrc, /const maxScannedPages = Math\.max\(1, Math\.min\(Number\.parseInt\(getMaxImagesPerMessage\(\), 10\) \|\| 4, 8\)\);/);
    assert.doesNotMatch(serviceSrc, /renderPdfPages\([^)]*maxPages:\s*1\b/);
});
