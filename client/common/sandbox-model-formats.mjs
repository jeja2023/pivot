/* 宿主与本地预览共用模型校验。只接收单文件、有限尺寸的静态三角网格。 */
const decoder = new TextDecoder('utf-8', { fatal: true });
const maxFaces = 300000;
const maxVertices = maxFaces * 3;
const invalid = '模型内容无效或结构过于复杂，请使用较小的静态三角网格。';
const localOnly = '请使用资源内嵌的单文件模型，不能加载外部材质、贴图或缓冲区。';
function check(condition, message = invalid) {
    if (!condition) throw new Error(message);
}
const count = value => Number.isSafeInteger(value) && value >= 0;
const number = value => Number.isFinite(Number(value)) && Math.abs(Number(value)) <= 1e12;
const numeric = values => values.every(value => /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(value) && number(value));

// 限制单行和行数，避免畸形文本在拆分时产生大量临时数组。
function lines(text, limit) {
    let start = 0;
    let rows = 0;
    for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) !== 10) continue;
        check(++rows <= limit && i - start < 65536);
        start = i + 1;
    }
    check(text.length - start < 65536);
    return text.split('\n');
}

function obj(bytes) {
    const text = decoder.decode(bytes);
    const counts = [0, 0, 0];
    let faces = 0;
    let groups = 0;
    for (const row of lines(text, maxVertices * 3 + maxFaces + 10000)) {
        check(row.length < 65536 && !/[\0<>]/.test(row));
        const line = row.split('#', 1)[0].trim();
        if (!line) continue;
        const [op, ...args] = line.split(/\s+/);
        const type = ['v', 'vt', 'vn'].indexOf(op);
        if (type !== -1) {
            check(++counts[type] <= maxVertices && numeric(args));
            check(type === 0 ? [3, 4, 6].includes(args.length) : type === 1 ? [2, 3].includes(args.length) : args.length === 3);
        } else if (op === 'f') {
            faces += args.length - 2;
            check(args.length >= 3 && faces <= maxFaces);
            for (const vertex of args) {
                check(/^-?\d+(?:\/(?:-?\d+)?(?:\/-?\d+)?)?$/.test(vertex));
                vertex.split('/').forEach((value, i) => {
                    if (value) check(Number(value) !== 0 && Math.abs(Number(value)) <= counts[i]);
                });
            }
        } else {
            check(['o', 'g', 'usemtl', 's'].includes(op) && ++groups <= 10000, op === 'mtllib' ? localOnly : invalid);
        }
    }
    check(faces > 0);
    return text;
}

function stl(bytes, view) {
    const faces = bytes.length >= 84 ? view.getUint32(80, true) : 0;
    if (faces && 84 + faces * 50 === bytes.length) {
        check(faces <= maxFaces);
        for (let offset = 84; offset < bytes.length; offset += 50) {
            for (let i = 0; i < 48; i += 4) check(number(view.getFloat32(offset + i, true)));
        }
        return;
    }
    const rows = lines(decoder.decode(bytes).trim(), maxFaces * 7 + 2).map(line => line.trim()).filter(Boolean);
    check(/^solid(?: [^<>]*)?$/i.test(rows[0]) && /^endsolid(?: [^<>]*)?$/i.test(rows.at(-1)));
    check(rows.length >= 9 && (rows.length - 2) % 7 === 0 && (rows.length - 2) / 7 <= maxFaces);
    for (let i = 1; i < rows.length - 1; i += 7) {
        check(rows[i + 1] === 'outer loop' && rows[i + 5] === 'endloop' && rows[i + 6] === 'endfacet');
        for (const j of [0, 2, 3, 4]) {
            const parts = rows[i + j].split(/\s+/);
            check(parts.slice(0, -3).join(' ') === (j ? 'vertex' : 'facet normal') && numeric(parts.slice(-3)));
        }
    }
}

function ply(bytes, view) {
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
            check(!faces && vertices && /^property \w+ \w+$/.test(row) && Object.hasOwn(types, parts[1]));
            fields.push([types[parts[1]], parts[2]]);
        }
    }
    check(vertices && vertices <= maxVertices && faces && faces <= maxFaces && list && fields.length <= 32);
    check(fields.slice(0, 3).map(parts => parts[1]).join(' ') === 'x y z');
    let offset = match[0].length;
    if (match[1] === 'ascii') {
        const rows = lines(decoder.decode(bytes.subarray(offset)).trim(), vertices + faces);
        check(rows.length === vertices + faces);
        rows.forEach((row, index) => {
            const parts = row.trim().split(/\s+/);
            check(index < vertices ? parts.length === fields.length && numeric(parts)
                : parts.length === 4 && parts[0] === '3' && parts.slice(1).every(v => /^\d+$/.test(v) && Number(v) < vertices));
        });
        return;
    }
    const little = match[1] === 'binary_little_endian';
    const sizes = fields.map(([type]) => Number(type.match(/\d+/)[0]) / 8);
    check(offset + vertices * sizes.reduce((a, b) => a + b, 0) + faces * 13 === bytes.length);
    for (let i = 0; i < vertices; i++) {
        for (let j = 0; j < fields.length; j++) {
            check(number(view['get' + fields[j][0]](offset, little)));
            offset += sizes[j];
        }
    }
    for (let i = 0; i < faces; i++) {
        check(bytes[offset++] === 3);
        for (let j = 0; j < 3; j++, offset += 4) check(view.getUint32(offset, little) < vertices);
    }
}

function unpackGltf(bytes, view, binary) {
    if (!binary) return { json: JSON.parse(decoder.decode(bytes)) };
    const field = offset => view.getUint32(offset, true);
    check(field(0) === 0x46546c67 && field(4) === 2 && field(8) === bytes.length);
    const end = 20 + field(12);
    check(field(16) === 0x4e4f534a && end % 4 === 0 && end + 8 <= bytes.length);
    check(field(end + 4) === 0x004e4942 && end + 8 + field(end) === bytes.length);
    return { json: JSON.parse(decoder.decode(bytes.subarray(20, end))), bin: bytes.subarray(end + 8) };
}

function gltf(bytes, view, binary) {
    const { json, bin } = unpackGltf(bytes, view, binary);
    for (const field of ['scenes', 'nodes', 'meshes', 'buffers', 'bufferViews', 'accessors']) check(Array.isArray(json[field]));
    check(json.scenes.length <= 256 && json.accessors.length <= 20000 && json.bufferViews.length <= 20000);
    check(json.scenes[json.scene ?? 0] && (json.images?.length || 0) <= 64 && (json.textures?.length || 0) <= 128);
    let payload = bin;
    check(json.asset?.version === '2.0' && json.scenes?.length && json.meshes?.length && json.nodes?.length);
    check(json.buffers.length === 1 && json.nodes.length <= 5000 && json.meshes.length <= 5000);
    check(!json.extensionsRequired?.length && !json.skins?.length && !json.animations?.length,
        '请先导出未压缩的静态模型，不包含骨骼、动画或必须加载的扩展。');
    const buffer = json.buffers[0];
    check(count(buffer.byteLength) && buffer.byteLength > 0);
    if (binary) check(buffer.uri === undefined && bin.length >= buffer.byteLength && bin.length - buffer.byteLength <= 3);
    else {
        check(/^data:application\/(?:octet-stream|gltf-buffer);base64,[A-Za-z0-9+/]+=*$/.test(buffer.uri), localOnly);
        payload = Uint8Array.from(atob(buffer.uri.split(',')[1]), character => character.charCodeAt(0));
        check(payload.length === buffer.byteLength);
    }
    for (const item of json.bufferViews) {
        const start = item.byteOffset ?? 0;
        check(item.buffer === 0 && count(start) && count(item.byteLength) && start + item.byteLength <= buffer.byteLength);
        check(!item.extensions && (!item.byteStride || (count(item.byteStride) && item.byteStride <= 252)));
    }
    let total = 0;
    const widths = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
    const sizes = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
    for (const accessor of json.accessors) {
        const range = json.bufferViews[accessor.bufferView];
        const width = widths[accessor.type] * sizes[accessor.componentType];
        const start = accessor.byteOffset ?? 0;
        check(count(accessor.bufferView) && range && count(width) && width && !accessor.sparse && count(start));
        check(count(accessor.count) && accessor.count && accessor.count <= maxVertices);
        const stride = range.byteStride ?? width;
        total += width * accessor.count;
        check(total <= 64 * 1024 * 1024 && stride >= width && start + (accessor.count - 1) * stride + width <= range.byteLength);
    }
    // 在模型解析前验证真实顶点和索引，避免仅凭 JSON 描述就信任网格大小。
    const data = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const tested = new Map();
    function checkAccessor(accessor) {
        if (tested.has(accessor)) return tested.get(accessor);
        const range = json.bufferViews[accessor.bufferView];
        const width = sizes[accessor.componentType];
        const stride = range.byteStride ?? width * widths[accessor.type];
        let offset = (range.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
        let max = 0;
        for (let i = 0; i < accessor.count; i++, offset += stride) {
            if (accessor.type === 'VEC3') {
                for (let j = 0; j < 3; j++) check(number(data.getFloat32(offset + j * 4, true)));
            } else {
                const index = width === 1 ? data.getUint8(offset) : width === 2 ? data.getUint16(offset, true) : data.getUint32(offset, true);
                max = Math.max(index, max);
            }
        }
        tested.set(accessor, max);
        return max;
    }
    let triangles = 0;
    const faceCounts = [];
    for (const mesh of json.meshes) {
        const start = triangles;
        check(Array.isArray(mesh.primitives) && mesh.primitives.length > 0 && mesh.primitives.length <= 4096);
        for (const primitive of mesh.primitives) {
            check((primitive.mode ?? 4) === 4 && !primitive.targets && !primitive.extensions);
            const position = json.accessors[primitive.attributes.POSITION];
            check(position?.type === 'VEC3' && position.componentType === 5126);
            checkAccessor(position);
            for (const index of Object.values(primitive.attributes)) check(count(index) && json.accessors[index]?.count === position.count);
            const indices = primitive.indices === undefined ? null : json.accessors[primitive.indices];
            if (primitive.indices !== undefined) check(indices?.type === 'SCALAR' && [5121, 5123, 5125].includes(indices.componentType));
            if (indices) check(checkAccessor(indices) < position.count);
            const n = indices?.count ?? position.count;
            check(n % 3 === 0 && (triangles += n / 3) <= maxFaces);
        }
        faceCounts.push(triangles - start);
    }
    let instances = 0;
    const visited = new Set();
    function visit(index, depth) {
        check(count(index) && depth <= 128 && !visited.has(index));
        visited.add(index);
        const node = json.nodes[index];
        check(node && !node.extensions && (node.mesh === undefined || (count(node.mesh) && json.meshes[node.mesh])));
        if (node.mesh !== undefined) check((instances += faceCounts[node.mesh]) <= maxFaces);
        for (const [key, size] of [['matrix', 16], ['translation', 3], ['rotation', 4], ['scale', 3]]) {
            if (node[key]) check(Array.isArray(node[key]) && node[key].length === size && node[key].every(Number.isFinite));
        }
        for (const child of node.children || []) visit(child, depth + 1);
    }
    for (const scene of json.scenes) for (const node of scene.nodes) visit(node, 0);
    check(instances > 0);
    for (const image of json.images || []) {
        check(image.uri ? /^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+=*$/.test(image.uri)
            : count(image.bufferView) && json.bufferViews[image.bufferView] && ['image/png', 'image/jpeg'].includes(image.mimeType), localOnly);
    }
    check(!(json.textures || []).some(texture => texture.extensions));
    return { json, payload };
}

// 仅接受本地导出器写入的未压缩 USDA 模型和随包图片，复用办公文件的 ZIP 目录边界检查。
function usdz(bytes, directory) {
    const entries = directory(bytes);
    check(entries?.has('model.usda') && entries.size > 1);
    let meshes = 0;
    for (const [name, entry] of entries) {
        check(entry.method === 0 && entry.bytes.byteOffset % 64 === 0);
        if (/^textures\/Texture_[\w-]+\.(?:png|jpe?g)$/.test(name)) {
            check(entry.bytes[0] === (name.endsWith('png') ? 137 : 255));
            continue;
        }
        check(/^(?:model|geometries\/Geometry_\d+|materials\/Material_\d+)\.usda$/.test(name));
        const text = decoder.decode(entry.bytes);
        check(text.startsWith('#usda 1.0') && /\bdef\s/.test(text));
        if (name.startsWith('geometries/')) {
            check(/\bdef Mesh\b/.test(text) && text.includes('faceVertexIndices') && text.includes('point3f[] points'));
            meshes++;
        }
        for (const match of text.matchAll(/@([^@]+)@/g)) check(entries.has(match[1].replace(/^\.\//, '')), localOnly);
    }
    check(meshes > 0);
}

export function inspectModel(buffer, ext, directory) {
    check(buffer instanceof ArrayBuffer && buffer.byteLength > 0 && buffer.byteLength <= 16 * 1024 * 1024,
        '请选择不超过 16 MiB 的非空模型。');
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);
    switch (ext) {
        case 'obj': return obj(bytes);
        case 'stl': return stl(bytes, view);
        case 'ply': return ply(bytes, view);
        case 'glb': case 'gltf': return gltf(bytes, view, ext === 'glb');
        case 'usdz': return usdz(bytes, directory);
        default: throw new Error('暂不支持此模型格式，请使用 GLB、glTF、OBJ、STL 或 PLY。');
    }
}
