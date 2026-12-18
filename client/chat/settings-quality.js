/* 监控分区导航与旧设置入口兼容。 */
(function installSettingsQualityNavigation() {
    const groups = {
        monitor: { key: 'pivot_settings_monitor_section', fallback: 'overview', sections: ['overview', 'services'] }
    };
    const admin = () => typeof isAdminUser === 'function' && isAdminUser();
    function read(key, fallback) { try { return sessionStorage.getItem(key) || fallback; } catch (_) { return fallback; } }
    function write(key, value) { try { sessionStorage.setItem(key, value); } catch (_) { /* 禁用存储时保留当前页状态。 */ } }
    function normalize(tab, section) {
        const group = groups[tab];
        return group && group.sections.includes(section) && admin() ? section : group?.fallback;
    }
    function getSection(tab) {
        const group = groups[tab];
        if (!group) return '';
        const active = document.querySelector(`[data-quality-tab="${tab}"].active`);
        return normalize(tab, active?.dataset.qualitySection || read(group.key, group.fallback));
    }
    function resolveTab(requested, subtab) {
        if (['route-feedback', 'decision-review', 'decision-gold-review', 'evaluation-review'].includes(requested)) {
            if (!admin()) return 'models';
            write(groups.monitor.key, groups.monitor.fallback);
            return 'monitor';
        }
        if (requested === 'models' && (subtab === 'evaluation' || subtab !== 'configuration' && read('pivot_settings_models_section', '') === 'evaluation')) {
            write('pivot_settings_models_section', 'configuration');
        }
        return requested;
    }
    function prepare(tab, requested) {
        const group = groups[tab];
        if (!group) return;
        const section = normalize(tab, requested || read(group.key, group.fallback));
        document.querySelectorAll(`[data-quality-tab="${tab}"]`).forEach(button => {
            const active = button.dataset.qualitySection === section;
            button.classList.toggle('active', active);
            button.setAttribute('aria-selected', String(active));
            button.tabIndex = active ? 0 : -1;
        });
        document.querySelectorAll(`[data-quality-panels="${tab}"]`).forEach(panel => {
            const active = panel.dataset.qualityPanel === section;
            panel.classList.toggle('hidden', !active);
            panel.setAttribute('aria-hidden', String(!active));
        });
        write(group.key, section);
        if (tab === 'monitor') {
            document.querySelector('.settings-workspace-view .admin-content')?.classList.remove('is-monitor-tab-active');
        }
    }
    async function load(tab, page = 1) {
        if (tab === 'monitor' && admin()) return window.Pivot.legacy.loadMonitorSummary?.({ propagateErrors: true });
        if (tab === 'models') return window.Pivot.legacy.loadModels?.(page);
    }
    document.addEventListener('click', event => {
        const button = event.target.closest?.('[data-quality-tab][data-quality-section]');
        if (!button || button.classList.contains('hidden')) return;
        window.Pivot.legacy.switchTab(button.dataset.qualityTab, { subtab: button.dataset.qualitySection });
    });
    document.addEventListener('keydown', event => {
        const button = event.target.closest?.('[data-quality-tab][data-quality-section]');
        if (!button || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        const items = [...document.querySelectorAll(`[data-quality-tab="${button.dataset.qualityTab}"]`)].filter(item => !item.classList.contains('hidden'));
        const index = items.indexOf(button);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length;
        event.preventDefault(); items[next]?.focus(); items[next]?.click();
    });
    window.Pivot.exposeModule('settings.quality', { resolveTab, prepare, load, getSection });
}());
