import { check, count, has, invalid, localOnly, checkSize, checkBudget, policy, schedule } from './sandbox-model-budget.mjs';
import { inspectGltf, imageBytes } from './sandbox-model-gltf.mjs';
const decoder = new TextDecoder('utf-8', { fatal: true });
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

function obj(bytes, stats, { vertices: maxVertices, triangles: maxFaces }) {
    const text = decoder.decode(bytes);
    const counts = [0, 0, 0];
    let faces = 0;
    let groups = 0, materials = 0, objects = 0;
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
    return text;
}

function stl(bytes, view, stats, { triangles: maxFaces }) {
    const faces = bytes.length >= 84 ? view.getUint32(80, true) : 0;
    if (faces && 84 + faces * 50 === bytes.length) {
        check(faces <= maxFaces);
        stats.triangles = faces;
        for (let offset = 84; offset < bytes.length; offset += 50) {
            for (let i = 0; i < 48; i += 4) check(number(view.getFloat32(offset + i, true)));
        }
        return;
    }
    const rows = lines(decoder.decode(bytes).trim(), maxFaces * 7 + 2).map(line => line.trim()).filter(Boolean);
    check(/^solid(?: [^<>]*)?$/i.test(rows[0]) && /^endsolid(?: [^<>]*)?$/i.test(rows[rows.length - 1]));
    check(rows.length >= 9 && (rows.length - 2) % 7 === 0 && (rows.length - 2) / 7 <= maxFaces);
    stats.triangles = (rows.length - 2) / 7;
    for (let i = 1; i < rows.length - 1; i += 7) {
        check(rows[i + 1] === 'outer loop' && rows[i + 5] === 'endloop' && rows[i + 6] === 'endfacet');
        for (const j of [0, 2, 3, 4]) {
            const parts = rows[i + j].split(/\s+/);
            check(parts.slice(0, -3).join(' ') === (j ? 'vertex' : 'facet normal') && numeric(parts.slice(-3)));
        }
    }
}

function ply(bytes, view, stats, { vertices: maxVertices, triangles: maxFaces }) {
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
    check(vertices && vertices <= maxVertices && faces && faces <= maxFaces && list && fields.length <= 32);
    check(fields.slice(0, 3).map(parts => parts[1]).join(' ') === 'x y z');
    stats.vertices = vertices;
    stats.triangles = faces;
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

// 仅接受本地导出器写入的未压缩 USDA 模型和随包图片，复用办公文件的 ZIP 目录边界检查。
function usdz(bytes, directory, stats, limits) {
    const entries = directory(bytes);
    check(entries?.has('model.usda') && entries.size > 1);
    let meshes = 0;
    for (const [name, entry] of entries) {
        check(entry.method === 0 && entry.bytes.byteOffset % 64 === 0);
        if (/^textures\/Texture_[\w-]+\.(?:png|jpe?g)$/.test(name)) {
            stats.images++;
            stats.textureBytes += imageBytes(entry.bytes, name.endsWith('png') ? 'image/png' : 'image/jpeg', limits);
            continue;
        }
        check(/^(?:model|geometries\/Geometry_\d+|materials\/Material_\d+)\.usda$/.test(name));
        const text = decoder.decode(entry.bytes);
        check(text.startsWith('#usda 1.0') && /\bdef\s/.test(text));
        if (name.startsWith('geometries/')) {
            check(/\bdef Mesh\b/.test(text) && text.includes('faceVertexIndices') && text.includes('point3f[] points'));
            const faces = /faceVertexCounts\s*=\s*\[([^\]]*)\]/.exec(text)?.[1];
            const points = /point3f\[\] points\s*=\s*\[([^\]]*)\]/.exec(text)?.[1];
            check(faces && points && faces.split(',').every(n => n.trim() === '3'));
            stats.triangles += faces.split(',').length;
            stats.vertices += (points.match(/\(/g) || []).length;
            meshes++;
        }
        for (const match of text.matchAll(/@([^@]+)@/g)) check(entries.has(match[1].replace(/^\.\//, '')), localOnly);
    }
    stats.meshes = stats.nodes = meshes;
    check(meshes > 0);
}


export async function inspectModel(buffer, ext, directory, options = {}) {
    const flags = policy.features(options.flags);
    const limits = policy.budget(flags, ext);
    const pause = schedule(options.signal);
    const progress = options.progress || (() => {});
    check(buffer instanceof ArrayBuffer);
    checkSize(buffer.byteLength, limits);
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);
    const stats = { encoded: buffer.byteLength, vertices: 0, triangles: 0, images: 0, textureBytes: 0,
        nodes: 1, meshes: 1, materials: 1 };
    progress(0, 0);
    await pause(true);
    let content;
    switch (ext) {
        case 'obj': content = obj(bytes, stats, limits); break;
        case 'stl': stl(bytes, view, stats, limits); break;
        case 'ply': ply(bytes, view, stats, limits); break;
        case 'glb': case 'gltf': return inspectGltf(bytes, ext === 'glb', { flags, limits, pause, progress });
        case 'usdz': usdz(bytes, directory, stats, limits); break;
        default: throw new Error('暂不支持此模型格式，请使用 GLB、glTF、OBJ、STL 或 PLY。');
    }
    stats.vertices ||= stats.triangles * 3;
    stats.decoded = stats.vertices * 44 + stats.triangles * 12;
    stats.memory = stats.encoded + stats.decoded * 2 + stats.textureBytes + stats.triangles * 32;
    checkBudget(stats, limits);
    progress(1, 1, stats);
    return { stats, content, buffer: content ? undefined : buffer };
}
