'use strict';
const { query } = require('../db/client');

async function existingIds(kind, deliveryIds) {
    if (!deliveryIds.length) return new Set();
    let rows;
    if (kind === 'auditLogs') rows = await query('SELECT delivery_id FROM audit_logs WHERE delivery_id = ANY(?::text[])', [deliveryIds]);
    else if (kind === 'modelUsageEvents') rows = await query('SELECT delivery_id FROM model_usage_events WHERE delivery_id = ANY(?::text[])', [deliveryIds]);
    else throw new Error('关键写入类型未登记。');
    return new Set(rows.map(row => row.delivery_id));
}

module.exports = { existingIds };
