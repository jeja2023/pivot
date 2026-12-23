/* 共用几何参数、Blender 任务契约与资源预算。宿主、隔离页、工作线程及本机 Blender 审批均以此为准。 */
(function (scope) {
    'use strict';
    const owns = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
    const MiB = 1024 * 1024;
    const limits = Object.freeze({
        objects: 16, partTools: 4, tools: 16, nodes: 5000, meshes: 5000, primitives: 10000,
        materials: 1024, textures: 128, images: 64, imageSide: 8192, accessors: 20000,
        views: 20000, scenes: 256, depth: 128, ratio: 256, files: 50, bvhFaces: 4096
    });
    const tiers = {
        legacy: [16, 300000, 64, 192],
        light: [30, 500000, 96, 256],
        standard: [100, 2000000, 256, 512],
        professional: [250, 5000000, 512, 1024]
    };
    function features(raw = {}) {
        return Object.freeze({
            compression: raw.compression === true, quality: raw.quality === true,
            ceiling: owns(tiers, raw.ceiling) && typeof raw.ceiling === 'string' ? raw.ceiling : 'legacy',
            longRender: raw.longRender === true
        });
    }
    function budget(raw, extension = 'glb') {
        const flags = features(raw);
        // 只有分批预检的二进制模型可以选择大文件档，旧文本加载器继续使用原有上限。
        const tier = extension === 'glb' ? flags.ceiling : 'legacy';
        const [size, triangles, buffers, memory] = tiers[tier];
        return { ...limits, tier, encoded: size * MiB, triangles, vertices: triangles * 3,
            decoded: buffers * MiB, memory: memory * MiB };
    }
    const message = '模型参数不完整或超出范围，请检查对象、工具直径和偏移。';
    function invalid() {
        throw Object.assign(new Error(message), { code: 'LOCAL_BLENDER_INVALID', status: 400 });
    }
    const shapes = ['cube', 'sphere', 'cylinder'];
    const vector = (minimum, maximum, description) => ({
        type: 'array', minItems: 3, maxItems: 3, items: { type: 'number', minimum, maximum }, description
    });
    const geometry = {
        shape: { type: 'string', enum: shapes },
        dimensions: vector(0.001, 1000, '旋转前的三轴尺寸，单位为 Blender 场景单位。'),
        location: vector(-10000, 10000, '中心位置，默认原点。'),
        rotation: vector(-360, 360, 'XYZ 旋转角度，单位为度。'),
        color: vector(0, 1, '线性 RGB 颜色。')
    };
    const surface = {
        roughness: { type: 'number', minimum: 0, maximum: 1, description: '表面粗糙度。' },
        metallic: { type: 'number', minimum: 0, maximum: 1, description: '金属度。' }
    };
    const cutters = { type: 'array', minItems: 1, maxItems: limits.partTools, description: '沿物体局部 Z 轴依次加工的圆柱工具。x、y 为相对中心的偏移。',
        items: { type: 'object', additionalProperties: false, required: ['operation', 'diameter'], properties: {
            operation: { type: 'string', enum: ['subtract', 'add', 'intersect'] },
            diameter: { type: 'number', minimum: 0.001, maximum: 1000 },
            x: { type: 'number', minimum: -1000, maximum: 1000 },
            y: { type: 'number', minimum: -1000, maximum: 1000 }
        } } };
    function modelProperties(booleanTools) {
        const fields = { ...geometry, ...surface, ...(booleanTools ? { cutters } : {}) };
        const part = { type: 'object', properties: fields, required: ['shape', 'dimensions'], additionalProperties: false };
        return { ...fields, parts: { type: 'array', minItems: 1, maxItems: limits.objects - 1, items: part, description: '最多附加十五个物体，均使用场景坐标。' } };
    }
    const environment = {
        view: { type: 'string', enum: ['perspective', 'front', 'top', 'side'], description: '预览视角。' },
        lighting: { type: 'string', enum: ['studio', 'soft', 'contrast'], description: '主光和补光方案。' }
    };
    function validateField(value, spec) {
        if (spec.enum) {
            if (!spec.enum.includes(value)) invalid();
        } else if (spec.type === 'number') {
            if (!Number.isFinite(value) || value < spec.minimum || value > spec.maximum) invalid();
        } else if (spec.type === 'array') {
            if (!Array.isArray(value) || value.length < spec.minItems || value.length > spec.maxItems) invalid();
            for (const item of value) validateField(item, spec.items);
        } else if (spec.type === 'object') {
            if (!value || typeof value !== 'object' || Array.isArray(value) || spec.required.some(key => !owns(value, key))) invalid();
            for (const [key, field] of Object.entries(value)) {
                if (!owns(spec.properties, key)) invalid();
                validateField(field, spec.properties[key]);
            }
        } else if (spec.type !== 'string' || typeof value !== 'string' || !value.trim() || value.length > 100
            || /[\u0000-\u001f]/.test(value) || spec.pattern && !new RegExp(spec.pattern).test(value)) invalid();
    }

    function validateModelParameters(parameters, render = true) {
        validateField(parameters, { type: 'object', required: ['shape', 'dimensions'],
            properties: { ...modelProperties(true), ...(render ? environment : {}) } });
        let count = 0;
        for (const object of [parameters, ...(parameters.parts || [])]) {
            const [width, depth] = object.dimensions;
            for (const tool of object.cutters || []) {
                if (++count > limits.tools || Math.abs(tool.x || 0) * 2 + tool.diameter >= width
                    || Math.abs(tool.y || 0) * 2 + tool.diameter >= depth) invalid();
            }
        }
        return parameters;
    }

    // 静帧参数只随本次操作传输，不写入参数场景。相机使用 Z 向上坐标和垂直视场角。
    const resolutions = ['1920x1080', '2560x1440', '3840x2160'];
    const sampleSteps = [64, 128, 256, 512];
    const requiredObject = properties => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
    const stillSchema = requiredObject({
        resolution: { type: 'string', enum: resolutions },
        engine: { type: 'string', enum: ['cycles', 'eevee_next'] },
        samples: { type: 'integer', enum: sampleSteps },
        denoiser: { type: 'string', enum: ['none', 'oidn', 'optix'] },
        format: { type: 'string', enum: ['png', 'exr'] },
        lighting: environment.lighting,
        camera: requiredObject({
            position: vector(-1e7, 1e7, '相机位置'), target: vector(-1e6, 1e6, '目标点'),
            up: vector(-1, 1, '相机上方向'), fov: { type: 'number', minimum: 5, maximum: 120 },
            near: { type: 'number', minimum: 0.000001, maximum: 1e7 },
            far: { type: 'number', minimum: 0.00001, maximum: 1e8 },
            aspect: { type: 'number', enum: [16 / 9] }
        })
    });
    function renderCaps(raw) {
        if (raw?.version !== 1 || !(raw.cycles === true || raw.eeveeNext === true)
            || !sampleSteps.includes(raw.maxSamples) || !resolutions.includes(raw.maxResolution)) return null;
        return { version: 1, cycles: raw.cycles === true, eeveeNext: raw.eeveeNext === true, exr: raw.exr === true,
            oidn: raw.cycles === true && raw.oidn === true, optix: raw.cycles === true && raw.optix === true,
            maxSamples: raw.maxSamples, maxResolution: raw.maxResolution };
    }
    function sampleOptions(caps, resolution, engine) {
        const index = resolutions.indexOf(resolution);
        if (!caps || index < 0 || index > resolutions.indexOf(caps.maxResolution)
            || !(engine === 'cycles' ? caps.cycles : engine === 'eevee_next' && caps.eeveeNext)) return [];
        return sampleSteps.filter(n => n <= Math.min(caps.maxSamples, [512, 256, 128][index]));
    }
    function validateStill(value, device) {
        const caps = renderCaps(device);
        try {
            validateField(value, stillSchema);
            const { position, target, up, near, far } = value.camera;
            const direction = target.map((n, i) => n - position[i]);
            const distance = Math.hypot(...direction);
            if (near >= distance || distance >= far || Math.abs(Math.hypot(...up) - 1) > 0.0001
                || Math.abs(direction.reduce((sum, x, i) => sum + x * up[i], 0)) > distance * 0.0001
                || (value.format === 'exr' && !caps?.exr)) invalid();
            if (!sampleOptions(caps, value.resolution, value.engine).includes(value.samples)
                || (value.denoiser !== 'none' && (value.engine !== 'cycles' || !caps[value.denoiser]))) invalid();
        } catch (_) {
            throw Object.assign(new Error('静帧机位、渲染档位或本机能力无效，请刷新连接并重新取景。'),
                { code: 'LOCAL_BLENDER_INVALID', status: 400 });
        }
        return value;
    }
    const policy = Object.freeze({ limits, features, budget, geometry, environment, modelProperties, validateField,
        stillSchema, resolutions, renderCaps, sampleOptions, validateStill,
        validateModelParameters, message });
    if (typeof module === 'object' && module.exports) module.exports = policy;
    else if (scope.Pivot?.exposeModule) {
        if (!scope.Pivot.moduleApi('chat.modelPolicy')?.budget) scope.Pivot.exposeModule('chat.modelPolicy', policy);
    }
    else scope.PivotModelPolicy = policy;
})(globalThis);
