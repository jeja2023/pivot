import * as THREE from 'three';
import { check, policy } from './sandbox-model-budget.mjs';

export async function serialize(source, format) {
    // GLTFExporter 会把线框材质序列化为线段。导出使用独立的材质快照，保持预览状态与实体拓扑。
    const model = source.clone();
    const copies = new Map();
    const instances = [];
    const solid = mat => {
        if (copies.has(mat)) return copies.get(mat);
        const copy = mat.clone();
        copies.set(mat, copy);
        copy.wireframe = false;
        if (format === 'usdz') copy.side = THREE.FrontSide;
        return copy;
    };
    const proxies = [];
    model.traverse(node => {
        if (node.userData.pivotDetail === 'proxy') proxies.push(node);
        if (node.userData.pivotDetail === 'full') node.visible = true;
        delete node.userData.pivotDetail;
        delete node.userData.pivotProxyMesh;
        if (node.isInstancedMesh) instances.push(node);
        if (node.isMesh) node.material = Array.isArray(node.material) ? node.material.map(solid) : solid(node.material);
    });
    proxies.forEach(node => node.removeFromParent());
    try {
        if (!['glb', 'gltf'].includes(format)) {
            // 普通导出器不识别实例矩阵，显式展开以保留位置，避免只导出一个构件。
            const total = instances.reduce((sum, node) => sum + node.count, 0);
            check(total <= policy.limits.nodes, '实例数量过多，请选择 GLB 格式。');
            const matrix = new THREE.Matrix4();
            for (const node of instances) {
                node.updateMatrix();
                for (let i = 0; i < node.count; i++) {
                    node.getMatrixAt(i, matrix);
                    const mesh = new THREE.Mesh(node.geometry, node.material);
                    mesh.matrixAutoUpdate = false;
                    mesh.matrix.multiplyMatrices(node.matrix, matrix);
                    node.parent.add(mesh);
                }
                node.removeFromParent();
            }
        }
        model.updateMatrixWorld(true);
        return await exportModel(model, format);
    } finally {
        // 几何与贴图由仍在显示的源场景持有。
        for (const copy of copies.values()) copy.dispose();
        for (const node of instances) node.dispose();
    }
}

async function exportModel(model, format) {
    if (format === 'glb' || format === 'gltf') {
        const { GLTFExporter } = await import('three/addons/exporters/GLTFExporter.js');
        const result = await new GLTFExporter().parseAsync(model, { binary: format === 'glb' });
        return format === 'glb' ? result : JSON.stringify(result);
    }
    if (format === 'stl') {
        const { STLExporter } = await import('three/addons/exporters/STLExporter.js');
        return new STLExporter().parse(model, { binary: true });
    }
    if (format === 'obj') {
        const { OBJExporter } = await import('three/addons/exporters/OBJExporter.js');
        return new OBJExporter().parse(model);
    }
    if (format === 'ply') {
        const { PLYExporter } = await import('three/addons/exporters/PLYExporter.js');
        return new PLYExporter().parse(model, null, { binary: true, littleEndian: true });
    }
    const { USDZExporter } = await import('three/addons/exporters/USDZExporter.js');
    return new USDZExporter().parseAsync(model);
}
