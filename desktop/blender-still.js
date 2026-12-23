'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { stillError, validateOutput, receiptDigests, stages } = require('../server/services/blender-still');
const { deliverLocalOutput } = require('./local-output');
const { renderCaps } = require('../client/common/sandbox-model-policy');

function deviceCaps(report) {
    const memory = os.totalmem() / (2 ** 30);
    if (memory < 4) return null;
    return renderCaps({ ...report, version: 1, maxSamples: memory >= 12 ? 512 : memory >= 8 ? 256 : 128,
        maxResolution: memory >= 8 ? '3840x2160' : '2560x1440' });
}

async function checkSpace(directory, bytes) {
    const disk = await fs.statfs(directory, { bigint: true }).catch(() => null);
    if (!disk || disk.bavail * disk.bsize < BigInt(bytes)) throw stillError('BLENDER_DISK');
}

async function checkTemporary(directory, limits) {
    const folders = [directory];
    let bytes = 0, entries = 0;
    while (folders.length) {
        const parent = folders.pop();
        const names = await fs.readdir(parent).catch(error => {
            if (parent !== directory && error.code === 'ENOENT') return [];
            throw error;
        });
        for (const name of names) {
            const file = path.join(parent, name);
            const info = await fs.lstat(file).catch(error => {
                if (error.code !== 'ENOENT') throw error;
            });
            if (!info) continue;
            if (info.isDirectory()) folders.push(file);
            else if (info.isFile()) bytes += info.size;
            else throw stillError('BLENDER_INVALID_OUTPUT');
            if (bytes > limits.tempBytes || ++entries > 4096) throw stillError('BLENDER_SIZE');
        }
    }
    await checkSpace(directory, limits.reserveBytes);
}

async function saveStill({ directory, parameters, format, limits, result, choose, check, onOutput, progress }) {
    const { still, ...model } = parameters;
    await checkTemporary(directory, limits);
    const content = path.join(directory, 'output.' + format);
    const info = await fs.lstat(content);
    if (info.size > limits.maxBytes) throw stillError('BLENDER_SIZE');
    if (!info.isFile() || info.nlink !== 1 || result.format !== format || result.objectCount !== 1 + (model.parts?.length || 0)) {
        throw stillError('BLENDER_INVALID_OUTPUT');
    }
    const source = await fs.readFile(content);
    validateOutput(source, format, still, result.contentDigest);
    await progress('awaiting_save');
    const output = await deliverLocalOutput({ filename: 'Pivot-' + model.shape + '.' + format, source, check, choose, onOutput,
        maxBytes: limits.maxBytes, expectedDigest: result.contentDigest,
        prepare: async target => {
            await checkSpace(target, source.length + limits.reserveBytes);
            await progress('saving');
        }
    });
    return { format, objectCount: result.objectCount, contentDigest: result.contentDigest, ...receiptDigests(model, still), output };
}

function stageReader(callback) {
    let tail = '';
    return chunk => {
        const lines = (tail + chunk.toString('utf8')).split(/\r?\n/);
        tail = lines.pop().slice(-128);
        for (const line of lines) {
            const stage = /^PIVOT_STAGE=(modeling|rendering|encoding)$/.exec(line)?.[1];
            if (stages.includes(stage)) callback(stage);
        }
    };
}

module.exports = { deviceCaps, checkSpace, checkTemporary, stageReader, saveStill, validateOutput };
