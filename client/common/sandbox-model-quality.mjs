import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { clipping } from './sandbox-model-interaction.mjs';

const profiles = {
    legacy: { dpr: 2, drag: 1, shadow: 0, anisotropy: 1 },
    light: { dpr: 1, drag: 0.75, shadow: 0, anisotropy: 1 },
    standard: { dpr: 1.5, drag: 0.75, shadow: 1024, anisotropy: 4 },
    professional: { dpr: 2, drag: 0.7, shadow: 2048, anisotropy: 8 }
};

export function createQuality({ renderer, scene, camera, controls, keyLight, flags, draw, status }) {
    const field = document.getElementById('quality');
    const proxy = document.getElementById('proxy');
    const gl = renderer.getContext();
    const timer = flags.quality && gl.getExtension('EXT_disjoint_timer_query_webgl2');
    const probes = new Set();
    let profile = profiles.legacy, target, moving = false, timeout, radius = 1;
    let environment, look = {};
    const shadowSize = () => look.shadows === 'off' ? 0 : profile.shadow || (look.shadows ? 1024 : 0);
    const center = new THREE.Vector3();
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShadowMaterial({ opacity: 0.29, depthWrite: false }));
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    floor.visible = false;
    scene.add(floor);
    let interacting = false;
    function start() {
        interacting = true;
        clearTimeout(timeout);
    }
    function restore() {
        clearTimeout(timeout);
        if (moving && !interacting) timeout = setTimeout(() => { moving = false; resolution(); }, 180);
    }
    function end() {
        interacting = false;
        restore();
    }

    function sample(label) {
        // 在切换前后采集相同机位的单点色值与 GPU 时间，不保留画面或模型内容。
        const query = timer && gl.createQuery();
        if (query) gl.beginQuery(timer.TIME_ELAPSED_EXT, query);
        renderer.render(scene, camera);
        if (query) gl.endQuery(timer.TIME_ELAPSED_EXT);
        const rgba = new Uint8Array(4);
        gl.readPixels(gl.drawingBufferWidth >> 1, gl.drawingBufferHeight >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
        const probe = { query };
        let attempts = 0;
        const collect = () => {
            let gpuMs = null;
            if (query) {
                if (!gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE) && ++attempts < 60) {
                    probe.frame = requestAnimationFrame(collect);
                    return;
                }
                if (attempts < 60 && !gl.getParameter(timer.GPU_DISJOINT_EXT)) gpuMs = gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6;
                gl.deleteQuery(query);
            }
            probes.delete(probe);
            document.dispatchEvent(new CustomEvent('pivot:model-quality', { detail: { label, gpuMs, rgba: [...rgba] } }));
        };
        probes.add(probe);
        collect();
    }
    function texture(map) {
        const anisotropy = Math.min(profile.anisotropy, renderer.capabilities.getMaxAnisotropy());
        if (map.anisotropy !== anisotropy) {
            map.anisotropy = anisotropy;
            map.needsUpdate = true;
        }
    }
    function detail() {
        const reduced = proxy.getAttribute('aria-pressed') === 'true' || moving;
        let hasProxy = false;
        scene.traverse(node => {
            if (node.userData.pivotDetail === 'proxy') { node.visible = reduced; hasProxy = true; }
            if (node.userData.pivotDetail === 'full') node.visible = !reduced;
        });
        proxy.hidden = !hasProxy;
    }
    function resolution() {
        const dpr = Math.min(window.devicePixelRatio || 1, profile.dpr);
        const next = moving ? Math.max(0.75, dpr * profile.drag) : dpr;
        if (renderer.getPixelRatio() !== next) renderer.setPixelRatio(next);
        detail();
        draw();
    }
    function change() {
        Object.assign(camera, clipping(radius, camera.position.distanceTo(center)));
        camera.updateProjectionMatrix();
        if (flags.quality) {
            if (!moving) { moving = true; resolution(); }
            restore();
        }
        draw();
    }
    function fit(box) {
        radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 1e-12);
        box.getCenter(center);
        if (shadowSize()) {
            keyLight.position.set(look.shadows ? -5 : 4, 7, 5).setLength(radius * 3).add(center);
            keyLight.target.position.copy(center);
            Object.assign(keyLight.shadow.camera, { left: -radius, right: radius, top: radius, bottom: -radius,
                near: radius, far: radius * 5 });
            keyLight.shadow.camera.updateProjectionMatrix();
        } else keyLight.position.set(4, 7, 5);
        scene.traverse(node => {
            if (node.isMesh && node !== floor) {
                node.castShadow = node.receiveShadow = Boolean(shadowSize());
                for (const mat of [node.material].flat()) for (const value of Object.values(mat)) if (value?.isTexture) texture(value);
            }
        });
        floor.visible = !!look.shadows && !!shadowSize() && !!scene.children.find(n => n.userData.triangles);
        if (floor.visible) {
            floor.position.set(center.x, box.min.y - radius * 0.0005, center.z);
            floor.scale.setScalar(radius * 4);
        }
        moving = false;
        clearTimeout(timeout);
        resolution();
        Object.assign(camera, clipping(radius, camera.position.distanceTo(center)));
        camera.updateProjectionMatrix();
    }
    function clearEnvironment() {
        scene.environment = null;
        target?.dispose();
        target = null;
        keyLight.shadow.dispose();
        keyLight.shadow.map = keyLight.shadow.mapPass = null;
        keyLight.target.position.setScalar(0);
    }
    function select(name) {
        clearEnvironment();
        profile = profiles[name] || profiles.light;
        if (profile.shadow && !environment && look.environment !== 'none') {
            const pmrem = new THREE.PMREMGenerator(renderer);
            const room = new RoomEnvironment();
            try {
                target = pmrem.fromScene(room);
                scene.environment = target.texture;
            } finally { room.dispose(); pmrem.dispose(); }
        }
        if (environment) scene.environment = environment;
        scene.environmentIntensity = look.intensity ?? 1;
        renderer.toneMappingExposure = look.exposure ?? 1;
        keyLight.shadow.mapSize.setScalar(shadowSize() || 512);
        keyLight.shadow.normalBias = radius * 0.0004;
        keyLight.shadow.radius = look.shadows === 'soft' ? 3 : 1;
        renderer.shadowMap.type = look.shadows === 'sharp' ? THREE.BasicShadowMap : THREE.PCFShadowMap;
        renderer.shadowMap.enabled = keyLight.castShadow = Boolean(shadowSize());
        renderer.toneMapping = profile.shadow || environment || look.exposure ? THREE.ACESFilmicToneMapping : THREE.NoToneMapping;
        const subject = scene.children.find(n => n.userData.triangles);
        fit(subject ? subject.terrainBounds || new THREE.Box3().setFromObject(subject)
            : new THREE.Box3().setFromCenterAndSize(center, new THREE.Vector3(2 * radius, 0, 0)));
    }
    function simplify() {
        field.value = 'light';
        environment?.dispose();
        environment = null;
        look = {};
        select('light');
        status('已切换轻量显示，请减少贴图或使用离线代理后重试。');
    }
    field.hidden = !flags.quality;
    field.onchange = () => {
        try {
            sample('切换前');
            select(field.value);
            sample('切换后');
        } catch { simplify(); }
    };
    proxy.onclick = () => {
        proxy.setAttribute('aria-pressed', String(proxy.getAttribute('aria-pressed') !== 'true'));
        detail();
        draw();
    };
    scene.add(keyLight.target);
    controls.addEventListener('start', start);
    controls.addEventListener('change', change);
    controls.addEventListener('end', end);
    if (flags.quality) select('light');
    else resolution();
    return {
        texture, fit, simplify, detail,
        lighting(value = {}, hdr) {
            if (environment === hdr && JSON.stringify(look) === JSON.stringify(value)) return;
            environment?.dispose();
            environment = hdr;
            look = value;
            try { select(flags.quality ? field.value : 'legacy'); } catch { simplify(); }
        },
        dispose() {
            controls.removeEventListener('start', start);
            controls.removeEventListener('change', change);
            controls.removeEventListener('end', end);
            clearTimeout(timeout);
            for (const probe of probes) {
                cancelAnimationFrame(probe.frame);
                if (probe.query) gl.deleteQuery(probe.query);
            }
            probes.clear();
            clearEnvironment();
            environment?.dispose();
        }
    };
}
