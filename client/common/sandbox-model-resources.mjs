import * as THREE from 'three';
import { scene } from './sandbox-model-construction.mjs';
import { abortIfNeeded, check, checkSize, policy, schedule } from './sandbox-model-budget.mjs';
import { inspectGltf } from './sandbox-model-gltf.mjs';
import { mountGltf, measure } from './sandbox-model-mount.mjs';
import { release } from './sandbox-model-interaction.mjs';
import { selectTiles, terrainMesh, tileBytes, terrainBudget } from './sandbox-model-terrain.mjs';

async function proxy(data, signal, verifyBudget) {
    const limits = policy.budget();
    checkSize(data.byteLength, limits);
    const options = { flags: {}, limits, signal, pause: schedule(signal), progress() {} };
    const parsed = await inspectGltf(new Uint8Array(data), true, options);
    verifyBudget({ ...parsed.stats, decoded: parsed.stats.decoded + parsed.stats.textureBytes });
    const candidate = await mountGltf(parsed, options);
    try {
        abortIfNeeded(signal);
        measure(candidate, limits);
        const root = new THREE.Group();
        // 代理使用 glTF 的 Y 向上坐标，节点的平移与旋转仍在 Z 向上的场景中。
        candidate.rotation.x = Math.PI / 2;
        root.add(candidate);
        return root;
    } catch (error) { release(candidate); throw error; }
}

async function terrainGroup(info, ref, rpc, { camera, controls, draw, status, terrainChanged }, signal) {
    const group = new THREE.Group();
    // 根块采样可能遗漏峰值，取景必须覆盖后续近景块的完整高度范围。
    const half = new THREE.Vector3(info.width, info.depth, info.height).multiplyScalar(0.5);
    group.boundingBox = new THREE.Box3(half.clone().negate(), half);
    const tiles = new Map();
    let timer, generation = 0, streaming, disposed = false;
    async function change(keys, currentSignal) {
        const ticket = ++generation;
        const missing = keys.filter(key => !tiles.has(key));
        if (!missing.length && keys.length === tiles.size) return;
        const created = [];
        if (missing.length) {
            const { data } = await rpc('preview', { ...ref, tiles: missing }, currentSignal);
            abortIfNeeded(currentSignal);
            if (ticket !== generation) return;
            check(data.byteLength === tileBytes * missing.length);
            for (let i = 0; i < missing.length; i++) {
                const { position, index } = terrainMesh(info, missing[i], new Uint8Array(data, i * tileBytes, tileBytes));
                const geometry = new THREE.BufferGeometry();
                geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
                geometry.setIndex(new THREE.BufferAttribute(index, 1));
                geometry.computeVertexNormals();
                const material = new THREE.MeshStandardMaterial({ color: new THREE.Color(0.28, 0.46, 0.25),
                    roughness: 1, side: THREE.DoubleSide, wireframe: !!group.children[0]?.material.wireframe });
                const mesh = new THREE.Mesh(geometry, material);
                mesh.castShadow = mesh.receiveShadow = !!group.children[0]?.castShadow;
                created.push(mesh);
            }
        }
        for (const [key, mesh] of tiles) {
            if (keys.includes(key)) continue;
            group.remove(mesh);
            release(mesh);
            tiles.delete(key);
        }
        created.forEach((mesh, i) => { group.add(mesh); tiles.set(missing[i], mesh); });
        group.updateMatrixWorld(true);
        if (group.parent) terrainChanged();
        draw();
    }
    async function refresh() {
        if (disposed || !group.parent) return;
        streaming?.abort();
        streaming = new AbortController();
        const { signal: requestSignal } = streaming;
        const point = group.worldToLocal(camera.position.clone());
        try {
            await change(selectTiles(info, point.toArray()), requestSignal);
        } catch {
            if (!requestSignal.aborted) status('地形区块更新失败，已保留原预览。请检查权限并重新取景。', true);
        }
    }
    function scheduleUpdate() {
        streaming?.abort();
        generation++;
        clearTimeout(timer);
        timer = setTimeout(refresh, 160);
    }
    group.disposeTerrain = () => {
        disposed = true;
        streaming?.abort();
        generation++;
        clearTimeout(timer);
        controls.removeEventListener('change', scheduleUpdate);
    };
    await change(['0_0_0'], signal);
    // 所有代理加载完且定位到场景坐标后，才可按当前机位替换根块。
    group.startTerrain = () => {
        if (disposed) return;
        controls.addEventListener('change', scheduleUpdate);
        scheduleUpdate();
    };
    return group;
}

export async function prepareResources(parameters, buffers, signal, rpc, view) {
    const resources = new Map(), stats = new Map(buffers);
    try {
        const visible = scene.visible(scene.validate(parameters));
        for (const item of visible.filter(scene.external)) {
            if (scene.piece(item)) {
                const { loadSetPiece } = await import('./sandbox-model-film.mjs');
                view.status('正在装载内置影视模型…');
                resources.set(item.id, await loadSetPiece(item, rpc, signal, parameters.nodes.indexOf(item)));
                continue;
            }
            const { assetId, version, digest, type } = item;
            const ref = { assetId, version, digest, type };
            view.status(type === 'Terrain' ? '正在加载地形…' : '正在核对资产代理…');
            const result = await rpc('preview', ref, signal);
            const verify = measured => {
                stats.set(item.id, measured);
                scene.inspect(parameters, stats);
            };
            let object;
            if (type === 'Terrain') {
                const info = result.terrain;
                check(info && Number.isInteger(info.levels) && info.levels >= 0 && info.levels <= 7
                    && [info.width, info.depth, info.height].every(n => Number.isFinite(n) && n >= 0.001 && n <= 10000));
                verify(terrainBudget);
                object = await terrainGroup(info, ref, rpc, view, signal);
            } else object = await proxy(result.data, signal, verify);
            resources.set(item.id, object);
            abortIfNeeded(signal);
        }
        return resources;
    } catch (error) {
        release(...resources.values());
        if (signal.aborted) throw new Error('已取消资产加载，请重试。');
        throw error;
    }
}
