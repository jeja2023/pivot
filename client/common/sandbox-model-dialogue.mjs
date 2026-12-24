// 只读取用户选定的短对白，不请求网络、不解析其他容器或附加元数据。
export async function readWave(file) {
    const invalid = () => { throw new Error('请选择 60 秒以内、单声道或双声道、8 至 48 kHz 的 16 位 PCM WAV 对白。'); };
    if (!file || file.size < 46 || file.size > 12 * 1048576 || !/\.wav$/i.test(file.name)) invalid();
    const bytes = await file.arrayBuffer();
    const view = new DataView(bytes);
    const tag = i => view.getUint32(i);
    const u16 = i => view.getUint16(i, true), u32 = i => view.getUint32(i, true);
    if (tag(0) !== 0x52494646 || tag(8) !== 0x57415645 || u32(4) + 8 !== bytes.byteLength) invalid();
    let rate, channels, samples;
    for (let i = 12; i + 8 <= bytes.byteLength;) {
        const size = u32(i + 4), start = i + 8;
        if (start + size > bytes.byteLength) invalid();
        if (tag(i) === 0x666d7420) {
            if (rate || size < 16 || u16(start) !== 1 || u16(start + 14) !== 16) invalid();
            channels = u16(start + 2);
            rate = u32(start + 4);
            if (channels < 1 || channels > 2 || rate < 8000 || rate > 48000
                || u16(start + 12) !== channels * 2 || u32(start + 8) !== channels * rate * 2) invalid();
        } else if (tag(i) === 0x64617461) {
            if (!rate || samples || !size || size % (channels * 2) || size > rate * channels * 120) invalid();
            samples = new Int16Array(bytes.slice(start, start + size));
        }
        i = start + size + size % 2;
    }
    if (!samples) invalid();
    return { samples, rate, channels };
}

// 50 毫秒窗提取响度与过零率，保留静音。口型是近似分类，精确发音由时间标记校正。
export function speechCues({ samples, rate, channels }) {
    const cues = [], frames = samples.length / channels;
    for (let step = 0; step < 1200; step++) {
        const start = Math.round(step * rate / 20), end = Math.min(frames, Math.round((step + 1) * rate / 20));
        if (start >= end) break;
        let energy = 0, crossings = 0, prev = 0;
        for (let i = start; i < end; i++) {
            const a = samples[i * channels], b = samples[i * channels + channels - 1];
            const v = (Math.abs(a) >= Math.abs(b) ? a : b) / 32768;
            energy += v * v;
            if (v * prev < 0) crossings++;
            prev = v;
        }
        const rms = Math.sqrt(energy / (end - start));
        if (rms < 0.007) continue;
        const hz = crossings * rate / (2 * (end - start));
        const shape = hz > 1700 ? 'F' : rms < 0.017 ? 'M' : hz < 270 ? 'O' : 'A';
        const stop = Math.min((step + 1) / 20, frames / rate);
        cues.push([step / 20, stop, shape, Math.min(1, Math.round(Math.sqrt(rms * 5) * 100) / 100)]);
    }
    return cues;
}
