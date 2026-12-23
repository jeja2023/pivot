'use strict';

const crypto = require('node:crypto');
const { approvalInputHash } = require('./agent-approval-grants');
const { validateStill, renderCaps, resolutions } = require('../../client/common/sandbox-model-policy');

const MiB = 1024 * 1024;
const stages = ['confirm', 'preparing', 'modeling', 'rendering', 'encoding', 'checking', 'awaiting_save', 'saving'];
const failures = Object.freeze({
    BLENDER_DISK: '本机临时目录或保存盘空间不足，请清理磁盘后重新提交。',
    BLENDER_SIZE: '静帧文件或临时目录超过上限，请降低分辨率后重试。',
    BLENDER_TIMEOUT: '本机渲染超时，请降低采样或分辨率后重新提交。',
    BLENDER_FAILED: 'Blender 生成失败，请检查程序版本、图形驱动和场景参数。',
    BLENDER_INVALID_OUTPUT: '本机输出格式、尺寸或摘要不符，文件未交付，请检查 Blender 版本。',
    BLENDER_CANCELLED: '已取消本次本机操作，未保存本次文件。',
    BLENDER_SAVE: '本机保存未完成，请核对目录权限、磁盘和已生成文件。',
    BLENDER_BUSY: '已有本机静帧任务，请等待结束或先停止原任务。',
    LOCAL_CONNECTOR_STOPPED: '本机授权或任务已停止，请核对保存结果。',
    LOCAL_CONNECTOR_EXECUTION_UNCERTAIN: '结果待核对，请先检查本机文件，避免重复出片。'
});

function stillError(code) {
    return Object.assign(new Error(failures[code]), { code });
}

// 总预算留出领取、人工复核、选择目录与回执的时间，进程超时始终短于连接器的绝对截止。
function stillLimits(still, format) {
    const tier = resolutions.indexOf(still.resolution);
    const maxBytes = format === 'blend' ? 64 * MiB : (format === 'exr' ? [20, 32, 64] : [12, 20, 40])[tier] * MiB;
    const seconds = format === 'blend' ? 120 : [180, 300, 420][tier] + (format === 'exr' ? 30 : 0);
    return { maxBytes, timeoutMs: seconds * 1000, tempBytes: 512 * MiB, reserveBytes: 128 * MiB };
}

function suitableDevices(devices, still, parameters) {
    const cutters = parameters.cutters || parameters.parts?.some(part => part.cutters);
    return devices.filter(device => {
        if (cutters && !device.booleanTools) return false;
        try { validateStill(still, device.renderCaps); return true; } catch (_) { return false; }
    });
}

function stillDevices(devices) {
    return devices.flatMap(({ deviceId, grants }) => {
        const grant = grants.local_blender;
        const caps = grant?.adapterVersion === 2 && renderCaps(grant.renderCaps);
        return caps ? [{ deviceId, renderCaps: caps, booleanTools: grant.booleanVersion === 1 }] : [];
    });
}

function receiptDigests(parameters, still) {
    return { modelParameterDigest: approvalInputHash(parameters), renderParameterDigest: approvalInputHash({ parameters, still }) };
}

function matchesReceipt(result, format, parameters, still) {
    if (!still || !parameters || !result || !['png', 'exr', 'blend'].includes(format)) return false;
    const file = result.output;
    const expected = receiptDigests(parameters, still);
    return result.format === format && (format === 'blend' || format === still.format)
        && result.modelParameterDigest === expected.modelParameterDigest && result.renderParameterDigest === expected.renderParameterDigest
        && result.objectCount === 1 + (parameters.parts?.length || 0)
        && file?.location === '本机' && file.retained === true && file.digest === result.contentDigest
        && typeof file.digest === 'string' && /^[a-f0-9]{64}$/.test(file.digest)
        && Number.isSafeInteger(file.bytes) && file.bytes > 0 && file.bytes <= stillLimits(still, format).maxBytes
        && typeof file.fileName === 'string' && /^Pivot-(cube|sphere|cylinder)(?: \(\d+\))?\.(blend|png|exr)$/.test(file.fileName)
        && file.fileName.startsWith('Pivot-' + parameters.shape) && file.fileName.endsWith('.' + format);
}

function stillLabel(still) {
    const denoise = { none: '关闭降噪', oidn: 'OpenImageDenoise', optix: 'OptiX' }[still.denoiser];
    return [still.format === 'exr' ? '16 位 EXR' : 'PNG', still.resolution.replace('x', ' × '),
        still.engine === 'cycles' ? 'Cycles' : 'EEVEE Next', still.samples + ' 次采样', denoise].join(' · ');
}

// 只接受固定 runner 写出的单层、单部件 RGB HALF 扫描线 EXR。
function validExr(data, width, height) {
    // Cycles 的同步耗时等属性使用长名称标志，仍然是普通单层扫描线图像。
    if (data.readUInt32LE(0) !== 20000630 || ![2, 0x402].includes(data.readUInt32LE(4))) return false;
    let offset = 8, window = false, channels = false, zip = false;
    const headerEnd = Math.min(data.length, 65536);
    const word = () => {
        const end = data.subarray(offset, Math.min(offset + 256, headerEnd)).indexOf(0);
        if (end < 1) throw stillError('BLENDER_INVALID_OUTPUT');
        offset += end + 1;
        return data.toString('ascii', offset - end - 1, offset - 1);
    };
    while (offset < headerEnd && data[offset]) {
        const name = word(), type = word();
        if (offset + 4 > headerEnd) return false;
        const size = data.readUInt32LE(offset);
        offset += 4;
        if (offset + size > headerEnd) return false;
        if (name === 'dataWindow') window = type === 'box2i' && size === 16
            && [0, 0, width - 1, height - 1].every((n, i) => data.readInt32LE(offset + i * 4) === n);
        if (name === 'compression') zip = type === 'compression' && size === 1 && data[offset] === 3;
        if (name === 'channels') channels = type === 'chlist' && size === 55 && data[offset + 54] === 0
            && ['B', 'G', 'R'].every((c, i) => {
                const at = offset + 18 * i;
                return data[at] === c.charCodeAt(0) && data[at + 1] === 0 && data.readInt32LE(at + 2) === 1
                    && data.readInt32LE(at + 10) === 1 && data.readInt32LE(at + 14) === 1;
            });
        offset += size;
    }
    const blocks = Math.ceil(height / 16);
    if (!window || !channels || !zip || offset >= headerEnd || ++offset + blocks * 8 >= data.length) return false;
    for (let i = 0; i < blocks; i++) {
        const start = Number(data.readBigUInt64LE(offset + i * 8));
        if (start < offset + blocks * 8 || start + 8 > data.length || data.readInt32LE(start) !== i * 16
            || !data.readUInt32LE(start + 4) || start + 8 + data.readUInt32LE(start + 4) > data.length) return false;
    }
    return true;
}

function validateOutput(data, format, still, digest) {
    const [width, height] = still.resolution.split('x').map(Number);
    const valid = data.length > 64 && (format === 'blend' ? data.toString('ascii', 0, 7) === 'BLENDER'
        : format === 'exr' ? validExr(data, width, height)
            : format === 'png' && data.toString('hex', 0, 16) === '89504e470d0a1a0a0000000d49484452'
                && data.readUInt32BE(16) === width && data.readUInt32BE(20) === height && data[24] === 8 && data[25] === 2
                && data.toString('hex', data.length - 12) === '0000000049454e44ae426082');
    if (!valid || crypto.createHash('sha256').update(data).digest('hex') !== digest) throw stillError('BLENDER_INVALID_OUTPUT');
}

module.exports = { validateOutput, stages, failures, stillError, stillLimits, suitableDevices, stillDevices, receiptDigests, matchesReceipt, stillLabel };
