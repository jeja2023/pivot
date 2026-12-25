/* 对话离线沙箱导出的静态三维模型本地校验（GLB、glTF、OBJ、STL、PLY、USDZ），不加载外部资源或压缩解码器。 */
const decoder = new TextDecoder('utf-8', { fatal: true });
const MiB = 1024 * 1024;
const LIMIT_BYTES = 16 * MiB;
const LIMITS = Object.freeze({
    encoded: LIMIT_BYTES,
    decoded: 64 * MiB,
    memory: 192 * MiB,
    vertices: 300000,
    triangles: 300000,
    nodes: 5000,
    meshes: 5000,
    primitives: 10000,
    materials: 1024,
    textures: 128,
    images: 64,
    imageSide: 8192,
    accessors: 20000,
    views: 20000,
    scenes: 256,
    depth: 128
});
const MIME_TYPES = Object.freeze({
    glb: ['model/gltf-binary'],
    gltf: ['model/gltf+json', 'application/json', 'text/plain'],
    stl: ['model/stl', 'application/sla', 'application/vnd.ms-pki.stl', 'text/plain'],
    obj: ['model/obj', 'text/plain', 'application/x-tgif'],
    ply: ['model/ply', 'text/plain'],
    usdz: ['model/vnd.usdz+zip', 'application/zip']
});
const COMPONENTS = {
    5120: Int8Array, 5121: Uint8Array, 5122: Int16Array,
    5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array
};
const WIDTHS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const UNLIT_EXT = 'KHR_materials_unlit';
const INSTANCING_EXT = 'EXT_mesh_gpu_instancing';
const BUDGET_KEYS = ['encoded', 'decoded', 'memory', 'nodes', 'meshes', 'materials', 'textures', 'images', 'vertices', 'triangles', 'primitives'];

const localOnly = '请使用资源内嵌的单文件模型，不能加载外部材质、贴图或缓冲区。';
const invalid = '模型内容无效或结构过于复杂，请使用较小的静态三角网格。';
const unsupported = '仅支持白名单内的静态模型，请移除未知扩展、压缩网格、脚本、骨骼和动画。';

const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const count = value => Number.isSafeInteger(value) && value >= 0;
const indexOf = (array, index) => count(index) && index < array.length;
const finiteNumber = value => Number.isFinite(Number(value)) && Math.abs(Number(value)) <= 1e12;
const numericTokens = values => values.every(value => /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(value) && finiteNumber(value));
const vector = (array, n) => Array.isArray(array) && array.length === n && array.every(x => Number.isFinite(x) && Math.abs(x) <= 1e12);
const accessorWidth = accessor => WIDTHS[accessor.type] * COMPONENTS[accessor.componentType].BYTES_PER_ELEMENT;

function check(condition, message = invalid) {
    if (!condition) throw new Error(message);
}

function checkBudget(stats) {
    for (const key of BUDGET_KEYS) {
        const value = stats[key] || 0;
        check(count(value) && value <= LIMITS[key]);
    }
}

function abortIfNeeded(signal) {
    if (signal && signal.aborted) throw new DOMException('已取消校验。', 'AbortError');
}

function createScheduler(signal) {
    let last = performance.now();
    return async (force = false) => {
        abortIfNeeded(signal);
        if (force || performance.now() - last > 8) {
            await new Promise(resolve => setTimeout(resolve, 0));
            abortIfNeeded(signal);
            last = performance.now();
        }
    };
}

// 限制单行和行数，避免畸形文本在拆分时产生大量临时数组。
function splitLines(text, maxRows) {
    let start = 0;
    let rows = 0;
    for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) !== 10) continue;
        check(++rows <= maxRows && i - start < 65536);
        start = i + 1;
    }
    check(text.length - start < 65536);
    return text.split('\n');
}

function validateObj(bytes, stats) {
    const text = decoder.decode(bytes);
    const counts = [0, 0, 0];
    let faces = 0;
    let groups = 0;
    let materials = 0;
    let objects = 0;
    for (const row of splitLines(text, LIMITS.vertices * 3 + LIMITS.triangles + 10000)) {
        check(row.length < 65536 && !/[\0<>]/.test(row));
        const line = row.split('#', 1)[0].trim();
        if (!line) continue;
        const [op, ...args] = line.split(/\s+/);
        const type = ['v', 'vt', 'vn'].indexOf(op);
        if (type !== -1) {
            check(++counts[type] <= LIMITS.vertices && numericTokens(args));
            check(type === 0 ? [3, 4, 6].includes(args.length) : type === 1 ? [2, 3].includes(args.length) : args.length === 3);
        } else if (op === 'f') {
            faces += args.length - 2;
            check(args.length >= 3 && faces <= LIMITS.triangles);
            for (const vertex of args) {
                check(/^-?\d+(?:\/(?:-?\d+)?(?:\/-?\d+)?)?$/.test(vertex));
                vertex.split('/').forEach((value, i) => {
                    if (value) check(Number(value) !== 0 && Math.abs(Number(value)) <= counts[i]);
                });
            }
        } else {
            if (op === 'usemtl') materials++;
            if (op === 'g' || op === 'o') objects++;
            check(['o', 'g', 'usemtl', 's'].includes(op) && ++groups <= 10000, op === 'mtllib' ? localOnly : invalid);
        }
    }
    check(faces > 0);
    stats.triangles = faces;
    stats.vertices = Math.max(counts[0], faces * 3);
    stats.meshes = stats.nodes = Math.max(objects, 1);
    stats.materials = Math.max(1, materials);
}

function validateStl(bytes, view, stats) {
    const faces = bytes.length >= 84 ? view.getUint32(80, true) : 0;
    if (faces && 84 + faces * 50 === bytes.length) {
        check(faces <= LIMITS.triangles);
        stats.triangles = faces;
        for (let offset = 84; offset < bytes.length; offset += 50) {
            for (let i = 0; i < 48; i += 4) check(finiteNumber(view.getFloat32(offset + i, true)));
        }
        return;
    }
    const rows = splitLines(decoder.decode(bytes).trim(), LIMITS.triangles * 7 + 2)
        .map(line => line.trim())
        .filter(Boolean);
    check(/^solid(?: [^<>]*)?$/i.test(rows[0]) && /^endsolid(?: [^<>]*)?$/i.test(rows[rows.length - 1]));
    check(rows.length >= 9 && (rows.length - 2) % 7 === 0 && (rows.length - 2) / 7 <= LIMITS.triangles);
    stats.triangles = (rows.length - 2) / 7;
    for (let i = 1; i < rows.length - 1; i += 7) {
        check(rows[i + 1] === 'outer loop' && rows[i + 5] === 'endloop' && rows[i + 6] === 'endfacet');
        for (const j of [0, 2, 3, 4]) {
            const parts = rows[i + j].split(/\s+/);
            check(parts.slice(0, -3).join(' ') === (j ? 'vertex' : 'facet normal') && numericTokens(parts.slice(-3)));
        }
    }
}

function validatePly(bytes, view, stats) {
    const head = new TextDecoder().decode(bytes.subarray(0, 8192));
    const match = /^ply\r?\nformat (ascii|binary_little_endian|binary_big_endian) 1\.0\r?\n([\s\S]*?)end_header\r?\n/.exec(head);
    check(match && /^[\x09\x0a\x0d\x20-\x7e]+$/.test(match[0]));
    const fields = [];
    const types = { float: 'Float32', double: 'Float64', uchar: 'Uint8', int: 'Int32', uint: 'Uint32', short: 'Int16', ushort: 'Uint16' };
    let vertices = 0;
    let faces = 0;
    let list = false;
    for (const row of match[2].trim().split(/\r?\n/)) {
        const parts = row.split(/\s+/);
        if (parts[0] === 'comment') continue;
        if (/^element vertex \d+$/.test(row) && !vertices) vertices = Number(parts[2]);
        else if (/^element face \d+$/.test(row) && vertices && !faces) faces = Number(parts[2]);
        else if (/^property list uchar (?:u?int) vertex_(?:index|indices)$/.test(row) && faces) list = true;
        else {
            check(!faces && vertices && /^property \w+ \w+$/.test(row) && has(types, parts[1]));
            fields.push([types[parts[1]], parts[2]]);
        }
    }
    check(vertices && vertices <= LIMITS.vertices && faces && faces <= LIMITS.triangles && list && fields.length <= 32);
    check(fields.slice(0, 3).map(parts => parts[1]).join(' ') === 'x y z');
    stats.vertices = vertices;
    stats.triangles = faces;
    let offset = match[0].length;
    if (match[1] === 'ascii') {
        const rows = splitLines(decoder.decode(bytes.subarray(offset)).trim(), vertices + faces);
        check(rows.length === vertices + faces);
        rows.forEach((row, index) => {
            const parts = row.trim().split(/\s+/);
            check(index < vertices
                ? parts.length === fields.length && numericTokens(parts)
                : parts.length === 4 && parts[0] === '3' && parts.slice(1).every(v => /^\d+$/.test(v) && Number(v) < vertices));
        });
        return;
    }
    const little = match[1] === 'binary_little_endian';
    const sizes = fields.map(([type]) => Number(type.match(/\d+/)[0]) / 8);
    check(offset + vertices * sizes.reduce((a, b) => a + b, 0) + faces * 13 === bytes.length);
    for (let i = 0; i < vertices; i++) {
        for (let j = 0; j < fields.length; j++) {
            check(finiteNumber(view['get' + fields[j][0]](offset, little)));
            offset += sizes[j];
        }
    }
    for (let i = 0; i < faces; i++) {
        check(bytes[offset++] === 3);
        for (let j = 0; j < 3; j++, offset += 4) check(view.getUint32(offset, little) < vertices);
    }
}

// 在解码图片前读取真实尺寸，拒绝超大贴图导致的内存放大。
function imageBytes(bytes, mime) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    let w;
    let h;
    if (mime === 'image/png') {
        check(bytes.length >= 33 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a
            && view.getUint32(8) === 13 && view.getUint32(12) === 0x49484452);
        w = view.getUint32(16);
        h = view.getUint32(20);
    } else {
        check(mime === 'image/jpeg' && bytes.length > 10 && view.getUint16(0) === 0xffd8);
        for (let i = 2; i + 9 <= bytes.length;) {
            check(bytes[i++] === 0xff);
            while (i < bytes.length && bytes[i] === 0xff) i++;
            check(i + 3 <= bytes.length);
            const marker = bytes[i++];
            const length = view.getUint16(i);
            check(length >= 2 && i + length <= bytes.length);
            if ([192, 193, 194].includes(marker)) {
                check(i + 7 <= bytes.length);
                h = view.getUint16(i + 3);
                w = view.getUint16(i + 5);
                break;
            }
            i += length;
        }
    }
    check(w && h && w <= LIMITS.imageSide && h <= LIMITS.imageSide, '贴图尺寸无效或过大，请缩小贴图后重试。');
    return Math.ceil(w * h * 4 * 4 / 3);
}

// 仅接受本地导出器写入的未压缩 USDA 模型和随包图片，复用办公文件的 ZIP 目录边界检查。
function validateUsdz(bytes, directory, stats) {
    check(typeof directory === 'function');
    const entries = directory(bytes);
    check(entries && entries.has('model.usda') && entries.size > 1);
    let meshes = 0;
    for (const [name, entry] of entries) {
        check(entry.method === 0 && entry.bytes.byteOffset % 64 === 0);
        if (/^textures\/Texture_[\w-]+\.(?:png|jpe?g)$/.test(name)) {
            stats.images++;
            stats.textureBytes += imageBytes(entry.bytes, name.endsWith('png') ? 'image/png' : 'image/jpeg');
            continue;
        }
        check(/^(?:model|geometries\/Geometry_\d+|materials\/Material_\d+)\.usda$/.test(name));
        const text = decoder.decode(entry.bytes);
        check(text.startsWith('#usda 1.0') && /\bdef\s/.test(text));
        if (name.startsWith('geometries/')) {
            check(/\bdef Mesh\b/.test(text) && text.includes('faceVertexIndices') && text.includes('point3f[] points'));
            const faceMatch = /faceVertexCounts\s*=\s*\[([^\]]*)\]/.exec(text);
            const pointMatch = /point3f\[\] points\s*=\s*\[([^\]]*)\]/.exec(text);
            check(faceMatch && pointMatch && faceMatch[1].split(',').every(n => n.trim() === '3'));
            stats.triangles += faceMatch[1].split(',').length;
            stats.vertices += (pointMatch[1].match(/\(/g) || []).length;
            meshes++;
        }
        for (const match of text.matchAll(/@([^@]+)@/g)) {
            check(entries.has(match[1].replace(/^\.\//, '')), localOnly);
        }
    }
    stats.meshes = stats.nodes = meshes;
    check(meshes > 0);
}

function fromDataUri(uri, pattern) {
    check(typeof uri === 'string' && pattern.test(uri), localOnly);
    const raw = atob(uri.slice(uri.indexOf(',') + 1));
    const data = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i);
    return data;
}

function unpackGltf(bytes, binary) {
    if (!binary) return { json: JSON.parse(decoder.decode(bytes)) };
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const field = offset => view.getUint32(offset, true);
    check(bytes.length >= 28 && field(0) === 0x46546c67 && field(4) === 2 && field(8) === bytes.length);
    const end = 20 + field(12);
    check(field(16) === 0x4e4f534a && end % 4 === 0 && end + 8 <= bytes.length);
    check(field(end + 4) === 0x004e4942 && end + 8 + field(end) === bytes.length && field(end) % 4 === 0);
    return { json: JSON.parse(decoder.decode(bytes.subarray(20, end))), bin: bytes.subarray(end + 8) };
}

function validateGltfStructure(json) {
    const collections = {
        scenes: LIMITS.scenes, nodes: LIMITS.nodes, meshes: LIMITS.meshes, buffers: 1,
        bufferViews: LIMITS.views, accessors: LIMITS.accessors, images: LIMITS.images,
        textures: LIMITS.textures, materials: LIMITS.materials, samplers: LIMITS.textures
    };
    for (const [key, max] of Object.entries(collections)) {
        if (['images', 'textures', 'materials', 'samplers'].includes(key) && json[key] === undefined) json[key] = [];
        check(Array.isArray(json[key]) && json[key].length <= max);
    }
    check(json.asset && json.asset.version === '2.0' && indexOf(json.scenes, json.scene === undefined ? 0 : json.scene) && json.buffers.length === 1);
    for (const key of ['skins', 'animations']) {
        check(json[key] === undefined || (Array.isArray(json[key]) && !json[key].length), unsupported);
    }
    const allowed = new Set([UNLIT_EXT, INSTANCING_EXT]);
    for (const key of ['extensionsUsed', 'extensionsRequired']) {
        if (json[key] === undefined) continue;
        check(Array.isArray(json[key]) && json[key].length <= allowed.size && json[key].every(name => allowed.has(name)), unsupported);
    }
    const sites = new Map();
    for (const material of json.materials) sites.set(material, UNLIT_EXT);
    for (const node of json.nodes) sites.set(node, INSTANCING_EXT);
    let total = 0;
    for (const mesh of json.meshes) {
        check(Array.isArray(mesh.primitives) && mesh.primitives.length && mesh.primitives.length <= 4096 && !mesh.weights);
        check((total += mesh.primitives.length) <= LIMITS.primitives);
    }
    const resources = new Set([json.buffers[0], ...json.images]);
    function walk(item, depth) {
        if (!item || typeof item !== 'object') return;
        check(depth <= 32);
        if (has(item, 'uri')) check(resources.has(item), localOnly);
        if (has(item, 'extensions')) {
            const name = sites.get(item);
            check(name && allowed.has(name) && json.extensionsUsed && json.extensionsUsed.includes(name)
                && item.extensions && item.extensions[name] && Object.keys(item.extensions).length === 1, unsupported);
        }
        for (const [key, value] of Object.entries(item)) {
            check(!['__proto__', 'constructor', 'prototype', 'script', 'pivotDetail', 'vertexShader', 'fragmentShader', 'onBeforeCompile'].includes(key), unsupported);
            walk(value, depth + 1);
        }
    }
    walk(json, 0);
    return total;
}

function validateGltfTextures(json, views) {
    const sizes = json.images.map(image => {
        if (image.uri !== undefined) {
            const bytes = fromDataUri(image.uri, /^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/);
            const mime = image.uri.split(';', 1)[0].slice(5);
            check(image.bufferView === undefined && (!image.mimeType || image.mimeType === mime));
            return imageBytes(bytes, mime);
        }
        check(indexOf(views, image.bufferView) && views[image.bufferView], localOnly);
        return imageBytes(views[image.bufferView], image.mimeType);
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

function validateGltfGeometry(json, stats) {
    let attributes = 0;
    for (const a of json.accessors) {
        check(typeof a.type === 'string' && has(WIDTHS, a.type) && count(a.componentType) && has(COMPONENTS, a.componentType) && !a.sparse);
        check(count(a.count) && a.count && a.count <= LIMITS.vertices && count(a.byteOffset === undefined ? 0 : a.byteOffset));
        const size = accessorWidth(a);
        const start = a.byteOffset === undefined ? 0 : a.byteOffset;
        check((attributes += size * a.count) <= LIMITS.decoded, '解码缓冲区过大，请简化网格。');
        check(indexOf(json.bufferViews, a.bufferView));
        const range = json.bufferViews[a.bufferView];
        const stride = range.byteStride === undefined ? size : range.byteStride;
        check(stride >= size && start % COMPONENTS[a.componentType].BYTES_PER_ELEMENT === 0
            && start + (a.count - 1) * stride + size <= range.byteLength);
    }
    const meshes = json.meshes.map(mesh => {
        let triangles = 0;
        let vertices = 0;
        for (const p of mesh.primitives) {
            check((p.mode === undefined ? 4 : p.mode) === 4 && !p.targets && p.attributes && indexOf(json.accessors, p.attributes.POSITION));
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
            const index = p.indices === undefined ? undefined : json.accessors[p.indices];
            if (index) {
                check(index.type === 'SCALAR' && [5121, 5123, 5125].includes(index.componentType)
                    && !index.normalized && !json.bufferViews[index.bufferView].byteStride);
            }
            const n = index ? index.count : position.count;
            check(n % 3 === 0);
            triangles += n / 3;
            vertices += position.count;
        }
        stats.triangles += triangles;
        stats.vertices += vertices;
        return { triangles, vertices, draws: mesh.primitives.length };
    });
    checkBudget(stats);
    let triangles = 0;
    let vertices = 0;
    let draws = 0;
    const visited = new Set();
    function visit(index, depth) {
        check(indexOf(json.nodes, index) && depth <= LIMITS.depth && !visited.has(index));
        visited.add(index);
        const node = json.nodes[index];
        check(node.skin === undefined && node.weights === undefined && node.camera === undefined);
        if (node.matrix !== undefined) check(node.translation === undefined && node.scale === undefined && node.rotation === undefined);
        if (node.rotation !== undefined) check(vector(node.rotation, 4) && Math.abs(Math.hypot(...node.rotation) - 1) < 0.001);
        if (node.matrix !== undefined) {
            check(vector(node.matrix, 16) && node.matrix[3] === 0 && node.matrix[7] === 0 && node.matrix[11] === 0 && node.matrix[15] === 1);
        }
        for (const [key, size] of [['matrix', 16], ['translation', 3], ['rotation', 4], ['scale', 3]]) {
            if (node[key] !== undefined) check(vector(node[key], size));
        }
        let copies = 1;
        const ext = node.extensions && node.extensions[INSTANCING_EXT];
        if (ext) {
            check(indexOf(meshes, node.mesh) && ext.attributes && Object.keys(ext.attributes).length > 0);
            copies = null;
            for (const [key, value] of Object.entries(ext.attributes)) {
                check(['TRANSLATION', 'ROTATION', 'SCALE'].includes(key) && indexOf(json.accessors, value));
                const a = json.accessors[value];
                if (copies === null) copies = a.count;
                check(a.type === (key === 'ROTATION' ? 'VEC4' : 'VEC3') && a.componentType === 5126 && copies === a.count);
            }
            stats.instanceBytes += 64 * copies * meshes[node.mesh].draws;
        }
        if (node.mesh !== undefined) {
            check(indexOf(meshes, node.mesh));
            const mesh = meshes[node.mesh];
            triangles += copies * mesh.triangles;
            vertices += copies * mesh.vertices;
            draws += mesh.draws;
        }
        if (node.children !== undefined) check(Array.isArray(node.children));
        for (const child of node.children || []) visit(child, depth + 1);
    }
    const defaultScene = json.scenes[json.scene === undefined ? 0 : json.scene];
    for (const scene of json.scenes) {
        check(Array.isArray(scene.nodes));
        const before = triangles;
        for (const node of scene.nodes) visit(node, 0);
        if (scene === defaultScene) check(triangles > before);
    }
    const uniqueTriangles = stats.triangles;
    stats.triangles = triangles;
    stats.vertices = Math.max(vertices, stats.vertices);
    stats.primitives = Math.max(draws, stats.primitives);
    stats.decoded = Math.max(stats.decoded, attributes);
    stats.memory = stats.encoded + stats.decoded * 2 + stats.textureBytes + stats.instanceBytes * 2
        + stats.vertices * 12 + Math.max(uniqueTriangles, triangles) * 32;
    checkBudget(stats);
}

async function verifyGltfData(json, views, pause) {
    const maxima = [];
    for (const a of json.accessors) {
        const bytes = views[a.bufferView];
        const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
        const bv = json.bufferViews[a.bufferView];
        const step = bv.byteStride === undefined ? accessorWidth(a) : bv.byteStride;
        const size = COMPONENTS[a.componentType].BYTES_PER_ELEMENT;
        let offset = a.byteOffset === undefined ? 0 : a.byteOffset;
        let max = 0;
        const min3 = [Infinity, Infinity, Infinity];
        const max3 = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < a.count; i++, offset += step) {
            if (!(i % 32768)) await pause();
            if (a.type === 'SCALAR') {
                const n = size === 1 ? data.getUint8(offset) : size === 2 ? data.getUint16(offset, true) : data.getUint32(offset, true);
                if (n > max) max = n;
            } else if (a.componentType === 5126) {
                for (let j = 0; j < WIDTHS[a.type]; j++) {
                    const x = data.getFloat32(offset + j * 4, true);
                    check(Number.isFinite(x) && Math.abs(x) <= 1e12);
                    if (a.type === 'VEC3') {
                        min3[j] = Math.min(min3[j], x);
                        max3[j] = Math.max(max3[j], x);
                    }
                }
            }
        }
        if (a.type === 'VEC3' && a.componentType === 5126) {
            a.min = min3;
            a.max = max3;
        }
        maxima.push(max);
    }
    const axes = [0, 1, 2];
    const union = (box, other) => {
        if (!other) return box;
        if (!box) return { min: [...other.min], max: [...other.max] };
        for (const i of axes) {
            box.min[i] = Math.min(box.min[i], other.min[i]);
            box.max[i] = Math.max(box.max[i], other.max[i]);
        }
        return box;
    };
    const transform = (box, { matrix, translation = [0, 0, 0], rotation = [0, 0, 0, 1], scale = [1, 1, 1] }) => {
        if (!box) return null;
        const [x, y, z, w] = rotation;
        const m = matrix || [
            1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w), 0,
            2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w), 0,
            2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y), 0,
            ...translation, 1
        ];
        const min = m.slice(12, 15);
        const max = min.slice();
        for (const i of axes) {
            for (const j of axes) {
                const k = m[4 * j + i] * scale[j];
                min[i] += k * (k < 0 ? box.max[j] : box.min[j]);
                max[i] += k * (k < 0 ? box.min[j] : box.max[j]);
            }
        }
        check(vector(min, 3) && vector(max, 3), '世界坐标超出范围，请缩小模型或调整位置。');
        return { min, max };
    };
    for (const mesh of json.meshes) {
        for (const p of mesh.primitives) {
            const pos = json.accessors[p.attributes.POSITION];
            if (p.indices !== undefined) check(maxima[p.indices] < pos.count, '模型的面索引无效，请检查原文件。');
            const extent = Math.hypot(...pos.max.map((value, i) => value - pos.min[i]));
            check(extent > 0 && extent <= 1e12, '包围盒无效，请检查网格尺寸。');
        }
    }
    const bounds = json.meshes.map(mesh => {
        let box = null;
        for (const primitive of mesh.primitives) box = union(box, json.accessors[primitive.attributes.POSITION]);
        return box;
    });
    async function visit(index) {
        const node = json.nodes[index];
        const base = bounds[node.mesh];
        let box = union(null, base);
        const attrs = node.extensions && node.extensions[INSTANCING_EXT] && node.extensions[INSTANCING_EXT].attributes;
        if (attrs) {
            box = null;
            const readers = Object.entries(attrs).map(([key, id]) => {
                const a = json.accessors[id];
                const bytes = views[a.bufferView];
                const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
                const bv = json.bufferViews[a.bufferView];
                const stride = bv.byteStride === undefined ? accessorWidth(a) : bv.byteStride;
                const byteOffset = a.byteOffset === undefined ? 0 : a.byteOffset;
                return {
                    key: key.toLowerCase(),
                    count: a.count,
                    get(i) {
                        const offset = i * stride + byteOffset;
                        return Array.from({ length: WIDTHS[a.type] }, (_, j) => data.getFloat32(offset + j * 4, true));
                    }
                };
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

async function validateGltf(bytes, binary, pause) {
    const { json, bin } = unpackGltf(bytes, binary);
    const primitives = validateGltfStructure(json);
    const buffer = json.buffers[0];
    check(count(buffer.byteLength) && buffer.byteLength > 0);
    if (binary) check(buffer.uri === undefined && bin.length >= buffer.byteLength && bin.length - buffer.byteLength <= 3, localOnly);
    const payload = binary ? bin.subarray(0, buffer.byteLength)
        : fromDataUri(buffer.uri, /^data:application\/(?:octet-stream|gltf-buffer);base64,[A-Za-z0-9+/]+={0,2}$/);
    check(payload.length === buffer.byteLength);
    const stats = {
        encoded: bytes.length, decoded: 0, nodes: json.nodes.length, meshes: json.meshes.length,
        materials: json.materials.length, textures: json.textures.length, images: json.images.length,
        triangles: 0, vertices: 0, primitives, instanceBytes: 0, textureBytes: 0
    };
    const views = json.bufferViews.map(item => {
        const start = item.byteOffset === undefined ? 0 : item.byteOffset;
        check(count(start) && count(item.byteLength) && item.byteLength > 0 && indexOf(json.buffers, item.buffer)
            && start + item.byteLength <= json.buffers[item.buffer].byteLength);
        check(item.byteStride === undefined || (count(item.byteStride) && item.byteStride >= 4 && item.byteStride <= 252 && item.byteStride % 4 === 0));
        stats.decoded += item.byteLength;
        return payload.subarray(start, start + item.byteLength);
    });
    checkBudget(stats);
    stats.textureBytes = validateGltfTextures(json, views);
    validateGltfGeometry(json, stats);
    await pause(true);
    await verifyGltfData(json, views, pause);
}

export async function validateModel(file, ext, options = {}) {
    const { directory, signal } = options;
    const pause = createScheduler(signal);
    check(file instanceof Blob && count(file.size) && file.size > 0 && file.size <= LIMIT_BYTES);
    const mime = String(file.type || '').split(';')[0].trim();
    check(Array.isArray(MIME_TYPES[ext]) && (!mime || mime === 'application/octet-stream' || MIME_TYPES[ext].includes(mime)),
        '请检查模型扩展名与文件类型是否匹配。');
    const buffer = await file.arrayBuffer();
    abortIfNeeded(signal);
    check(buffer.byteLength > 0 && buffer.byteLength <= LIMIT_BYTES);
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);
    const stats = {
        encoded: buffer.byteLength, vertices: 0, triangles: 0, images: 0,
        textureBytes: 0, nodes: 1, meshes: 1, materials: 1
    };
    await pause(true);
    switch (ext) {
        case 'obj': validateObj(bytes, stats); break;
        case 'stl': validateStl(bytes, view, stats); break;
        case 'ply': validatePly(bytes, view, stats); break;
        case 'glb': case 'gltf': await validateGltf(bytes, ext === 'glb', pause); return true;
        case 'usdz': validateUsdz(bytes, directory, stats); break;
        default: throw new Error('暂不支持此模型格式。');
    }
    stats.vertices = stats.vertices || stats.triangles * 3;
    stats.decoded = stats.vertices * 44 + stats.triangles * 12;
    stats.memory = stats.encoded + stats.decoded * 2 + stats.textureBytes + stats.triangles * 32;
    checkBudget(stats);
    return true;
}
