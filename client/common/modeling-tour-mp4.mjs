// 宿主重建 MP4 索引，只接收经检查的 VP9 帧和用户选定的可选 PCM 原声，不复制输入容器及元数据。
import { readWave } from './sandbox-model-dialogue.mjs';
const u32 = n => Uint8Array.of(n >>> 24, n >>> 16, n >>> 8, n);
const u16 = n => Uint8Array.of(n >>> 8, n);
const zeros = n => new Uint8Array(n);
const ascii = s => new TextEncoder().encode(s);
function box(name, ...parts) {
    return new Blob([u32(8 + parts.reduce((n, p) => n + (p.size ?? p.byteLength), 0)), ascii(name), ...parts]);
}
const full = (name, ...parts) => box(name, u32(0), ...parts);
const matrix = [u32(65536), zeros(12), u32(65536), zeros(12), u32(1073741824)];
const limit = 384 * 1024 * 1024;

function verify(value) {
    if (!value) throw new Error('漫游视频未通过格式或容量校验，请缩短时间并重新生成。');
}

function voiceTrack({ rate, channels, samples }, fps, offset, info) {
    const count = samples.length / channels;
    const track = box('tkhd', u32(3), zeros(8), u32(2), u32(0), u32(Math.ceil(count * fps / rate)),
        zeros(12), u16(256), u16(0), ...matrix, zeros(8));
    const media = full('mdhd', zeros(8), u32(rate), u32(count), u16(0x55c4), u16(0));
    const handler = full('hdlr', u32(0), ascii('soun'), zeros(12), ascii('Pivot\0'));
    const pcm = box('sowt', zeros(6), u16(1), zeros(8), u16(channels), u16(16), zeros(4), u16(rate), u16(0));
    const table = box('stbl', full('stsd', u32(1), pcm), full('stts', u32(1), u32(count), u32(1)),
        full('stsc', u32(1), u32(1), u32(count), u32(1)), full('stsz', u32(2 * channels), u32(count)),
        full('stco', u32(1), u32(offset)));
    return box('trak', track, box('mdia', media, handler, box('minf', full('smhd', zeros(4)), info, table)));
}

export async function makeMovie(tour, frames, active, dialogue) {
    const { height, fps, seconds } = tour;
    const width = height * 16 / 9;
    const count = seconds * fps;
    verify([720, 1080, 2160, 4320].includes(height) && [24, 30].includes(fps)
        && Number.isInteger(seconds) && seconds >= 1 && seconds <= 60
        && Array.isArray(frames) && frames.length === count);
    const sync = [], sizes = new Uint8Array(count * 4);
    let size = 0;
    for (const [i, frame] of frames.entries()) {
        verify(frame instanceof Blob && frame.size >= 3 && frame.size <= 32 * 1048576);
        size += frame.size;
        verify(size <= limit);
        sizes.set(u32(frame.size), i * 4);
    }
    // 逐帧核对 Profile 0、显示帧、关键帧同步字以及编码尺寸。分批读取，避免复制整个成片。
    for (let offset = 0; offset < count; offset += 32) {
        verify(active());
        const heads = await Promise.all(frames.slice(offset, offset + 32).map(async f => new Uint8Array(await f.slice(0, 10).arrayBuffer())));
        for (const [k, b] of heads.entries()) {
            const i = offset + k;
            verify((b[0] & 0xfa) === 0x82);
            if ((b[0] & 4) === 0) {
                verify(b.length === 10 && b[1] === 73 && b[2] === 131 && b[3] === 66
                    && ((b[4] & 15) * 4096 + b[5] * 16 + (b[6] >> 4)) === width - 1
                    && ((b[6] & 15) * 4096 + b[7] * 16 + (b[8] >> 4)) === height - 1);
                sync.push(u32(i + 1));
            } else verify(i % fps !== 0);
        }
    }
    const voice = dialogue ? await readWave(dialogue) : null;
    verify(active() && (!voice || (voice.samples.length <= seconds * voice.rate * voice.channels
        && size + voice.samples.byteLength <= limit)));
    const header = box('ftyp', ascii('isom'), u32(512), ascii('isomiso6mp41'));
    const clock = [zeros(8), u32(fps), u32(count)];
    const movie = full('mvhd', ...clock, u32(65536), u16(256), zeros(10), ...matrix, zeros(24), u32(voice ? 3 : 2));
    const track = box('tkhd', u32(3), zeros(8), u32(1), u32(0), u32(count), zeros(16), ...matrix, u32(width * 65536), u32(height * 65536));
    const media = full('mdhd', ...clock, u16(0x55c4), u16(0));
    const handler = full('hdlr', u32(0), ascii('vide'), zeros(12), ascii('Pivot\0'));
    const level = height === 4320 ? 60 : height === 2160 ? 50 : height === 1080 ? 40 : 31;
    const config = box('vpcC', u32(0x01000000), Uint8Array.of(0, level, 0x83, 1, 13, 1, 0, 0));
    const video = box('vp09', zeros(6), u16(1), zeros(16), u16(width), u16(height), u32(72 * 65536), u32(72 * 65536),
        u32(0), u16(1), zeros(32), u16(24), u16(65535), config);
    const table = start => box('stbl', full('stsd', u32(1), video), full('stts', u32(1), u32(count), u32(1)),
        full('stss', u32(sync.length), ...sync), full('stsc', u32(1), u32(1), u32(count), u32(1)),
        full('stsz', u32(0), u32(count), sizes), full('stco', u32(1), u32(start)));
    const info = box('dinf', full('dref', u32(1), box('url ', u32(1))));
    const index = start => box('moov', movie, box('trak', track, box('mdia', media, handler,
        box('minf', box('vmhd', u32(1), zeros(8)), info, table(start)))),
        ...(voice ? [voiceTrack(voice, fps, start + size, info)] : []));
    return new Blob([header, index(header.size + index(0).size + 8),
        box('mdat', ...frames, ...(voice ? [voice.samples] : []))], { type: 'video/mp4' });
}
