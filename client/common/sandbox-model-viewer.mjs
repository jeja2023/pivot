/* 仅由离线沙箱运行。模型文件在隔离页内读取，宿主仅接收用户主动导出的结果。 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Brush, Evaluator, ADDITION, INTERSECTION, SUBTRACTION } from 'three-bvh-csg';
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
const grid = new THREE.GridHelper(1, 16, color('--text-muted'), color('--border'));
let renderer;
let subject;
let fileName = '模型';
let revision = 0;
let frame = 0;
let alive = true;

function status(text, error = false) {
    byId('status').textContent = text;
    byId('status').toggleAttribute('data-error', error);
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
function createPart() {
    const width = readNumber('width');
    const round = byId('shape').value === 'round';
    const depth = round ? width : readNumber('depth');
    const height = readNumber('height');
    const op = byId('operation').value;
    const diameter = op === 'none' ? 0 : readNumber('diameter');
    if (diameter >= Math.min(width, depth)) throw new Error('工具直径须小于主体的宽度和深度。');
    const geometry = round ? new THREE.CylinderGeometry(width / 2, width / 2, height, 64)
        : new THREE.BoxGeometry(width, height, depth);
    if (!diameter) return new THREE.Mesh(geometry, material());
    const base = new Brush(geometry, material());
    const tool = new Brush(new THREE.CylinderGeometry(diameter / 2, diameter / 2, op === 'add' ? height : height * 2, 48), base.material);
    if (op === 'add') tool.position.y = height * 0.75;
    base.updateMatrixWorld();
    tool.updateMatrixWorld();
    const evaluator = new Evaluator();
    // 共用切割边上的顶点，降低贯穿孔两侧出现悬空边的概率。
    evaluator.useCDTClipping = true;
    evaluator.useGroups = false;
    try {
        const result = evaluator.evaluate(base, tool, { subtract: SUBTRACTION, add: ADDITION, intersect: INTERSECTION }[op]);
        result.geometry.normalizeNormals();
        return new THREE.Mesh(result.geometry, material());
    } finally {
        base.disposeCacheData();
        tool.disposeCacheData();
        release(base);
        tool.geometry.dispose();
    }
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
    subject.position.copy(pivot);
    subject.add(offset);
    scene.add(subject);
    if (previous) {
        scene.remove(previous);
        release(previous);
    }
    fileName = name;
    byId('model-name').textContent = name;
    byId('scale').value = 1;
    byId('angle').value = 0;
    setWireframe(false);
    fit();
    status('拖动旋转，滚轮或双指缩放。聚焦画布后可用方向键和加减键。');
}

async function replaceModel(file) {
    const ticket = ++revision;
    let candidate;
    byId('save').disabled = true;
    status(file ? '正在读取本地模型…' : '正在生成模型…');
    try {
        candidate = file ? await parseFile(file) : createPart();
        if (ticket !== revision || !alive) return;
        show(candidate, file ? file.name : (byId('shape').value === 'round' ? '圆柱体' : '长方体'));
    } catch (error) {
        if (ticket === revision) status(/[\u3400-\u9fff]/.test(error.message) ? error.message : '读取失败，请检查模型格式及数据是否完整。', true);
    } finally {
        if (candidate && candidate.parent === null) release(candidate);
        if (ticket === revision) byId('save').disabled = !subject;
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

async function save() {
    if (!subject || byId('save').disabled) return;
    const ticket = revision;
    const format = byId('format').value;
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

byId('open').onclick = () => byId('file').click();
byId('file').onchange = event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) replaceModel(file);
};
byId('shape').onchange = () => {
    const round = byId('shape').value === 'round';
    byId('width-label').textContent = round ? '主体直径' : '宽度';
    byId('depth-field').hidden = round;
};
byId('operation').onchange = () => { byId('diameter-field').hidden = byId('operation').value === 'none'; };
byId('generate').onclick = () => replaceModel();
byId('transform').onclick = () => {
    if (!subject) return;
    try {
        const scale = readNumber('scale');
        const angle = readNumber('angle');
        subject.scale.setScalar(scale);
        subject.rotation.y = THREE.MathUtils.degToRad(angle);
        fit();
        status('已调整当前模型。导出将包含本次变换。');
    } catch (error) { status(error.message, true); }
};
byId('save').onclick = save;
byId('fit').onclick = fit;
byId('wire').onclick = () => setWireframe(byId('wire').getAttribute('aria-pressed') !== 'true');
byId('grid').onclick = () => {
    grid.visible = !grid.visible;
    byId('grid').setAttribute('aria-pressed', String(grid.visible));
    draw();
};
document.addEventListener('keydown', event => {
    if (event.key === 'Escape') window.parent.postMessage({ type: 'pivot-model-close', token: location.hash.slice(1) }, '*');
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
    const light = new THREE.DirectionalLight(new THREE.Color().setScalar(1), 2);
    light.position.set(3, 6, 4);
    scene.add(grid, light, new THREE.HemisphereLight(new THREE.Color().setScalar(1), color('--text-muted'), 1.8));
    controls.addEventListener('change', draw);
    observer.observe(byId('viewport'));
    resize();
    replaceModel();
} catch (_) {
    status('无法启动三维视图，请使用支持 WebGL 2 的浏览器并开启硬件加速。', true);
    for (const control of document.querySelectorAll('button, input, select')) control.disabled = true;
}
