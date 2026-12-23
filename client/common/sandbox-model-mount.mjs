import * as THREE from 'three';
import { abortIfNeeded, check, checkBudget, combine, policy, schedule } from './sandbox-model-budget.mjs';
import { prepareModel } from './sandbox-model-import.mjs';
import { release } from './sandbox-model-interaction.mjs';

function rootOrder(json) {
    const order = [];
    function visit(index) {
        for (const child of json.nodes[index].children || []) visit(child);
        order.push(index);
    }
    for (const root of json.scenes[json.scene ?? 0].nodes) visit(root);
    return order;
}

// 让加载器复用同一份材质、纹理和几何缓存。先按叶到根预热依赖，避免一次递归展开整个场景。
export async function mountGltf({ json, views }, { flags, progress, pause, signal }) {
    const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
    const loader = new GLTFLoader();
    const order = rootOrder(json);
    const resources = new Set();
    const selected = json.scenes[json.scene ?? 0];
    json.scenes = [selected];
    json.scene = 0;
    json.cameras = [];
    const manager = new THREE.LoadingManager();
    manager.setURLModifier(url => {
        check(/^(?:blob:|data:image\/(?:png|jpeg);base64,)/.test(url));
        return url;
    });
    loader.register(parser => {
        parser.textureLoader = new THREE.TextureLoader(manager);
        const loadTexture = parser.loadTexture.bind(parser);
        parser.loadTexture = async index => {
            const texture = await loadTexture(index);
            check(texture?.isTexture, '贴图解析失败，请改用内嵌的 PNG 或 JPEG 后重试。');
            return texture;
        };
        parser.loadBuffer = () => Promise.reject(new Error('请使用内嵌模型。'));
        parser.loadBufferView = async index => {
            const view = views[index];
            return view.byteOffset === 0 && view.length === view.buffer.byteLength ? view.buffer : view.slice().buffer;
        };
        const original = parser.loadMesh.bind(parser);
        parser.loadMesh = async index => {
            const mesh = json.meshes[index];
            if (mesh.primitives.length <= 16) return original(index);
            const group = new THREE.Group();
            resources.add(group);
            for (let i = 0; i < mesh.primitives.length; i += 16) {
                const id = json.meshes.push({ ...mesh, primitives: mesh.primitives.slice(i, i + 16) }) - 1;
                try {
                    const part = await original(id);
                    if (part.isMesh) group.add(part);
                    else group.add(...part.children.slice());
                } finally { json.meshes.pop(); }
                await pause(true);
            }
            return group;
        };
        return {
            name: 'PivotLocalBuffer',
            async beforeRoot() {
                for (let i = 0; i < order.length; i++) {
                    const index = order[i];
                    const node = json.nodes[index];
                    const proxy = flags.quality ? node.extras?.pivotProxyMesh : undefined;
                    if (proxy !== undefined) {
                        // 代理使用独立子节点，共享原节点变换。导出只取原始精度。
                        const full = await parser.getDependency('mesh', node.mesh);
                        resources.add(full);
                        const low = await parser.getDependency('mesh', proxy);
                        resources.add(low);
                        delete node.mesh;
                        const parent = await parser.getDependency('node', index);
                        const main = full.clone(), reduced = low.clone();
                        main.userData.pivotDetail = 'full';
                        reduced.userData.pivotDetail = 'proxy';
                        reduced.visible = false;
                        parent.add(main, reduced);
                    }
                    resources.add(await parser.getDependency('node', index));
                    if (i % 16 === 0 || i === order.length - 1) {
                        progress(2, (i + 1) / order.length);
                        await pause(true);
                    } else await pause();
                }
            }
        };
    });
    try {
        abortIfNeeded(signal);
        const result = await loader.parseAsync(json, '');
        return result.scene;
    } catch (error) {
        release(...[...resources].filter(item => !item.parent));
        throw error;
    }
}

async function createModel(parsed, ext, options) {
    if (parsed.views) return mountGltf(parsed, options);
    if (ext === 'obj') {
        const { OBJLoader } = await import('three/addons/loaders/OBJLoader.js');
        return new OBJLoader().parse(parsed.content);
    }
    const Loader = ext === 'stl' ? (await import('three/addons/loaders/STLLoader.js')).STLLoader
        : (await import('three/addons/loaders/PLYLoader.js')).PLYLoader;
    const geometry = new Loader().parse(parsed.buffer);
    if (!geometry.attributes.normal) geometry.computeVertexNormals();
    return new THREE.Mesh(geometry, options.material());
}

export function measure(object, limits) {
    let triangles = 0, vertices = 0, meshes = 0, bytes = 0;
    const tested = new Set();
    object.updateMatrixWorld(true);
    const box = new THREE.Box3();
    object.traverseVisible(node => {
        if (node.disposeTerrain && node.boundingBox) box.union(node.boundingBox.clone().applyMatrix4(node.matrixWorld));
        if (!node.isMesh) return;
        const { geometry } = node;
        const positions = geometry.getAttribute('position');
        const index = geometry.index;
        const n = node.isInstancedMesh ? node.count : 1;
        triangles += (index || positions).count / 3 * n;
        vertices += positions.count * n;
        meshes++;
        if (!tested.has(geometry)) {
            check(!index?.array.some(i => i >= positions.count), '模型的面索引无效，请检查原文件。');
            if (!geometry.boundingBox) geometry.computeBoundingBox();
            for (const attribute of Object.values(geometry.attributes)) bytes += attribute.count * attribute.itemSize * attribute.array.BYTES_PER_ELEMENT;
            bytes += index?.array.byteLength || 0;
            tested.add(geometry);
        }
        if (node.isInstancedMesh) {
            bytes += node.instanceMatrix.array.byteLength;
            node.computeBoundingBox();
        }
        const bounds = node.isInstancedMesh ? node.boundingBox : geometry.boundingBox;
        box.union(bounds.clone().applyMatrix4(node.matrixWorld));
    });
    checkBudget({ triangles, vertices, primitives: meshes, decoded: bytes }, limits);
    const length = box.getSize(new THREE.Vector3()).length();
    check(triangles && Number.isFinite(length) && length > 0 && length <= 1e12, '未找到有效的三维网格，请检查模型数据。');
    return { box, faces: triangles, bytes, vertices };
}

export async function loadModel(file, options) {
    const { flags, signal, progress, renderer, previous, quality } = options;
    const ext = file.name.split('.').pop().toLowerCase();
    const parsed = await prepareModel(file, ext, options);
    const limits = policy.budget(flags);
    combine([...previous, parsed.stats], limits);
    const pause = schedule(signal);
    progress(2, 0);
    await pause(true);
    const candidate = await createModel(parsed, ext, { ...options, pause });
    try {
        abortIfNeeded(signal);
        const { box, faces } = measure(candidate, limits);
        const textures = new Set();
        candidate.traverse(node => {
            if (!node.isMesh) return;
            for (const mat of [node.material].flat()) {
                for (const value of Object.values(mat)) if (value?.isTexture) textures.add(value);
            }
        });
        progress(3, 0);
        await pause(true);
        let uploaded = 0;
        for (const texture of textures) {
            quality.texture(texture);
            renderer.initTexture(texture);
            progress(3, ++uploaded / textures.size);
            await pause(true);
        }
        abortIfNeeded(signal);
        return { candidate, stats: parsed.stats, box, faces };
    } catch (error) {
        release(candidate);
        throw error;
    }
}
