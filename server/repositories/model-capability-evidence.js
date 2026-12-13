const { randomUUID } = require('node:crypto');
const { queryOne, transaction } = require('../db/client');
const { fingerprint } = require('../services/model-capability-evidence');

function getModelCapabilityEndpoint(id, db = { queryOne }, lock = false) {
    return db.queryOne(`SELECT * FROM models WHERE id = ? ${lock ? 'FOR UPDATE' : ''}`, [id]);
}

async function saveModelCapabilityEvidence(model, evidence) {
    return transaction(async trx => {
        const current = await getModelCapabilityEndpoint(model.id, trx, true);
        if (!current || current.status !== 'active' || current.api_key !== model.api_key) return null;
        const merged = { ...current.capability_evidence };
        for (const [capability, row] of Object.entries(evidence)) {
            if (row.fingerprint !== fingerprint(current, capability)) continue;
            if (Date.parse(merged[capability]?.checkedAt) > Date.parse(row.checkedAt)) continue;
            merged[capability] = row;
        }
        if (!Object.entries(evidence).some(([capability, row]) => merged[capability] === row)) return null;
        const saved = await trx.queryOne('UPDATE models SET capability_evidence = ?::jsonb WHERE id = ? RETURNING *', [JSON.stringify(merged), model.id]);
        return saved;
    });
}

function invalidateModelCapabilityEvidence(model) {
    return queryOne(`UPDATE models SET capability_evidence = jsonb_set(COALESCE(capability_evidence, '{}'::jsonb),
        '{deploymentRevision}', to_jsonb(?::text), true)
        WHERE id = ? AND user_id IS NOT DISTINCT FROM ? AND status IN ('active', 'disabled') RETURNING *`,
    [randomUUID(), model.id, model.user_id]);
}

module.exports = { getModelCapabilityEndpoint, invalidateModelCapabilityEvidence, saveModelCapabilityEvidence };
