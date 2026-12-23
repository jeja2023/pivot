'use strict';

const { createHash } = require('node:crypto');
const scene = require('../../client/common/sandbox-model-scene');
const { readTypedEnv } = require('../config/env-registry');
const repo = require('../repositories/modeling-3d-assets');
const { canonicalJson } = require('./canonical-json');
const { check: ensureScene, keys } = scene;
const sha = data => createHash('sha256').update(data).digest('hex');
const key = ref => ref.assetId + '@' + ref.version;
const enabled = () => readTypedEnv('PIVOT_MODEL_ASSETS');
const tier = asset => asset.tiers.includes(readTypedEnv('PIVOT_MODEL_CEILING'));
const manifestDigest = manifest => sha(canonicalJson(manifest));

function denied() {
    throw Object.assign(new Error('资产未开放、版本已变化或无访问权限，请刷新目录并联系管理员。'),
        { expose: true, status: 403, code: 'MODEL_ASSET_DENIED' });
}

async function catalog(user, page = '1') {
    if (!enabled()) denied();
    ensureScene(typeof page === 'string' && /^[1-9]\d{0,4}$/.test(page));
    const rows = await repo.authorized(user.id, null, undefined, (Number(page) - 1) * 50, readTypedEnv('PIVOT_MODEL_CEILING'));
    return { more: rows.length > 50, rows: rows.slice(0, 50).filter(tier).map(({ assetId, version, digest, name, type, license, source, tiers, layers }) =>
        ({ assetId, version, digest, name, type, license, source, tiers, bytes: layers.proxy?.size || layers.height.size,
            textures: Object.keys(layers).filter(k => layers[k].kind === 'texture'), high: !!layers.high })) };
}

async function resolveAssets(user, nodes, db) {
    const refs = nodes.filter(scene.resource);
    if (!refs.length) return new Map();
    if (!enabled()) denied();
    const rows = await repo.authorized(user.id, refs, db);
    return match(refs, new Map(rows.map(asset => [key(asset), asset])));
}

function match(refs, found) {
    const result = new Map();
    for (const ref of refs) {
        const asset = found.get(key(ref));
        if (!asset || !tier(asset) || ref.digest !== asset.digest || asset.type !== ref.type) denied();
        const { digest, ...manifest } = asset;
        if (manifestDigest(manifest) !== digest) denied();
        result.set(ref.id, asset);
    }
    return result;
}

async function filterAuthorized(user, rows, snapshot, requireLatest = false) {
    const refs = rows.flatMap(row => snapshot(row).nodes?.filter(scene.resource) || []);
    if (!refs.length) return rows;
    const unique = new Map(refs.map(ref => [key(ref), ref]));
    const found = enabled() ? await repo.authorized(user.id, [...unique.values()]) : [];
    const directory = new Map(found.map(asset => [key(asset), asset]));
    return rows.filter((row, i) => {
        try { match((snapshot(row).nodes || []).filter(scene.resource), directory); return true; }
        catch (error) {
            if (requireLatest && i === rows.length - 1 || error.code !== 'MODEL_ASSET_DENIED') throw error;
            return false;
        }
    });
}

async function parts(user, asset, names) {
    if (!enabled()) denied();
    const { tileBytes } = await import('../../client/common/sandbox-model-terrain.mjs');
    const rows = await repo.readParts(user.id, asset, names);
    if (rows.length !== names.length) denied();
    return new Map(rows.map(row => {
        const layer = asset.layers[row.part];
        if (sha(row.content) !== row.digest || (layer ? layer.digest !== row.digest || layer.size !== row.content.length
            : !asset.terrain || row.content.length !== tileBytes)) denied();
        return [row.part, row.content];
    }));
}

async function preview(user, input) {
    keys(input, ['assetId', 'version', 'digest', 'type', 'tiles']);
    scene.reference(input);
    ensureScene(scene.resource(input));
    const asset = (await resolveAssets(user, [{ ...input, id: 'preview' }])).get('preview');
    const { terrain, stats } = asset;
    if (!terrain) {
        ensureScene(input.tiles === undefined);
        const data = (await parts(user, asset, ['proxy'])).get('proxy');
        return { data, mime: 'model/gltf-binary', stats };
    }
    const tiles = input.tiles;
    if (tiles === undefined) return { terrain, stats };
    ensureScene(Array.isArray(tiles) && tiles.length > 0 && tiles.length <= 64 && new Set(tiles).size === tiles.length);
    for (const tile of tiles) {
        ensureScene(typeof tile === 'string' && /^\d_(0|[1-9]\d{0,2})_(0|[1-9]\d{0,2})$/.test(tile));
        const [level, i, j] = tile.split('_').map(Number);
        ensureScene(level <= terrain.levels && i < 2 ** level && j < 2 ** level);
    }
    const files = await parts(user, asset, tiles);
    return { data: Buffer.concat(tiles.map(name => files.get(name))), mime: 'application/octet-stream' };
}

module.exports = { resolve: resolveAssets, catalog, filterAuthorized, preview, parts, sha, manifestDigest, enabled };
