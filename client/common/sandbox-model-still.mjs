import { policy } from './sandbox-model-budget.mjs';

export function cameraSnapshot(camera, controls) {
    controls.update();
    camera.updateMatrixWorld(true);
    const matrix = camera.matrixWorld.elements;
    // 参数场景根节点绕 X 轴转了 -90°。将世界机位、目标和上方向逆变换到 Blender。
    const target = controls.target;
    return {
        position: [matrix[12], -matrix[14], matrix[13]],
        target: [target.x, -target.z, target.y],
        up: [matrix[4], -matrix[6], matrix[5]],
        fov: camera.getEffectiveFOV(), aspect: 16 / 9, near: camera.near, far: camera.far
    };
}

export function stillPanel(camera, controls) {
    const field = id => document.getElementById(id);
    const output = field('blender-format');
    const engine = field('still-engine');
    const resolution = field('still-resolution');
    const denoiser = field('still-denoiser');
    const samples = field('still-samples');
    const hint = field('still-hint');
    let caps;
    const active = () => ['still-png', 'still-exr'].includes(output.value);
    function sync() {
        field('still-options').hidden = field('still-size').hidden = !active();
        field('preview-view').hidden = active();
        field('run-blender').textContent = active() ? '提交静帧' : '提交操作';
    }
    function updateSamples() {
        const previous = samples.value;
        samples.replaceChildren(...policy.sampleOptions(caps, resolution.value, engine.value).map(n => new Option(n + ' 次', String(n))));
        if ([...samples.options].some(item => item.value === previous)) samples.value = previous;
    }
    function updateEngine() {
        denoiser.replaceChildren();
        if (engine.value === 'cycles') {
            if (caps.oidn) denoiser.add(new Option('OpenImageDenoise', 'oidn'));
            if (caps.optix) denoiser.add(new Option('OptiX', 'optix'));
        }
        denoiser.add(new Option('关闭', 'none'));
        denoiser.disabled = denoiser.options.length === 1;
        updateSamples();
    }
    engine.onchange = updateEngine;
    resolution.onchange = updateSamples;
    output.onchange = sync;
    function connect(data) {
        const next = data.longRender && data.online ? policy.renderCaps(data.renderCaps) : null;
        hint.hidden = !data.longRender || !!next;
        hint.textContent = data.multiple ? '静帧需要唯一设备，请仅保留目标电脑在线后刷新连接。'
            : '静帧不可用，请更新桌面端，重新授权 Blender 后刷新连接。';
        if (JSON.stringify(caps) === JSON.stringify(next)) return;
        caps = next;
        for (const option of [...output.options]) if (option.value.startsWith('still-')) option.remove();
        if (caps) {
            output.add(new Option('PNG 静帧', 'still-png'), 1);
            if (caps.exr) output.add(new Option('EXR 静帧 · 16 位', 'still-exr'), 2);
            resolution.replaceChildren(...policy.resolutions.slice(0, policy.resolutions.indexOf(caps.maxResolution) + 1)
                .map(key => new Option(key.replace('x', ' × '), key)));
            engine.replaceChildren();
            if (caps.cycles) engine.add(new Option('Cycles', 'cycles'));
            if (caps.eeveeNext) engine.add(new Option('EEVEE Next', 'eevee_next'));
            updateEngine();
        }
        sync();
    }
    function settings() {
        const lighting = field('lighting').value;
        if (!active()) return { output: output.value, view: field('view').value, lighting };
        const format = output.value.slice(6);
        const still = policy.validateStill({ format, lighting, engine: engine.value, resolution: resolution.value,
            samples: Number(samples.value), denoiser: denoiser.value, camera: cameraSnapshot(camera, controls) }, caps);
        return { output: format, still, includeBlend: field('include-blend').checked };
    }
    return { connect, settings, sync };
}
