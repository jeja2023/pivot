'use strict';

const encoded = require('../fixtures/modeling-3d/encoded.json');
const dracoName = 'KHR_draco_mesh_compression';
const meshoptName = 'EXT_meshopt_compression';
const instanceName = 'EXT_mesh_gpu_instancing';

function pack(json, bin) {
    const raw = Buffer.from(JSON.stringify(json));
    const head = Buffer.alloc(20);
    const metadata = Buffer.concat([raw, Buffer.alloc((4 - raw.length % 4) % 4, 32)]);
    const chunk = Buffer.alloc(8);
    const data = Buffer.concat([bin, Buffer.alloc((4 - bin.length % 4) % 4)]);
    head.write('glTF');
    head.writeUInt32LE(2, 4);
    head.writeUInt32LE(28 + metadata.length + data.length, 8);
    head.writeUInt32LE(metadata.length, 12);
    head.write('JSON', 16);
    chunk.writeUInt32LE(data.length);
    chunk.writeUInt32LE(0x004e4942, 4);
    return Buffer.concat([head, metadata, chunk, data]);
}

function build(extension) {
    const json = {
        asset: { version: '2.0' }, scenes: [{ nodes: [] }], nodes: [], meshes: [], buffers: [{ byteLength: 0 }],
        bufferViews: [], accessors: [], extensionsUsed: [extension], extensionsRequired: [extension]
    };
    const chunks = [];
    function append(bytes) {
        const buffer = json.buffers[0];
        const byteOffset = buffer.byteLength;
        const pad = Buffer.alloc((4 - bytes.length % 4) % 4);
        chunks.push(bytes, pad);
        buffer.byteLength += bytes.length + pad.length;
        return { buffer: 0, byteOffset, byteLength: bytes.length };
    }
    function addNode(primitive, extra = {}) {
        const mesh = json.meshes.push({ primitives: [primitive] }) - 1;
        json.scenes[0].nodes.push(json.nodes.push({ mesh, ...extra }) - 1);
    }
    const finish = () => pack(json, Buffer.concat(chunks));
    return { json, append, addNode, finish };
}
const data = key => Buffer.from(encoded[key], 'base64');

function draco() {
    const { json, append, addNode, finish } = build(dracoName);
    json.bufferViews.push(append(data('draco')));
    json.accessors.push({ count: 3, type: 'VEC3', componentType: 5126 }, { count: 3, type: 'SCALAR', componentType: 5123 });
    addNode({ attributes: { POSITION: 0 }, indices: 1,
        extensions: { [dracoName]: { bufferView: 0, attributes: { POSITION: 0 } } } });
    return finish();
}

// 固定的 100×50 格网瓦片（每片一万面），以独立缓冲区模拟真实的分批加载。
function textured(tiles = 100, change = () => {}) {
    const { json, append, addNode, finish } = build(meshoptName);
    const fallback = { byteLength: 0, extensions: { [meshoptName]: { fallback: true } } };
    json.buffers.push(fallback);
    json.images = [{ bufferView: 0, mimeType: 'image/png' }];
    json.bufferViews.push(append(data('png')));
    json.textures = [{ source: 0 }];
    json.materials = [{ doubleSided: true, pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }];
    const view = (key, count, byteStride, mode) => {
        const byteLength = byteStride * count;
        const ext = { ...append(data(key)), count, byteStride, mode };
        const item = { buffer: 1, byteOffset: fallback.byteLength, byteLength, extensions: { [meshoptName]: ext } };
        if (mode === 'ATTRIBUTES') item.byteStride = byteStride;
        fallback.byteLength += byteLength;
        return json.bufferViews.push(item) - 1;
    };
    for (let i = 0; i < tiles; i++) {
        const bufferView = view('tile', 5151, 20, 'ATTRIBUTES');
        const pos = json.accessors.length;
        json.accessors.push({ bufferView, type: 'VEC3', componentType: 5126, count: 5151 },
            { bufferView, byteOffset: 12, type: 'VEC2', componentType: 5126, count: 5151 },
            { bufferView: view('indices', 30000, 2, 'TRIANGLES'), type: 'SCALAR', componentType: 5123, count: 30000 });
        addNode({ attributes: { POSITION: pos, TEXCOORD_0: pos + 1 }, indices: pos + 2, material: 0 },
            { translation: [i % 10 * 100, 0, Math.floor(i / 10) * 50] });
    }
    // 自带低模仍是独立的三角网格，不通过实时减面生成。
    const proxy = json.accessors.length;
    const plane = new Float32Array([0, 0, 0, 0, 0, 50, 100, 0, 0, 100, 0, 0, 0, 0, 50, 100, 0, 50]);
    const bufferView = json.bufferViews.push(append(Buffer.from(plane.buffer))) - 1;
    json.accessors.push({ bufferView, type: 'VEC3', componentType: 5126, count: 6 });
    for (const node of json.nodes) node.extras = { pivotProxyMesh: json.meshes.length };
    json.meshes.push({ primitives: [{ attributes: { POSITION: proxy } }] });
    change(json);
    return finish();
}

function campus() {
    const { json, append, addNode, finish } = build(instanceName);
    const positions = new Float32Array([-3, 0, -3, 3, 0, -3, 3, 0, 3, -3, 0, 3, -3, 18, -3, 3, 18, -3, 3, 18, 3, -3, 18, 3]);
    const indices = new Uint16Array([0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6, 0, 4, 5, 0, 5, 1,
        1, 5, 6, 1, 6, 2, 2, 6, 7, 2, 7, 3, 3, 7, 4, 3, 4, 0]);
    const translations = new Float32Array(Array.from({ length: 1024 }, (_, i) => [i % 32 * 12, 0, Math.floor(i / 32) * 12]).flat());
    for (const array of [positions, indices, translations]) json.bufferViews.push(append(Buffer.from(array.buffer)));
    json.accessors = [{ bufferView: 0, type: 'VEC3', componentType: 5126, count: 8 },
        { bufferView: 1, type: 'SCALAR', componentType: 5123, count: 36 },
        { bufferView: 2, type: 'VEC3', componentType: 5126, count: 1024 },
        { bufferView: 1, type: 'SCALAR', componentType: 5123, count: 6 }];
    const primitive = { attributes: { POSITION: 0 }, indices: 1 };
    addNode(primitive, { extensions: { [instanceName]: { attributes: { TRANSLATION: 2 } } } });
    addNode(primitive, { translation: [186, 0, 186], scale: [2, 5, 2], extras: { pivotProxyMesh: 2 } });
    json.meshes.push({ primitives: [{ ...primitive, indices: 3 }] });
    return finish();
}

const building = { shape: 'cube', dimensions: [48, 32, 3],
    parts: Array.from({ length: 12 }, (_, i) => ({ shape: 'cube', dimensions: [40, 24, 3], location: [0, 0, 3 * (i + 1)] })) };

function proxy() {
    const data = new Float32Array([-1, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 1, 0, 0.5, 1]);
    return pack({ asset: { version: '2.0' }, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 } }] }], buffers: [{ byteLength: data.byteLength }],
        bufferViews: [{ buffer: 0, byteLength: 36 }, { buffer: 0, byteLength: 24, byteOffset: 36 }],
        accessors: [{ bufferView: 0, count: 3, type: 'VEC3', componentType: 5126, min: [-1, 0, 0], max: [1, 2, 0] },
            { bufferView: 1, count: 3, type: 'VEC2', componentType: 5126 }] }, Buffer.from(data.buffer));
}

module.exports = { draco, textured, campus, building, pack, proxy };
