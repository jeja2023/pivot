'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
    CUSTOM_FRAME_ARG,
    MAIN_WINDOW_CORNER_RADIUS,
    WINDOWS_11_MIN_BUILD,
    parseWindowsRelease,
    resolveMainWindowFrameOptions,
    shouldUseCustomRoundedWindow
} = require('../desktop/window-appearance');

test('仅在 Windows 10 及更早版本启用自定义透明圆角外壳，Windows 11 及其他系统保持原生窗口框架', () => {
    assert.deepEqual(parseWindowsRelease('10.0.19045'), { major: 10, minor: 0, build: 19045 });
    assert.equal(WINDOWS_11_MIN_BUILD, 22000);
    assert.equal(MAIN_WINDOW_CORNER_RADIUS, 12);

    assert.equal(shouldUseCustomRoundedWindow({ platform: 'win32', release: '10.0.19045' }), true);
    assert.equal(shouldUseCustomRoundedWindow({ platform: 'win32', release: '10.0.18363' }), true);
    assert.equal(shouldUseCustomRoundedWindow({ platform: 'win32', release: '6.3.9600' }), true);

    assert.equal(shouldUseCustomRoundedWindow({ platform: 'win32', release: '10.0.22000' }), false);
    assert.equal(shouldUseCustomRoundedWindow({ platform: 'win32', release: '10.0.26100' }), false);
    assert.equal(shouldUseCustomRoundedWindow({ platform: 'darwin', release: '24.1.0' }), false);
    assert.equal(shouldUseCustomRoundedWindow({ platform: 'linux', release: '6.8.0' }), false);
});

test('主窗口框架选项在自定义圆角与原生 titleBarOverlay 间准确切换', () => {
    const win10 = resolveMainWindowFrameOptions({ customRounded: true });
    assert.deepEqual(win10, {
        frame: false,
        transparent: true,
        hasShadow: false,
        backgroundColor: '#00000000'
    });

    const win11 = resolveMainWindowFrameOptions({ customRounded: false, titlebarHeight: 30 });
    assert.equal(win11.titleBarStyle, 'hidden');
    assert.equal(win11.titleBarOverlay.height, 30);
    assert.equal(win11.backgroundColor, '#ffffff');
    assert.equal(win11.transparent, undefined);
});

test('桌面主进程、preload 与服务器连接配置弹窗完整接入圆角框架和窗口控制契约', () => {
    const root = path.resolve(__dirname, '..');
    const main = fs.readFileSync(path.join(root, 'desktop', 'main.js'), 'utf8');
    const preload = fs.readFileSync(path.join(root, 'desktop', 'preload.js'), 'utf8');
    const serverConfigCtrl = fs.readFileSync(path.join(root, 'desktop', 'server-config-controller.js'), 'utf8');
    const serverConfigHtml = fs.readFileSync(path.join(root, 'desktop', 'server-config.html'), 'utf8');

    assert.match(main, /shouldUseCustomRoundedWindow/);
    assert.match(main, /resolveMainWindowFrameOptions/);
    assert.match(main, /pivot-desktop:window-state/);
    assert.match(main, /case 'minimize':/);
    assert.match(main, /case 'toggle-maximize':/);
    assert.match(main, /case 'close':/);

    assert.ok(preload.includes(CUSTOM_FRAME_ARG));
    assert.match(preload, /clip-path:\s*inset\(0 round 12px\)/);
    assert.match(preload, /pivot-desktop-maximized/);
    assert.match(preload, /pivot-desktop-window-controls/);
    assert.doesNotMatch(preload, /\.innerHTML\s*=/);

    assert.match(serverConfigCtrl, /transparent:\s*true/);
    assert.match(serverConfigCtrl, /backgroundColor:\s*'#00000000'/);
    assert.match(serverConfigHtml, /border-radius:\s*14px/);
    assert.match(serverConfigHtml, /background:\s*transparent/);
});
