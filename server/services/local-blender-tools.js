'use strict';

const shapes = ['cube', 'sphere', 'cylinder'];
const formats = ['glb', 'obj', 'stl'];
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
const cutters = { type: 'array', minItems: 1, maxItems: 4, description: '沿物体局部 Z 轴依次加工的圆柱工具。x、y 为相对中心的偏移。',
    items: { type: 'object', additionalProperties: false, required: ['operation', 'diameter'], properties: {
        operation: { type: 'string', enum: ['subtract', 'add', 'intersect'] },
        diameter: { type: 'number', minimum: 0.001, maximum: 1000 },
        x: { type: 'number', minimum: -1000, maximum: 1000 },
        y: { type: 'number', minimum: -1000, maximum: 1000 }
    } } };
function modelProperties(version, booleanTools) {
    if (version !== 2) return { ...geometry };
    const fields = { ...geometry, ...surface, ...(booleanTools ? { cutters } : {}) };
    const part = { type: 'object', properties: fields, required: ['shape', 'dimensions'], additionalProperties: false };
    return { ...fields, parts: { type: 'array', minItems: 1, maxItems: 15, items: part, description: '最多附加十五个物体，均使用场景坐标。' } };
}
const environment = {
    view: { type: 'string', enum: ['perspective', 'front', 'top', 'side'], description: '预览视角。' },
    lighting: { type: 'string', enum: ['studio', 'soft', 'contrast'], description: '主光和补光方案。' }
};
const revision = {
    sourceDigest: { type: 'string', pattern: '^[a-f0-9]{64}$', description: '必须与用户选择的场景副本及只读检查回执一致。' },
    objectName: { type: 'string', minLength: 1, maxLength: 100, description: '只读检查列出的网格名称。' },
    dimensions: geometry.dimensions, rotation: geometry.rotation, location: geometry.location, color: geometry.color
};
const operations = {
    inspect: ['只读检查 Blender 场景', '由本人选择可信的 .blend 文件，只回传对象、尺寸、材质和相机摘要。'],
    revise: ['修改 Blender 场景副本', '先检查场景，按摘要和网格名称修改单个静态物体，另存副本。'],
    create: ['生成 Blender 模型', '按参数新建独立模型，另存为 .blend，不覆盖当前工程。'],
    render: ['渲染 Blender 预览', '按相同模型参数渲染独立 PNG 预览。'],
    export: ['导出 Blender 模型', '按相同参数导出单个 GLB、OBJ 或 STL 文件。']
};

function blenderDefinitions(version = 2, booleanTools = false) {
    return Object.entries(operations).filter(([action]) => action !== 'revise' || version === 2).map(([action, [title, description]]) => {
        const properties = modelProperties(version, booleanTools);
        if (action === 'export') properties.format = { type: 'string', enum: formats };
        if (version === 2 && action === 'render') Object.assign(properties, environment);
        return {
            name: 'blender.' + action, title, description,
            inputSchema: {
                type: 'object', additionalProperties: false,
                properties: action === 'inspect' ? {} : action === 'revise' ? revision : properties,
                required: ['deviceId', ...(action === 'inspect' ? [] : action === 'revise' ? ['sourceDigest', 'objectName']
                    : ['shape', 'dimensions']), ...(action === 'export' ? ['format'] : [])]
            }
        };
    });
}

function blenderGrant(grant = {}) {
    if (![1, 2].includes(grant?.adapterVersion) || typeof grant.activationId !== 'string' || !/^[a-f0-9]{32}$/.test(grant.activationId)) return null;
    return { adapterVersion: grant.adapterVersion, activationId: grant.activationId,
        ...(grant.adapterVersion === 2 && grant.booleanVersion === 1 ? { booleanVersion: 1 } : {}) };
}

function invalidParameters() {
    throw Object.assign(new Error('请核对 Blender 授权、场景摘要、模型参数和导出格式。'), { code: 'LOCAL_BLENDER_INVALID', status: 400 });
}

function validateField(value, spec) {
    if (spec.enum) {
        if (!spec.enum.includes(value)) invalidParameters();
    } else if (spec.type === 'number') {
        if (!Number.isFinite(value) || value < spec.minimum || value > spec.maximum) invalidParameters();
    } else if (spec.type === 'array') {
        if (!Array.isArray(value) || value.length < spec.minItems || value.length > spec.maxItems) invalidParameters();
        for (const item of value) validateField(item, spec.items);
    } else if (spec.type === 'object') {
        if (!value || typeof value !== 'object' || Array.isArray(value) || spec.required.some(key => !Object.hasOwn(value, key))) invalidParameters();
        for (const [key, field] of Object.entries(value)) {
            if (!Object.hasOwn(spec.properties, key)) invalidParameters();
            validateField(field, spec.properties[key]);
        }
    } else if (spec.type !== 'string' || typeof value !== 'string' || !value.trim() || value.length > 100
        || /[\u0000-\u001f]/.test(value) || spec.pattern && !new RegExp(spec.pattern).test(value)) invalidParameters();
}

function validateModelParameters(parameters, render = true) {
    validateField(parameters, { type: 'object', required: ['shape', 'dimensions'],
        properties: { ...modelProperties(2, true), ...(render ? environment : {}) } });
    let count = 0;
    for (const object of [parameters, ...(parameters.parts || [])]) {
        const [width, depth] = object.dimensions;
        for (const tool of object.cutters || []) {
            if (++count > 16 || Math.abs(tool.x || 0) * 2 + tool.diameter >= width
                || Math.abs(tool.y || 0) * 2 + tool.diameter >= depth) invalidParameters();
        }
    }
    return parameters;
}

function normalizeBlenderTask(name, input, grant) {
    const current = blenderGrant(grant);
    const definition = current && blenderDefinitions(current.adapterVersion, current.booleanVersion === 1).find(tool => tool.name === name);
    if (!definition || !input || typeof input !== 'object' || Array.isArray(input)) invalidParameters();
    const { deviceId: _deviceId, ...parameters } = input;
    const schema = definition.inputSchema;
    validateField(parameters, { ...schema, required: schema.required.filter(key => key !== 'deviceId') });
    if (['blender.create', 'blender.render', 'blender.export'].includes(name)) {
        const { format: _format, ...model } = parameters;
        validateModelParameters(model);
    }
    if (name === 'blender.revise' && Object.keys(parameters).length < 3) invalidParameters();
    return { ...parameters, ...current };
}

module.exports = { blenderDefinitions, blenderGrant, normalizeBlenderTask, validateModelParameters };
