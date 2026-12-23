import * as THREE from 'three';
import { check, schedule, abortIfNeeded } from './sandbox-model-budget.mjs';
import { mountGltf } from './sandbox-model-mount.mjs';
import { release } from './sandbox-model-interaction.mjs';
import { actingPose } from './sandbox-model-performance.mjs';
import { scene as contract } from './sandbox-model-construction.mjs';

// 仅解析站内随版本签发的嵌入式模型。常规模型导入仍走静态网格校验，用户文件不能选择此入口。
export async function loadSetPiece(item, rpc, signal) {
    const { model, edition, emotion, speaking } = item;
    const { data } = await rpc('set-piece', { model, edition }, signal);
    abortIfNeeded(signal);
    const bytes = new DataView(data);
    check(data.byteLength <= 16 * 1048576 && bytes.getUint32(0, true) === 0x46546c67 && bytes.getUint32(4, true) === 2
        && bytes.getUint32(8, true) === data.byteLength && bytes.getUint32(16, true) === 0x4e4f534a);
    const end = 20 + bytes.getUint32(12, true);
    check(end < 1048576 && end + 8 + bytes.getUint32(end, true) === data.byteLength && bytes.getUint32(end + 4, true) === 0x004e4942);
    const json = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 20, end - 20)));
    check(json.asset.generator === 'Pivot' && json.scenes.length === 1 && json.nodes.length <= 64
        && !json.animations && !json.skins && !json.extensionsUsed && !json.extensionsRequired && json.buffers.length === 1
        && !json.buffers[0].uri && json.images.every(i => !i.uri && Number.isInteger(i.bufferView) && ['image/jpeg', 'image/png'].includes(i.mimeType)));
    const views = json.bufferViews.map(v => {
        check(v.buffer === 0 && Number.isSafeInteger(v.byteOffset) && v.byteOffset >= 0 && Number.isSafeInteger(v.byteLength) && v.byteLength > 0);
        const part = new Uint8Array(data, end + 8 + v.byteOffset, v.byteLength);
        v.byteOffset = 0;
        return part;
    });
    const object = await mountGltf({ json, views }, { flags: {}, signal, progress() {}, pause: schedule(signal) });
    try {
        abortIfNeeded(signal);
        object.rotation.x = Math.PI / 2;
        object.userData.setModel = model;
        if (contract.cast.includes(model)) object.userData.role = { emotion, speaking, location: item.location, rotation: item.rotation };
        object.traverse(node => {
            if (!node.isMesh) return;
            const mat = node.material;
            if (mat.name === 'VitSkin') {
                mat.normalScale.setScalar(0.55);
                mat.roughness = mat.roughnessMap ? 0.96 : 0.53;
            }
            if (node.morphTargetInfluences) {
                applyPose(node, actingPose(item, 0, [item], 0, 1).weights);
            }
        });
        const root = new THREE.Group();
        root.add(object);
        return root;
    } catch (error) { release(object); throw error; }
}

function applyPose(mesh, values) {
    const index = mesh.morphTargetDictionary;
    const weights = mesh.morphTargetInfluences;
    weights.fill(0);
    for (const [name, value] of Object.entries(values)) {
        if (Number.isInteger(index[name])) weights[index[name]] = THREE.MathUtils.clamp(value, 0, 1);
    }
}

// 大厅和外景分别设置环境与补光，人物用局部面光源的近似柔光。保持原有草模渲染独立。
export function stageLighting(scene, object, light, ambient, renderer, sky) {
    const models = new Set(), actors = [], rigs = [];
    object.traverse(node => {
        const key = node.userData.setModel;
        if (key) models.add(key);
        if (contract.cast.includes(key) && node.userData.role) actors.push(node);
    });
    // 收集后再重组层次，避免遍历期间修改子树造成遗漏。
    const cast = actors.map(a => a.userData.role);
    for (const node of actors) {
        const faces = [], eyes = [], collars = node.children.filter(part => /^(SilkScarf|Neckband|Pin)/.test(part.name) || part.material?.name === 'Shirt');
        const head = new THREE.Group();
        head.position.set(0, 1.495, 0);
        const parts = node.children.filter(n => !['Silk', 'Tailored', 'Linen', 'Collar', 'Shirt'].includes(n.material?.name)
            && !/^(Braid|Embroidery|Jade|Brooch|SilkScarf|Pin)/.test(n.name));
        for (const part of parts) {
            part.traverse(child => {
                if (child.morphTargetInfluences) faces.push(child);
                if (child.material?.name === 'VitIris') eyes.push(child);
            });
            head.add(part);
            part.position.sub(head.position);
        }
        node.add(head);
        rigs.push({ head, faces, eyes, mobile: ['host', 'guest'].includes(node.userData.setModel),
            collars: collars.map(part => ({ part, start: part.position.clone() })) });
    }
    if (!models.size) return null;
    const lounge = models.has('loft');
    const indoors = models.has('hall') || models.has('atrium') || lounge;
    const warm = models.has('hall') || sky === 'dusk';
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = indoors ? 1.02 : 0.96;
    ambient.intensity = indoors ? 0.93 : 1.55;
    ambient.color.setHex(0xe8efff);
    ambient.groundColor.setHex(warm ? 0xb7764b : 0xb3a59b);
    const point = (color, power, x, y, z) => {
        const lamp = new THREE.PointLight(color, power, 16, 2);
        lamp.position.set(x, y, z);
        scene.add(lamp);
    };
    if (lounge) {
        light.position.set(-5.2, 3.3, 2.6);
        light.target.position.set(0, 1.1, 0);
        light.intensity = sky === 'day' ? 1.42 : 0.62;
        light.color.setHex(sky === 'day' ? 0xfff1d6 : 0xaacbff);
        Object.assign(light.shadow.camera, { left: -5, right: 5, top: 5, bottom: -5, near: 0.05, far: 20 });
        light.shadow.camera.updateProjectionMatrix();
        light.shadow.normalBias = 0.003;
        ambient.intensity = sky === 'day' ? 0.88 : 0.59;
        point(0xffc280, 14, -2.64, 2.17, -1.68);
        point(0xffb561, 12, 2.3, 2.19, -2.04);
        point(0xffdbc2, 8, 3.8, 2.78, -1.69);
    } else if (indoors) {
        light.position.set(-6, 4.5, 6);
        light.target.position.set(0, 1, 0);
        Object.assign(light.shadow.camera, { left: -6, right: 6, top: 6, bottom: -6, near: 0.05, far: 26 });
        light.shadow.camera.updateProjectionMatrix();
        light.shadow.normalBias = 0.004;
        light.intensity = 1.8;
        point(warm ? 0xffb164 : 0xe5f4ff, 75, -3.8, 4.4, -2.5);
        point(warm ? 0xffac4a : 0xffddaa, 46, 2.1, 4.2, -4.8);
        point(0xffd088, 18, 0, 3.7, 3.4);
    }
    if (rigs.length) {
        point(0xffe2c9, 6.2, -1.04, 2.27, 1.27);
        point(0xd7e8ff, 1.9, 1.48, 1.92, 1.53);
        point(0xffdbb8, 10, 1.45, 2.34, -0.98);
    }
    return {
        animate(t, duration) {
            for (const [i, rig] of rigs.entries()) {
                const pose = actingPose(cast[i], i, cast, t, duration);
                for (const node of rig.faces) applyPose(node, pose.weights);
                rig.head.rotation.set(pose.pitch, pose.yaw, pose.roll);
                if (rig.mobile) {
                    rig.head.position.set(0.028 * pose.shift, 0.009 * pose.breath, 0.007 * pose.shift + 0.008 * pose.breath);
                    for (const { part, start } of rig.collars) part.position.copy(start).add(rig.head.position);
                    rig.head.position.y += 1.495;
                }
                for (const eye of rig.eyes) eye.rotation.set(pose.eyeX, pose.eyeY, 0);
            }
        }, portrait: rigs.length > 0, lounge
    };
}
