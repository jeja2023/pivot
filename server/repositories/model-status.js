'use strict';
const db = require('../db/client');

async function getModelForStatusManagement(modelId, client = db) {
    if (!modelId) return null;
    return await client.queryOne(
        "SELECT * FROM models WHERE id = ? AND COALESCE(status, 'active') IN ('active', 'disabled')" + (client !== db ? ' FOR UPDATE' : ''),
        [modelId]
    );
}

async function updateModelStatus({ modelId, status, userId, isSuperAdmin }, client = db) {
    const nextStatus = status === 'disabled' ? 'disabled' : 'active';
    if (isSuperAdmin && (userId === null || userId === undefined)) {
        if (nextStatus === 'disabled') {
            return await client.execute("UPDATE models SET status = 'disabled', is_default = 0 WHERE id = ? AND user_id IS NULL", [modelId]);
        }
        return await client.execute("UPDATE models SET status = 'active' WHERE id = ? AND user_id IS NULL", [modelId]);
    }
    if (nextStatus === 'disabled') {
        return await client.execute("UPDATE models SET status = 'disabled', is_default = 0 WHERE id = ? AND user_id = ?", [modelId, userId]);
    }
    return await client.execute("UPDATE models SET status = 'active' WHERE id = ? AND user_id = ?", [modelId, userId]);
}

module.exports = {
    getModelForStatusManagement,
    updateModelStatus
};
