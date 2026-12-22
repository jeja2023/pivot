// 工具库本机授权中心。负责授权状态与本机资源选择；只读查询/扫描由桌面端或本地助手执行器完成。
const MCP_LOCAL_AUTH_TYPES = [
    {
        type: 'local_database',
        title: '连接本机数据库',
        description: '先授权本机 SQLite 文件；后续可扩展本机 MySQL、PostgreSQL 和 ODBC。',
        grantLabel: '选择 SQLite 文件',
        revokeTitle: '撤销本机数据库授权',
        revokeMessage: '确定撤销当前设备上的本机数据库授权吗？已保存的本机路径会从桌面客户端本机配置中移除。'
    },
    {
        type: 'local_report_dir',
        title: '授权本机文件目录',
        description: '选择一个本机目录，只读扫描授权范围内的文件。',
        grantLabel: '选择目录',
        revokeTitle: '撤销本机目录授权',
        revokeMessage: '确定撤销当前设备上的本机文件目录授权吗？已保存的本机目录会从桌面客户端本机配置中移除。'
    },
    {
        type: 'local_browser',
        title: '授权本机浏览器自动化',
        description: '选择一个或多个浏览器，并填写允许自动化访问的站点。系统使用独立 Profile，不读取日常浏览器 Cookie 或密码。',
        grantLabel: '选择浏览器并授权',
        revokeTitle: '撤销本机浏览器自动化授权',
        revokeMessage: '确定撤销当前设备上的本机浏览器授权吗？隔离 Profile 会保留在本机，但后续任务不能再使用它。'
    },
    {
        type: 'local_workspace',
        title: '授权本机代码工作区',
        description: '登记已有 Git 仓库或从空目录创建项目。修改需在本机确认，测试在断网容器内执行。',
        grantLabel: '选择 Git 工作区',
        revokeTitle: '撤销本机代码工作区授权',
        revokeMessage: '确定撤销本机所有代码项目的授权并清除工作树登记吗？磁盘上的仓库和分支会保留。'
    },
    {
        type: 'local_blender',
        title: '授权 Blender',
        description: '选择可信的 Blender 程序。在聊天输入框点击「@ → Blender 建模」，本次对话就能直接输入建模要求。检查场景、修改副本、建模、渲染或导出前会逐项确认。',
        grantLabel: '选择 Blender 程序',
        revokeTitle: '撤销 Blender 授权',
        revokeMessage: '撤销后将停止后续本机建模和交付，已保存文件会保留。'
    },
    {
        type: 'local_desktop_control',
        title: '授权原生桌面应用控制',
        description: '仅控制当前前台、标题和进程名都匹配的应用。操作只使用可访问性树，不使用屏幕坐标或任意键盘注入。',
        grantLabel: '授权当前应用',
        revokeTitle: '撤销原生桌面应用控制授权',
        revokeMessage: '确定撤销当前设备上的原生桌面应用控制授权吗？后续任务不能操作该应用。'
    }
];

let mcpLocalAuthorizationStatusCache = null;
let mcpLocalAuthorizationActiveType = 'local_database';
const MCP_LOCAL_EXECUTION_HEARTBEAT_MS = 60000;
let mcpLocalExecutionLastHeartbeatAt = 0;


function mcpLocalExecutionBridge() {
    // v2 连接器在 Electron 主进程保存私钥并直接轮询持久化任务；
    // 网页端不再执行旧 Map 桥接的心跳和任务领取。
    return null;
}

function mcpLocalExecutionDeviceId() {
    const key = 'pivot_local_execution_device_id';
    try {
        const existing = localStorage.getItem(key);
        if (existing) return existing;
        const next = globalThis.crypto?.randomUUID?.() || `desktop-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        localStorage.setItem(key, next);
        return next;
    } catch (_err) {
        return `desktop-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    }
}

function mcpLocalExecutionHasGrant(status) {
    return MCP_LOCAL_AUTH_TYPES.some(item => mcpLocalGrant(status, item.type).authorized);
}

async function registerMcpLocalExecutionBridge(options = {}) {
    const desktop = window.pivotDesktop;
    if (typeof desktop?.syncLocalMcpConnector === 'function') {
        const status = options.status || await getMcpLocalAuthorizationStatus({ refresh: true, silent: true });
        const result = await desktop.syncLocalMcpConnector();
        document.dispatchEvent(new globalThis.Event('pivot:local-connector-changed'));
        return { ...result, status, active: mcpLocalExecutionHasGrant(status) };
    }
    const bridge = mcpLocalExecutionBridge();
    if (!bridge) return null;
    const now = Date.now();
    if (!options.force && now - mcpLocalExecutionLastHeartbeatAt < MCP_LOCAL_EXECUTION_HEARTBEAT_MS) {
        return { skipped: true };
    }
    const status = options.status || await getMcpLocalAuthorizationStatus({ refresh: true, silent: true });
    if (!status?.available) return null;
    const payload = {
        deviceId: mcpLocalExecutionDeviceId(),
        deviceName: status.deviceName || '我的电脑',
        provider: status.provider || 'desktop',
        mode: status.mode || 'remote',
        grants: status.grants || {}
    };
    const response = await apiFetch(`${API_BASE}/mcp/local-device/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    if (!response.ok) throw new Error(await response.text() || '本机执行器心跳失败。');
    mcpLocalExecutionLastHeartbeatAt = now;
    const data = await response.json();
    return { ...data, status, active: mcpLocalExecutionHasGrant(status) };
}

async function syncMcpLocalExecutionBridge(options = {}) {
    return registerMcpLocalExecutionBridge({ force: true, ...(options || {}) });
}

function mcpLocalAuthConfig(type) {
    return MCP_LOCAL_AUTH_TYPES.find(item => item.type === type) || MCP_LOCAL_AUTH_TYPES[0];
}

function mcpLocalAuthBridge() {
    const desktop = window.pivotDesktop;
    if (desktop
        && typeof desktop.getLocalAuthorizationStatus === 'function'
        && typeof desktop.requestLocalAuthorization === 'function'
        && typeof desktop.revokeLocalAuthorization === 'function') {
        return desktop;
    }
    return null;
}

function mcpLocalAuthFallbackStatus(message = '') {
    return {
        available: false,
        provider: 'web',
        mode: 'web',
        deviceName: '网页端',
        supportedTypes: [],
        grants: {
            local_database: { type: 'local_database', authorized: false },
            local_report_dir: { type: 'local_report_dir', authorized: false },
            local_browser: { type: 'local_browser', authorized: false, browsers: [], allowedOrigins: [] },
            local_blender: { type: 'local_blender', authorized: false },
            local_workspace: { type: 'local_workspace', authorized: false },
            local_desktop_control: { type: 'local_desktop_control', authorized: false }
        },
        message: message || '当前网页未检测到桌面客户端或本地助手，本机资源不会被服务器直接读取。'
    };
}

function mcpLocalAuthNormalizeStatus(status) {
    const fallback = mcpLocalAuthFallbackStatus();
    const grants = status && typeof status.grants === 'object' && status.grants ? status.grants : {};
    return {
        ...fallback,
        ...(status || {}),
        supportedTypes: status?.supportedTypes || (status?.provider === 'desktop' ? MCP_LOCAL_AUTH_TYPES.map(item => item.type) : []),
        grants: {
            local_database: grants.local_database || fallback.grants.local_database,
            local_report_dir: grants.local_report_dir || fallback.grants.local_report_dir,
            local_browser: grants.local_browser || fallback.grants.local_browser,
            local_blender: grants.local_blender || fallback.grants.local_blender,
            local_workspace: grants.local_workspace || fallback.grants.local_workspace,
            local_desktop_control: grants.local_desktop_control || fallback.grants.local_desktop_control
        }
    };
}

async function getMcpLocalAuthorizationStatus(options = {}) {
    if (!options.refresh && mcpLocalAuthorizationStatusCache) return mcpLocalAuthorizationStatusCache;
    const bridge = mcpLocalAuthBridge();
    if (!bridge) {
        const helper = await window.Pivot.moduleApi('local.helper')?.status?.().catch(() => null);
        if (helper) { mcpLocalAuthorizationStatusCache = mcpLocalAuthNormalizeStatus(helper); return mcpLocalAuthorizationStatusCache; }
        mcpLocalAuthorizationStatusCache = mcpLocalAuthFallbackStatus();
        return mcpLocalAuthorizationStatusCache;
    }
    try {
        const status = await bridge.getLocalAuthorizationStatus();
        mcpLocalAuthorizationStatusCache = mcpLocalAuthNormalizeStatus(status);
        return mcpLocalAuthorizationStatusCache;
    } catch (e) {
        mcpLocalAuthorizationStatusCache = mcpLocalAuthFallbackStatus(e.message || '本机授权状态读取失败。');
        if (!options.silent) showToast(mcpLocalAuthorizationStatusCache.message, 'error');
        return mcpLocalAuthorizationStatusCache;
    }
}

function mcpLocalGrant(status, type) {
    return status?.grants?.[type] || { type, authorized: false };
}

function mcpLocalAuthSupports(status, type) {
    return Array.isArray(status?.supportedTypes)
        ? status.supportedTypes.includes(type)
        : status?.provider === 'desktop';
}

function mcpLocalAuthDeviceHint(status, type) {
    if (type !== 'local_desktop_control') return '请在完整 Pivot 桌面客户端的本机授权中心授权。';
    if (status?.provider === 'helper') return '请在 Windows 独立助手中授权目标应用。';
    return '请打开 Pivot 桌面客户端，或配对 Windows 独立助手后在助手中授权目标应用。';
}

function mcpLocalAuthBadge(status, type) {
    const grant = mcpLocalGrant(status, type);
    if (!status?.available || !mcpLocalAuthSupports(status, type)) return '需客户端';
    return grant.authorized ? '已授权' : '待授权';
}

function mcpLocalAuthCardStatusText(status, type) {
    const grant = mcpLocalGrant(status, type);
    if (!status?.available || !mcpLocalAuthSupports(status, type)) return mcpLocalAuthDeviceHint(status, type);
    if (grant.authorized) return `${grant.label || '已授权资源'} · ${status.deviceName || grant.deviceName || '当前设备'}`;
    if (status.provider === 'helper') return mcpLocalAuthDeviceHint(status, type);
    if (type === 'local_database') return '打开授权中心选择本机 SQLite 文件';
    if (type === 'local_blender') return '选择本机可信的 Blender 程序';
    if (type === 'local_browser') return '选择浏览器并填写允许访问的站点';
    if (type === 'local_workspace') return '在代码工作区登记 Git 项目';
    if (type === 'local_desktop_control') return '填写当前前台应用的窗口标题和进程名后授权';
    return '打开授权中心选择本机文件目录';
}

function mcpLocalAuthorizationDescription(status) {
    if (!status?.available) return '当前网页未检测到本机助手。';
    const grantedCount = MCP_LOCAL_AUTH_TYPES.filter(item => mcpLocalGrant(status, item.type).authorized).length;
    return grantedCount ? `${status.deviceName || '当前设备'} 已授权 ${grantedCount} 项。` : `${status.deviceName || '当前设备'} 可授权本机资源。`;
}

function decorateMcpLocalActionCards(cards = [], status = null) {
    return cards.map(card => {
        if (!MCP_LOCAL_AUTH_TYPES.some(item => item.type === card.type)) return card;
        const grant = mcpLocalGrant(status, card.type);
        return {
            ...card,
            disabled: false,
            action: 'local-auth',
            badge: mcpLocalAuthBadge(status, card.type),
            actionLabel: grant.authorized && mcpLocalAuthSupports(status, card.type) ? '管理授权' : '授权',
            statusText: mcpLocalAuthCardStatusText(status, card.type)
        };
    });
}

function mcpLocalAuthFormatTime(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString('zh-CN', { hour12: false });
}

function renderMcpLocalAuthGrant(type, status) {
    const config = mcpLocalAuthConfig(type);
    const grant = mcpLocalGrant(status, type);
    const supported = mcpLocalAuthSupports(status, type);
    const available = Boolean(status?.available && supported);
    const canGrant = available && status.provider === 'desktop';
    const authorized = available && Boolean(grant.authorized);
    const stateClass = !available ? 'is-unavailable' : (authorized ? 'is-authorized' : 'is-pending');
    const stateText = !supported ? '需要客户端' : !available ? '待连接' : authorized ? '已授权' : '未授权';
    const pathText = authorized
        ? `${grant.label || '已授权资源'}${grant.pathHint ? ` · ${grant.pathHint}` : ''}`
        : canGrant ? '尚未选择本机资源。' : mcpLocalAuthDeviceHint(status, type);
    const timeText = authorized ? mcpLocalAuthFormatTime(grant.updatedAt || grant.grantedAt) : '';
    const interactive = ['local_browser', 'local_workspace', 'local_blender', 'local_desktop_control'].includes(type);
    const browserDetails = type === 'local_browser' ? `
        <div class="mcp-local-browser-grant">
            <label><span>允许访问的站点（每行一个 Origin）</span><textarea class="form-input" rows="3" data-mcp-local-browser-origins placeholder="https://oa.example.internal">${mcpEscape((grant.allowedOrigins || []).join('\n'))}</textarea></label>
            <small>填写协议、主机和端口。多步任务请在聊天中输入 /task @browser https://oa.example.internal 和任务说明。每个会话只访问一个站点，登录与验证码由本人完成。可从「文件 → 浏览器会话与本机文件」查看会话状态、关闭窗口或定位本次保存的文件。</small>
            ${authorized && Array.isArray(grant.browsers) ? `<div class="mcp-local-browser-list">${grant.browsers.map(browser => `<span>${mcpEscape(`${browser.label || browser.id} · ${browser.engine || ''}`)}</span>`).join('')}</div>` : ''}
        </div>` : '';
    const registry = type === 'local_workspace' && canGrant && status.workspaceRegistry;
    const desktopDetails = type === 'local_desktop_control' ? `
        <div class="mcp-local-browser-grant"><label><span>当前窗口标题</span><input class="form-input" data-mcp-local-desktop-window-title maxlength="240" value="${mcpEscape(grant.windowTitle || '')}" placeholder="例如：企业管理系统"></label><label><span>当前进程名</span><input class="form-input" data-mcp-local-desktop-process-name maxlength="160" value="${mcpEscape(grant.processName || '')}" placeholder="例如：erp-client.exe"></label><small>运行时会再次校验当前前台窗口标题与进程名；密码字段不会读写。</small></div>` : '';
    return `
        <article class="mcp-local-auth-item ${stateClass}" data-mcp-local-auth-item="${mcpEscape(type)}">
            <header>
                <div>
                    <strong>${mcpEscape(config.title)}</strong>
                    <p>${mcpEscape(config.description)}</p>
                </div>
                <em>${mcpEscape(stateText)}</em>
            </header>
            <div class="mcp-local-auth-tags">
                <span><b>执行</b>我的电脑</span>
                <span><b>归属</b>个人</span>
                <span><b>风险</b>${interactive ? '高风险' : '中风险'}</span>
                <span><b>自动化</b>${interactive ? '需在线并由本人确认' : '仅当前设备在线'}</span>
            </div>
            <div class="mcp-local-auth-resource">
                <strong>${mcpEscape(pathText)}</strong>
                <span>${timeText ? `授权时间：${mcpEscape(timeText)}` : '本机路径只保存在桌面客户端或本地助手，不上传到服务器。'}</span>
            </div>
            ${canGrant ? `${browserDetails}${desktopDetails}
                <footer>
                    ${type === 'local_workspace' ? '<button class="btn-primary" type="button" data-workspace-manage>打开代码工作区</button>'
                        : `<button class="btn-primary" type="button" data-mcp-local-grant="${mcpEscape(type)}">${mcpEscape(authorized ? '重新授权' : config.grantLabel)}</button>`}
                    <button class="btn-secondary" type="button" data-mcp-local-revoke="${mcpEscape(type)}" ${authorized || registry?.projects?.length ? '' : 'disabled'}>${registry ? '撤销全部项目' : '撤销'}</button>
                </footer>` : ''}
        </article>
    `;
}

async function mountMcpHelperDownload(root) {
    root.classList.add('client-download-card');
    const state = document.createElement('p'); state.setAttribute('role', 'status'); state.textContent = '正在读取助手下载信息…';
    const retry = document.createElement('button'); retry.className = 'btn-secondary'; retry.type = 'button'; retry.textContent = '重试加载助手下载'; retry.hidden = true;
    retry.onclick = () => { void mountMcpHelperDownload(root); };
    root.replaceChildren(state, retry);
    try {
        let downloads = window.Pivot.moduleApi('client.downloads');
        if (typeof downloads?.mountHelper !== 'function') {
            await window.Pivot.loadScriptOnce('/chat/client-downloads.js');
            downloads = window.Pivot.moduleApi('client.downloads');
        }
        if (!root.isConnected) return;
        if (typeof downloads?.mountHelper !== 'function') throw new Error('助手下载入口尚未就绪。');
        downloads.mountHelper(root);
    } catch (_) {
        if (!root.isConnected) return;
        state.textContent = '助手下载信息暂时无法显示，请重试或刷新页面。';
        retry.hidden = false;
    }
}

function renderMcpLocalAuthorizationCenter(status) {
    const body = document.getElementById('mcp-local-auth-body');
    if (!body) return;
    const providerText = status.provider === 'helper' ? '独立助手' : status.available ? '桌面客户端' : '网页端';
    const activeConfig = mcpLocalAuthConfig(mcpLocalAuthorizationActiveType);
    PivotSafeHtml.setHtml(body, `
        <div class="mcp-local-auth-summary ${status.available ? 'is-ready' : 'is-waiting'}">
            <div>
                <strong>${mcpEscape(providerText)} · ${mcpEscape(status.deviceName || '当前设备')}</strong>
                <span>${mcpEscape(status.message || '本机授权状态已读取。')}</span>
            </div>
            <em>${mcpEscape(status.available ? '本机桥已就绪' : '等待本地助手')}</em>
        </div>
        <div class="mcp-local-auth-tabs" role="tablist" aria-label="本机授权类型">
            ${MCP_LOCAL_AUTH_TYPES.map(item => `
                <button class="btn-secondary${item.type === activeConfig.type ? ' active' : ''}" type="button" data-mcp-local-auth-tab="${mcpEscape(item.type)}">${mcpEscape(item.title)}</button>
            `).join('')}
        </div>
        <div class="mcp-local-auth-list">
            ${renderMcpLocalAuthGrant(activeConfig.type, status)}
        </div>
        <div class="mcp-local-auth-note">
            <strong>安全边界</strong>
            <span>本步骤只建立当前设备的授权记录；服务器不会直接访问你的 localhost、本机文件或日常浏览器 Profile。浏览器任务仅能访问明确授权的站点，点击、截图和登录完成均需在本机确认。</span>
        </div>
    `);
    bindMcpLocalAuthorizationCenter(status);
    if (!window.pivotDesktop) {
        const section = document.createElement('div'); section.className = 'mcp-helper-connection';
        const download = document.createElement('section'); download.setAttribute('aria-label','下载 Windows 本机助手');
        const text = document.createElement('p'); text.textContent = '在当前 Windows 电脑安装并启动独立助手，生成配对码后复制到助手中。应用授权在助手中完成；重新生成配对码会断开当前浏览器的旧绑定。';
        const output = document.createElement('textarea'); output.className='form-input'; output.readOnly=true; output.rows=3; output.setAttribute('aria-label','助手配对码和状态');
        const pair = document.createElement('button'); pair.className='btn-primary'; pair.type='button'; pair.textContent='生成助手配对码';
        const revoke = document.createElement('button'); revoke.className='btn-secondary'; revoke.type='button'; revoke.textContent='断开本浏览器助手';
        pair.onclick=async()=>{pair.disabled=true;try{const value=await window.Pivot.moduleApi('local.helper').create();output.value=value.code;output.focus();output.select();}catch(error){output.value=error.message;}finally{pair.disabled=false;}};
        revoke.onclick=async()=>{try{await window.Pivot.moduleApi('local.helper').revoke();output.value='助手连接已撤销。';}catch(error){output.value=error.message;}};
        const actions=document.createElement('div');actions.className='client-download-actions';actions.append(pair,revoke);
        section.append(download,text,actions,output);body.prepend(section);
        void mountMcpHelperDownload(download);
    }
}

function bindMcpLocalAuthorizationCenter(status) {
    const body = document.getElementById('mcp-local-auth-body');
    if (!body) return;
    body.querySelector('[data-workspace-manage]')?.addEventListener('click', () => {
        closeMcpLocalAuthorizationCenter();
        window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'code-workspace' });
    });
    body.querySelectorAll('[data-mcp-local-auth-tab]').forEach(button => {
        button.addEventListener('click', () => {
            mcpLocalAuthorizationActiveType = button.dataset.mcpLocalAuthTab || 'local_database';
            renderMcpLocalAuthorizationCenter(status);
        });
    });
    body.querySelectorAll('[data-mcp-local-grant]').forEach(button => {
        button.addEventListener('click', () => {
            const type = button.dataset.mcpLocalGrant;
            const origins = body.querySelector('[data-mcp-local-browser-origins]')?.value || '';
            const windowTitle = body.querySelector('[data-mcp-local-desktop-window-title]')?.value || '';
            const processName = body.querySelector('[data-mcp-local-desktop-process-name]')?.value || '';
            requestMcpLocalAuthorization(type, type === 'local_browser' ? { allowedOrigins: origins } : type === 'local_desktop_control' ? { windowTitle, processName } : {});
        });
    });
    body.querySelectorAll('[data-mcp-local-revoke]').forEach(button => {
        button.addEventListener('click', () => confirmRevokeMcpLocalAuthorization(button.dataset.mcpLocalRevoke));
    });
}

async function refreshMcpLocalAuthorizationCenter(options = {}) {
    const status = await getMcpLocalAuthorizationStatus({ refresh: true, silent: options.silent !== false });
    renderMcpLocalAuthorizationCenter(status);
    await registerMcpLocalExecutionBridge({ status, force: true }).catch(() => null);
    await window.Pivot.legacy.loadMcpWorkbench?.();
}

async function requestMcpLocalAuthorization(type, options = {}) {
    const bridge = mcpLocalAuthBridge();
    if (!bridge) return showToast(mcpLocalAuthDeviceHint(mcpLocalAuthorizationStatusCache, type), 'warning');
    if (type === 'local_browser' && typeof window.pivotDesktop?.syncLocalMcpConnector !== 'function') {
        return showToast('当前桌面客户端缺少浏览器连接器同步能力，请升级桌面客户端后再授权。', 'warning');
    }
    try {
        const result = await bridge.requestLocalAuthorization(type, options || {});
        if (result?.canceled) return showToast('已取消本机授权选择。', 'warning');
        mcpLocalAuthorizationStatusCache = mcpLocalAuthNormalizeStatus(result?.status);
        const browserGrant = type === 'local_browser' ? mcpLocalGrant(mcpLocalAuthorizationStatusCache, 'local_browser') : null;
        if (browserGrant && (!Array.isArray(browserGrant.allowedOrigins) || browserGrant.allowedOrigins.length === 0)) {
            throw new Error('浏览器授权未保存允许访问的站点，请填写精确 Origin 后重新授权。');
        }
        renderMcpLocalAuthorizationCenter(mcpLocalAuthorizationStatusCache);
        const synced = await registerMcpLocalExecutionBridge({ status: mcpLocalAuthorizationStatusCache, force: true });
        if (typeof window.pivotDesktop?.syncLocalMcpConnector === 'function' && !synced?.active && options.action !== 'forget') {
            throw new Error('本机授权已保存，但桌面连接器尚未同步到服务器；请保持桌面客户端在线后重试。');
        }
        await window.Pivot.legacy.loadMcpWorkbench?.();
        showToast(type === 'local_browser' ? '浏览器授权与站点白名单已同步。' : '本机授权已更新。', 'success');
    } catch (e) {
        showToast(e.message || '本机授权失败。', 'error');
    }
}

function confirmRevokeMcpLocalAuthorization(type) {
    const config = mcpLocalAuthConfig(type);
    const revoke = async () => {
        const bridge = mcpLocalAuthBridge();
        if (!bridge) return showToast('当前没有可用的本机授权桥。', 'warning');
        try {
            const status = await bridge.revokeLocalAuthorization(type);
            mcpLocalAuthorizationStatusCache = mcpLocalAuthNormalizeStatus(status);
            renderMcpLocalAuthorizationCenter(mcpLocalAuthorizationStatusCache);
            try {
                await registerMcpLocalExecutionBridge({ status: mcpLocalAuthorizationStatusCache, force: true });
            } finally {
                document.dispatchEvent(new globalThis.Event('pivot:local-connector-changed'));
            }
            await window.Pivot.legacy.loadMcpWorkbench?.();
            showToast('本机授权已撤销。', 'success');
        } catch (e) {
            showToast(e.message || '撤销本机授权失败。', 'error');
        }
    };
    const message = `${config.revokeTitle}\n\n${config.revokeMessage}`;
    if (globalThis.confirm(message)) revoke();
}

async function openMcpLocalAuthorizationCenter(initialType = 'local_database') {
    const modal = document.getElementById('mcp-local-auth-modal');
    if (!modal) return showToast('本机授权中心未就绪。', 'error');
    mcpLocalAuthorizationActiveType = mcpLocalAuthConfig(initialType).type;
    const modalApi = window.Pivot?.moduleApi?.('mcp.modal', {}) || {};
    if (typeof modalApi.setMcpModalVisibility === 'function') {
        modalApi.setMcpModalVisibility(modal, true, { focusSelector: '#mcp-local-auth-close-btn' });
    } else {
        modal.classList.remove('hidden');
        modal.setAttribute('aria-hidden', 'false');
    }
    const closeButton = document.getElementById('mcp-local-auth-close-btn');
    if (closeButton && closeButton.dataset.boundMcpClose !== '1') {
        closeButton.dataset.boundMcpClose = '1';
        closeButton.addEventListener('click', closeMcpLocalAuthorizationCenter);
    }
    if (modal.dataset.boundMcpOverlay !== '1') {
        modal.dataset.boundMcpOverlay = '1';
        modal.addEventListener('click', event => {
            if (event.target === modal) closeMcpLocalAuthorizationCenter();
        });
    }
    const body = document.getElementById('mcp-local-auth-body');
    if (body) PivotSafeHtml.setHtml(body, '<div class="mcp-empty-panel compact"><strong>正在读取本机授权状态</strong><span>请稍候。</span></div>');
    const status = await getMcpLocalAuthorizationStatus({ refresh: true });
    renderMcpLocalAuthorizationCenter(status);
}

function closeMcpLocalAuthorizationCenter() {
    const modal = document.getElementById('mcp-local-auth-modal');
    const modalApi = window.Pivot?.moduleApi?.('mcp.modal', {}) || {};
    if (typeof modalApi.setMcpModalVisibility === 'function') modalApi.setMcpModalVisibility(modal, false);
    else {
        modal?.classList.add('hidden');
        modal?.setAttribute('aria-hidden', 'true');
    }
}

window.Pivot?.exposeModule?.('mcp.localAuth', {
    getMcpLocalAuthorizationStatus,
    decorateMcpLocalActionCards,
    mcpLocalAuthorizationDescription,
    openMcpLocalAuthorizationCenter,
    closeMcpLocalAuthorizationCenter,
    refreshMcpLocalAuthorizationCenter,
    syncMcpLocalExecutionBridge
}, [
    ['getMcpLocalAuthorizationStatus', 'getMcpLocalAuthorizationStatus'],
    ['decorateMcpLocalActionCards', 'decorateMcpLocalActionCards'],
    ['mcpLocalAuthorizationDescription', 'mcpLocalAuthorizationDescription'],
    ['openMcpLocalAuthorizationCenter', 'openMcpLocalAuthorizationCenter'],
    ['closeMcpLocalAuthorizationCenter', 'closeMcpLocalAuthorizationCenter'],
    ['refreshMcpLocalAuthorizationCenter', 'refreshMcpLocalAuthorizationCenter'],
    ['syncMcpLocalExecutionBridge', 'syncMcpLocalExecutionBridge']
]);
