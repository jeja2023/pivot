'use strict';

const MAIN_WINDOW_TITLEBAR_HEIGHT = 30;
const MAIN_WINDOW_DESIGN_WIDTH = 1600;
const MAIN_WINDOW_DESIGN_CONTENT_HEIGHT = 960;
const MAIN_WINDOW_DESIGN_HEIGHT = MAIN_WINDOW_DESIGN_CONTENT_HEIGHT + MAIN_WINDOW_TITLEBAR_HEIGHT;
const MAIN_WINDOW_MIN_WIDTH = 1100;
const MAIN_WINDOW_MIN_HEIGHT = 720;
const MAIN_WINDOW_MIN_ZOOM = 0.6;
const MAIN_WINDOW_MAX_ZOOM = 1;
const FALLBACK_WORK_AREA = Object.freeze({ x: 0, y: 0, width: 1920, height: 1040 });

function toPositiveInteger(value, fallback) {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback;
}

function toFiniteInteger(value, fallback) {
    const num = Number(value);
    return Number.isFinite(num) ? Math.round(num) : fallback;
}

function normalizeWorkArea(workArea) {
    if (!workArea || typeof workArea !== 'object') {
        return { ...FALLBACK_WORK_AREA };
    }
    return {
        x: toFiniteInteger(workArea.x, FALLBACK_WORK_AREA.x),
        y: toFiniteInteger(workArea.y, FALLBACK_WORK_AREA.y),
        width: toPositiveInteger(workArea.width, FALLBACK_WORK_AREA.width),
        height: toPositiveInteger(workArea.height, FALLBACK_WORK_AREA.height)
    };
}

function resolveMainWindowLayout(workArea) {
    const area = normalizeWorkArea(workArea);
    const horizontalMargin = Math.max(24, Math.min(48, Math.round(area.width * 0.04)));
    const verticalMargin = Math.max(20, Math.min(36, Math.round(area.height * 0.03)));
    const maxWidth = Math.min(area.width, Math.max(640, area.width - horizontalMargin));
    const maxHeight = Math.min(area.height, Math.max(480, area.height - verticalMargin));

    const widthScale = maxWidth / MAIN_WINDOW_DESIGN_WIDTH;
    const heightScale = Math.max(
        0.1,
        (maxHeight - MAIN_WINDOW_TITLEBAR_HEIGHT) / MAIN_WINDOW_DESIGN_CONTENT_HEIGHT
    );
    const rawScale = Math.min(MAIN_WINDOW_MAX_ZOOM, widthScale, heightScale);
    const zoomFactor = rawScale >= MAIN_WINDOW_MAX_ZOOM
        ? MAIN_WINDOW_MAX_ZOOM
        : Math.max(MAIN_WINDOW_MIN_ZOOM, Math.min(MAIN_WINDOW_MAX_ZOOM, Math.floor(rawScale * 1000) / 1000));

    const width = Math.min(maxWidth, Math.round(MAIN_WINDOW_DESIGN_WIDTH * zoomFactor));
    const height = Math.min(
        maxHeight,
        Math.ceil(MAIN_WINDOW_TITLEBAR_HEIGHT + MAIN_WINDOW_DESIGN_CONTENT_HEIGHT * zoomFactor)
    );
    const x = Math.round(area.x + Math.max(0, (area.width - width) / 2));
    const y = Math.round(area.y + Math.max(0, (area.height - height) / 2));

    return {
        width,
        height,
        x,
        y,
        minWidth: Math.min(MAIN_WINDOW_MIN_WIDTH, width),
        minHeight: Math.min(MAIN_WINDOW_MIN_HEIGHT, height),
        zoomFactor
    };
}

function resolveViewportZoomFactor(contentWidth, contentHeight) {
    const width = toPositiveInteger(contentWidth, MAIN_WINDOW_DESIGN_WIDTH);
    const height = toPositiveInteger(contentHeight, MAIN_WINDOW_DESIGN_HEIGHT);
    const widthScale = width / MAIN_WINDOW_DESIGN_WIDTH;
    const heightScale = Math.max(
        0.1,
        (height - MAIN_WINDOW_TITLEBAR_HEIGHT) / MAIN_WINDOW_DESIGN_CONTENT_HEIGHT
    );
    const rawScale = Math.min(MAIN_WINDOW_MAX_ZOOM, widthScale, heightScale);
    if (rawScale >= MAIN_WINDOW_MAX_ZOOM) return MAIN_WINDOW_MAX_ZOOM;
    return Math.max(MAIN_WINDOW_MIN_ZOOM, Math.min(MAIN_WINDOW_MAX_ZOOM, Math.floor(rawScale * 1000) / 1000));
}

function attachViewportFitZoom(targetWindow, initialZoomFactor, isManuallyZoomed) {
    let timer = null;
    const applyFitZoom = () => {
        if (!targetWindow || targetWindow.isDestroyed() || isManuallyZoomed()) return;
        if (typeof targetWindow.getContentSize !== 'function' || typeof targetWindow.webContents?.setZoomFactor !== 'function') return;
        const [contentW, contentH] = targetWindow.getContentSize();
        const nextZoom = resolveViewportZoomFactor(contentW, contentH);
        if (Math.abs((targetWindow.webContents.getZoomFactor?.() || 1) - nextZoom) > 0.002) {
            targetWindow.webContents.setZoomFactor(nextZoom);
        }
    };
    targetWindow.on('resize', () => {
        if (isManuallyZoomed()) return;
        clearTimeout(timer);
        timer = setTimeout(applyFitZoom, 60);
    });
    targetWindow.on('closed', () => clearTimeout(timer));
    return applyFitZoom;
}

module.exports = {
    MAIN_WINDOW_TITLEBAR_HEIGHT,
    MAIN_WINDOW_DESIGN_WIDTH,
    MAIN_WINDOW_DESIGN_CONTENT_HEIGHT,
    MAIN_WINDOW_DESIGN_HEIGHT,
    MAIN_WINDOW_MIN_WIDTH,
    MAIN_WINDOW_MIN_HEIGHT,
    MAIN_WINDOW_MIN_ZOOM,
    MAIN_WINDOW_MAX_ZOOM,
    resolveMainWindowLayout,
    resolveViewportZoomFactor,
    attachViewportFitZoom
};
