/* 仅由离线沙箱运行。模型文件在隔离页内读取，宿主仅接收用户主动导出的结果。 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { startStudio } from './studio.mjs';
import { policy, record, safeFailure, stages, checkSize } from './sandbox-model-budget.mjs';
import { loadModel, measure } from './sandbox-model-mount.mjs';
import { hitTest, boxHits, release, originalMaterial } from './sandbox-model-interaction.mjs';
import { createQuality } from './sandbox-model-quality.mjs';

const flags = policy.features(JSON.parse(document.querySelector('meta[name="pivot-model"]')?.content || '{}'));
const limits = policy.budget(flags);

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
let currentImport;
let quality;
let selection = new Set();
let boxStart;
function cancelImport() {
    importGeneration++;
    currentImport?.abort();
    currentImport = null;
    importQueue = Promise.resolve();
    byId('import-progress').hidden = true;
    byId('save').disabled = !subject || !!subject.userData.noMeshExport;
}
function resetSelection() {
    selection.clear();
    boxStart = null;
    controls.enabled = true;
    byId('selection').setAttribute('hidden', '');
    byId('select-box').setAttribute('aria-pressed', 'false');
    byId('remove-import').textContent = '移除';
}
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
    byId('save').title = '导出模型';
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
        const original = originalMaterial(node);
        if (entry.state.overrideMaterial) {
            const prev = node.material;
            const created = new THREE.MeshStandardMaterial({
                color: new THREE.Color(entry.state.color),
                metalness: entry.state.metallic,
                roughness: entry.state.roughness,
                wireframe: byId('wire')?.getAttribute('aria-pressed') === 'true'
            });
            if (prev && prev !== original) prev.dispose?.();
            node.material = created;
        } else {
            if (original && node.material !== original) {
                node.material?.dispose?.();
                node.material = original;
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
        const start = performance.now();
        renderer.render(scene, camera);
        document.dispatchEvent(new CustomEvent('pivot:model-frame', { detail: {
            renderMs: performance.now() - start, ...renderer.info.memory, triangles: renderer.info.render.triangles,
            dpr: renderer.getPixelRatio(), calls: renderer.info.render.calls
        } }));
    });
}
function fit() {
    if (!subject || !renderer) return;
    if (subject.terrainBounds) bounds.copy(subject.terrainBounds);
    else bounds.setFromObject(subject);
    const size = bounds.getSize(new THREE.Vector3());
    const radius = Math.max(size.length() / 2, 1e-12);
    bounds.getCenter(center);
    const halfAngle = Math.min(Math.atan(Math.tan(Math.PI / 9) * camera.aspect), Math.PI / 9);
    const distance = radius * 1.1 / Math.sin(halfAngle);
    camera.position.set(1.35, 1.1, 1.75).setLength(distance).add(center);
    camera.updateProjectionMatrix();
    controls.target.copy(center);
    controls.minDistance = subject.hasTerrain ? radius / 10000 : radius * 0.1;
    controls.maxDistance = distance * 20;
    controls.update();
    quality.fit(bounds);
    grid.position.set(center.x, bounds.min.y - radius / 200, center.z);
    grid.scale.setScalar(radius * 4);
    subject.dimensions = [size.x, size.y, size.z].map(value => Number(value.toPrecision(5))).join(' × ');
    updateStats();
    draw();
}
function updateStats() {
    byId('stats').textContent = '包围盒 ' + subject.dimensions + ' · ' + subject.userData.triangles.toLocaleString('zh-CN') + ' 个三角面';
}
function resize() {
    const box = byId('viewport');
    if (!box.clientWidth || !box.clientHeight || !renderer) return;
    renderer.setSize(box.clientWidth, box.clientHeight, false);
    camera.aspect = box.clientWidth / box.clientHeight;
    if (studio?.hasSavedCamera()) {
        camera.updateProjectionMatrix();
        draw();
    } else fit();
}
function material() {
    return new THREE.MeshStandardMaterial({ color: color('--primary'), roughness: 0.48, metalness: 0.12, side: THREE.DoubleSide });
}
function setWireframe(enabled) {
    subject?.traverse(node => {
        for (const mat of [node.material].flat()) if (mat) mat.wireframe = enabled;
    });
    byId('wire').setAttribute('aria-pressed', String(enabled));
    draw();
}

function show(object, name) {
    const measured = object.userData.empty ? null : measure(object, limits);
    camera.fov = 40;
    cancelImport();
    resetSelection();
    byId('select-box').hidden = byId('proxy').hidden = byId('budget-actions').hidden = true;
    revision++;
    importedItems = [];
    activeImportId = null;
    if (object?.userData?.empty === true) {
        if (subject) {
            scene.remove(subject);
            release(subject);
            renderer.renderLists.dispose();
            subject = null;
        }
        fileName = name;
        if (byId('model-name')) byId('model-name').textContent = name;
        if (byId('stats')) byId('stats').textContent = '空白画布 · 0 个三角面';
        if (byId('save')) byId('save').disabled = true;
        quality.fit(new THREE.Box3().setFromCenterAndSize(center, new THREE.Vector3(2, 0, 0)));
        if (byId('scale')) byId('scale').value = 1;
        if (byId('angle')) byId('angle').value = 0;
        draw();
        status('空白画布 — 可点击「AI 助手」生成或「导入模型」开始。');
        return;
    }
    const { box, faces } = measured;
    record(stages[4], '参数模型', { triangles: faces, vertices: measured.vertices, decoded: measured.bytes,
        memory: measured.bytes * 2 + faces * 32 });
    const previous = subject;
    const pivot = box.getCenter(new THREE.Vector3());
    const offset = new THREE.Group();
    offset.position.copy(pivot).negate();
    offset.add(object);
    subject = new THREE.Group();
    subject.userData.triangles = faces;
    subject.userData.noMeshExport = !!object.hasSet || !!object.hasResources;
    subject.userData.hasFilmSet = !!object.hasSet;
    object.traverse(node => { if (node.disposeTerrain) subject.hasTerrain = true; });
    if (subject.hasTerrain) subject.terrainBounds = box.clone();
    subject.userData.basePosition = pivot.clone();
    subject.position.copy(pivot);
    subject.add(offset);
    scene.add(subject);
    if (previous) {
        scene.remove(previous);
        release(previous);
        renderer.renderLists.dispose();
    }
    fileName = name;
    byId('model-name').textContent = name;
    byId('save').disabled = !!object.hasResources || !!object.hasSet;
    byId('save').title = object.hasSet ? '影视素材请使用漫游视频导出' : object.hasResources ? '请隐藏受控资产和地形后导出普通网格' : '导出模型';
    byId('scale').value = 1;
    byId('angle').value = 0;
    setWireframe(false);
    fit();
    status(object.hasResources ? '受控资产仅供预览和服务器渲染。导出普通网格前请隐藏资产和地形。'
        : '拖动旋转，滚轮或双指缩放。聚焦画布后可用方向键和加减键。');
}

async function replaceModel(file, signal) {
    const ticket = ++revision;
    let candidate, stage = 0, fallback = false;
    byId('save').disabled = true;
    const progress = (index, ratio) => {
        if (!alive || ticket !== revision || signal.aborted) return;
        stage = index;
        const value = Math.round((index + ratio) * 25);
        byId('progress').value = value;
        status(file.name + ' · ' + stages[stage] + ' ' + value + '%' + (fallback ? '（工作线程不可用，已改用本机分批解析）' : ''));
    };
    try {
        const result = await loadModel(file, { flags, signal, renderer, material, progress, quality,
            previous: importedItems.map(item => item.stats), fallback: () => { fallback = true; } });
        candidate = result.candidate;
        if (ticket !== revision || !alive || signal.aborted) return { canceled: true };
        const { stats, faces, box } = result;
        const size = box.getSize(new THREE.Vector3());
        const pivot = box.getCenter(new THREE.Vector3());
        const offset = new THREE.Group();
        offset.position.copy(pivot).negate();
        offset.add(candidate);
        const itemGroup = new THREE.Group();
        itemGroup.position.copy(pivot);
        itemGroup.add(offset);
        if (!subject?.userData?.isImportedScene) {
            quality.lighting();
            scene.children.find(n => n.isHemisphereLight).intensity = 1.35;
            if (subject) {
                scene.remove(subject);
                release(subject);
                renderer.renderLists.dispose();
            }
            subject = new THREE.Group();
            subject.userData.isImportedScene = true;
            importedItems = [];
            scene.add(subject);
        }
        const initialState = defaultImportState();
        // 叠加导入后续模型时自动按包围盒并排错开摆放，避免与原模型完全重合难以分辨。
        if (importedItems.length > 0) {
            subject.updateMatrixWorld(true);
            const existingBox = new THREE.Box3().setFromObject(subject);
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
            stats
        };
        resetSelection();
        byId('select-box').hidden = !flags.quality;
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
        progress(4, 0);
        record(stages[4], '导入成功', stats);
        return { ok: true, name: file.name, fallback };
    } catch (error) {
        if (signal.aborted || ticket !== revision || !alive) return { canceled: true };
        const detail = safeFailure(error);
        record(stages[stage], '导入失败', { encoded: file.size }, error);
        return { ok: false, name: file.name, error: stages[stage] + '，' + detail };
    } finally {
        if (candidate && candidate.parent === null) release(candidate);
        if (ticket === revision && !signal.aborted) byId('save').disabled = !subject || !!subject.userData.noMeshExport;
    }
}

async function save(format) {
    if (!subject || subject.userData.noMeshExport || byId('save').disabled || studio.previewing()) return;
    const ticket = revision;
    const outputLimits = policy.budget(flags, format);
    if (subject.userData.triangles > outputLimits.triangles) {
        status('当前格式超过三角面上限，请选择 GLB 或减少导入模型。', true);
        return;
    }
    byId('save').disabled = true;
    status('正在准备导出…');
    try {
        const { serialize } = await import('./sandbox-model-export.mjs');
        if (ticket !== revision || !alive) return;
        const result = await serialize(subject, format);
        if (ticket !== revision || !alive) return;
        checkSize(typeof result === 'string' ? new Blob([result]).size : result.byteLength, policy.budget(flags, format));
        window.PivotExport.save(result, fileName.replace(/\.[^.]+$/, '') + '.' + format);
        status('已提交导出请求，请在工作台确认下载。');
    } catch (error) {
        if (ticket === revision) status(error.message === '实例数量过多，请选择 GLB 格式。'
            ? error.message : '导出失败，请简化模型、检查文件大小限制或更换格式。', true);
    } finally {
        if (ticket === revision) byId('save').disabled = false;
    }
}

async function importBatch(files, generation) {
    if (!alive || generation !== importGeneration) return;
    const controller = new AbortController();
    currentImport = controller;
    const results = [];
    byId('import-progress').hidden = false;
    byId('budget-actions').hidden = true;
    for (const file of files) {
        const result = await replaceModel(file, controller.signal);
        if (!alive || generation !== importGeneration || result.canceled) {
            if (currentImport === controller) cancelImport();
            return;
        }
        results.push(result);
    }
    currentImport = null;
    byId('import-progress').hidden = true;
    const succeeded = results.filter(item => item.ok);
    const failed = results.filter(item => !item.ok);
    if (!failed.length) {
        const tier = policy.budget({ ceiling: byId('quality').value });
        const warn = flags.quality && (subject.userData.triangles > tier.triangles
            || importedItems.reduce((sum, item) => sum + item.stats.memory, 0) > tier.memory
            || importedItems.reduce((sum, item) => sum + item.stats.encoded, 0) > tier.encoded);
        byId('budget-actions').hidden = !warn;
        const fallback = results.some(item => item.fallback) ? '工作线程不可用，已在本机分批解析。' : '';
        status(`已导入 ${succeeded.length} 个模型${succeeded.length > 1 ? '，可在右侧切换并分别调整' : ''}。` + fallback + (warn ? '场景超出当前画质建议预算，建议简化显示或使用离线代理。' : ''));
    } else {
        byId('budget-actions').hidden = !flags.quality || !failed.some(item => /上限|内存|简化|MiB|贴图/.test(item.error));
        const names = failed.map(item => `${item.name}（${item.error}）`).join('；');
        status(`已导入 ${succeeded.length} / ${results.length} 个模型。失败文件：${names}`, true);
    }
}
function enqueueImport(files) {
    if (files.length > limits.files) return status('一次最多导入 ' + limits.files + ' 个文件，请分批选择。', true);
    const generation = importGeneration;
    importQueue = importQueue.catch(() => {}).then(() => importBatch(files, generation));
    return importQueue;
}
byId('cancel-import').onclick = () => {
    cancelImport();
    status('已取消导入，已加载的模型仍在画布中。');
};
byId('simplify').onclick = () => {
    quality.simplify();
    const proxy = byId('proxy');
    if (!proxy.hidden && proxy.getAttribute('aria-pressed') !== 'true') proxy.click();
};
byId('choose-proxy').onclick = () => studio.requestImport();
byId('handoff').onclick = () => {
    if (subject && !subject.userData.isImportedScene) {
        if (byId('toggle-inspector').getAttribute('aria-pressed') !== 'true') byId('toggle-inspector').click();
        byId('blender-section').open = true;
        byId('run-blender').focus();
    }
    status('参数场景可在对象属性中提交本机审批。导入网格仅保留在本机，请在 Blender 中打开原文件。');
};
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
    item.onclick = async () => {
        setExportMenuOpen(false);
        try { await studio.applyEdits(); void save(item.dataset.exportFormat); }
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
    if (event.key === 'Escape' && (currentImport || !controls.enabled || selection.size)) {
        if (currentImport) byId('cancel-import').click();
        else resetSelection();
        return;
    }
    if (event.key === 'Escape' && !byId('export-menu').hidden) {
        setExportMenuOpen(false);
        byId('save').focus();
        return;
    }
    if (event.key === 'Escape') {
        if (!byId('cancel-build').hidden) return byId('cancel-build').click();
        if (studio?.closePanel()) return;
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

function point(event) {
    const rect = canvas.getBoundingClientRect();
    return { x: ((event.clientX - rect.left) / rect.width) * 2 - 1, y: 1 - ((event.clientY - rect.top) / rect.height) * 2 };
}
byId('select-box').onclick = () => {
    const enabled = controls.enabled;
    resetSelection();
    controls.enabled = !enabled;
    byId('select-box').setAttribute('aria-pressed', String(enabled));
    canvas.focus();
};
canvas.addEventListener('pointerdown', event => {
    if (controls.enabled || !importedItems.length) return;
    canvas.setPointerCapture(event.pointerId);
    boxStart = point(event);
});
canvas.addEventListener('pointermove', event => {
    if (!boxStart) return;
    const end = point(event);
    const rect = byId('selection').firstElementChild;
    const coords = { x: 1 + Math.min(boxStart.x, end.x), y: 1 - Math.max(boxStart.y, end.y),
        width: Math.abs(end.x - boxStart.x), height: Math.abs(end.y - boxStart.y) };
    for (const [key, value] of Object.entries(coords)) rect.setAttribute(key, value * 50 + '%');
    byId('selection').removeAttribute('hidden');
});
canvas.addEventListener('pointercancel', resetSelection);
canvas.addEventListener('pointerup', event => {
    if (!boxStart) return;
    event.stopImmediatePropagation();
    const hits = boxHits(subject, camera, boxStart, point(event));
    resetSelection();
    for (const entry of importedItems) {
        if ([...hits].some(hit => entry.group.getObjectById(hit.id))) selection.add(entry.id);
    }
    const first = importedItems.find(item => selection.has(item.id));
    if (first) {
        activeImportId = first.id;
        studio.activateImported({ items: listImportItems(), activeId: first.id, state: first.state });
        byId('remove-import').textContent = '移除所选（' + selection.size + '）';
    }
    status('已框选 ' + selection.size + ' 个导入模型，可在对象属性中移除。');
});
const observer = new ResizeObserver(resize);
window.addEventListener('pagehide', () => {
    alive = false;
    cancelImport();
    quality?.dispose();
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
    quality = createQuality({ renderer, scene, camera, controls, keyLight, flags, draw, status });
    canvas.addEventListener('webglcontextlost', () => {
        cancelImport();
        status('显存不足或硬件加速已中断，请关闭其他三维页面并以轻量画质重新打开。', true);
    });
    observer.observe(byId('viewport'));
    resize();
    studio = startStudio({
        show, release, status, readNumber, draw, canvas, camera, controls,
        movieSource: () => ({ source: subject, importing: !!currentImport }),
        terrainChanged() {
            if (!subject?.hasTerrain) return;
            subject.userData.triangles = measure(subject, limits).faces;
            updateStats();
        },
        light(settings, hdr) {
            quality.lighting(settings, hdr);
            const values = { studio: [1.9, 0.72, 0.55], soft: [1.25, 1.1, 0.65], contrast: [2.8, 0.2, 0.8] };
            [keyLight.intensity, fillLight.intensity, rimLight.intensity] = values[settings.preset];
            scene.children.find(n => n.isHemisphereLight).intensity = 1.35 * (settings.intensity ?? 1);
            draw();
        },
        pivot: () => subject.position.clone(),
        importedTransform(state) {
            const entry = importedItems.find(item => item.id === activeImportId);
            if (!entry) return;
            applyEntryState(entry, state);
            revision++;
            fit();
        },
        selectImported(id) {
            resetSelection();
            const entry = importedItems.find(item => item.id === id);
            if (!entry) return null;
            activeImportId = entry.id;
            return { items: listImportItems(), activeId: activeImportId, state: { ...entry.state } };
        },
        selectImportedAt(event) {
            if (!subject || !renderer) return null;
            if (boxStart) return null;
            resetSelection();
            const hit = hitTest(subject, camera, point(event));
            if (!hit) return null;
            const entry = importedItems.find(item => item.group === hit.object || item.group.getObjectById(hit.object.id));
            if (!entry) return null;
            activeImportId = entry.id;
            return { items: listImportItems(), activeId: activeImportId, state: { ...entry.state } };
        },
        removeImported(id) {
            const idx = importedItems.findIndex(item => item.id === id);
            if (idx < 0) return null;
            const removed = selection.has(id) ? [...selection] : [id];
            resetSelection();
            for (const item of importedItems.filter(entry => removed.includes(entry.id))) {
                subject.remove(item.group);
                release(item.group);
            }
            renderer.renderLists.dispose();
            importedItems = importedItems.filter(entry => !removed.includes(entry.id));
            revision++;
            if (!importedItems.length) return { empty: true };
            const nextEntry = importedItems[Math.min(idx, importedItems.length - 1)];
            activeImportId = nextEntry.id;
            updateImportedSummary();
            fit();
            return { empty: false, removed, items: listImportItems(), activeId: activeImportId, state: { ...nextEntry.state } };
        }
    });
} catch (_) {
    status('无法启动三维视图，请使用支持 WebGL 2 的浏览器并开启硬件加速。', true);
    for (const control of document.querySelectorAll('button, input, select')) control.disabled = true;
}
