'use strict';

const database = require('../db/client');

async function audit(db, userId, subject, action) {
    await db.execute('INSERT INTO modeling_3d_events(user_id, subject, action) VALUES (?, ?, ?)', [userId, subject, action]);
}

async function replaceGrants(db, id, version, users) {
    const subject = id + '@' + version;
    const row = await db.queryOne('SELECT asset_id FROM modeling_3d_assets WHERE asset_id = ? AND version = ? FOR UPDATE', [id, version]);
    if (!row) throw new Error('未找到该资产版本，请先发布。');
    const removed = await db.query('DELETE FROM modeling_3d_grants WHERE asset_id = ? AND version = ? RETURNING user_id', [id, version]);
    for (const { user_id } of removed) if (!users.includes(user_id)) await audit(db, user_id, subject, '撤销授权');
    for (const user of users) {
        await db.execute('INSERT INTO modeling_3d_grants(asset_id, version, user_id) VALUES (?, ?, ?)', [id, version, user]);
        await audit(db, user, subject, '授权');
    }
}

function grant(id, version, users) {
    return database.transaction(db => replaceGrants(db, id, version, users));
}

function publish({ assetId, version, digest, ...manifest }, files, users) {
    return database.transaction(async db => {
        await db.execute(`INSERT INTO modeling_3d_assets(asset_id, version, digest, manifest) VALUES (?, ?, ?, ?::jsonb)`,
            [assetId, version, digest, JSON.stringify(manifest)]);
        for (let i = 0; i < files.length; i += 128) {
            const batch = files.slice(i, i + 128);
            await db.execute(`INSERT INTO modeling_3d_files(asset_id, version, part, digest, content)
                SELECT ?, ?, unnest(?::text[]), unnest(?::text[]), unnest(?::bytea[])`,
            [assetId, version, batch.map(f => f.part), batch.map(f => f.digest), batch.map(f => f.content)]);
        }
        await audit(db, null, assetId + '@' + version, '发布');
        await replaceGrants(db, assetId, version, users);
    });
}

async function authorized(userId, refs, db = database, offset = 0, tier) {
    const params = [userId];
    const filter = refs ? 'AND (a.asset_id, a.version) IN (SELECT * FROM unnest(?::text[], ?::int[]))'
        : "AND a.manifest->'tiers' @> ?::jsonb ORDER BY a.asset_id, a.version DESC LIMIT 51 OFFSET ?";
    if (refs) params.push(refs.map(r => r.assetId), refs.map(r => r.version));
    else params.push(JSON.stringify([tier]), offset);
    const rows = await db.query(`SELECT a.asset_id, a.version, a.digest, a.manifest FROM modeling_3d_assets a
        JOIN modeling_3d_grants g USING(asset_id, version) JOIN users u ON u.id = g.user_id
        WHERE g.user_id = ? AND u.status = 'active' ${filter} ${db === database ? '' : 'FOR SHARE OF g, u'}`, params);
    return rows.map(row => ({ assetId: row.asset_id, version: row.version, digest: row.digest, ...row.manifest }));
}

function readParts(userId, ref, parts) {
    return database.query(`SELECT f.part, f.content, f.digest FROM modeling_3d_files f
        JOIN modeling_3d_assets a USING(asset_id, version) JOIN modeling_3d_grants g USING(asset_id, version)
        JOIN users u ON u.id = g.user_id
        WHERE g.user_id = ? AND u.status = 'active' AND a.asset_id = ? AND a.version = ? AND a.digest = ?
        AND f.part = ANY(?::text[])`, [userId, ref.assetId, ref.version, ref.digest, parts]);
}

module.exports = { publish, grant, authorized, readParts, audit };
