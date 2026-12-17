// --- 管理员面板核心逻辑 ---
/* exported formatDateToCN, escapeHtml, renderTableMessage, escapeCsvValue, formatTokenAmount, formatTokenCount, formatTokenInputValue, parseTokenAmount, encodeActionArg, downloadFileByFetch, renderPagination */
const formatDateToCN = (dateStr) => {
    if (!dateStr) return '-';
    const text = String(dateStr).trim();
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text)) return text;
    const date = new Date(text);
    if (Number.isNaN(date.getTime())) return text;
    return date.toLocaleString('zh-CN', {
        timeZone: 'Asia/Shanghai',
        hour12: false,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).replace(/\//g, '-');
};
const escapeHtml = (str) => {
    if (window.Pivot.legacy.PivotSafeHtml) return window.Pivot.legacy.PivotSafeHtml.escapeHtml(str);
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
};

function renderTableMessage(tbody, colspan, message, options = {}) {
    if (!tbody) return;
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = colspan;
    td.className = options.className || 'text-center';
    td.style.padding = options.padding || '28px';
    if (options.color) td.style.color = options.color;
    td.textContent = message || '';
    tr.appendChild(td);
    tbody.replaceChildren(tr);
}

const escapeCsvValue = (value) => {
    let text = value === undefined || value === null ? '' : String(value);
    if (/^[=+\-@]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
};

function formatTokenAmount(value, options = {}) {
    const { emptyText = '不限', suffix = '' } = options;
    const n = Number(value) || 0;
    if (n <= 0) return emptyText;
    if (n >= 1000000000) return `${(n / 1000000000).toFixed(n >= 10000000000 ? 0 : 1)}B${suffix}`;
    if (n >= 1000000) return `${(n / 1000000).toFixed(n >= 10000000 ? 0 : 1)}M${suffix}`;
    if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}K${suffix}`;
    return `${n.toLocaleString()}${suffix}`;
}

const formatTokenCount = (value, emptyText = '0') => formatTokenAmount(value, { emptyText });

function formatTokenInputValue(value) {
    const n = Number(value) || 0;
    if (n <= 0) return '';
    if (n >= 1000000000) return `${(n / 1000000000).toFixed(n >= 10000000000 ? 0 : 1)}B`;
    if (n >= 1000000) return `${(n / 1000000).toFixed(n >= 10000000 ? 0 : 1)}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}K`;
    return String(n);
}

function parseTokenAmount(value) {
    const text = String(value || '').trim();
    if (!text) return 0;
    const match = text.replace(/,/g, '').match(/^(\d+(?:\.\d+)?)\s*([kKmMbB万亿]?)\s*(?:tokens?)?$/);
    if (!match) return Number(text.replace(/[^\d.]/g, '')) || 0;
    const num = Number(match[1]) || 0;
    const unit = match[2].toLowerCase();
    const multiplier = unit === 'k' ? 1000
        : unit === '万' ? 10000
        : unit === 'm' ? 1000000
        : unit === '亿' ? 100000000
        : unit === 'b' ? 1000000000
        : 1;
    return Math.round(num * multiplier);
}

const encodeActionArg = (value) => encodeURIComponent(JSON.stringify(value))
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29');

const downloadFileByFetch = async (url, filename, { streamCsv = false, streamZip = false } = {}) => {
    const owner = window.Pivot.legacy.currentUser;
    const isElectronClient = typeof navigator !== 'undefined' && /Electron\//i.test(navigator.userAgent || '');
    let target;
    if (!isElectronClient && (streamCsv || streamZip) && typeof globalThis.showSaveFilePicker === 'function' && typeof globalThis.ReadableStream?.prototype.pipeTo === 'function') {
        try {
            target = await globalThis.showSaveFilePicker({
                suggestedName: filename,
                types: streamZip ? [{ description: '合规审计包', accept: { 'application/zip': ['.zip'] } }] : [{ description: 'CSV 表格', accept: { 'text/csv': ['.csv'] } }]
            });
        } catch (error) {
            if (error.name === 'AbortError') return false;
            // 内嵌浏览器可能声明支持文件选择却限制调用，此时仍可使用原有下载方式。
        }
    }
    if (owner !== window.Pivot.legacy.currentUser) return false;
    try {
        showToast('正在准备导出文件...', 'info');
        const res = await apiFetch(url, { timeoutMs: 0 });
        if (!res.ok) throw new Error('下载失败');
        if (target && res.body) {
            if (owner !== window.Pivot.legacy.currentUser) { await res.body.cancel(); return false; }
            let writable = null;
            try {
                writable = await target.createWritable();
            } catch (_) {
                writable = null;
            }
            if (writable) {
                await res.body.pipeTo(writable);
                showToast('导出成功');
                return true;
            }
        }
        const blob = await res.blob();
        if (owner !== window.Pivot.legacy.currentUser) return false;
        const downloadUrl = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = downloadUrl;
        a.download = filename || 'export.csv';
        document.body.appendChild(a);
        a.click();
        if (typeof setTimeout === 'function') setTimeout(() => window.URL.revokeObjectURL(downloadUrl), 1000);
        else window.URL.revokeObjectURL(downloadUrl);
        a.remove();
        showToast('导出成功');
        return true;
    } catch (_) {
        showToast('导出失败，请检查保存位置或网络后重试。', 'error');
        return false;
    }
};

let pageState = { models: 1, users: 1, logs: 1, stats: 1, details: 1, attachments: 1, memories: 1, announcements: 1, apiCallLogs: 1, userRecords: 1, limit: 15, memoriesLimit: 20, logsLimit: 15 };

const SETTINGS_TABS = ['users', 'models', 'app-services', 'global-params', 'tool-policy', 'logs', 'monitor', 'usage', 'keys', 'memories', 'attachments', 'announcements', 'ops', 'account'];
const LEGACY_SETTINGS_TAB_ALIASES = new Set(['stats', 'details', 'report']);
const ADMIN_ONLY_SETTINGS_TABS = new Set(['ops', 'app-services', 'global-params', 'users', 'tool-policy', 'logs', 'monitor', 'announcements']);
const SUPER_ADMIN_ONLY_SETTINGS_TABS = new Set(['tool-policy']);
const SETTINGS_USAGE_SUBTAB_STORAGE_KEY = 'pivot_settings_usage_subtab';

function normalizeUsageSubtab(subtab) {
    const target = String(subtab || '').trim();
    if (target === 'report' && !isAdminUser()) return 'stats';
    return ['stats', 'details', 'report'].includes(target) ? target : 'stats';
}

function getUsageSubtab() {
    try {
        return normalizeUsageSubtab(sessionStorage.getItem(SETTINGS_USAGE_SUBTAB_STORAGE_KEY));
    } catch (e) {
        return 'stats';
    }
}

function getActiveUsageSubtab() {
    const activeButton = document.querySelector('[data-usage-subtab].active');
    return normalizeUsageSubtab(activeButton?.dataset.usageSubtab || getUsageSubtab());
}

function persistUsageSubtab(subtab) {
    try {
        sessionStorage.setItem(SETTINGS_USAGE_SUBTAB_STORAGE_KEY, normalizeUsageSubtab(subtab));
    } catch (e) {
        // 浏览器禁用 sessionStorage 时仅退回默认子页。
    }
}

const USAGE_SUBTAB_METAS = {
    stats: {
        title: '用量统计',
        desc: '按用户与模型汇总消息、Token、费用估算和最后活跃时间。'
    },
    details: {
        title: '用量明细',
        desc: '查看每条消息的时间、用户、模型、角色和 Token 消耗明细。'
    },
    report: {
        title: '审计报表',
        desc: '按部门、用户和时间范围生成 Token 趋势、用户排行和部门消耗对比。'
    }
};

function switchUsageSubtab(subtab, options = {}) {
    const target = normalizeUsageSubtab(subtab);
    document.querySelectorAll('[data-usage-subtab]').forEach(button => {
        const active = button.dataset.usageSubtab === target;
        button.classList.toggle('active', active);
        button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('[data-usage-panel]').forEach(panel => {
        panel.classList.toggle('hidden', panel.dataset.usagePanel !== target);
    });
    document.querySelectorAll('[data-usage-actions]').forEach(actions => {
        actions.classList.toggle('hidden', actions.dataset.usageActions !== target);
    });
    const meta = USAGE_SUBTAB_METAS[target];
    const titleEl = document.getElementById('usage-title');
    const descEl = document.getElementById('usage-desc');
    if (titleEl && meta) titleEl.textContent = meta.title;
    if (descEl && meta) descEl.textContent = meta.desc;
    if (!options.skipPersist) persistUsageSubtab(target);
    if (!options.skipLoad) loadTabData(target, options.page || pageState[target] || 1);
    window.Pivot.legacy.scheduleSettingsWorkspaceScale?.();
    setTimeout(() => window.Pivot.legacy.scheduleSettingsWorkspaceScale?.(), 0);
    return target;
}

window.Pivot?.exposeModule?.('settings.usage', {
    switchSubtab: switchUsageSubtab,
    getSubtab: getActiveUsageSubtab
});

function getDefaultSettingsTab() {
    return isAdminUser() ? 'ops' : 'models';
}

function normalizeSettingsTab(tab, subtab) {
    const requested = String(tab || '').trim();
    const resolved = window.Pivot.moduleApi('settings.quality').resolveTab(requested, subtab);
    let target = SETTINGS_TABS.includes(resolved) ? resolved : getDefaultSettingsTab();
    if (LEGACY_SETTINGS_TAB_ALIASES.has(requested)) {
        target = 'usage';
        persistUsageSubtab(requested);
    }
    if (SUPER_ADMIN_ONLY_SETTINGS_TABS.has(target) && !isSuperAdminUser()) {
        target = getDefaultSettingsTab();
    }
    if (ADMIN_ONLY_SETTINGS_TABS.has(target) && !isAdminUser()) target = 'models';
    return target;
}

const adminFeatureScripts = [
    '/chat/speech-settings.js',
    '/chat/ppt-master-settings.js',
    '/chat/application-services-settings.js',
    '/chat/models.js',
    '/chat/models-actions.js',
    '/chat/users.js',
    '/chat/user-record-preview.js',
    '/chat/audit-requests.js',
    '/chat/audit-center.js',
    '/chat/stats.js',
    '/chat/stats-monitor-utils.js',
    '/chat/monitor-model-requests.js',
    '/chat/monitor-dashboard.js',
    '/chat/usage-overview.js',
    '/chat/stats-monitor.js',
    '/chat/settings-quality.js',
    '/chat/decision-feedback-review.js',
    '/chat/admin-runtime-settings.js',
    '/chat/admin-settings.js',
    '/chat/admin-settings-memory.js',
    '/chat/admin-stealth.js',
    '/chat/admin-skill-signing.js',
    '/chat/memory-usage.js',
    '/chat/admin-memory-ui.js',
    '/chat/announcements-admin.js',
    '/chat/tool-policy.js',
    '/chat/extra.js'
];

let adminFeatureLoadPromise = null;
let settingsTabLoadSequence = 0;
let settingsPanelOpenSequence = 0;
const SETTINGS_OPERATION_TIMEOUT_MS = 35000;

function withSettingsTimeout(task, timeoutMs = SETTINGS_OPERATION_TIMEOUT_MS) {
    const operation = typeof task === 'function' ? Promise.resolve().then(task) : Promise.resolve(task);
    const timeout = Math.max(1000, Number(timeoutMs) || SETTINGS_OPERATION_TIMEOUT_MS);
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const error = new Error(`设置数据加载超时（已等待 ${timeout} 毫秒）`);
            error.code = 'SETTINGS_LOAD_TIMEOUT';
            reject(error);
        }, timeout);
    });
    return Promise.race([operation, timeoutPromise]).finally(() => {
        if (timer) clearTimeout(timer);
    });
}

async function waitForSettingsWorkspaceStyles() {
    const styleLoader = window.Pivot.moduleApi?.('workspaces.styleLoader');
    if (!styleLoader) return true;
    if (styleLoader.isWorkspaceStyleLoaded?.('settings') === true) return true;

    const waitForStyles = styleLoader.whenWorkspaceStylesLoaded || styleLoader.ensureWorkspaceStyles;
    if (typeof waitForStyles !== 'function') return true;
    try {
        await waitForStyles.call(styleLoader, 'settings');
    } catch (error) {
        // 样式请求最终失败时仍允许设置功能进入，避免把网络异常变成死锁；
        // 正常首进则必须等到样式表完成后再计算监控画布。
        console.warn('系统设置工作区样式加载失败，继续保留功能入口：', error);
        return false;
    }
    return styleLoader.isWorkspaceStyleLoaded?.('settings') !== false;
}

const loadScriptOnce = (src) => {
    if (window.Pivot?.loadScriptOnce) return window.Pivot.loadScriptOnce(src);
    return Promise.reject(new Error(`脚本加载器不可用: ${src}`));
};

window.Pivot.legacy.ensureAdminSettingsScript = () => loadScriptOnce('/chat/admin-settings.js');

window.Pivot.legacy.ensureAdminFeatureScripts = async () => {
    if (adminFeatureLoadPromise) return adminFeatureLoadPromise;
    adminFeatureLoadPromise = (async () => {
        if (window.Pivot?.loadScripts) {
            await window.Pivot.loadScripts(adminFeatureScripts);
            return;
        }
        for (const src of adminFeatureScripts) {
            await loadScriptOnce(src);
        }
    })();
    try {
        await adminFeatureLoadPromise;
    } catch (e) {
        adminFeatureLoadPromise = null;
        throw e;
    }
};

async function openAdminPanel(options = {}) {
    const openSequence = ++settingsPanelOpenSequence;
    if (!currentUser) await checkLogin();
    if (!currentUser || openSequence !== settingsPanelOpenSequence) return;
    try {
        await withSettingsTimeout(() => window.Pivot.legacy.ensureAdminFeatureScripts());
    } catch (error) {
        adminFeatureLoadPromise = null;
        window.Pivot.legacy.setSettingsLoadState?.('error', error.message || '设置模块加载失败', { retry: true });
        showToast(error.message || '设置模块加载失败', 'error');
        return;
    }
    // 设置工作区的 CSS 同时包含监控仪表盘与自适应画布规则。
    // 首次进入时不能在 2500ms 超时后先渲染无样式监控页，否则后续只会留下错误的首帧尺寸。
    await waitForSettingsWorkspaceStyles();
    const adminContainer = document.getElementById('admin-container');
    window.Pivot.moduleApi?.('settings.events')?.bindAdminSettingsEvents?.();
    window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace?.('settings');
    const isAdmin = isAdminUser();
    const isSuperAdmin = isSuperAdminUser();
    const titleEl = adminContainer?.querySelector('.settings-workspace-header h3');
    const descEl = adminContainer?.querySelector('.settings-workspace-header p');
    if (titleEl) titleEl.innerText = isAdmin ? '系统设置' : '个人设置';
    if (descEl) descEl.innerText = isAdmin
        ? '集中管理模型、应用服务、用户、审计、监控、用量审计、API 接入与账号安全。'
        : '管理你的模型、附件、用量审计、API 接入与账号安全。';

    if (isAdmin) {
        document.querySelectorAll('.admin-only:not(.admin-tab-content)').forEach(el => el.classList.remove('hidden'));
    } else {
        document.querySelectorAll('.admin-only:not(.admin-tab-content)').forEach(el => el.classList.add('hidden'));
    }
    document.querySelectorAll('.super-admin-only:not(.admin-tab-content)').forEach(el => {
        el.classList.toggle('hidden', !isSuperAdmin);
    });

    const targetTab = options.tab ? normalizeSettingsTab(options.tab, options.subtab) : (options.restore ? normalizeSettingsTab(window.Pivot.legacy.getStoredSettingsTab?.()) : getDefaultSettingsTab());
    // 展示前预先收拢非目标标签并激活目标标签，杜绝其它标签在初始帧撑大画布触发不必要的纵向滚动条
    SETTINGS_TABS.forEach(t => document.getElementById(`tab-content-${t}`)?.classList.add('hidden'));
    document.getElementById(`tab-content-${targetTab}`)?.classList.remove('hidden');
    document.querySelectorAll('.admin-tab').forEach(b => {
        const active = b.id === `tab-${targetTab}`;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', active ? 'true' : 'false');
        b.tabIndex = active ? 0 : -1;
    });

    adminContainer?.classList.remove('hidden');
    adminContainer?.setAttribute('aria-hidden', 'false');

    const content = document.querySelector('.settings-workspace-view .admin-content');
    if (content) content.scrollTop = 0;

    await window.Pivot.legacy.switchTab(targetTab, { opening: true, skipDirtyCheck: true, subtab: options.subtab });
    if (openSequence !== settingsPanelOpenSequence) return;

    if (targetTab !== 'global-params' && window.Pivot.legacy.loadSettings) {
        window.Pivot.legacy.loadSettings().catch(() => {});
    }
}
window.Pivot.exposeModule('workspaces.implementations', { openAdminPanel });

window.Pivot.legacy.closeModal = async () => {
    const runtime = window.Pivot.moduleApi('settings.runtime');
    if (runtime.isDirty?.() && !await runtime.confirmDiscard()) return;
    runtime.clearPrivateInputs?.();
    window.Pivot.moduleApi('settings.applicationServices', {}).leave?.();
    const adminContainer = document.getElementById('admin-container');
    if (document.activeElement && (adminContainer?.contains(document.activeElement) || document.activeElement.id === 'admin-modal-close')) {
        document.activeElement.blur?.();
    }
    window.Pivot.legacy.cancelSettingsLoad?.();
    window.Pivot.legacy.cancelOpsSummaryLoad?.();
    window.Pivot.legacy.cancelMonitorSummaryLoad?.();
    window.Pivot.legacy.clearMonitorRefreshTimer?.();
    return window.Pivot.moduleApi('workspaces.navigation').returnFromWorkspace?.('personal');
};

window.Pivot.legacy.switchTab = async (tab, options = {}) => {
    try {
        await withSettingsTimeout(() => window.Pivot.legacy.ensureAdminFeatureScripts());
    } catch (error) {
        adminFeatureLoadPromise = null;
        window.Pivot.legacy.setSettingsTabState?.('error', error.message || '设置模块加载超时', { retry: true, tab, page: options.page || 1 });
        showToast(error.message || '设置模块加载超时', 'error');
        return false;
    }
    const requestedTab = String(tab || '').trim();
    const currentTab = document.querySelector('.admin-tab.active')?.id?.replace(/^tab-/, '');
    if (currentTab === 'global-params' && window.Pivot.moduleApi('settings.runtime').isBusy?.()) return false;
    tab = normalizeSettingsTab(requestedTab, options.subtab);
    if (tab === 'monitor') {
        // 用户可能在设置工作区首进尚未完成时立即点击“系统监控”。
        // 先等待同一份样式包完成，再切换 Tab 和测量画布，避免只应用到部分规则。
        await waitForSettingsWorkspaceStyles();
    }
    if (tab !== 'ops') {
        window.Pivot.legacy.cancelOpsSummaryLoad?.();
    }
    if (tab !== 'global-params') {
        window.Pivot.legacy.cancelSettingsLoad?.();
    }
    if (tab !== 'monitor') {
        window.Pivot.moduleApi('settings.monitorDashboard')?.cancelQualityLoad?.();
        window.Pivot.legacy.cancelMonitorSummaryLoad?.();
        window.Pivot.legacy.clearMonitorRefreshTimer?.();
    }
    if (!options.skipDirtyCheck && currentTab && currentTab !== tab && window.Pivot.legacy.settingsHasUnsavedChanges?.()) {
        const confirmed = await (window.Pivot.legacy.showConfirm?.(
            '放弃未保存修改？',
            '当前设置还有未保存的修改，切换分区会丢失这些内容。'
        ) ?? Promise.resolve(window.confirm('当前设置还有未保存的修改，确定切换分区吗？')));
        if (!confirmed) return false;
        window.Pivot.legacy.clearSettingsDirty?.();
    }
    if (currentTab === 'global-params' && tab !== currentTab) window.Pivot.moduleApi('settings.runtime').clearPrivateInputs?.();
    const tabs = SETTINGS_TABS;
    if (tab !== 'app-services') window.Pivot.moduleApi('settings.applicationServices', {}).leave?.();
    tabs.forEach(t => document.getElementById(`tab-content-${t}`)?.classList.add('hidden'));
    document.querySelectorAll('.admin-tab').forEach(b => {
        const active = b.id === `tab-${tab}`;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', active ? 'true' : 'false');
        b.tabIndex = active ? 0 : -1;
    });
    document.querySelectorAll('.admin-tab-content').forEach(panel => {
        panel.setAttribute('role', 'tabpanel');
        const isActive = panel.id === `tab-content-${tab}`;
        panel.classList.toggle('hidden', !isActive);
        panel.setAttribute('aria-hidden', isActive ? 'false' : 'true');
    });
    document.querySelector('.settings-workspace-view .admin-content')?.classList.remove('is-monitor-tab-active');

    const activeTabBtn = document.getElementById(`tab-${tab}`);
    activeTabBtn?.classList.add('active');
    activeTabBtn?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    document.getElementById(`tab-content-${tab}`)?.classList.remove('hidden');
    window.Pivot.legacy.persistSettingsTab?.(tab);
    if (tab === 'usage') {
        const usageSubtab = switchUsageSubtab(options.subtab || (LEGACY_SETTINGS_TAB_ALIASES.has(requestedTab) ? requestedTab : getUsageSubtab()), {
            skipPersist: false,
            skipLoad: true
        });
        if (options.page) pageState[usageSubtab] = Math.max(parseInt(options.page, 10) || 1, 1);
    }
    window.Pivot.moduleApi('settings.quality').prepare(tab, options.subtab);
    // 首次打开时已预选目标菜单，同页刷新和页内分区切换不重复计入访问。
    if ((options.opening || currentTab !== tab) && isAdminUser() && document.body.dataset.activeWorkspace === 'settings') {
        void window.Pivot.moduleApi('settings.audit')?.recordVisit?.(tab);
    }
    if (tab === 'logs' && options.runtimeHistory) {
        window.Pivot.moduleApi('settings.auditRequests', {})?.setView?.('focus');
        document.querySelectorAll('#tab-content-logs [id^="log-filter-"]').forEach(input => {
            input.value = input.id === 'log-filter-action' ? '修改系统运行配置' : '';
        });
    }
    const content = document.querySelector('.settings-workspace-view .admin-content');
    if (content) content.scrollTop = 0;
    const scaleApi = window.Pivot?.moduleApi?.('settings.scale');
    (scaleApi?.updateSettingsWorkspaceScale || window.Pivot?.legacy?.updateSettingsWorkspaceScale)?.();
    (scaleApi?.scheduleSettingsWorkspaceScale || window.Pivot?.legacy?.scheduleSettingsWorkspaceScale)?.();
    const visit = window.Pivot.moduleApi('settings.audit')?.startLoad?.(tab);
    const loaded = await loadTabData(tab);
    visit?.finish(loaded);
    setTimeout(() => (scaleApi?.scheduleSettingsWorkspaceScale || window.Pivot?.legacy?.scheduleSettingsWorkspaceScale)?.(), 0);
};

async function loadTabData(tab, page = 1) {
    try {
        return await withSettingsTimeout(() => loadTabDataInternal(tab, page));
    } catch (error) {
        settingsTabLoadSequence += 1;
        const message = error.message || '设置数据加载超时';
        window.Pivot.legacy.setSettingsTabState?.('error', message, { retry: true, tab, page });
        showToast(message, 'error');
        return false;
    }
}

async function loadTabDataInternal(tab, page = 1) {
    const loadSequence = ++settingsTabLoadSequence;
    window.Pivot.legacy.setSettingsTabState?.('loading', '正在加载设置数据…');
    try {
        if (LEGACY_SETTINGS_TAB_ALIASES.has(tab)) {
            if (document.getElementById('tab-content-usage') && document.getElementById('tab-content-usage').classList.contains('hidden')) {
                await window.Pivot.legacy.switchTab('usage', { subtab: tab, page });
                return true;
            }
            const usageSubtab = normalizeUsageSubtab(tab);
            pageState[usageSubtab] = page;
            if (usageSubtab === 'stats' && window.Pivot.legacy.loadStats) await window.Pivot.legacy.loadStats(page);
            if (usageSubtab === 'details' && window.Pivot.legacy.loadDetails) await window.Pivot.legacy.loadDetails(page);
            if (usageSubtab === 'report' && window.Pivot.legacy.loadReport) await window.Pivot.legacy.loadReport();
        } else {
            pageState[tab] = page;
            if (tab === 'models') await window.Pivot.moduleApi('settings.quality').load(tab, page);
            if (tab === 'app-services') await window.Pivot.moduleApi('settings.applicationServices').load();
            if (tab === 'users' && window.Pivot.legacy.loadUsers) {
                await window.Pivot.legacy.loadUsers(page);
                setTimeout(() => window.Pivot.legacy.ensureUserRecordButtons?.(), 0);
            }
            if (tab === 'logs' && window.Pivot.legacy.loadLogs) await window.Pivot.legacy.loadLogs(page);
            if (tab === 'monitor') await window.Pivot.moduleApi('settings.quality').load(tab, page);
            if (tab === 'usage') {
                const usageSubtab = getActiveUsageSubtab();
                if (usageSubtab === 'stats' && window.Pivot.legacy.loadStats) await window.Pivot.legacy.loadStats(pageState.stats || page);
                if (usageSubtab === 'details' && window.Pivot.legacy.loadDetails) await window.Pivot.legacy.loadDetails(pageState.details || page);
                if (usageSubtab === 'report' && window.Pivot.legacy.loadReport) await window.Pivot.legacy.loadReport();
            }
            if (tab === 'memories' && window.Pivot.legacy.loadMemories) await window.Pivot.legacy.loadMemories(page);
            if (tab === 'attachments' && window.Pivot.legacy.loadAttachments) await window.Pivot.legacy.loadAttachments(page);
            if (tab === 'announcements' && window.Pivot.legacy.loadAnnouncementsAdmin) await window.Pivot.legacy.loadAnnouncementsAdmin(page);
            if (tab === 'tool-policy' && window.Pivot.legacy.loadToolPolicy) await window.Pivot.legacy.loadToolPolicy();
            if (tab === 'ops' && window.Pivot.legacy.loadOpsSummary) await loadOpsSummary({ propagateErrors: true });
            if (tab === 'details' && window.Pivot.legacy.loadDetails) await window.Pivot.legacy.loadDetails(page);
            if (tab === 'apiCallLogs' && window.Pivot.legacy.loadApiCallLogs) await window.Pivot.legacy.loadApiCallLogs(page);
            if (tab === 'userRecords' && window.Pivot.legacy.loadUserRecordMessages) await window.Pivot.legacy.loadUserRecordMessages(page);
            if (tab === 'global-params' && window.Pivot.legacy.loadSettings) {
                await window.Pivot.legacy.loadSettings();
                if (loadSequence !== settingsTabLoadSequence || document.getElementById('admin-container')?.classList.contains('hidden')) return false;
                await Promise.all([
                    window.Pivot.moduleApi('settings.skillSigning').load?.(),
                    window.Pivot.moduleApi('settings.stealth').loadStealthSettings?.()
                ]);
            }
            if (tab === 'keys' && window.Pivot.legacy.loadApiKeys) {
                await window.Pivot.legacy.loadApiKeys();
                const displayEl = document.getElementById('api-base-url-display');
                if (displayEl) {
                    // 优先使用后端配置的公网 URL，否则根据当前访问地址智能生成
                    const origin = window.Pivot.legacy.publicUrl || window.location.origin;
                    displayEl.innerText = `${origin}/v1`;
                }
            }
        }
        if (loadSequence === settingsTabLoadSequence) window.Pivot.legacy.setSettingsTabState?.('', '');
        return true;
    } catch (error) {
        if (loadSequence !== settingsTabLoadSequence) return false;
        const message = error.message || '设置数据加载失败';
        window.Pivot.legacy.setSettingsTabState?.('error', message, { retry: true, tab, page });
        showToast(message, 'error');
        return false;
    }
}
window.Pivot.legacy.loadTabData = loadTabData;

document.addEventListener('keydown', event => {
    const current = event.target?.closest?.('.admin-sidebar [role="tab"]');
    if (!current) return;
    const tabs = [...document.querySelectorAll('.admin-sidebar [role="tab"]')]
        .filter(button => !button.classList.contains('hidden') && !button.disabled);
    const index = tabs.indexOf(current);
    if (index < 0) return;
    let nextIndex = index;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
    if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
    if (event.key === 'Home') nextIndex = 0;
    if (event.key === 'End') nextIndex = tabs.length - 1;
    if (nextIndex === index) return;
    event.preventDefault();
    const next = tabs[nextIndex];
    next.focus();
    next.click();
});
