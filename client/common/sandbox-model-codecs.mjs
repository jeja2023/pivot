import { check, count, has } from './sandbox-model-budget.mjs';

export const draco = 'KHR_draco_mesh_compression';
export const meshopt = 'EXT_meshopt_compression';
export const instances = 'EXT_mesh_gpu_instancing';
export const components = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
export const widths = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const decodeError = '解码失败，请重新导出静态 GLB 或使用未压缩模型。';
let modulePromise;

export function checkRatio(length, encoded, limits) {
    check(count(length) && length > 0 && count(encoded) && encoded > 0 && length <= encoded * limits.ratio,
        '压缩比异常，请降低压缩率或分拆模型后重试。');
}

export function meshoptSource(item, payload, limits) {
    const { buffer, byteOffset = 0, byteLength, byteStride, count: n, mode, filter = 'NONE' } = item.extensions[meshopt];
    check(buffer === 0 && count(byteOffset) && count(byteLength) && byteOffset + byteLength <= payload.length);
    check(count(n) && count(byteStride) && n * byteStride === item.byteLength && n <= limits.vertices);
    check(item.byteStride === undefined || item.byteStride === byteStride);
    if (mode === 'ATTRIBUTES') {
        check(byteStride > 0 && byteStride <= 256 && byteStride % 4 === 0);
        check(filter === 'NONE' || (filter === 'OCTAHEDRAL' && [4, 8].includes(byteStride))
            || (filter === 'QUATERNION' && byteStride === 8) || filter === 'EXPONENTIAL');
    } else check((mode === 'TRIANGLES' && n % 3 === 0 || mode === 'INDICES') && [2, 4].includes(byteStride) && filter === 'NONE');
    checkRatio(item.byteLength, byteLength, limits);
    return payload.subarray(byteOffset, byteOffset + byteLength);
}

export async function decodeMeshopt(item, source) {
    const { MeshoptDecoder } = await import('./vendor/sandbox/model-codecs/meshopt.mjs');
    check(MeshoptDecoder.supported, '当前内核不支持解码，请升级浏览器或导入未压缩模型。');
    await MeshoptDecoder.ready;
    const { count: n, byteStride, mode, filter } = item.extensions[meshopt];
    const bytes = new Uint8Array(item.byteLength);
    MeshoptDecoder.decodeGltfBuffer(bytes, n, byteStride, source, mode, filter);
    delete item.extensions;
    return bytes;
}

function extract(api, decoder, mesh, accessor, id) {
    const Type = components[accessor.componentType];
    const length = accessor.count * widths[accessor.type];
    const isIndex = id === undefined;
    const bytes = length * (isIndex ? 4 : Type.BYTES_PER_ELEMENT);
    const ptr = api._malloc(bytes);
    check(ptr, decodeError);
    try {
        if (isIndex) {
            check(decoder.GetTrianglesUInt32Array(mesh, bytes, ptr), decodeError);
            const data = new Uint32Array(api.HEAPU8.buffer, ptr, length);
            // 先校验 32 位索引再窄化，不能让溢出截断掩盖越界。
            const max = Math.min(mesh.num_points(), 2 ** (8 * Type.BYTES_PER_ELEMENT));
            check(!data.some(value => value >= max));
            return new Uint8Array(new Type(data).buffer);
        }
        const attribute = decoder.GetAttributeByUniqueId(mesh, id);
        check(attribute?.ptr && attribute.num_components() === widths[accessor.type], decodeError);
        const type = { 5120: api.DT_INT8, 5121: api.DT_UINT8, 5122: api.DT_INT16,
            5123: api.DT_UINT16, 5125: api.DT_UINT32, 5126: api.DT_FLOAT32 }[accessor.componentType];
        check(decoder.GetAttributeDataArrayForAllPoints(mesh, attribute, type, bytes, ptr), decodeError);
        return api.HEAPU8.slice(ptr, ptr + bytes);
    } finally { api._free(ptr); }
}

export async function decodeDraco(source, primitive, json, views) {
    const { createDecoder } = await import('./vendor/sandbox/model-codecs/draco.mjs');
    const api = await (modulePromise ||= createDecoder());
    const decoder = new api.Decoder();
    const mesh = new api.Mesh();
    const input = new api.DecoderBuffer();
    try {
        input.Init(new Int8Array(source.buffer, source.byteOffset, source.length), source.length);
        check(decoder.GetEncodedGeometryType(input) === api.TRIANGULAR_MESH, decodeError);
        const status = decoder.DecodeBufferToMesh(input, mesh);
        check(status.ok() && mesh.ptr && mesh.num_points() === json.accessors[primitive.attributes.POSITION].count
            && mesh.num_faces() * 3 === json.accessors[primitive.indices].count, decodeError);
        const ids = primitive.extensions[draco].attributes;
        const append = (index, id) => {
            const accessor = json.accessors[index];
            const bytes = extract(api, decoder, mesh, accessor, id);
            accessor.bufferView = views.length;
            accessor.byteOffset = 0;
            views.push(bytes);
            json.bufferViews.push({ buffer: 0, byteLength: bytes.length });
        };
        for (const [key, id] of Object.entries(ids)) {
            check(count(id) && has(primitive.attributes, key));
            append(primitive.attributes[key], id);
        }
        append(primitive.indices);
        delete primitive.extensions;
    } catch (error) {
        modulePromise = null;
        throw error;
    } finally {
        api.destroy(input);
        api.destroy(decoder);
        api.destroy(mesh);
    }
}
