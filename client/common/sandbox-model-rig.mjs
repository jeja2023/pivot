import * as THREE from 'three';
import { influences, joints } from './sandbox-model-performance.mjs';

function skin(mesh, bones, period) {
    const geometry = mesh.geometry.clone();
    const position = geometry.getAttribute('position');
    const indices = new Uint16Array(position.count * 4), weights = new Float32Array(position.count * 4);
    for (let i = 0; i < position.count; i++) {
        const row = influences(position.getX(i), position.getY(i), period);
        for (const [j, [bone, weight]] of row.entries()) {
            indices[4 * i + j] = bone;
            weights[4 * i + j] = weight;
        }
    }
    geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(indices, 4));
    geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weights, 4));
    const body = new THREE.SkinnedMesh(geometry, mesh.material);
    body.morphTargetDictionary = mesh.morphTargetDictionary;
    body.morphTargetInfluences = mesh.morphTargetInfluences?.slice();
    body.frustumCulled = false;
    body.castShadow = mesh.castShadow;
    body.receiveShadow = mesh.receiveShadow;
    body.bind(new THREE.Skeleton(bones));
    return body;
}

export function rigActor(node) {
    const meshes = node.children.slice();
    const period = ['envoy', 'lady'].includes(node.userData.setModel);
    const bones = [];
    for (const [name, parent, x, y, z] of joints) {
        const bone = new THREE.Bone();
        bone.name = name;
        bone.position.set(x, y, z);
        if (parent >= 0) {
            bone.position.sub(new THREE.Vector3(...joints[parent].slice(2)));
            bones[parent].add(bone);
        }
        bones.push(bone);
    }
    // 身体、骨骼和刚性头饰共享同一个角色空间。绑定时先排除人物在布景中的整体变换。
    bones[0].updateMatrixWorld(true);
    const source = meshes.find(m => ['Silk', 'Tailored'].includes(m.material?.name));
    if (!source) throw new Error('缺少人物身体网格，请恢复同版影视素材。');
    const body = skin(source, bones, period);
    node.remove(source);
    node.add(body, bones[0]);
    const eyes = [], faces = [], collars = [];
    for (const part of meshes) {
        if (part === source) continue;
        const chest = ['Shirt', 'Collar', 'Linen'].includes(part.material?.name)
            || /^(Braid|Embroidery|Jade|Brooch|SilkScarf|Pin)/.test(part.name);
        const index = chest ? 1 : 2;
        part.position.sub(new THREE.Vector3(...joints[index].slice(2)));
        bones[index].add(part);
        if (chest) collars.push({ part, start: part.position.clone() });
        part.traverse(child => {
            if (child.morphTargetInfluences) faces.push(child);
            if (child.material?.name === 'VitIris') eyes.push(child);
        });
    }
    if (body.morphTargetInfluences) faces.push(body);
    return { faces, pose(sample) {
        for (const [i, bone] of bones.entries()) bone.rotation.fromArray(sample.rotations[i]);
        bones[0].position.set(...joints[0].slice(2)).add(new THREE.Vector3(...sample.offset));
        const follow = new THREE.Vector3(...sample.collar);
        bones[2].position.set(0, 1.495 - 1.07, 0).add(follow);
        for (const { part, start } of collars) part.position.copy(start).add(follow);
        for (const eye of eyes) eye.rotation.set(sample.eyeX, sample.eyeY, 0);
    }, dispose() { body.geometry.dispose(); body.skeleton.dispose(); } };
}
