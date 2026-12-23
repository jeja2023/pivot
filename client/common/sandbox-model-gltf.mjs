import { check, count, has, checkBudget, localOnly } from './sandbox-model-budget.mjs';
import { components, widths, meshopt, draco, instances, checkRatio, meshoptSource, decodeMeshopt, decodeDraco } from './sandbox-model-codecs.mjs';

const decoder = new TextDecoder('utf-8', { fatal: true });
const unlit = 'KHR_materials_unlit';
const unsupported = '仅支持白名单内的静态模型，请移除未知扩展、脚本、骨骼和动画。';
const indexOf = (array, index) => count(index) && index < array.length;
const vector = (array, n) => Array.isArray(array) && array.length === n && array.every(x => Number.isFinite(x) && Math.abs(x) <= 1e12);
const width = accessor => widths[accessor.type] * components[accessor.componentType].BYTES_PER_ELEMENT;
function fromUri(uri, pattern) {
    check(typeof uri === 'string' && pattern.test(uri), localOnly);
    const raw = atob(uri.slice(uri.indexOf(',') + 1));
    const data = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i);
    return data;
}
function unpack(bytes, binary) {
    if (!binary) return { json: JSON.parse(decoder.decode(bytes)) };
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const field = offset => view.getUint32(offset, true);
    check(bytes.length >= 28 && field(0) === 0x46546c67 && field(4) === 2 && field(8) === bytes.length);
    const end = 20 + field(12);
    check(field(16) === 0x4e4f534a && end % 4 === 0 && end + 8 <= bytes.length);
    check(field(end + 4) === 0x004e4942 && end + 8 + field(end) === bytes.length && field(end) % 4 === 0);
    return { json: JSON.parse(decoder.decode(bytes.subarray(20, end))), bin: bytes.subarray(end + 8) };
}

function structure(json, binary, flags, limits) {
    const collections = { scenes: limits.scenes, nodes: limits.nodes, meshes: limits.meshes, buffers: 2,
        bufferViews: limits.views, accessors: limits.accessors, images: limits.images,
        textures: limits.textures, materials: limits.materials, samplers: limits.textures };
    for (const [key, max] of Object.entries(collections)) {
        if (['images', 'textures', 'materials', 'samplers'].includes(key) && json[key] === undefined) json[key] = [];
        check(Array.isArray(json[key]) && json[key].length <= max);
    }
    check(json.asset?.version === '2.0' && indexOf(json.scenes, json.scene ?? 0) && json.buffers.length);
    for (const key of ['skins', 'animations']) check(json[key] === undefined || Array.isArray(json[key]) && !json[key].length, unsupported);
    const allowed = new Set([unlit, instances]);
    if (flags.compression && binary) { allowed.add(meshopt); allowed.add(draco); }
    for (const key of ['extensionsUsed', 'extensionsRequired']) {
        if (json[key] === undefined) continue;
        check(Array.isArray(json[key]) && json[key].length <= allowed.size && json[key].every(name => allowed.has(name)), unsupported);
    }
    const sites = new Map();
    for (const item of [...json.bufferViews, ...json.buffers.slice(1)]) sites.set(item, meshopt);
    for (const material of json.materials) sites.set(material, unlit);
    for (const node of json.nodes) sites.set(node, instances);
    let total = 0;
    for (const mesh of json.meshes) {
        check(Array.isArray(mesh.primitives) && mesh.primitives.length && mesh.primitives.length <= 4096 && !mesh.weights);
        check((total += mesh.primitives.length) <= limits.primitives);
        for (const primitive of mesh.primitives) sites.set(primitive, draco);
    }
    const resources = new Set([json.buffers[0], ...json.images]);
    function walk(item, depth) {
        if (!item || typeof item !== 'object') return;
        check(depth <= 32);
        if (has(item, 'uri')) check(resources.has(item), localOnly);
        if (has(item, 'extensions')) {
            const name = sites.get(item);
            check(name && allowed.has(name) && json.extensionsUsed?.includes(name) && item.extensions?.[name]
                && Object.keys(item.extensions).length === 1, unsupported);
        }
        for (const [key, value] of Object.entries(item)) {
            check(!['__proto__', 'constructor', 'prototype', 'script', 'pivotDetail', 'vertexShader', 'fragmentShader', 'onBeforeCompile'].includes(key), unsupported);
            walk(value, depth + 1);
        }
    }
    walk(json, 0);
    return total;
}

// 在解码图片前读取真实尺寸。禁止仅按压缩后的字节数估算纹理开销。
export function imageBytes(bytes, mime, limits) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    let w, h;
    if (mime === 'image/png') {
        check(bytes.length >= 33 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a
            && view.getUint32(8) === 13 && view.getUint32(12) === 0x49484452);
        w = view.getUint32(16);
        h = view.getUint32(20);
    } else {
        check(mime === 'image/jpeg' && bytes.length > 10 && view.getUint16(0) === 0xffd8);
        for (let i = 2; i + 9 <= bytes.length;) {
            check(bytes[i++] === 0xff);
            while (bytes[i] === 0xff) i++;
            const marker = bytes[i++];
            const length = view.getUint16(i);
            check(length >= 2 && i + length <= bytes.length);
            if ([192, 193, 194].includes(marker)) {
                h = view.getUint16(i + 3);
                w = view.getUint16(i + 5);
                break;
            }
            i += length;
        }
    }
    check(w && h && w <= limits.imageSide && h <= limits.imageSide, '贴图尺寸无效或过大，请缩小贴图后重试。');
    return Math.ceil(w * h * 4 * 4 / 3);
}

function textures(json, views, limits) {
    const sizes = json.images.map(image => {
        if (image.uri !== undefined) {
            const bytes = fromUri(image.uri, /^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/);
            const mime = image.uri.split(';', 1)[0].slice(5);
            check(image.bufferView === undefined && (!image.mimeType || image.mimeType === mime));
            return imageBytes(bytes, mime, limits);
        }
        check(indexOf(views, image.bufferView) && views[image.bufferView], localOnly);
        return imageBytes(views[image.bufferView], image.mimeType, limits);
    });
    let textureBytes = sizes.reduce((sum, n) => sum + n, 0);
    for (const texture of json.textures) {
        check(indexOf(sizes, texture.source) && (texture.sampler === undefined || indexOf(json.samplers, texture.sampler)));
        textureBytes += sizes[texture.source];
    }
    for (const mat of json.materials) {
        const pbr = mat.pbrMetallicRoughness || {};
        for (const slot of [pbr.baseColorTexture, pbr.metallicRoughnessTexture, mat.emissiveTexture, mat.normalTexture, mat.occlusionTexture]) {
            if (slot !== undefined) check(indexOf(json.textures, slot.index) && (slot.texCoord === undefined || [0, 1, 2, 3].includes(slot.texCoord)));
        }
        if (pbr.baseColorFactor !== undefined) check(vector(pbr.baseColorFactor, 4));
        if (mat.emissiveFactor !== undefined) check(vector(mat.emissiveFactor, 3));
        for (const value of [pbr.metallicFactor, pbr.roughnessFactor, mat.alphaCutoff]) {
            if (value !== undefined) check(Number.isFinite(value) && value >= 0 && value <= 1);
        }
    }
    return textureBytes;
}

function geometryPlan(json, views, stats, limits) {
    const encoded = new Set(), dracoJobs = [];
    let attributes = 0;
    for (const a of json.accessors) {
        check(typeof a.type === 'string' && has(widths, a.type) && count(a.componentType) && has(components, a.componentType) && !a.sparse);
        check(count(a.count) && a.count && a.count <= limits.vertices && count(a.byteOffset ?? 0));
        const size = width(a), start = a.byteOffset ?? 0;
        check((attributes += size * a.count) <= limits.decoded, '解码缓冲区过大，请简化网格。');
        if (a.bufferView === undefined) continue;
        check(indexOf(views, a.bufferView));
        const range = json.bufferViews[a.bufferView];
        const stride = range.byteStride ?? size;
        check(stride >= size && start % components[a.componentType].BYTES_PER_ELEMENT === 0
            && start + (a.count - 1) * stride + size <= range.byteLength);
    }
    const meshes = json.meshes.map(mesh => {
        let triangles = 0, vertices = 0;
        for (const p of mesh.primitives) {
            check((p.mode ?? 4) === 4 && !p.targets && indexOf(json.accessors, p.attributes?.POSITION));
            check(p.material === undefined || indexOf(json.materials, p.material));
            const position = json.accessors[p.attributes.POSITION];
            check(position.type === 'VEC3' && position.componentType === 5126 && !position.normalized);
            for (const [key, index] of Object.entries(p.attributes)) {
                check(/^(POSITION|NORMAL|TANGENT|TEXCOORD_[0-3]|COLOR_0)$/.test(key) && indexOf(json.accessors, index));
                const a = json.accessors[index];
                check(a.count === position.count && (key === 'COLOR_0' ? ['VEC3', 'VEC4'].includes(a.type)
                    : a.type === (key.startsWith('TEXCOORD') ? 'VEC2' : key === 'TANGENT' ? 'VEC4' : 'VEC3')));
            }
            if (p.indices !== undefined) check(indexOf(json.accessors, p.indices));
            const index = json.accessors[p.indices];
            if (index) check(index.type === 'SCALAR' && [5121, 5123, 5125].includes(index.componentType)
                && !index.normalized && !json.bufferViews[index.bufferView]?.byteStride);
            const n = index?.count ?? position.count;
            check(n % 3 === 0);
            triangles += n / 3;
            vertices += position.count;
            const ext = p.extensions?.[draco];
            if (ext) {
                check(index && indexOf(views, ext.bufferView) && views[ext.bufferView] && count(ext.attributes?.POSITION));
                const indices = [p.indices];
                for (const [key, id] of Object.entries(ext.attributes)) {
                    check(count(id) && has(p.attributes, key));
                    indices.push(p.attributes[key]);
                }
                let bytes = 0;
                for (const i of indices) {
                    const a = json.accessors[i];
                    check(!encoded.has(i) && a.bufferView === undefined && !a.byteOffset);
                    encoded.add(i);
                    bytes += width(a) * a.count;
                }
                checkRatio(bytes, views[ext.bufferView].length, limits);
                stats.decoded += bytes;
                dracoJobs.push([views[ext.bufferView], p]);
            }
        }
        stats.triangles += triangles;
        stats.vertices += vertices;
        return { triangles, vertices, draws: mesh.primitives.length };
    });
    json.accessors.forEach((a, i) => check(a.bufferView !== undefined || encoded.has(i)));
    checkBudget(stats, limits);
    let triangles = 0, vertices = 0, draws = 0;
    const visited = new Set();
    function visit(index, depth) {
        check(indexOf(json.nodes, index) && depth <= limits.depth && !visited.has(index));
        visited.add(index);
        const node = json.nodes[index];
        check(node.skin === undefined && node.weights === undefined && node.camera === undefined);
        if (node.matrix !== undefined) check(node.translation === undefined && node.scale === undefined && node.rotation === undefined);
        if (node.rotation !== undefined) check(vector(node.rotation, 4) && Math.abs(Math.hypot(...node.rotation) - 1) < 0.001);
        if (node.matrix !== undefined) check(vector(node.matrix, 16) && node.matrix[3] === 0 && node.matrix[7] === 0
            && node.matrix[11] === 0 && node.matrix[15] === 1);
        for (const [key, size] of [['matrix', 16], ['translation', 3], ['rotation', 4], ['scale', 3]]) {
            if (node[key] !== undefined) check(vector(node[key], size));
        }
        let copies = 1;
        const ext = node.extensions?.[instances];
        if (ext) {
            check(indexOf(meshes, node.mesh) && ext.attributes && Object.keys(ext.attributes).length > 0);
            copies = null;
            for (const [key, value] of Object.entries(ext.attributes)) {
                check(['TRANSLATION', 'ROTATION', 'SCALE'].includes(key) && indexOf(json.accessors, value));
                const a = json.accessors[value];
                copies ??= a.count;
                check(a.type === (key === 'ROTATION' ? 'VEC4' : 'VEC3') && a.componentType === 5126 && copies === a.count);
            }
            stats.instanceBytes += 64 * copies * meshes[node.mesh].draws;
        }
        if (node.mesh !== undefined) {
            check(indexOf(meshes, node.mesh));
            const mesh = meshes[node.mesh];
            const proxy = node.extras?.pivotProxyMesh;
            if (proxy !== undefined) {
                check(!ext && indexOf(meshes, proxy) && meshes[proxy].triangles < mesh.triangles && !node.children?.length);
                draws += meshes[proxy].draws;
            }
            triangles += copies * mesh.triangles;
            vertices += copies * mesh.vertices;
            draws += mesh.draws;
        }
        if (node.children !== undefined) check(Array.isArray(node.children));
        for (const child of node.children || []) visit(child, depth + 1);
    }
    for (const scene of json.scenes) {
        check(Array.isArray(scene.nodes));
        const before = triangles;
        for (const node of scene.nodes) visit(node, 0);
        if (scene === json.scenes[json.scene ?? 0]) check(triangles > before);
    }
    // 原始资源及各实例分别受硬限制，展示统计以可绘制场景计数。
    const uniqueTriangles = stats.triangles;
    stats.triangles = triangles;
    stats.vertices = Math.max(vertices, stats.vertices);
    stats.primitives = Math.max(draws, stats.primitives);
    stats.decoded = Math.max(stats.decoded, attributes);
    // 缓冲区、显存副本、法线补全、实例矩阵和按需空间索引均计入峰值估算。
    stats.memory = stats.encoded + stats.decoded * 2 + stats.textureBytes + stats.instanceBytes * 2
        + stats.vertices * 12 + Math.max(uniqueTriangles, triangles) * 32;
    checkBudget(stats, limits);
    return dracoJobs;
}

async function verifyDecoded(json, views, pause) {
    const maxima = [];
    for (const a of json.accessors) {
        const bytes = views[a.bufferView];
        const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
        const step = json.bufferViews[a.bufferView].byteStride ?? width(a);
        const size = components[a.componentType].BYTES_PER_ELEMENT;
        let offset = a.byteOffset ?? 0, max = 0;
        const min3 = [Infinity, Infinity, Infinity], max3 = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < a.count; i++, offset += step) {
            if (!(i % 32768)) await pause();
            if (a.type === 'SCALAR') {
                const n = size === 1 ? data.getUint8(offset) : size === 2 ? data.getUint16(offset, true) : data.getUint32(offset, true);
                if (n > max) max = n;
            } else if (a.componentType === 5126) {
                for (let j = 0; j < widths[a.type]; j++) {
                    const x = data.getFloat32(offset + j * 4, true);
                    check(Number.isFinite(x) && Math.abs(x) <= 1e12);
                    if (a.type === 'VEC3') {
                        min3[j] = Math.min(min3[j], x);
                        max3[j] = Math.max(max3[j], x);
                    }
                }
            }
        }
        if (a.type === 'VEC3' && a.componentType === 5126) { a.min = min3; a.max = max3; }
        maxima.push(max);
    }
    const bounds = [];
    for (const mesh of json.meshes) for (const p of mesh.primitives) {
        const pos = json.accessors[p.attributes.POSITION];
        if (p.indices !== undefined) check(maxima[p.indices] < pos.count, '模型的面索引无效，请检查原文件。');
        const extent = Math.hypot(...pos.max.map((value, i) => value - pos.min[i]));
        check(extent > 0 && extent <= 1e12, '包围盒无效，请检查网格尺寸。');
    }
    // 在宿主和查看器中复核相同的世界坐标包围盒，包含父节点缩放与显式实例。
    const axes = [0, 1, 2];
    function union(box, other) {
        if (!other) return box;
        if (!box) return { min: [...other.min], max: [...other.max] };
        for (const i of axes) {
            box.min[i] = Math.min(box.min[i], other.min[i]);
            box.max[i] = Math.max(box.max[i], other.max[i]);
        }
        return box;
    }
    function transform(box, { matrix, translation = [0, 0, 0], rotation = [0, 0, 0, 1], scale = [1, 1, 1] }) {
        if (!box) return null;
        const [x, y, z, w] = rotation;
        const m = matrix || [
            1 - 2 * (y*y + z*z), 2 * (x*y + z*w), 2 * (x*z - y*w), 0,
            2 * (x*y - z*w), 1 - 2 * (x*x + z*z), 2 * (y*z + x*w), 0,
            2 * (x*z + y*w), 2 * (y*z - x*w), 1 - 2 * (x*x + y*y), 0,
            ...translation, 1
        ];
        const min = m.slice(12, 15), max = min.slice();
        for (const i of axes) for (const j of axes) {
            const k = m[4 * j + i] * scale[j];
            min[i] += k * (k < 0 ? box.max[j] : box.min[j]);
            max[i] += k * (k < 0 ? box.min[j] : box.max[j]);
        }
        check(vector(min, 3) && vector(max, 3), '世界坐标超出范围，请缩小模型或调整位置。');
        return { min, max };
    }
    for (const mesh of json.meshes) {
        let box = null;
        for (const primitive of mesh.primitives) box = union(box, json.accessors[primitive.attributes.POSITION]);
        bounds.push(box);
    }
    async function visit(index) {
        const node = json.nodes[index];
        const base = bounds[node.mesh];
        let box = union(null, base);
        const attrs = node.extensions?.[instances]?.attributes;
        if (attrs) {
            box = null;
            const readers = Object.entries(attrs).map(([key, id]) => {
                const a = json.accessors[id], bytes = views[a.bufferView];
                const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
                const stride = json.bufferViews[a.bufferView].byteStride ?? width(a);
                return { key: key.toLowerCase(), count: a.count, get(i) {
                    const offset = i * stride + (a.byteOffset ?? 0);
                    return Array.from({ length: widths[a.type] }, (_, j) => data.getFloat32(offset + j * 4, true));
                } };
            });
            for (let i = 0; i < readers[0].count; i++) {
                if (i % 4096 === 0) await pause();
                const spec = {};
                for (const reader of readers) spec[reader.key] = reader.get(i);
                if (spec.rotation) check(Math.abs(Math.hypot(...spec.rotation) - 1) < 0.001);
                box = union(box, transform(base, spec));
            }
        }
        for (const child of node.children || []) box = union(box, await visit(child));
        return transform(box, node);
    }
    for (const scene of json.scenes) {
        let box = null;
        for (const id of scene.nodes) box = union(box, await visit(id));
        if (!box) continue;
        const extent = Math.hypot(...axes.map(i => box.max[i] - box.min[i]));
        check(extent > 0 && extent <= 1e12, '场景包围盒无效，请检查变换与网格尺寸。');
    }
}

export async function inspectGltf(bytes, binary, { flags, limits, pause, progress }) {
    const { json, bin } = unpack(bytes, binary);
    const primitives = structure(json, binary, flags, limits);
    const [buffer, fallback] = json.buffers;
    check(count(buffer.byteLength) && buffer.byteLength > 0);
    if (binary) check(buffer.uri === undefined && bin.length >= buffer.byteLength && bin.length - buffer.byteLength <= 3, localOnly);
    else check(!fallback);
    const payload = binary ? bin.subarray(0, buffer.byteLength)
        : fromUri(buffer.uri, /^data:application\/(?:octet-stream|gltf-buffer);base64,[A-Za-z0-9+/]+={0,2}$/);
    check(payload.length === buffer.byteLength);
    if (fallback) check(count(fallback.byteLength) && fallback.byteLength <= limits.decoded
        && json.extensionsRequired?.includes(meshopt) && fallback.uri === undefined);
    const stats = { encoded: bytes.length, decoded: 0, nodes: json.nodes.length, meshes: json.meshes.length,
        materials: json.materials.length, textures: json.textures.length, images: json.images.length,
        triangles: 0, vertices: 0, primitives, instanceBytes: 0 };
    const jobs = [];
    const views = json.bufferViews.map((item, index) => {
        const start = item.byteOffset ?? 0;
        check(count(start) && count(item.byteLength) && item.byteLength > 0 && indexOf(json.buffers, item.buffer)
            && start + item.byteLength <= json.buffers[item.buffer].byteLength);
        check(item.byteStride === undefined || (count(item.byteStride) && item.byteStride >= 4 && item.byteStride <= 252 && item.byteStride % 4 === 0));
        stats.decoded += item.byteLength;
        if (item.extensions?.[meshopt]) {
            jobs.push([item, index, meshoptSource(item, payload, limits)]);
            return null;
        }
        check(item.buffer === 0);
        return payload.subarray(start, start + item.byteLength);
    });
    checkBudget(stats, limits);
    stats.textureBytes = textures(json, views, limits);
    const dracoJobs = geometryPlan(json, views, stats, limits);
    const total = jobs.length + dracoJobs.length;
    if (total) checkRatio(stats.decoded, payload.length, limits);
    let done = 0;
    progress(1, 0, stats);
    await pause(true);
    for (const [item, index, source] of jobs) {
        views[index] = await decodeMeshopt(item, source);
        progress(1, ++done / total);
        await pause();
    }
    for (const [source, primitive] of dracoJobs) {
        await decodeDraco(source, primitive, json, views);
        progress(1, ++done / total);
        await pause();
    }
    await verifyDecoded(json, views, pause);
    // 加载器只接收已验证的内存视图，不再解析任何压缩扩展或资源路径。
    for (const key of ['extensionsRequired', 'extensionsUsed']) {
        if (json[key]) json[key] = json[key].filter(name => name !== draco && name !== meshopt);
    }
    for (const view of json.bufferViews) { view.buffer = 0; view.byteOffset = 0; }
    json.buffers = [{ byteLength: stats.decoded }];
    return { json, views, stats };
}
