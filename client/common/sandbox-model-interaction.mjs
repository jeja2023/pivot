import * as THREE from 'three';
import { MeshBVH, acceleratedRaycast, disposeBoundsTree } from 'three-mesh-bvh';
import { policy } from './sandbox-model-budget.mjs';

const originals = new WeakMap();
export function originalMaterial(mesh) {
    if (!originals.has(mesh)) originals.set(mesh, mesh.material);
    return originals.get(mesh);
}

export function release(...objects) {
    const disposable = new Set();
    for (const object of objects) object?.traverse(node => {
        node.disposeTerrain?.();
        if (node.isInstancedMesh) disposable.add(node);
        if (node.geometry) disposable.add(node.geometry);
        for (const material of [node.material, originals.get(node)].flat()) {
            if (!material) continue;
            disposable.add(material);
            for (const value of Object.values(material)) if (value?.isTexture) disposable.add(value);
        }
        originals.delete(node);
    });
    for (const item of disposable) {
        if (item.boundsTree) disposeBoundsTree.call(item);
        if (item.isTexture) item.image?.close?.();
        item.dispose();
    }
    return disposable.size;
}

export function clipping(radius, distance) {
    const near = Math.max(radius / 10000, distance - radius * 1.25);
    const far = distance + radius * 4;
    return { near, far };
}
function ensureTree(node) {
    const g = node.geometry;
    if ((g.index || g.attributes.position).count < policy.limits.bvhFaces * 3) return;
    if (!g.boundsTree) g.boundsTree = new MeshBVH(g, { indirect: true });
    if (!node.isInstancedMesh) node.raycast = acceleratedRaycast;
}
function visibleMeshes(root, visit) {
    root.updateMatrixWorld(true);
    root.traverseVisible(node => {
        if (!node.isMesh) return;
        visit(node);
    });
}

export function hitTest(root, camera, point) {
    const ray = new THREE.Raycaster();
    camera.updateMatrixWorld();
    ray.setFromCamera(point, camera);
    ray.firstHitOnly = true;
    const hits = [];
    const bounds = new THREE.Box3();
    visibleMeshes(root, node => {
        if (!node.isInstancedMesh) {
            if (!node.geometry.boundingBox) node.geometry.computeBoundingBox();
            bounds.copy(node.geometry.boundingBox).applyMatrix4(node.matrixWorld);
            if (!ray.ray.intersectsBox(bounds)) return;
        }
        ensureTree(node);
        if (node.isInstancedMesh && node.geometry.boundsTree) {
            const mesh = new THREE.Mesh(node.geometry, node.material);
            const matrix = new THREE.Matrix4();
            for (let i = 0; i < node.count; i++) {
                node.getMatrixAt(i, matrix);
                mesh.matrixWorld.multiplyMatrices(node.matrixWorld, matrix);
                const before = hits.length;
                acceleratedRaycast.call(mesh, ray, hits);
                if (hits.length > before) hits[before].object = node;
            }
        } else ray.intersectObject(node, false, hits);
    });
    return hits.reduce((best, hit) => !best || hit.distance < best.distance ? hit : best, null);
}

export function boxHits(root, camera, start, end) {
    const x = Math.min(start.x, end.x), y = Math.min(start.y, end.y);
    const w = Math.max(0.001, Math.abs(start.x - end.x)), h = Math.max(0.001, Math.abs(start.y - end.y));
    const crop = new THREE.Matrix4().set(2 / w, 0, 0, -(2 * x + w) / w,
        0, 2 / h, 0, -(2 * y + h) / h, 0, 0, 1, 0, 0, 0, 0, 1);
    camera.updateMatrixWorld();
    crop.multiply(camera.projectionMatrix).multiply(camera.matrixWorldInverse);
    const frustum = new THREE.Frustum(), matrix = new THREE.Matrix4(), instance = new THREE.Matrix4();
    const hits = new Set();
    visibleMeshes(root, node => {
        const geometry = node.geometry;
        if (!geometry.boundingBox) geometry.computeBoundingBox();
        for (let i = 0; i < (node.isInstancedMesh ? node.count : 1); i++) {
            matrix.multiplyMatrices(crop, node.matrixWorld);
            if (node.isInstancedMesh) { node.getMatrixAt(i, instance); matrix.multiply(instance); }
            frustum.setFromProjectionMatrix(matrix);
            if (!frustum.intersectsBox(geometry.boundingBox)) continue;
            ensureTree(node);
            const intersects = !geometry.boundsTree || geometry.boundsTree.shapecast({
                intersectsBounds: box => frustum.intersectsBox(box),
                intersectsTriangle: triangle => frustum.planes.every(plane =>
                    [triangle.a, triangle.b, triangle.c].some(point => plane.distanceToPoint(point) >= 0))
            });
            if (intersects) { hits.add(node); break; }
        }
    });
    return hits;
}
