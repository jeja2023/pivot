'use strict';

// 只供受信运维命令调用。输入文件名由槽位固定生成，不从项目或网络请求接收路径。
const sharp = require('sharp');
const path = require('node:path');
const fs = require('node:fs/promises');
const { check: ensureScene, keys, identifier } = require('../../client/common/sandbox-model-scene');
const { budget } = require('../../client/common/sandbox-model-policy');
const { sha, manifestDigest } = require('./modeling-3d-assets');
const repo = require('../repositories/modeling-3d-assets');

const MiB = 1048576;
const slots = ['albedo', 'normal', 'roughness', 'metalness', 'ao', 'emissive'];
const versionNumber = n => Number.isSafeInteger(n) && n > 0 && n <= 2147483647;
function validateAccess(id, version, users) {
    ensureScene(identifier(id) && versionNumber(version) && Array.isArray(users) && users.length <= 1000
        && new Set(users).size === users.length && users.every(versionNumber), '请核对资产标识、版本与账号列表。');
}
async function readAssetFile(dir, name, max) {
    const file = path.join(dir, name);
    const stat = await fs.lstat(file);
    ensureScene(stat.isFile() && stat.size > 0 && stat.size <= max, '请使用规定大小内的非空普通文件。');
    const handle = await fs.open(file, 'r');
    try {
        const current = await handle.stat();
        ensureScene(current.isFile() && stat.dev === current.dev && stat.ino === current.ino && current.size === stat.size);
        const data = Buffer.alloc(current.size);
        let offset = 0;
        while (offset < data.length) {
            const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
            ensureScene(bytesRead > 0);
            offset += bytesRead;
        }
        const latest = await handle.stat();
        ensureScene(latest.size === current.size && latest.mtimeMs === current.mtimeMs, '文件读取期间有变更，请核对后重新发布。');
        return data;
    } finally { await handle.close(); }
}

async function raster(data, maxSide) {
    const image = sharp(data, { limitInputPixels: maxSide ** 2, failOn: 'warning' });
    const { format, width, height, pages, depth } = await image.metadata();
    ensureScene(format === 'png' && width <= maxSide && height <= maxSide && !pages && depth === 'uchar',
        '请使用符合尺寸的单帧 8 位 PNG。');
    return { image, width, height };
}

// 将独立槽位打包为单文件代理，原贴图和高模不进入预览接口。
async function embed(data, maps) {
    const end = 20 + data.readUInt32LE(12);
    const json = JSON.parse(data.toString('utf8', 20, end));
    ensureScene(json.scenes.length === 1 && !json.cameras?.length && !json.images?.length && !json.textures?.length && !json.extensionsUsed?.length
        && !json.buffers[0].uri, '请使用单一场景且无相机、扩展和贴图的静态代理，另附白名单贴图。');
    // 浏览器只挂载选中的场景，Blender 可能导入额外对象。要求完整且唯一的场景树。
    const reached = new Set(), pending = [...json.scenes[0].nodes];
    while (pending.length) {
        const index = pending.pop();
        ensureScene(!reached.has(index));
        reached.add(index);
        pending.push(...(json.nodes[index].children || []));
    }
    ensureScene(reached.size === json.nodes.length && new Set(json.nodes.map(n => n.mesh).filter(i => i !== undefined)).size === json.meshes.length,
        '代理请仅保留一个场景，清除未使用的节点和网格。');
    if (!maps.size) return data;
    json.images = [];
    json.textures = [];
    const chunks = [data.subarray(end + 8)];
    let length = chunks[0].length;
    function texture(bytes) {
        const index = json.textures.length;
        json.textures.push({ source: index });
        json.images.push({ bufferView: json.bufferViews.length, mimeType: 'image/png' });
        json.bufferViews.push({ buffer: 0, byteOffset: length, byteLength: bytes.length });
        const padding = Buffer.alloc((4 - bytes.length % 4) % 4);
        chunks.push(bytes, padding);
        length += bytes.length + padding.length;
        return { index };
    }
    const pbr = { metallicFactor: maps.has('metalness') ? 1 : 0, roughnessFactor: maps.has('roughness') ? 1 : 0.5 };
    const material = { pbrMetallicRoughness: pbr };
    if (maps.has('albedo')) pbr.baseColorTexture = texture(maps.get('albedo'));
    if (maps.has('normal')) material.normalTexture = texture(maps.get('normal'));
    if (maps.has('ao')) material.occlusionTexture = texture(maps.get('ao'));
    if (maps.has('emissive')) {
        material.emissiveTexture = texture(maps.get('emissive'));
        material.emissiveFactor = [1, 1, 1];
    }
    if (maps.has('roughness') || maps.has('metalness')) {
        const { width, height } = await sharp(maps.get('roughness') || maps.get('metalness')).metadata();
        const packed = Buffer.alloc(width * height * 3, 255);
        for (const [slot, offset] of [['roughness', 1], ['metalness', 2]]) {
            if (!maps.has(slot)) continue;
            const pixels = await sharp(maps.get(slot)).resize(width, height, { fit: 'fill' }).extractChannel(0).raw().toBuffer();
            for (let i = 0; i < pixels.length; i++) packed[i * 3 + offset] = pixels[i];
        }
        pbr.metallicRoughnessTexture = texture(await sharp(packed, { raw: { width, height, channels: 3 } }).png().toBuffer());
    }
    json.materials = [material];
    for (const mesh of json.meshes) for (const primitive of mesh.primitives) {
        ensureScene(primitive.attributes.TEXCOORD_0 !== undefined, '使用贴图的代理必须包含第一组 UV。');
        primitive.material = 0;
    }
    json.buffers[0].byteLength = length;
    const text = Buffer.from(JSON.stringify(json));
    const head = Buffer.alloc(20 + Math.ceil(text.length / 4) * 4 + 8, 32);
    data.copy(head, 0, 0, 20);
    head.writeUInt32LE(head.length + length, 8);
    head.writeUInt32LE(head.length - 28, 12);
    text.copy(head, 20);
    head.writeUInt32LE(length, head.length - 8);
    head.writeUInt32LE(0x004e4942, head.length - 4);
    return Buffer.concat([head, ...chunks]);
}

async function model(dir, spec, store) {
    const { inspectGltf } = await import('../../client/common/sandbox-model-gltf.mjs');
    const inspect = bytes => inspectGltf(bytes, true, { flags: {}, limits: budget(), pause: async () => {}, progress() {} });
    const proxy = await readAssetFile(dir, 'proxy.glb', budget().encoded);
    await inspect(proxy);
    const maps = new Map();
    ensureScene(Array.isArray(spec.textures) && spec.textures.length <= slots.length && typeof spec.high === 'boolean');
    for (const slot of spec.textures) {
        ensureScene(slots.includes(slot) && !maps.has(slot));
        const { image } = await raster(await readAssetFile(dir, slot + '.png', 4 * MiB), 2048);
        const bytes = await image.png().toBuffer();
        ensureScene(bytes.length <= 4 * MiB, '贴图规整后超过 4 MiB，请降低分辨率。');
        maps.set(slot, bytes);
        store(slot, bytes, 'texture');
    }
    const packed = await embed(proxy, maps);
    ensureScene(packed.length <= budget().encoded, '含贴图的代理超过 16 MiB。');
    const { stats } = await inspect(packed);
    ensureScene(stats.textureBytes <= 48 * MiB && stats.primitives <= 512 && stats.nodes <= 1024);
    ensureScene(stats.decoded + stats.textureBytes <= budget().decoded
        && packed.length + 2 * (stats.decoded + stats.textureBytes) + stats.triangles * 32 <= budget().memory,
    '代理及贴图超过场景预算，请减少网格或降低分辨率。');
    store('proxy', packed, 'proxy');
    if (spec.high) {
        const high = await readAssetFile(dir, 'high.blend', 64 * MiB);
        ensureScene(high.length > 64 && high.toString('ascii', 0, 7) === 'BLENDER', '请提供未压缩的高模工程。');
        store('high', high, 'high');
    }
    return { stats: { ...stats, decoded: stats.decoded + stats.textureBytes } };
}

async function terrain(dir, spec, store) {
    const { segments, tileBytes, terrainBudget } = await import('../../client/common/sandbox-model-terrain.mjs');
    const { width, depth, height } = spec;
    ensureScene([width, depth, height].every(n => Number.isFinite(n) && n >= 0.001 && n <= 10000));
    const data = await readAssetFile(dir, 'height.png', 24 * MiB);
    const input = await raster(data, 4097);
    const side = input.width;
    const levels = Math.log2((side - 1) / segments);
    ensureScene(input.height === side && Number.isInteger(levels) && levels >= 0, '请使用边长为 33、65、129 至 4097 的正方形高度图。');
    const pixels = await input.image.removeAlpha().greyscale().raw().toBuffer();
    ensureScene(pixels.length === side * side);
    store('height', data, 'height');
    for (let level = 0; level <= levels; level++) {
        const step = 2 ** (levels - level);
        for (let row = 0; row < 2 ** level; row++) for (let col = 0; col < 2 ** level; col++) {
            const tile = Buffer.alloc(tileBytes);
            let at = 0;
            for (let y = 0; y <= segments; y++) for (let x = 0; x <= segments; x++) {
                const pos = (side - 1 - (row * segments + y) * step) * side + (col * segments + x) * step;
                tile.writeUInt16LE(pixels[pos] * 257, at);
                at += 2;
            }
            store([level, col, row].join('_'), tile);
        }
    }
    return { terrain: { width, depth, height, levels }, stats: terrainBudget };
}

async function publishAsset(dir, grantsOnly = false) {
    const input = JSON.parse((await readAssetFile(dir, 'manifest.json', 32768)).toString('utf8'));
    const access = ['assetId', 'version', 'users'];
    const { assetId, version, users, type, name, license, source, tiers } = input;
    validateAccess(assetId, version, users);
    if (grantsOnly) {
        keys(input, access, access);
        return repo.grant(assetId, version, users);
    }
    const names = [...access, 'type', 'name', 'license', 'source', 'tiers',
        ...(type === 'Terrain' ? ['width', 'depth', 'height'] : ['textures', 'high'])];
    keys(input, names, names);
    ensureScene(['AssetRef', 'Terrain'].includes(type) && typeof name === 'string' && /^[\p{L}\p{N} _（）()\-]{1,60}$/u.test(name)
        && name.trim() && [license, source].every(s => typeof s === 'string' && s.trim() && s.length <= 160 && !/[\\/<>\u0000-\u001f]/.test(s)));
    ensureScene(Array.isArray(tiers) && tiers.length > 0 && tiers.length <= 4 && new Set(tiers).size === tiers.length
        && tiers.every(t => ['legacy', 'light', 'standard', 'professional'].includes(t)));
    const files = [], layers = {};
    function store(part, content, kind) {
        const digest = sha(content);
        files.push({ part, digest, content });
        if (kind) layers[part] = { kind, size: content.length, digest };
    }
    const details = await (type === 'Terrain' ? terrain : model)(dir, input, store);
    const manifest = { assetId, version, name, type, license, source, tiers, layers, ...details };
    const digest = manifestDigest(manifest);
    await repo.publish({ ...manifest, digest }, files, users);
    return { ...manifest, digest };
}

module.exports = { publish: publishAsset };
