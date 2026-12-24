import * as THREE from 'three';
import { scene, restoreGeometry } from './sandbox-model-construction.mjs';
import { evaluate, primitive } from './sandbox-model-solids.mjs';
import { finishes, surfacePixels } from './sandbox-model-surfaces.mjs';

export const names = { cube: '长方体', cylinder: '圆柱体', sphere: '球体', rectangle: '矩形拉伸体', polygon: '多边形拉伸体' };
export const defaultPart = () => ({ shape: 'cube', dimensions: [80, 48, 16], cutters: [{ operation: 'subtract', diameter: 24 }] });
export const baseColor = [0.12, 0.42, 0.76];

function mesh(spec, data, surfaces) {
    const geometry = data ? restoreGeometry(data) : spec.cutters ? evaluate(spec) : primitive(spec);
    const [, tint, metalness, roughness] = finishes[spec.surface] || ['', baseColor, 0, 0.45];
    if (spec.surface && !surfaces.has(spec.surface)) {
        const maps = {};
        for (const [name, pixels] of Object.entries(surfacePixels(spec.surface))) {
            const texture = new THREE.DataTexture(pixels, 256, 256);
            if (name === 'map') texture.colorSpace = THREE.SRGBColorSpace;
            texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
            texture.generateMipmaps = true;
            texture.magFilter = THREE.LinearFilter;
            texture.minFilter = THREE.LinearMipmapLinearFilter;
            texture.needsUpdate = true;
            maps[name] = texture;
        }
        // 绿色通道为粗糙度，蓝色通道固定为 1，保留构件金属度并与 GLB 共用同一张贴图。
        maps.metalnessMap = maps.roughnessMap;
        surfaces.set(spec.surface, maps);
    }
    const material = new THREE.MeshStandardMaterial({ color: new THREE.Color(...(spec.color || tint)),
        metalness: spec.metallic ?? metalness, roughness: spec.roughness ?? roughness,
        ...surfaces.get(spec.surface), side: THREE.DoubleSide });
    const rotation = new THREE.Euler(...(spec.rotation || [0, 0, 0]).map(THREE.MathUtils.degToRad), 'ZYX');
    let object;
    if (spec.type === 'Instance') {
        const count = scene.count(spec);
        object = new THREE.InstancedMesh(geometry, material, count);
        const matrix = new THREE.Matrix4();
        for (let i = 0; i < count; i++) {
            matrix.makeRotationFromEuler(rotation);
            matrix.setPosition(...scene.offset(spec.array, i));
            object.setMatrixAt(i, matrix);
        }
        object.instanceMatrix.needsUpdate = true;
    } else {
        object = new THREE.Mesh(geometry, material);
        object.rotation.copy(rotation);
    }
    object.position.fromArray(spec.location || [0, 0, 0]);
    return object;
}

export function buildScene(parameters, release, buffers, resources) {
    const root = new THREE.Group();
    root.rotation.x = -Math.PI / 2;
    const parts = scene.visible(scene.validate(parameters));
    const groups = new Map();
    const surfaces = new Map();
    const nodes = new Map(parameters.nodes.map(n => [n.id, n]));
    function parent(id) {
        if (!id) return root;
        if (!groups.has(id)) {
            const spec = nodes.get(id);
            const group = new THREE.Group();
            group.name = spec.name || '分组';
            group.nodeId = id;
            groups.set(id, group);
            parent(spec.parentId).add(group);
        }
        return groups.get(id);
    }
    try {
        parts.forEach((spec, index) => {
            const object = scene.external(spec) ? resources.get(spec.id) : mesh(spec, buffers?.get(spec.id), surfaces);
            if (scene.external(spec)) {
                if (scene.resource(spec)) root.hasResources = true;
                else root.hasSet = true;
                object.position.fromArray(spec.location || [0, 0, 0]);
                object.rotation.set(...(spec.rotation || [0, 0, 0]).map(THREE.MathUtils.degToRad), 'ZYX');
                object.scale.setScalar(spec.scale ?? 1);
            }
            object.name = spec.name || ({ AssetRef: '资产', Terrain: '地形', SetPiece: '内置布景' }[spec.type] || names[spec.shape]) + ' ' + (index + 1);
            object.nodeId = spec.id;
            parent(spec.parentId).add(object);
        });
        if (!parts.length) root.userData.empty = true;
        return root;
    } catch (error) {
        release(root, ...[...(resources?.values() || [])].filter(object => !object.parent));
        throw error;
    }
}

export function transformScene(parameters, pivot, factor, degrees) {
    const angle = THREE.MathUtils.degToRad(degrees);
    const center = pivot.clone().applyAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);
    const axis = new THREE.Vector3(0, 0, 1);
    const parts = parameters.nodes.map(part => {
        if (part.type === 'Group') return part;
        const location = new THREE.Vector3(...(part.location || [0, 0, 0])).sub(center)
            .multiplyScalar(factor).applyAxisAngle(axis, angle).add(center).toArray();
        const rotation = [...(part.rotation || [0, 0, 0])];
        rotation[2] = (rotation[2] + degrees) % 360;
        if (scene.external(part)) return { ...part, location, rotation, scale: (part.scale || 1) * factor };
        const cutters = part.cutters?.map(tool => ({ ...tool, ...(tool.shape === 'rectangle'
            ? { width: tool.width * factor, depth: tool.depth * factor } : { diameter: tool.diameter * factor }),
            x: (tool.x || 0) * factor, y: (tool.y || 0) * factor }));
        const result = { ...part, location, rotation, dimensions: part.dimensions.map(value => value * factor), ...(cutters ? { cutters } : {}) };
        if (part.array) {
            const a = part.array;
            if (a.kind === 'linear') result.array = { ...a, step: new THREE.Vector3(...a.step).multiplyScalar(factor).applyAxisAngle(axis, angle).toArray() };
            else if (a.kind === 'floors') result.array = { ...a, step: a.step * factor };
            else result.array = { ...a, step: a.step.map(n => n * factor), angle: ((a.angle || 0) + degrees) % 360 };
        }
        return result;
    });
    return scene.validate({ ...parameters, nodes: parts });
}
