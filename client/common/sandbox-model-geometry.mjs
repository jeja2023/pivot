import * as THREE from 'three';
import { Brush, Evaluator, SUBTRACTION, ADDITION, INTERSECTION } from 'three-bvh-csg';

const operations = { subtract: SUBTRACTION, add: ADDITION, intersect: INTERSECTION };
export const names = { cube: '长方体', cylinder: '圆柱体', sphere: '球体' };
export const defaultPart = () => ({ shape: 'cube', dimensions: [80, 48, 16], cutters: [{ operation: 'subtract', diameter: 24 }] });
export const unpack = ({ parts = [], ...first }) => [first, ...parts];
export const pack = parts => ({ ...parts[0], ...(parts.length > 1 ? { parts: parts.slice(1) } : {}) });
export const baseColor = [0.12, 0.42, 0.76];

function cylinder(radius, depth, segments) {
    return new THREE.CylinderGeometry(radius, radius, depth, segments).rotateX(Math.PI / 2);
}

function mesh(spec) {
    const [width, depth, height] = spec.dimensions;
    if (spec.dimensions.length !== 3 || spec.dimensions.some(n => !Number.isFinite(n) || n < 0.001 || n > 10000)) {
        throw new Error('尺寸应在 0.001 到 10000 之间。');
    }
    for (const tool of spec.cutters || []) {
        if (!Object.hasOwn(operations, tool.operation) || !Number.isFinite(tool.diameter) || tool.diameter < 0.001
            || Math.abs(tool.x || 0) * 2 + tool.diameter >= width || Math.abs(tool.y || 0) * 2 + tool.diameter >= depth) {
            throw new Error('工具直径和偏移超出主体范围，请缩小直径或调整位置。');
        }
    }
    const material = new THREE.MeshStandardMaterial({ color: new THREE.Color(...(spec.color || baseColor)),
        metalness: spec.metallic ?? 0, roughness: spec.roughness ?? 0.45, side: THREE.DoubleSide });
    let geometry = spec.shape === 'cylinder' ? cylinder(0.5, 1, 64).scale(width, depth, height)
        : spec.shape === 'sphere' ? new THREE.SphereGeometry(0.5, 48, 32).scale(width, depth, height)
            : new THREE.BoxGeometry(width, depth, height);
    try {
        for (const tool of spec.cutters || []) {
            const add = tool.operation === 'add';
            const brush = new Brush(geometry, material);
            const cutter = new Brush(cylinder(tool.diameter / 2, add ? height : height * 2, 48), material);
            cutter.position.set(tool.x || 0, tool.y || 0, add ? height * 0.75 : 0);
            brush.updateMatrixWorld();
            cutter.updateMatrixWorld();
            const evaluator = new Evaluator();
            evaluator.useCDTClipping = true;
            evaluator.useGroups = false;
            try {
                const result = evaluator.evaluate(brush, cutter, operations[tool.operation]);
                geometry = result.geometry;
                geometry.normalizeNormals();
                if (!geometry.attributes.position.count || geometry.index?.count === 0) throw new Error('布尔结果为空，请调整工具位置。');
            } finally {
                brush.disposeCacheData();
                cutter.disposeCacheData();
                brush.geometry.dispose();
                cutter.geometry.dispose();
            }
        }
        const object = new THREE.Mesh(geometry, material);
        object.position.fromArray(spec.location || [0, 0, 0]);
        // Blender XYZ 逐轴作用于物体，等价于 Three.js 的内禀 ZYX。
        object.rotation.set(...(spec.rotation || [0, 0, 0]).map(THREE.MathUtils.degToRad), 'ZYX');
        return object;
    } catch (error) {
        material.dispose();
        geometry.dispose();
        throw error;
    }
}

export function buildScene(parameters, release) {
    const root = new THREE.Group();
    root.rotation.x = -Math.PI / 2;
    const parts = unpack(parameters);
    if (parts.length > 16 || parts.some(part => (part.cutters?.length || 0) > 4)
        || parts.reduce((count, part) => count + (part.cutters?.length || 0), 0) > 16) throw new Error('场景最多包含 16 个对象、16 个圆柱工具，每个对象最多 4 个工具。');
    try {
        parts.forEach((spec, index) => {
            const object = mesh(spec);
            object.name = names[spec.shape] + ' ' + (index + 1);
            root.add(object);
        });
        return root;
    } catch (error) { release(root); throw error; }
}

export function transformScene(parameters, pivot, factor, degrees) {
    const angle = THREE.MathUtils.degToRad(degrees);
    const center = pivot.clone().applyAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);
    const axis = new THREE.Vector3(0, 0, 1);
    return pack(unpack(parameters).map(part => {
        const location = new THREE.Vector3(...(part.location || [0, 0, 0])).sub(center)
            .multiplyScalar(factor).applyAxisAngle(axis, angle).add(center).toArray();
        const rotation = [...(part.rotation || [0, 0, 0])];
        rotation[2] = (rotation[2] + degrees) % 360;
        const cutters = part.cutters?.map(tool => ({ operation: tool.operation, diameter: tool.diameter * factor,
            x: (tool.x || 0) * factor, y: (tool.y || 0) * factor }));
        return { ...part, location, rotation, dimensions: part.dimensions.map(value => value * factor), ...(cutters ? { cutters } : {}) };
    }));
}
