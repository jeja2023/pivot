'use strict';

async function assertAccess(artifact, user, db) {
    if (!artifact?.finance_analysis_id) return false;
    const executor = db?.query ? db : null;
    if (!executor) {
        return require('../../db/client').transaction(trx => assertAccess(artifact, user, trx));
    }
    const source = await require('../../repositories/analysis-transaction-outputs').artifactSource(artifact.finance_analysis_id, executor);
    if (!user?.id || !source) {
        throw Object.assign(new Error('资金分析已到期或无权访问。'), { status: 403, expose: true });
    }
    const shared = require('./shared');
    const dataset = await shared.getDatasetForUser(user, source.dataset_id, { executor });
    const config = typeof source.config === 'string' ? JSON.parse(source.config) : source.config;
    await require('./governance').assertDatasetFieldsAccessible(user, dataset, Object.values(config.mapping), executor);
    return true;
}

module.exports = { assertAccess };
