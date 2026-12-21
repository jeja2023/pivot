/* 全局外观主题切换：支持浅色、深色、跟随系统并持久化到本地存储。 */
(function () {
    'use strict';

    const STORAGE_KEY = 'pivot-theme-mode';
    const MODES = ['light', 'dark'];
    const LABELS = {
        light: '浅色',
        dark: '深色'
    };
    const mediaQuery = typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null;

    function normalizeMode(value) {
        return MODES.includes(value) ? value : 'light';
    }

    function readMode() {
        try {
            return normalizeMode(window.localStorage.getItem(STORAGE_KEY));
        } catch (_) {
            return 'light';
        }
    }

    function resolveEffective(mode) {
        if (mode === 'system') return mediaQuery?.matches ? 'dark' : 'light';
        return mode === 'dark' ? 'dark' : 'light';
    }

    function syncControls(mode, effective) {
        const label = LABELS[mode] || LABELS.light;
        const buttons = document.querySelectorAll?.('[data-theme-toggle]') || [];
        for (const button of buttons) {
            button.setAttribute('data-theme-mode', mode);
            button.setAttribute('aria-label', `切换外观主题（当前：${label}）`);
            button.title = `外观主题：${label}（点击切换）`;
            const text = button.querySelector?.('[data-theme-toggle-label]');
            if (text) text.textContent = effective === 'dark' ? '深色' : (mode === 'system' ? '自动' : '浅色');
            const sun = button.querySelector?.('[data-theme-icon="light"]');
            const moon = button.querySelector?.('[data-theme-icon="dark"]');
            if (sun) {
                const hideSun = effective === 'dark';
                sun.hidden = hideSun;
                if (hideSun) sun.setAttribute('hidden', '');
                else sun.removeAttribute('hidden');
                sun.classList?.toggle('hidden', hideSun);
            }
            if (moon) {
                const hideMoon = effective !== 'dark';
                moon.hidden = hideMoon;
                if (hideMoon) moon.setAttribute('hidden', '');
                else moon.removeAttribute('hidden');
                moon.classList?.toggle('hidden', hideMoon);
            }
        }
        const meta = document.querySelector?.('meta[name="theme-color"]');
        if (meta && typeof window.getComputedStyle === 'function' && document.body) {
            const styles = window.getComputedStyle(document.body);
            const color = (styles.getPropertyValue(effective === 'dark' ? '--bg-main' : '--primary') || '').trim();
            if (color) meta.setAttribute('content', color);
        }
    }

    let currentMode = readMode();

    function applyTheme(mode = currentMode) {
        currentMode = normalizeMode(mode);
        const effective = resolveEffective(currentMode);
        const body = document.body;
        if (body?.classList) {
            body.classList.toggle('dark-mode', effective === 'dark');
            body.classList.toggle('light-mode', effective !== 'dark');
            body.setAttribute?.('data-theme-mode', currentMode);
        }
        syncControls(currentMode, effective);
        return effective;
    }

    function setMode(mode) {
        const next = normalizeMode(mode);
        try {
            window.localStorage.setItem(STORAGE_KEY, next);
        } catch (_) {}
        const effective = applyTheme(next);
        document.dispatchEvent?.(new CustomEvent('pivot:theme-changed', { detail: { mode: next, effective } }));
        return next;
    }

    function cycleMode() {
        const next = currentMode === 'light' ? 'dark' : 'light';
        return setMode(next);
    }

    if (mediaQuery) {
        const handleSystemChange = () => {
            if (currentMode === 'system') applyTheme('system');
        };
        if (typeof mediaQuery.addEventListener === 'function') mediaQuery.addEventListener('change', handleSystemChange);
        else if (typeof mediaQuery.addListener === 'function') mediaQuery.addListener(handleSystemChange);
    }

    document.addEventListener('click', event => {
        const button = event.target?.closest?.('[data-theme-toggle]');
        if (!button) return;
        event.preventDefault();
        cycleMode();
    });

    applyTheme(currentMode);

    if (window.Pivot?.exposeModule) {
        window.Pivot.exposeModule('chat.theme', {
            getMode: () => currentMode,
            getEffectiveTheme: () => resolveEffective(currentMode),
            getLabel: (mode = currentMode) => LABELS[normalizeMode(mode)] || LABELS.light,
            setMode,
            cycleMode,
            applyTheme
        });
    }
})();
