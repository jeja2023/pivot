import * as THREE from 'three';
import { stageLighting } from './sandbox-model-film.mjs';
import { portraitLens } from './sandbox-model-lens.mjs';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const vector = ([x, y, z]) => new THREE.Vector3(x, z, -y);
const palettes = {
    day: [0x569fda, 0xe7f5fb, 0xfff0d5, 0xcbe3fa, 0x879267],
    dawn: [0x5788bc, 0xffddb9, 0xffd59b, 0xdfebff, 0x778d79],
    dusk: [0x5e689a, 0xffba80, 0xffb56a, 0xffddce, 0x947b72]
};

function pathCamera(tour, center, radius) {
    const camera = new THREE.PerspectiveCamera(44, 16 / 9);
    const points = tour.points;
    const curve = key => new THREE.CatmullRomCurve3(points.map(p => vector(p[key])), false, 'catmullrom', 0.42);
    const eye = curve('position'), look = curve('target');
    return t => {
        let target = center;
        if (!points.length) {
            const angle = t * 2 * Math.PI + 0.45;
            camera.position.set(Math.sin(angle) * 2.55, 1.38 + Math.cos(angle) * 0.24, Math.cos(angle) * 2.55)
                .multiplyScalar(radius).add(center);
        } else {
            eye.getPoint(t, camera.position);
            target = look.getPoint(t);
            const k = t * (points.length - 1);
            const i = Math.min(points.length - 2, Math.floor(k));
            camera.fov = THREE.MathUtils.lerp(points[i].fov, points[i + 1].fov, THREE.MathUtils.smoothstep(k - i, 0, 1));
        }
        if (camera.position.distanceToSquared(target) < 1e-16) throw new Error('路线经过注视点，请调整机位后重试。');
        camera.near = radius / 20000;
        camera.focus = camera.position.distanceTo(target);
        camera.far = camera.position.distanceTo(center) + radius * 5;
        camera.lookAt(target);
        camera.updateProjectionMatrix();
        return camera;
    };
}

// 使用独立镜头和渲染目标。编辑器网格、选中框、拖动降采样和设备像素比均不参与出片。
function stageFor(source, tour, width, height, environment) {
    const scene = new THREE.Scene();
    const object = source.clone();
    const materials = new Map();
    object.traverse(node => {
        if (node.userData.pivotDetail === 'proxy') node.visible = false;
        if (node.userData.pivotDetail === 'full') node.visible = true;
        if (!node.isMesh) return;
        node.castShadow = node.receiveShadow = true;
        const copy = original => {
            if (!materials.has(original)) {
                const mat = original.clone();
                mat.wireframe = false;
                materials.set(original, mat);
            }
            return materials.get(original);
        };
        node.material = Array.isArray(node.material) ? node.material.map(copy) : copy(node.material);
    });
    scene.add(object);
    const box = new THREE.Box3().setFromObject(object);
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(1e-8, box.getSize(new THREE.Vector3()).length() / 2);
    if (!Number.isFinite(radius) || box.isEmpty()) throw new Error('无法确定场景范围，请显示模型并重新取景。');
    const cameraAt = pathCamera(tour, center, radius);
    const [zenith, horizon, sun, ambient, ground] = palettes[tour.sky];
    const light = new THREE.DirectionalLight(sun, tour.sky === 'day' ? 2.05 : 2.5);
    const direction = new THREE.Vector3(tour.sky === 'dawn' ? 0.8 : -0.7, tour.sky === 'day' ? 1.3 : 0.54, -0.95).normalize();
    light.position.copy(direction).multiplyScalar(radius * 3).add(center);
    light.target.position.copy(center);
    light.castShadow = true;
    light.shadow.mapSize.setScalar(height >= 2160 ? 4096 : 2048);
    light.shadow.normalBias = radius * 0.00035;
    light.shadow.bias = -0.00012;
    Object.assign(light.shadow.camera, { left: -radius, right: radius, top: radius, bottom: -radius, near: radius, far: radius * 5 });
    light.shadow.camera.updateProjectionMatrix();
    const hemisphere = new THREE.HemisphereLight(ambient, ground, 2);
    scene.add(light, light.target, hemisphere);
    scene.fog = new THREE.Fog(horizon, radius * 0.55, radius * 3);
    // 以世界方向采样天空，同一光照跨分块边界保持连续。
    const sky = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), new THREE.ShaderMaterial({
        side: THREE.BackSide, depthWrite: false,
        uniforms: { zenith: { value: new THREE.Color(zenith) }, horizon: { value: new THREE.Color(horizon) }, sun: { value: direction } },
        vertexShader: 'varying vec3 ray; void main(){ray=position; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}',
        fragmentShader: `varying vec3 ray; uniform vec3 zenith,horizon,sun;
            void main(){
                vec3 d=normalize(ray);
                float a=max(dot(sun,d),0.);
                vec3 c=mix(horizon,zenith,pow(clamp(d.y*1.4,0.,1.),0.65));
                gl_FragColor=vec4(c+vec3(1.,0.85,0.63)*(pow(a,48.)*0.55+smoothstep(0.9994,0.9996,a)*2.),1.);
                #include <colorspace_fragment>
            }`
    }));
    sky.renderOrder = -1;
    scene.add(sky);
    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: false });
    const w = Math.min(width, 1920), h = Math.min(height, 1080);
    let lens;
    const dispose = () => {
        lens?.dispose();
        environment?.dispose();
        for (const mat of materials.values()) mat.dispose();
        object.traverse(node => { if (node.isInstancedMesh) node.dispose(); });
        sky.material.dispose();
        sky.geometry.dispose();
        light.shadow.dispose();
        renderer.dispose();
        renderer.forceContextLoss();
    };
    try {
        renderer.setSize(w, h, false);
        renderer.shadowMap.enabled = true;
        renderer.shadowMap.type = THREE.PCFShadowMap;
        renderer.shadowMap.autoUpdate = false;
        renderer.shadowMap.needsUpdate = true;
        const film = source.userData.hasFilmSet ? stageLighting(scene, object, light, hemisphere, renderer, tour.sky) : null;
        if (environment) {
            scene.environment = environment;
            scene.environmentIntensity = film?.lounge ? (tour.sky === 'day' ? 0.28 : 0.78) : film?.portrait ? 0.32 : 0.46;
            if (environment.image.width === 2048) {
                scene.background = environment;
                scene.backgroundIntensity = tour.sky === 'day' ? 0.86 : film?.lounge ? 1.08 : 0.54;
                sky.visible = false;
            }
        }
        if (film?.portrait) lens = portraitLens(renderer, w, h, height);
        const gl = renderer.getContext();
        if (gl.drawingBufferWidth !== w || gl.drawingBufferHeight !== h) throw new Error('显存不足，不能按原始分辨率出片。');
        return {
            dispose,
            async render(t, ctx, check) {
                const camera = cameraAt(t);
                if (film) {
                    film.animate(t * tour.seconds, tour.seconds);
                    renderer.shadowMap.needsUpdate = t === 0 || film.portrait;
                }
                sky.position.copy(camera.position);
                sky.scale.setScalar(camera.far * 0.9);
                scene.fog.near = Math.max(radius * 0.55, camera.position.distanceTo(center) - radius);
                scene.fog.far = scene.fog.near + radius * 2.8;
                // 不拉伸预览图，按完整投影矩阵逐块渲染，8K 恰为 4 × 4 块。
                for (let y = 0; y < height; y += h) for (let x = 0; x < width; x += w) {
                    check();
                    if (lens) lens.render(scene, camera, x, y, width, height);
                    else {
                        camera.setViewOffset(width, height, x, y, w, h);
                        renderer.render(scene, camera);
                    }
                    if (gl.isContextLost()) throw new Error('显存不足，渲染中断。请释放显存后重试。');
                    ctx.drawImage(renderer.domElement, x, y);
                    if (width > w) await tick();
                }
            }
        };
    } catch (error) { dispose(); throw error; }
}

const levels = { 720: [31, 5000000], 1080: [40, 10000000], 2160: [50, 32000000], 4320: [60, 96000000] };
function configFor(tour) {
    const [level, bitrate] = levels[tour.height];
    return { codec: 'vp09.00.' + level + '.08', width: tour.height * 16 / 9, height: tour.height,
        bitrate, framerate: tour.fps, latencyMode: 'realtime', hardwareAcceleration: 'prefer-software' };
}

// 每秒独立关键帧。一组中任何一帧缺失、乱序或失败，整组丢弃重试一次，绝不以缺帧视频交付。
async function encodeSecond(config, start, render, canvas, check) {
    const frames = [];
    let failure, size = 0;
    const time = i => Math.round(i * 1000000 / config.framerate);
    const encoder = new globalThis.VideoEncoder({
        output(chunk) {
            if (failure) return;
            size += chunk.byteLength;
            if (chunk.timestamp !== time(start + frames.length) || !frames.length && chunk.type !== 'key'
                || size > 64 * 1048576 || chunk.byteLength > 32 * 1048576) {
                failure = new Error('帧序或编码容量异常，请降低分辨率后重试。');
                return;
            }
            const bytes = new Uint8Array(chunk.byteLength);
            chunk.copyTo(bytes);
            frames.push(new Blob([bytes]));
        },
        error() { failure = new Error('VP9 编码中断，请检查浏览器和内存。'); }
    });
    try {
        encoder.configure(config);
        for (let i = start; i < start + config.framerate; i++) {
            while (encoder.encodeQueueSize > 1 && !failure) { check(); await tick(); }
            if (failure) throw failure;
            await render(i);
            check();
            const frame = new globalThis.VideoFrame(canvas, { timestamp: time(i), duration: time(i + 1) - time(i) });
            try { encoder.encode(frame, { keyFrame: i === start }); }
            finally { frame.close(); }
            await tick();
        }
        await encoder.flush();
        if (failure || frames.length !== config.framerate) throw failure || new Error('视频帧数量不完整，请重试。');
        return { frames, size };
    } finally { if (encoder.state !== 'closed') encoder.close(); }
}

export async function playTour({ source, tour, screen, exporting, signal, progress, compare = false, lightMap }) {
    const config = configFor(tour);
    const width = exporting ? config.width : screen.width, height = exporting ? config.height : screen.height;
    const check = () => { if (signal.aborted) throw new Error('已停止漫游。'); };
    if (exporting && (!globalThis.VideoEncoder || !globalThis.VideoFrame || !(await globalThis.VideoEncoder.isConfigSupported(config)).supported)) {
        throw new Error('当前环境不支持所选 VP9 编码，请使用 HTTPS 或本机地址的新版 Chrome、Edge，或更换分辨率。');
    }
    check();
    const canvas = exporting ? document.createElement('canvas') : screen;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
    const small = screen.getContext('2d', { alpha: false });
    if (!ctx || !small) throw new Error('无法分配画布，请关闭其他页面后重试。');
    let environment;
    if (lightMap) {
        const { HDRLoader } = await import('three/addons/loaders/HDRLoader.js');
        const hdr = new HDRLoader().parse(lightMap.data);
        if (![1024, 2048].includes(hdr.width) || hdr.height * 2 !== hdr.width) throw new Error('环境贴图尺寸错误，请重新加载。');
        environment = new THREE.DataTexture(hdr.data, hdr.width, hdr.height, THREE.RGBAFormat, hdr.type);
        environment.colorSpace = THREE.LinearSRGBColorSpace;
        environment.minFilter = environment.magFilter = THREE.LinearFilter;
        environment.flipY = true;
        environment.mapping = THREE.EquirectangularReflectionMapping;
        environment.needsUpdate = true;
    }
    const stage = stageFor(source, tour, width, height, environment);
    const total = tour.fps * tour.seconds;
    const render = async i => {
        check();
        const t = i / (total - (tour.points.length ? 1 : 0));
        await stage.render(t, ctx, check);
        if (exporting) {
            small.drawImage(canvas, 0, 0, screen.width, screen.height);
            if (!i) {
                const pixels = small.getImageData(0, 0, screen.width, screen.height).data;
                let lit = false;
                for (let k = 0; k < pixels.length && !lit; k += 16) lit = pixels[k] + pixels[k + 1] + pixels[k + 2] > 0;
                if (!lit) throw new Error('首帧全黑，请检查机位和硬件加速。');
            }
        }
        progress(i + 1, total);
    };
    try {
        if (compare) {
            const shots = [];
            for (const i of [0, Math.floor(total / 2), total - 1]) {
                await render(i);
                shots.push(canvas.toDataURL('image/jpeg', 0.9));
                await tick();
            }
            return shots;
        }
        if (!exporting) {
            const start = performance.now();
            for (let i = 0; i < total;) {
                await render(i);
                do { await new Promise(resolve => requestAnimationFrame(resolve)); check(); }
                while ((performance.now() - start) * tour.fps < (i + 1) * 1000);
                i = Math.floor((performance.now() - start) * tour.fps / 1000);
            }
            return null;
        }
        const output = [];
        let size = 0;
        for (let n = 0; n < tour.seconds; n++) {
            let part;
            for (let attempt = 0; attempt < 2; attempt++) {
                check();
                try { part = await encodeSecond(config, n * tour.fps, render, canvas, check); break; }
                catch (error) {
                    check();
                    if (attempt) throw error;
                    progress(n * tour.fps, total, true);
                }
            }
            size += part.size;
            if (size > 384 * 1048576) throw new Error('视频超过 384 MiB，请缩短时长或降低分辨率。');
            output.push(...part.frames);
        }
        check();
        return output;
    } finally {
        stage.dispose();
        if (exporting) canvas.width = canvas.height = 1;
    }
}
