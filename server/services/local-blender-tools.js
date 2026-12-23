'use strict';

const { geometry, environment, modelProperties, validateField, validateModelParameters,
    stillSchema, renderCaps, validateStill } = require('../../client/common/sandbox-model-policy');
const formats = ['glb', 'obj', 'stl'];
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

function blenderDefinitions(version = 2, booleanTools = false, stillEnabled = false) {
    return Object.entries(operations).filter(([action]) => action !== 'revise' || version === 2).map(([action, [title, description]]) => {
        const properties = version === 2 ? modelProperties(booleanTools) : { ...geometry };
        if (action === 'export') properties.format = { type: 'string', enum: formats };
        if (version === 2 && action === 'render') Object.assign(properties, environment);
        if (version === 2 && stillEnabled && ['create', 'render'].includes(action)) properties.still = stillSchema;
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
    const caps = grant.adapterVersion === 2 && renderCaps(grant.renderCaps);
    return { adapterVersion: grant.adapterVersion, activationId: grant.activationId, ...(caps ? { renderCaps: caps } : {}),
        ...(grant.adapterVersion === 2 && grant.booleanVersion === 1 ? { booleanVersion: 1 } : {}) };
}

function invalidParameters() {
    throw Object.assign(new Error('请核对 Blender 授权、场景摘要、模型参数和导出格式。'), { code: 'LOCAL_BLENDER_INVALID', status: 400 });
}

function normalizeBlenderTask(name, input, grant) {
    const current = blenderGrant(grant);
    const definition = current && blenderDefinitions(current.adapterVersion, current.booleanVersion === 1, !!current.renderCaps).find(tool => tool.name === name);
    if (!definition || !input || typeof input !== 'object' || Array.isArray(input)) invalidParameters();
    const { deviceId: _deviceId, ...parameters } = input;
    const schema = definition.inputSchema;
    validateField(parameters, { ...schema, required: schema.required.filter(key => key !== 'deviceId') });
    if (['blender.create', 'blender.render', 'blender.export'].includes(name)) {
        const { format: _format, still, ...model } = parameters;
        if (still) validateStill(still, current.renderCaps);
        validateModelParameters(model, !still);
    }
    if (name === 'blender.revise' && Object.keys(parameters).length < 3) invalidParameters();
    const { renderCaps: _caps, ...identity } = current;
    return { ...parameters, ...identity };
}

module.exports = { blenderDefinitions, blenderGrant, normalizeBlenderTask, validateModelParameters };
