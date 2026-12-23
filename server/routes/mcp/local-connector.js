const { asyncHandler } = require('../../http');
const { assertDeviceSignature } = require('../../services/agent-local-devices');
const {
    checkConnectorTask, claimConnectorTask, completeConnectorTask, connectorClaimPayload,
    connectorHeartbeatPayload, connectorResultPayload, heartbeatConnector, listConnectorDevices
} = require('../../services/agent-local-connector');

function mountLocalConnectorRoutes(router, authMiddleware) {
    router.post('/mcp/local-device/connector/heartbeat', authMiddleware, asyncHandler(async (req, res) => {
        const body = req.body || {};
        await assertDeviceSignature(req.user, { deviceId: body.deviceId, purpose: 'connector', nonce: body.nonce, signature: body.signature, payload: connectorHeartbeatPayload(body) });
        const { grantsChanged, ...connector } = await heartbeatConnector(req.user, body);
        if (req.operationAudit) {
            req.operationAudit.grantsChanged = grantsChanged;
            req.operationAudit.idlePoll = grantsChanged === false;
        }
        res.json({ success: true, connector });
    }));
    router.get('/mcp/local-device/connector/status', authMiddleware, asyncHandler(async (req, res) => {
        res.json({ success: true, devices: await listConnectorDevices(req.user) });
    }));
    router.post('/mcp/local-device/connector/tasks/claim', authMiddleware, asyncHandler(async (req, res) => {
        const body = req.body || {};
        await assertDeviceSignature(req.user, { deviceId: body.deviceId, purpose: 'connector', nonce: body.nonce, signature: body.signature, payload: connectorClaimPayload(body) });
        const result = await claimConnectorTask(req.user, body);
        if (req.operationAudit && result.status === 'idle' && !result.task) req.operationAudit.idlePoll = true;
        res.json({ success: true, ...result });
    }));
    router.post('/mcp/local-device/connector/tasks/:id/check', authMiddleware, asyncHandler(async (req, res) => {
        const body = req.body || {};
        const payload = 'check:' + connectorResultPayload({ nonce: body.nonce, deviceId: body.deviceId, taskId: req.params.id,
            claimToken: body.claimToken, renderStage: body.renderStage });
        await assertDeviceSignature(req.user, { deviceId: body.deviceId, purpose: 'connector', nonce: body.nonce, signature: body.signature, payload });
        await checkConnectorTask(req.user, req.params.id, body);
        res.json({ success: true });
    }));
    router.post('/mcp/local-device/connector/tasks/:id/result', authMiddleware, asyncHandler(async (req, res) => {
        const body = req.body || {};
        await assertDeviceSignature(req.user, { deviceId: body.deviceId, purpose: 'connector', nonce: body.nonce, signature: body.signature, payload: connectorResultPayload({ nonce: body.nonce, deviceId: body.deviceId, taskId: req.params.id, claimToken: body.claimToken, result: body.result }) });
        res.json({ success: true, result: await completeConnectorTask(req.user, req.params.id, body) });
    }));
}

module.exports = { mountLocalConnectorRoutes };
