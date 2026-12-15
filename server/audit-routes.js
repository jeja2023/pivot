'use strict';

// 仅以服务端已知的接口模板标记后台请求。历史审计也按相同的操作码分类。
const backgroundCodes = [
    'GET /api/announcements/active', 'GET /api/announcements/history',
    'POST /api/agents/local-devices/challenge', 'POST /api/agents/local-devices/:deviceId/attest',
    'POST /api/agents/deliveries/claim', 'POST /api/mcp/local-device/heartbeat',
    'GET /api/mcp/local-device/tasks/next', 'POST /api/mcp/local-device/connector/heartbeat',
    'POST /api/mcp/local-device/connector/tasks/claim',
    'POST /api/mcp/helper/touch', 'POST /api/mcp/helper/challenge',
    'GET /api/events', 'GET /api/events/channels', 'GET /api/events/streaming/:runId',
    'GET /api/agents/metrics', 'GET /api/agents/runtime', 'GET /api/agents/notifications',
    'GET /api/apps/catalog', 'GET /api/apps/mindmaps/:id/sync',
    'GET /api/apps/presentations/:id/sync-state',
    'POST /api/apps/presentations/:id/presence', 'POST /api/apps/presentations/native/documents/:id/presence'
];

// 全局校验先于业务路由。只返回常量，未知路径不记录任何用户输入或查询参数。
const earlyRoutes = new Map([
    ...backgroundCodes, 'POST /api/agents/local-devices', 'POST /api/chat', 'POST /api/sessions',
    'POST /api/auth/login', 'POST /api/auth/logout', 'POST /api/auth/logout-all',
    'POST /api/auth/refresh', 'POST /api/auth/register', 'POST /api/admin/settings/visits',
    'POST /api/admin/settings/load-failures', 'POST /api/mcp/helper/channel',
    'POST /api/announcements/:id/read', 'POST /api/announcements/:id/ack', 'POST /api/announcements/:id/dismiss'
].map(code => [code.toLowerCase(), code.split(' ')[1]]));

function earlyAuditRoute(req) {
    const path = (req.originalUrl || '').split('?')[0].replace(/\/$/, '').toLowerCase()
        .replace(/^\/api\/agents\/local-devices\/[^/]+\/attest$/, '/api/agents/local-devices/:deviceid/attest')
        .replace(/^(\/api\/apps\/presentations\/(?:native\/documents\/)?)[^/]+\/presence$/, '$1:id/presence')
        .replace(/^\/api\/announcements\/[^/]+\/(read|ack|dismiss)$/, '/api/announcements/:id/$1');
    return earlyRoutes.get(req.method.toLowerCase() + ' ' + path);
}

module.exports = { backgroundCodes, earlyAuditRoute };
