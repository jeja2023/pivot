'use strict';

const fs = require('node:fs/promises');

// 每 100 毫秒比较混合能量与各声道能量，避免仅局部反相的录音丢掉整句话。
function mixWindow(bytes, begin, end, channels, energy) {
    energy.fill(0);
    const stride = channels * 2;
    let mixed = 0;
    for (let pos = begin; pos < end; pos += stride) {
        let sum = 0;
        for (let c = 0; c < channels; c++) {
            const sample = bytes.readInt16LE(pos + c * 2);
            energy[c] += sample * sample;
            sum += sample;
        }
        mixed += sum * sum;
    }
    let strongest = 0;
    for (let c = 1; c < channels; c++) if (energy[c] > energy[strongest]) strongest = c;
    // 合计信号能量比最强声道低 20 dB 以上才切换，单侧发声和正常立体声仍采用平均值。
    const recover = mixed * 100 < energy[strongest] && energy[strongest] >= 25 * ((end - begin) / stride);
    for (let pos = begin; pos < end; pos += stride) {
        let sample = bytes.readInt16LE(pos + strongest * 2);
        if (!recover) {
            let sum = 0;
            for (let c = 0; c < channels; c++) sum += bytes.readInt16LE(pos + c * 2);
            sample = Math.round(sum / channels);
        }
        bytes.writeInt16LE(sample, pos / channels);
    }
    return recover;
}

async function downmix(raw, size, channels, byteRate, signal) {
    const handle = await fs.open(raw, 'r+');
    const buffer = Buffer.alloc(byteRate * channels);
    const windowBytes = buffer.length / 10;
    const energy = new Float64Array(channels);
    const recovered = [];
    try {
        // 分块原地压缩，写入位置始终落后于下一块读取位置。
        for (let offset = 0; offset < size; offset += buffer.length) {
            signal.throwIfAborted();
            const length = Math.min(buffer.length, size - offset);
            let read = 0;
            while (read < length) {
                const { bytesRead } = await handle.read(buffer, read, length - read, offset + read);
                if (!bytesRead) throw new Error('读取转写声道失败。');
                read += bytesRead;
            }
            for (let start = 0; start < length; start += windowBytes) {
                const end = Math.min(length, start + windowBytes);
                if (!mixWindow(buffer, start, end, channels, energy)) continue;
                const from = (offset + start) * 1000 / buffer.length;
                const to = (offset + end) * 1000 / buffer.length;
                if (recovered.at(-1)?.end === from) recovered.at(-1).end = to;
                else recovered.push({ start: from, end: to });
            }
            let written = 0;
            while (written < length / channels) {
                const { bytesWritten } = await handle.write(buffer, written, length / channels - written, offset / channels + written);
                if (!bytesWritten) throw new Error('写入转写音轨失败。');
                written += bytesWritten;
            }
        }
        await handle.truncate(size / channels);
        return recovered;
    } finally {
        buffer.fill(0);
        await handle.close();
    }
}

module.exports = { downmix };
