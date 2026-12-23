'use strict';

const { listDatabaseConnectionMcpTools } = require('./database-mcp');
const { listReportTools } = require('./builtin-mcp-reports');
const { LOCAL_MCP_SERVER_ID } = require('./local-device-mcp');
const { listConnectorDevices } = require('./agent-local-connector');
const { presentMcpTool } = require('./mcp-tool-presentation');
const { browserActions, browserContract } = require('./local-interactive-tools');
const { blenderDefinitions } = require('./local-blender-tools');
const { localBrowserToolDefinitions } = require('./local-browser-connector-tools');
const { localWorkspaceToolDefinitions, requiresWorkspaceGrant } = require('./local-workspace-connector-tools');
const { localDesktopControlToolDefinitions } = require('./local-desktop-control-tools');

function localConnectorInputSchema(tool, device = null, options = {}) {
    const base = tool.inputSchema || tool.input_schema || { type: 'object' };
    const properties = base.properties && typeof base.properties === 'object' ? base.properties : {};
    const devices = Array.isArray(options.devices) && options.devices.length ? options.devices : (device ? [device] : []);
    const deviceIds = [...new Set(devices.map(item => String(item?.deviceId || '')).filter(Boolean))].slice(0, 12);
    const isBrowser = String(tool.name || '').startsWith('browser.');
    const browserIds = [...new Set(devices
        .flatMap(item => Array.isArray(item?.grants?.local_browser?.browsers)
            ? item.grants.local_browser.browsers.map(browser => String(browser?.id || '')) : [])
        .filter(Boolean))].slice(0, 12);
    const browserCatalog = !isBrowser ? [] : devices.map(item => ({
        deviceId: String(item?.deviceId || ''),
        deviceName: String(item?.deviceName || '我的电脑'),
        browsers: Array.isArray(item?.grants?.local_browser?.browsers)
            ? item.grants.local_browser.browsers.map(browser => ({ id: String(browser?.id || ''), label: String(browser?.label || ''), engine: String(browser?.engine || '') })).filter(browser => browser.id)
            : [],
        // Origin 不包含浏览器 Cookie 或本机路径，且本来就是用户在授权界面中显式录入的
        // 白名单。随工具 Schema 返回，使单步测试能够生成一个可实际访问的安全样例。
        allowedOrigins: Array.isArray(item?.grants?.local_browser?.allowedOrigins)
            ? item.grants.local_browser.allowedOrigins.map(origin => String(origin || '')).filter(Boolean).slice(0, 32)
            : []
    })).filter(item => item.deviceId && item.browsers.length);
    return {
        ...base,
        type: 'object',
        properties: {
            ...properties,
            deviceId: {
                type: 'string',
                ...(deviceIds.length ? { enum: deviceIds } : {}),
                ...(deviceIds.length === 1 ? { default: deviceIds[0] } : {}),
                description: base.required?.includes('deviceId') ? '必须明确指定本次授权设备。' : deviceIds.length === 1 ? '当前已授权的本机连接器设备；省略时由服务端自动选择。' : '从当前已授权的本机连接器设备中选择。'
            },
            ...(browserIds.length && isBrowser ? { browserId: { ...properties.browserId, type: 'string', enum: browserIds, ...(browserIds.length === 1 ? { default: browserIds[0] } : {}), description: '在授权设备中选择浏览器，多步会话必须使用同一标识。' } } : {})
        },
        localBrowserDevices: browserCatalog,
        ...(/^(browser|blender|desktop)\./.test(tool.name) ? { localActivations: devices.map(item => [
            item.deviceId, item.grants[tool.name.startsWith('desktop.') ? 'local_desktop_control' : 'local_' + tool.name.split('.')[0]]?.activationId || ''
        ]).sort() } : {})
    };
}

async function listPersistentLocalConnectorTools(user) {
    const devices = await listConnectorDevices(user);
    const tools = [];
    // 设备心跳只改变在线顺序。相同授权的目录必须保留稳定的枚举与审批摘要。
    const byDeviceId = (left, right) => left.deviceId.localeCompare(right.deviceId);
    const browserDevices = devices.filter(device => device.grants.local_browser?.authorized === true).sort(byDeviceId);
    const sessionDevices = browserDevices.filter(device => device.grants.local_browser.sessionVersion === 2);
    const blenderDevices = devices.filter(device => [1, 2].includes(device.grants.local_blender?.adapterVersion)).sort(byDeviceId);
    const registered = devices.filter(device => device.grants.local_workspace?.authorized === true);
    const workspaceDevices = registered.length && await require('./workspace-project-bindings').workspaceEnabled() ? registered : [];
    const desktopControlDevices = devices.filter(device => device.grants.local_desktop_control?.authorized === true);
    devices.forEach(device => {
        const owner = { id: user?.id || null, username: user?.username || '', nickname: user?.nickname || '', unit: user?.unit || '', role: user?.role || '', displayName: user?.nickname || user?.username || '' };
        if (device.grants.local_database) {
            listDatabaseConnectionMcpTools({ database_type: 'sqlite', database_name: 'local-connector://authorized-sqlite', max_rows: 500 })
                .forEach(tool => tools.push(presentMcpTool({ serverId: LOCAL_MCP_SERVER_ID, serverName: `${device.deviceName || '我的电脑'}：本机 SQLite`, serverType: 'database', databaseType: 'sqlite', owner, name: tool.name, fullName: `mcp.${LOCAL_MCP_SERVER_ID}.${tool.name}`, title: tool.title || '', description: tool.description || '', input_schema: localConnectorInputSchema(tool, device), localDevice: { online: true, deviceId: device.deviceId, deviceName: device.deviceName, grants: device.grants } })));
        }
        if (device.grants.local_report_dir) {
            listReportTools().forEach(tool => tools.push(presentMcpTool({ serverId: LOCAL_MCP_SERVER_ID, serverName: `${device.deviceName || '我的电脑'}：本机报表目录`, serverType: 'reports', databaseType: '', owner, name: tool.name, fullName: `mcp.${LOCAL_MCP_SERVER_ID}.${tool.name}`, title: tool.title || '', description: tool.description || '', input_schema: localConnectorInputSchema(tool, device), localDevice: { online: true, deviceId: device.deviceId, deviceName: device.deviceName, grants: device.grants } })));
        }
    });
    // 浏览器工具按「工具名」聚合：模型能在同一份 Schema 中看到可用设备和浏览器，
    // 避免同名 mcp.0.browser.* 被首个设备遮蔽或选错设备。
    localBrowserToolDefinitions({ sessions: !!sessionDevices.length, resultCheck: sessionDevices.every(device => device.grants.local_browser.resultCheck) }).forEach(tool => {
        const eligible = browserActions.includes(tool.name) || tool.name === 'browser.click' ? sessionDevices : browserDevices;
        if (!eligible.length) return;
        const catalog = eligible.map(device => ({
            deviceId: device.deviceId,
            deviceName: device.deviceName,
            browsers: (device.grants.local_browser?.browsers || []).map(browser => `${browser.label || browser.id} (${browser.id})`).join('、')
        })).map(item => `${item.deviceName} [${item.deviceId}]：${item.browsers}`).join('；');
        tools.push(presentMcpTool({
            serverId: LOCAL_MCP_SERVER_ID,
            serverName: '我的电脑：本机浏览器',
            serverType: 'browser',
            databaseType: '',
            owner: { id: user?.id || null, username: user?.username || '', nickname: user?.nickname || '', unit: user?.unit || '', role: user?.role || '', displayName: user?.nickname || user?.username || '' },
            name: tool.name,
            fullName: `mcp.${LOCAL_MCP_SERVER_ID}.${tool.name}`,
            description: `${tool.description || ''} 可用设备与浏览器：${catalog}`.slice(0, 3000),
            title: tool.title,
            input_schema: localConnectorInputSchema(tool, null, { devices: eligible }),
            ...browserContract(tool.name),
            // 本机浏览器网络访问由桌面连接器按已同步 Origin 单独校验；服务端不直连该站点。
            network: false,
            localBrowserConnector: true,
            localDevice: { online: true, devices: eligible.map(device => ({ deviceId: device.deviceId, deviceName: device.deviceName, grants: { local_browser: device.grants.local_browser } })) }
        }));
    });
    const advanced = blenderDevices.filter(device => device.grants.local_blender.adapterVersion === 2);
    const booleanDevices = advanced.filter(device => device.grants.local_blender.booleanVersion === 1).map(device => device.deviceId);
    const renderDevices = require('./modeling-3d').stillEnabled() ? require('./blender-still').stillDevices(advanced) : [];
    for (const tool of blenderDevices.length ? blenderDefinitions(advanced.length ? 2 : 1, booleanDevices.length > 0, renderDevices.length > 0) : []) {
        const eligible = tool.name === 'blender.revise' ? advanced : blenderDevices;
        const write = tool.name !== 'blender.inspect';
        tools.push(presentMcpTool({
            serverId: LOCAL_MCP_SERVER_ID, serverName: '我的电脑：Blender', serverType: 'blender', databaseType: '',
            owner: { id: user.id, displayName: user.nickname || user.username || '' },
            name: tool.name, title: tool.title, fullName: 'mcp.0.' + tool.name, description: tool.description +
                (advanced.length ? ' 多物体、材质参数与预览选项需要第二版适配器。' : ''),
            input_schema: { ...localConnectorInputSchema(tool, null, { devices: eligible }),
                sceneDevices: advanced.map(device => device.deviceId), booleanDevices,
                ...(tool.inputSchema.properties.still ? { renderDevices } : {}) },
            risk: 'high', requiresApproval: true, side_effect: write, idempotent: false, network: false,
            concurrency: 'exclusive', timeout: { default_seconds: 360, max_seconds: 600 },
            localDevice: { online: true, devices: eligible.map(({ deviceId, deviceName }) => ({ deviceId, deviceName })) }
        }));
    }
    localWorkspaceToolDefinitions().forEach(tool => {
        if (!workspaceDevices.length) return;
        const mutating = requiresWorkspaceGrant(tool.name);
        const catalog = workspaceDevices.map(device => `${device.deviceName} [${device.deviceId}]：${device.grants.local_workspace?.label || 'Git 工作区'}`).join('；');
        tools.push(presentMcpTool({
            serverId: LOCAL_MCP_SERVER_ID,
            serverName: '我的电脑：代码工作区',
            serverType: 'workspace',
            databaseType: '',
            owner: { id: user?.id || null, username: user?.username || '', nickname: user?.nickname || '', unit: user?.unit || '', role: user?.role || '', displayName: user?.nickname || user?.username || '' },
            name: tool.name,
            fullName: `mcp.${LOCAL_MCP_SERVER_ID}.${tool.name}`,
            title: tool.title || '',
            description: `${tool.description || ''} 可用设备与工作区：${catalog}`.slice(0, 3000),
            input_schema: localConnectorInputSchema(tool, null, { devices: workspaceDevices }),
            risk: mutating ? 'high' : 'medium',
            requiresApproval: mutating,
            side_effect: mutating,
            idempotent: !mutating,
            concurrency: mutating ? 'exclusive' : 'read',
            localWorkspaceConnector: true,
            ...(['workspace.git_worktree', 'workspace.analyze', 'workspace.test', 'workspace.install'].includes(tool.name) ? { timeout: { default_seconds: 360, max_seconds: 600 } } : {}),
            localDevice: { online: true, devices: workspaceDevices.map(device => ({ deviceId: device.deviceId, deviceName: device.deviceName, grants: { local_workspace: device.grants.local_workspace } })) }
        }));
    });
    localDesktopControlToolDefinitions().forEach(tool => {
        if (!desktopControlDevices.length) return;
        const catalog = desktopControlDevices.map(device => `${device.deviceName} [${device.deviceId}]：${device.grants.local_desktop_control?.label || '桌面应用'}`).join('；');
        tools.push(presentMcpTool({
            serverId: LOCAL_MCP_SERVER_ID,
            serverName: '我的电脑：原生桌面应用',
            serverType: 'desktop_control',
            databaseType: '',
            owner: { id: user?.id || null, username: user?.username || '', nickname: user?.nickname || '', unit: user?.unit || '', role: user?.role || '', displayName: user?.nickname || user?.username || '' },
            name: tool.name,
            fullName: `mcp.${LOCAL_MCP_SERVER_ID}.${tool.name}`,
            title: tool.title || '',
            description: `${tool.description || ''} 可用设备与应用：${catalog}`.slice(0, 3000),
            input_schema: localConnectorInputSchema(tool, null, { devices: desktopControlDevices }),
            risk: 'high',
            requiresApproval: true,
            side_effect: true,
            idempotent: false,
            concurrency: 'exclusive',
            localDesktopControl: true,
            localDevice: { online: true, devices: desktopControlDevices.map(device => ({ deviceId: device.deviceId, deviceName: device.deviceName, grants: { local_desktop_control: device.grants.local_desktop_control } })) }
        }));
    });
    return tools;
}

module.exports = { localConnectorInputSchema, listPersistentLocalConnectorTools };
