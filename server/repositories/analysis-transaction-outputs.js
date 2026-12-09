'use strict';
const { query, queryOne, transaction } = require('../db/client');
const crypto = require('node:crypto');
async function create(userId, id, format) {
    return transaction(async db => {
        const run = await db.queryOne("SELECT id FROM analysis_transaction_runs WHERE id=? AND user_id=? AND status='succeeded' AND expires_at>NOW() FOR UPDATE", [id, userId]);
        if (!run) return null;
        const prior = await db.queryOne(`SELECT o.*, a.status AS artifact_state, r.status AS rendition_state
            FROM analysis_transaction_outputs o LEFT JOIN agent_artifacts a ON a.id=o.artifact_id
            LEFT JOIN agent_artifact_renditions r ON r.id=o.rendition_id
            WHERE o.analysis_id=? AND o.format=? FOR UPDATE OF o`, [id, format]);
        if (!prior) return db.queryOne('INSERT INTO analysis_transaction_outputs(id,analysis_id,format) VALUES(?,?,?) RETURNING *', [crypto.randomUUID(), id, format]);
        const unusable = prior.status === 'succeeded' && (!prior.artifact_state || prior.artifact_state === 'deleted'
            || (format !== 'mindmap' && prior.rendition_state !== 'ready'));
        if (prior.status !== 'failed' && !unusable) return prior;
        if (prior.artifact_id) await require('./analysis-transaction-retention').scrubArtifact(db, prior.artifact_id);
        return db.queryOne("UPDATE analysis_transaction_outputs SET status='queued',artifact_id=NULL,rendition_id=NULL,error='' WHERE id=? RETURNING *", [prior.id]);
    });
}
async function list(id) { return query('SELECT id,format,status,artifact_id,rendition_id,error FROM analysis_transaction_outputs WHERE analysis_id=? ORDER BY created_at', [id]); }
async function claim() {
    return transaction(async db => {
        const output = await db.queryOne("SELECT d.*,r.user_id FROM analysis_transaction_outputs d JOIN analysis_transaction_runs r ON r.id=d.analysis_id WHERE (d.status='queued' OR (d.status='running' AND d.lease_expires_at<NOW())) AND r.status='succeeded' AND r.expires_at>NOW() ORDER BY d.created_at FOR UPDATE OF d SKIP LOCKED LIMIT 1");
        if (!output) return null; const updated = await db.queryOne("UPDATE analysis_transaction_outputs SET status='running',lease=?,lease_expires_at=NOW()+INTERVAL '2 minutes',error='' WHERE id=? RETURNING *", [crypto.randomUUID(), output.id]); return { ...updated, user_id: output.user_id };
    });
}
async function attach(output, artifactId, db) {
    const attached = await db.queryOne("UPDATE analysis_transaction_outputs SET artifact_id=? WHERE id=? AND status='running' AND lease=? AND lease_expires_at>NOW() AND EXISTS(SELECT 1 FROM analysis_transaction_runs r WHERE r.id=analysis_id AND r.expires_at>NOW()) RETURNING analysis_id", [artifactId, output.id, output.lease]);
    if (attached) await db.execute('UPDATE agent_artifacts SET finance_analysis_id=? WHERE id=?', [attached.analysis_id, artifactId]);
    return attached;
}
async function artifactSource(id, db = { queryOne }) {
    return db.queryOne('SELECT dataset_id,config FROM analysis_transaction_runs WHERE id=? AND expires_at>NOW()', [id]);
}
async function withLease(output, db) {
    return db.queryOne(`SELECT o.id,o.artifact_id FROM analysis_transaction_outputs o
        JOIN analysis_transaction_runs a ON a.id=o.analysis_id
        WHERE o.id=? AND o.status='running' AND o.lease=? AND o.lease_expires_at>NOW() AND a.expires_at>NOW()
        FOR UPDATE OF o`, [output.id, output.lease]);
}
async function finish(output, renditionId = null, error = '') {
    return transaction(async db => {
        const current = await withLease(output, db);
        if (!current) return null;
        if (error && current.artifact_id) await require('./analysis-transaction-retention').scrubArtifact(db, current.artifact_id);
        return db.queryOne("UPDATE analysis_transaction_outputs SET status=?,artifact_id=?,rendition_id=?,error=?,lease=NULL,lease_expires_at=NULL WHERE id=? RETURNING id",
            [error ? 'failed' : 'succeeded', error ? null : current.artifact_id, renditionId, error, output.id]);
    });
}
module.exports = { create, list, claim, attach, finish, artifactSource, withLease };
