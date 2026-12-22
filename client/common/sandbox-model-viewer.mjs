/* 仅由离线沙箱运行。模型文件在隔离页内读取，宿主仅接收用户主动导出的结果。 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { startStudio } from './studio.mjs';
import { inspectModel } from './sandbox-model-formats.mjs';

const byId = id => document.getElementById(id);
const canvas = document.querySelector('canvas');
const css = getComputedStyle(document.body);
const color = key => new THREE.Color(css.getPropertyValue(key).trim());
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
const controls = new OrbitControls(camera, canvas);
const center = new THREE.Vector3();
const bounds = new THREE.Box3();
const isDark = document.body.classList.contains('dark-mode')
    || (!document.body.classList.contains('light-mode') && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
const grid = new THREE.GridHelper(1, 16, color('--text-muted'), color('--border'));
for (const [index, mat] of [grid.material].flat().entries()) {
    mat.transparent = true;
    mat.depthWrite = false;
    // 主轴略清晰、细网格轻柔退后，避免抢夺三维实体视觉焦点。
    mat.opacity = isDark ? (index === 0 ? 0.42 : 0.24) : (index === 0 ? 0.36 : 0.55);
}
let renderer;
let subject;
let fileName = '模型';
let revision = 0;
let importedItems = [];
let activeImportId = null;
let nextImportSeq = 1;
let importQueue = Promise.resolve();
let importGeneration = 0;
const MAX_SCENE_FACES = 300000;
const defaultImportState = () => ({
    scale: 1,
    pos: [0, 0, 0],
    rot: [0, 0, 0],
    overrideMaterial: false,
    color: '#8fb6a9',
    metallic: 0.1,
    roughness: 0.45
});
const listImportItems = () => importedItems.map(({ id, name }) => ({ id, name }));
function updateImportedSummary() {
    if (!subject?.userData?.isImportedScene) return;
    const totalFaces = importedItems.reduce((sum, item) => sum + (item.triangles || 0), 0);
    subject.userData.triangles = totalFaces;
    fileName = importedItems.length === 1 ? importedItems[0].name : `组合导入模型（${importedItems.length} 个）`;
    if (byId('model-name')) byId('model-name').textContent = fileName;
    if (byId('save')) byId('save').disabled = importedItems.length === 0;
}
function applyEntryState(entry, state) {
    if (!entry) return;
    const scale = Math.max(0.01, Math.min(100, Number(state.scale) || 1));
    const pos = Array.isArray(state.pos) ? state.pos.map(v => Number(v) || 0) : [0, 0, 0];
    const rot = Array.isArray(state.rot) ? state.rot.map(v => Number(v) || 0) : [0, 0, 0];
    entry.state = {
        scale,
        pos,
        rot,
        overrideMaterial: Boolean(state.overrideMaterial),
        color: state.color || '#8fb6a9',
        metallic: Math.max(0, Math.min(1, Number(state.metallic ?? 0.1))),
        roughness: Math.max(0, Math.min(1, Number(state.roughness ?? 0.45)))
    };
    entry.group.scale.setScalar(scale);
    entry.group.position.set(entry.basePosition.x + pos[0], entry.basePosition.y + pos[1], entry.basePosition.z + pos[2]);
    entry.group.rotation.set(
        THREE.MathUtils.degToRad(rot[0]),
        THREE.MathUtils.degToRad(rot[1]),
        THREE.MathUtils.degToRad(rot[2])
    );
    entry.group.traverse(node => {
        if (!node.isMesh) return;
        if (!entry.originalMaterials.has(node)) entry.originalMaterials.set(node, node.material);
        if (entry.state.overrideMaterial) {
            const prev = node.material;
            const created = new THREE.MeshStandardMaterial({
                color: new THREE.Color(entry.state.color),
                metalness: entry.state.metallic,
                roughness: entry.state.roughness,
                wireframe: byId('wire')?.getAttribute('aria-pressed') === 'true'
            });
            if (prev && prev !== entry.originalMaterials.get(node)) prev.dispose?.();
            node.material = created;
        } else {
            const orig = entry.originalMaterials.get(node);
            if (orig && node.material !== orig) {
                node.material?.dispose?.();
                node.material = orig;
            }
        }
    });
}
let frame = 0;
let alive = true;
let studio;

function status(text, error = false) {
    const footer = byId('status');
    footer.textContent = text;
    footer.toggleAttribute('data-error', error);
}
function readNumber(id) {
    const field = byId(id);
    if (!field.value || !field.checkValidity()) {
        field.focus();
        throw new Error('请填写有效参数，范围为 ' + field.min + ' 到 ' + field.max + '。');
    }
    return field.valueAsNumber;
}
function draw() {
    if (frame || !renderer || !alive) return;
    frame = requestAnimationFrame(() => {
        frame = 0;
        renderer.render(scene, camera);
    });
}
function fit() {
    if (!subject || !renderer) return;
    bounds.setFromObject(subject, true);
    const size = bounds.getSize(new THREE.Vector3());
    const radius = Math.max(size.length() / 2, 0.00001);
    bounds.getCenter(center);
    const halfAngle = Math.min(Math.atan(Math.tan(Math.PI / 9) * camera.aspect), Math.PI / 9);
    const distance = radius * 1.1 / Math.sin(halfAngle);
    camera.near = distance / 1000;
    camera.far = distance * 80;
    camera.position.set(1.35, 1.1, 1.75).setLength(distance).add(center);
    camera.updateProjectionMatrix();
    controls.target.copy(center);
    controls.minDistance = radius * 0.1;
    controls.maxDistance = distance * 20;
    controls.update();
    grid.position.set(center.x, bounds.min.y - radius / 200, center.z);
    grid.scale.setScalar(radius * 4);
    const dims = [size.x, size.y, size.z].map(value => Number(value.toPrecision(5))).join(' × ');
    byId('stats').textContent = '包围盒 ' + dims + ' · ' + subject.userData.triangles.toLocaleString('zh-CN') + ' 个三角面';
    draw();
}
function resize() {
    const box = byId('viewport');
    if (!box.clientWidth || !box.clientHeight || !renderer) return;
    renderer.setSize(box.clientWidth, box.clientHeight, false);
    camera.aspect = box.clientWidth / box.clientHeight;
    fit();
}
function release(object) {
    const disposable = new Set();
    object?.traverse(node => {
        if (node.geometry) disposable.add(node.geometry);
        for (const material of [node.material].flat()) {
            if (!material) continue;
            disposable.add(material);
            for (const value of Object.values(material)) if (value?.isTexture) disposable.add(value);
        }
    });
    for (const item of disposable) item.dispose();
}
function material() {
    return new THREE.MeshStandardMaterial({ color: color('--primary'), roughness: 0.48, metalness: 0.12, side: THREE.DoubleSide });
}
async function parseFile(file) {
    const ext = file.name.split('.').pop().toLowerCase();
    if (!['glb', 'gltf', 'obj', 'stl', 'ply'].includes(ext)) throw new Error('请选择 GLB、内嵌 glTF、OBJ、STL 或 PLY 模型。');
    if (!file.size || file.size > 16 * 1024 * 1024) throw new Error('请选择不超过 16 MiB 的非空模型。');
    const buffer = await file.arrayBuffer();
    const parsed = inspectModel(buffer, ext);
    if (ext === 'glb' || ext === 'gltf') {
        const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
        const loader = new GLTFLoader();
        loader.register(parser => {
            // connect-src 禁止 fetch。直接解码已验证的内嵌缓冲区，贴图交给受 img-src 限制的图片元素。
            parser.textureLoader = new THREE.TextureLoader(parser.options.manager);
            if (ext === 'gltf') {
                parser.loadBuffer = index => index === 0 ? Promise.resolve(parsed.payload.buffer) : Promise.reject(new Error('无效的缓冲区。'));
            }
            return { name: 'PivotLocalBuffer' };
        });
        const model = await loader.parseAsync(ext === 'glb' ? buffer : parsed.json, '');
        return model.scene;
    }
    if (ext === 'obj') {
        const { OBJLoader } = await import('three/addons/loaders/OBJLoader.js');
        return new OBJLoader().parse(parsed);
    }
    const Loader = ext === 'stl' ? (await import('three/addons/loaders/STLLoader.js')).STLLoader
        : (await import('three/addons/loaders/PLYLoader.js')).PLYLoader;
    const geometry = new Loader().parse(buffer);
    if (!geometry.attributes.normal) geometry.computeVertexNormals();
    return new THREE.Mesh(geometry, material());
}

function setWireframe(enabled) {
    subject?.traverse(node => {
        for (const mat of [node.material].flat()) if (mat) mat.wireframe = enabled;
    });
    byId('wire').setAttribute('aria-pressed', String(enabled));
    draw();
}

function show(object, name) {
    importGeneration++;
    revision++;
    importedItems = [];
    activeImportId = null;
    if (object?.userData?.empty === true) {
        if (subject) {
            scene.remove(subject);
            release(subject);
            subject = null;
        }
        fileName = name;
        if (byId('model-name')) byId('model-name').textContent = name;
        if (byId('stats')) byId('stats').textContent = '空白画布 · 0 个三角面';
        if (byId('save')) byId('save').disabled = true;
        if (byId('scale')) byId('scale').value = 1;
        if (byId('angle')) byId('angle').value = 0;
        draw();
        status('空白画布 — 可点击「AI 助手」生成或「导入模型」开始。');
        return;
    }
    let faces = 0;
    object.traverse(node => {
        if (!node.isMesh) return;
        const positions = node.geometry.getAttribute('position');
        const indices = node.geometry.index;
        faces += (indices || positions).count / 3;
        if (faces > 300000) throw new Error('模型超过 30 万个三角面，请先简化网格。');
        if (indices?.array.some(index => index >= positions.count)) throw new Error('模型的面索引无效，请检查原文件。');
    });
    const box = new THREE.Box3().setFromObject(object, true);
    const length = box.getSize(new THREE.Vector3()).length();
    if (!faces || !Number.isFinite(length) || !length || length > 1e12) throw new Error('未找到有效的三维网格，请检查模型数据。');
    const previous = subject;
    const pivot = box.getCenter(new THREE.Vector3());
    const offset = new THREE.Group();
    offset.position.copy(pivot).negate();
    offset.add(object);
    subject = new THREE.Group();
    subject.userData.triangles = faces;
    subject.userData.basePosition = pivot.clone();
    subject.position.copy(pivot);
    subject.add(offset);
    scene.add(subject);
    if (previous) {
        scene.remove(previous);
        release(previous);
    }
    fileName = name;
    byId('model-name').textContent = name;
    byId('save').disabled = false;
    byId('scale').value = 1;
    byId('angle').value = 0;
    setWireframe(false);
    fit();
    status('拖动旋转，滚轮或双指缩放。聚焦画布后可用方向键和加减键。');
}

async function replaceModel(file, { silent = false } = {}) {
    const ticket = ++revision;
    let candidate;
    byId('save').disabled = true;
    if (!silent) status(file ? '正在读取本地模型…' : '正在生成模型…');
    try {
        candidate = await parseFile(file);
        if (ticket !== revision || !alive) return { ok: false, canceled: true, name: file?.name || '未命名文件' };
        let faces = 0;
        candidate.traverse(node => {
            if (!node.isMesh) return;
            const positions = node.geometry.getAttribute('position');
            const indices = node.geometry.index;
            faces += (indices || positions).count / 3;
            if (faces > MAX_SCENE_FACES) throw new Error('模型超过 30 万个三角面，请先简化网格。');
            if (indices?.array.some(index => index >= positions.count)) throw new Error('模型的面索引无效，请检查原文件。');
        });
        const box = new THREE.Box3().setFromObject(candidate, true);
        const length = box.getSize(new THREE.Vector3()).length();
        if (!faces || !Number.isFinite(length) || !length || length > 1e12) throw new Error('未找到有效的三维网格，请检查模型数据。');
        const size = box.getSize(new THREE.Vector3());
        const existingFaces = importedItems.reduce((sum, item) => sum + (item.triangles || 0), 0);
        if (existingFaces + faces > MAX_SCENE_FACES) {
            throw new Error(`组合场景超过 ${MAX_SCENE_FACES.toLocaleString('zh-CN')} 个三角面，请减少已导入模型或先简化网格。`);
        }
        const pivot = box.getCenter(new THREE.Vector3());
        const offset = new THREE.Group();
        offset.position.copy(pivot).negate();
        offset.add(candidate);
        const itemGroup = new THREE.Group();
        itemGroup.position.copy(pivot);
        itemGroup.add(offset);
        if (!subject?.userData?.isImportedScene) {
            if (subject) { scene.remove(subject); release(subject); }
            subject = new THREE.Group();
            subject.userData.isImportedScene = true;
            importedItems = [];
            scene.add(subject);
        }
        const initialState = defaultImportState();
        // 叠加导入后续模型时自动按包围盒并排错开摆放，避免与原模型完全重合难以分辨。
        if (importedItems.length > 0) {
            subject.updateMatrixWorld(true);
            const existingBox = new THREE.Box3().setFromObject(subject, true);
            const existingSize = existingBox.getSize(new THREE.Vector3());
            if (Number.isFinite(existingBox.max.x) && existingSize.x > 0) {
                const gap = Math.max(size.x * 0.25, existingSize.x * 0.12, 2);
                const targetCenterX = existingBox.max.x + gap + size.x / 2;
                initialState.pos = [Number((targetCenterX - pivot.x).toFixed(3)), 0, 0];
            }
        }
        const entry = {
            id: 'imp-' + (nextImportSeq++),
            name: file.name,
            group: itemGroup,
            basePosition: pivot.clone(),
            triangles: faces,
            state: initialState,
            originalMaterials: new WeakMap()
        };
        subject.add(itemGroup);
        importedItems.push(entry);
        activeImportId = entry.id;
        applyEntryState(entry, initialState);
        const wireframeEnabled = byId('wire')?.getAttribute('aria-pressed') === 'true';
        if (wireframeEnabled) {
            entry.group.traverse(node => {
                for (const mat of [node.material].flat()) if (mat) mat.wireframe = true;
            });
        }
        updateImportedSummary();
        fit();
        studio.imported({ items: listImportItems(), activeId: activeImportId, state: { ...entry.state } });
        return { ok: true, name: file.name };
    } catch (error) {
        const detail = /[\u3400-\u9fff]/.test(error.message) ? error.message : '读取失败，请检查模型格式及数据是否完整。';
        if (ticket === revision && !silent) {
            status(`${file?.name ? file.name + '：' : ''}${detail}`, true);
        }
        return { ok: false, name: file?.name || '未命名文件', error: detail };
    } finally {
        if (candidate && candidate.parent === null) release(candidate);
        if (ticket === revision) byId('save').disabled = !subject || (subject.userData?.isImportedScene && !importedItems.length);
    }
}

async function serialize(source, format) {
    // GLTFExporter 会把线框材质序列化为线段。导出使用独立的材质快照，保持预览状态与实体拓扑。
    const model = source.clone();
    const solid = mat => {
        const copy = mat.clone();
        copy.wireframe = false;
        if (format === 'usdz') copy.side = THREE.FrontSide;
        return copy;
    };
    model.traverse(node => {
        if (node.isMesh) node.material = Array.isArray(node.material) ? node.material.map(solid) : solid(node.material);
    });
    model.updateMatrixWorld(true);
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

async function save(format) {
    if (!subject || byId('save').disabled) return;
    const ticket = revision;
    byId('save').disabled = true;
    status('正在准备导出…');
    try {
        const result = await serialize(subject, format);
        if (ticket !== revision || !alive) return;
        window.PivotExport.save(result, fileName.replace(/\.[^.]+$/, '') + '.' + format);
        status('已提交导出请求，请在工作台确认下载。');
    } catch (_) {
        if (ticket === revision) status('导出失败，请简化模型、检查 16 MiB 大小限制或更换格式。', true);
    } finally {
        if (ticket === revision) byId('save').disabled = false;
    }
}

async function importBatch(files) {
    const generation = importGeneration;
    const results = [];
    for (const [index, file] of files.entries()) {
        if (!alive || generation !== importGeneration) return;
        status(`正在读取第 ${index + 1} / ${files.length} 个模型：${file.name}`);
        results.push(await replaceModel(file, { silent: true }));
    }
    const succeeded = results.filter(item => item.ok);
    const failed = results.filter(item => !item.ok);
    if (!failed.length) {
        status(`已导入 ${succeeded.length} 个模型${succeeded.length > 1 ? '，可在右侧切换并分别调整' : ''}。`);
    } else {
        const names = failed.map(item => `${item.name}（${item.error}）`).join('；');
        status(`已导入 ${succeeded.length} / ${results.length} 个模型。失败文件：${names}`, true);
    }
}
function enqueueImport(files) {
    importQueue = importQueue.catch(() => {}).then(() => importBatch(files));
    return importQueue;
}
byId('open').onclick = () => studio.requestImport();
byId('file').onchange = event => {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (files.length && !event.target.disabled) void enqueueImport(files);
};
function setExportMenuOpen(open) {
    const menu = byId('export-menu');
    const btn = byId('save');
    menu.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
}
byId('save').onclick = () => setExportMenuOpen(byId('export-menu').hidden);
for (const item of document.querySelectorAll('[data-export-format]')) {
    item.onclick = () => {
        setExportMenuOpen(false);
        try { studio.applyEdits(); void save(item.dataset.exportFormat); }
        catch (error) { status(error.message, true); }
    };
}
document.addEventListener('click', event => {
    if (!event.target.closest?.('.export-dropdown')) setExportMenuOpen(false);
});
byId('fit').onclick = fit;
byId('wire').onclick = () => setWireframe(byId('wire').getAttribute('aria-pressed') !== 'true');
byId('grid').onclick = () => {
    grid.visible = !grid.visible;
    byId('grid').setAttribute('aria-pressed', String(grid.visible));
    draw();
};
document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !byId('export-menu').hidden) {
        setExportMenuOpen(false);
        byId('save').focus();
        return;
    }
    if (event.key === 'Escape') {
        if (!document.body.classList.contains('preview-only') && studio?.requestBack) studio.requestBack();
        else window.parent.postMessage({ type: 'pivot-model-close', token: location.hash.slice(1) }, '*');
    }
    if (event.target !== canvas || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', '+', '-', '='].includes(event.key)) return;
    event.preventDefault();
    const position = new THREE.Spherical().setFromVector3(camera.position.clone().sub(controls.target));
    if (event.key === 'ArrowLeft') position.theta -= 0.15;
    else if (event.key === 'ArrowRight') position.theta += 0.15;
    else if (event.key === 'ArrowUp') position.phi -= 0.15;
    else if (event.key === 'ArrowDown') position.phi += 0.15;
    else position.radius *= event.key === '-' ? 1.15 : 1 / 1.15;
    camera.position.setFromSpherical(position.makeSafe()).add(controls.target);
    controls.update();
});

const observer = new ResizeObserver(resize);
window.addEventListener('pagehide', () => {
    alive = false;
    revision++;
    observer.disconnect();
    cancelAnimationFrame(frame);
    controls.dispose();
    release(scene);
    renderer?.dispose();
    renderer?.forceContextLoss();
}, { once: true });
try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    const keyLight = new THREE.DirectionalLight(new THREE.Color().setScalar(1), 1.9);
    keyLight.position.set(4, 7, 5);
    const fillLight = new THREE.DirectionalLight(new THREE.Color().setScalar(1), 0.72);
    fillLight.position.set(-5, 3, 2);
    const rimLight = new THREE.DirectionalLight(new THREE.Color().setScalar(1), 0.55);
    rimLight.position.set(-2, 4, -6);
    scene.add(grid, keyLight, fillLight, rimLight, new THREE.HemisphereLight(new THREE.Color().setScalar(1), color('--text-muted'), 1.35));
    controls.addEventListener('change', draw);
    observer.observe(byId('viewport'));
    resize();
    studio = startStudio({
        show, release, status, readNumber, draw, canvas, camera,
        pivot: () => subject.position.clone(),
        importedTransform(state) {
            const entry = importedItems.find(item => item.id === activeImportId);
            if (!entry) return;
            applyEntryState(entry, state);
            revision++;
            fit();
        },
        selectImported(id) {
            const entry = importedItems.find(item => item.id === id);
            if (!entry) return null;
            activeImportId = entry.id;
            return { items: listImportItems(), activeId: activeImportId, state: { ...entry.state } };
        },
        selectImportedAt(event) {
            if (!subject || !renderer) return null;
            const rect = canvas.getBoundingClientRect();
            const raycaster = new THREE.Raycaster();
            raycaster.setFromCamera({
                x: ((event.clientX - rect.left) / rect.width) * 2 - 1,
                y: 1 - ((event.clientY - rect.top) / rect.height) * 2
            }, camera);
            const hit = raycaster.intersectObjects(subject.children, true)[0];
            if (!hit) return null;
            const entry = importedItems.find(item => item.group === hit.object || item.group.getObjectById(hit.object.id));
            if (!entry) return null;
            activeImportId = entry.id;
            return { items: listImportItems(), activeId: activeImportId, state: { ...entry.state } };
        },
        removeImported(id) {
            const idx = importedItems.findIndex(item => item.id === id);
            if (idx < 0) return null;
            const [removed] = importedItems.splice(idx, 1);
            subject?.remove(removed.group);
            release(removed.group);
            revision++;
            if (!importedItems.length) return { empty: true };
            const nextEntry = importedItems[Math.min(idx, importedItems.length - 1)];
            activeImportId = nextEntry.id;
            updateImportedSummary();
            fit();
            return { empty: false, items: listImportItems(), activeId: activeImportId, state: { ...nextEntry.state } };
        }
    });
} catch (_) {
    status('无法启动三维视图，请使用支持 WebGL 2 的浏览器并开启硬件加速。', true);
    for (const control of document.querySelectorAll('button, input, select')) control.disabled = true;
}
