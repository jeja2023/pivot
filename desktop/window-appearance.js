'use strict';

const os = require('os');
const { MAIN_WINDOW_TITLEBAR_HEIGHT } = require('./window-bounds');

const WINDOWS_11_MIN_BUILD = 22000;
const CUSTOM_FRAME_ARG = '--pivot-custom-frame=1';
const MAIN_WINDOW_CORNER_RADIUS = 12;

/** 解析 Windows 版本号（例如 10.0.19045 -> { major: 10, minor: 0, build: 19045 }）。 */
function parseWindowsRelease(release = os.release()) {
    const parts = String(release || '').trim().split('.').map(part => Number.parseInt(part, 10));
    return {
        major: Number.isFinite(parts[0]) ? parts[0] : 0,
        minor: Number.isFinite(parts[1]) ? parts[1] : 0,
        build: Number.isFinite(parts[2]) ? parts[2] : 0
    };
}

/**
 * Windows 11（Build >= 22000）及 macOS 原生支持系统圆角；
 * 仅在 Windows 10 及更早版本启用无边框透明圆角外壳与自定义窗口按钮。
 */
function shouldUseCustomRoundedWindow({ platform = process.platform, release = os.release() } = {}) {
    if (platform !== 'win32') return false;
    const { major, build } = parseWindowsRelease(release);
    if (!major) return false;
    if (major < 10) return true;
    return major === 10 && build > 0 && build < WINDOWS_11_MIN_BUILD;
}

function resolveMainWindowFrameOptions({
    customRounded = shouldUseCustomRoundedWindow(),
    titlebarHeight = MAIN_WINDOW_TITLEBAR_HEIGHT
} = {}) {
    if (customRounded) {
        return {
            frame: false,
            transparent: true,
            hasShadow: false,
            backgroundColor: '#00000000'
        };
    }
    return {
        titleBarStyle: 'hidden',
        titleBarOverlay: {
            color: 'rgba(0, 0, 0, 0)',
            symbolColor: '#334155',
            height: titlebarHeight
        },
        backgroundColor: '#ffffff'
    };
}

module.exports = {
    CUSTOM_FRAME_ARG,
    MAIN_WINDOW_CORNER_RADIUS,
    WINDOWS_11_MIN_BUILD,
    parseWindowsRelease,
    resolveMainWindowFrameOptions,
    shouldUseCustomRoundedWindow
};
