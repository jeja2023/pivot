'use strict';

const { queryOne } = require('../db/client');

function readChart(artifactId, ownerId) {
    return queryOne("SELECT id,dataset_id,content,created_at FROM analysis_artifacts WHERE id=? AND user_id=? AND type='chart'", [artifactId, ownerId]);
}

module.exports = { readChart };
