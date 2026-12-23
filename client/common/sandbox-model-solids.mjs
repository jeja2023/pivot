import * as THREE from 'three';
import { Brush, Evaluator, SUBTRACTION, ADDITION, INTERSECTION } from 'three-bvh-csg';

const operations = { subtract: SUBTRACTION, add: ADDITION, intersect: INTERSECTION };
function cylinder(radius, depth, segments) {
    return new THREE.CylinderGeometry(radius, radius, depth, segments).rotateX(Math.PI / 2);
}

export function primitive(spec) {
    const [width, depth, height] = spec.dimensions;
    if (spec.shape === 'polygon') {
        const shape = new THREE.Shape(spec.points.map(([x, y]) => new THREE.Vector2(x * width, y * depth)));
        return new THREE.ExtrudeGeometry(shape, { depth: height, bevelEnabled: false }).translate(0, 0, -height / 2);
    }
    if (spec.shape === 'cylinder') return cylinder(0.5, 1, 64).scale(width, depth, height);
    if (spec.shape === 'sphere') return new THREE.SphereGeometry(0.5, 48, 32).scale(width, depth, height);
    return new THREE.BoxGeometry(width, depth, height);
}

export function evaluate(spec, report) {
    const height = spec.dimensions[2];
    let geometry = primitive(spec);
    const material = new THREE.MeshBasicMaterial();
    try {
        for (const tool of spec.cutters || []) {
            const add = tool.operation === 'add';
            const length = add ? height : height * 2;
            const brush = new Brush(geometry, material);
            const cutter = new Brush(tool.shape === 'rectangle' ? new THREE.BoxGeometry(tool.width, tool.depth, length)
                : cylinder(tool.diameter / 2, length, 48), material);
            cutter.position.set(tool.x || 0, tool.y || 0, add ? height * 0.75 : 0);
            brush.updateMatrixWorld();
            cutter.updateMatrixWorld();
            const evaluator = new Evaluator();
            evaluator.useCDTClipping = true;
            evaluator.useGroups = false;
            try {
                geometry = evaluator.evaluate(brush, cutter, operations[tool.operation]).geometry;
                const position = geometry.attributes.position;
                if (!position.count || geometry.index?.count === 0) throw new Error('布尔结果为空，请调整工具位置。');
                if (position.count > 120000 || (geometry.index || position).count > 360000
                    || position.array.some(n => !Number.isFinite(n))) throw new Error('布尔结果越界，请减少工具数量。');
                geometry.normalizeNormals();
                report?.();
            } finally {
                brush.disposeCacheData();
                cutter.disposeCacheData();
                brush.geometry.dispose();
                cutter.geometry.dispose();
            }
        }
        return geometry;
    } catch (error) {
        geometry.dispose();
        throw error;
    } finally { material.dispose(); }
}

// 两端使用同一离线构建。服务器只接收计数，隔离页拿到完整结果后才替换原来的网格。
export function generate(items, report, includeBuffers) {
    return items.map(spec => {
        const geometry = evaluate(spec, report);
        try {
            const { position, normal, uv } = geometry.attributes;
            const result = { id: spec.id, triangles: (geometry.index || position).count / 3, vertices: position.count };
            if (includeBuffers) Object.assign(result, { position: position.array, normal: normal.array, uv: uv.array, index: geometry.index?.array });
            return result;
        } finally { geometry.dispose(); }
    });
}
