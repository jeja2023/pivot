'use strict';

const { TextDecoder } = require('node:util');

function matchesUploadedMagic(actualData, ext, { allowUtf16Csv = false } = {}) {
    if (ext === '.png') return actualData.length >= 8 && actualData.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    if (ext === '.jpg' || ext === '.jpeg') return actualData.length >= 3 && actualData[0] === 0xff && actualData[1] === 0xd8 && actualData[2] === 0xff;
    if (ext === '.gif') return actualData.length >= 3 && actualData.subarray(0, 3).toString('ascii') === 'GIF';
    if (ext === '.webp') return actualData.length >= 12 && actualData.subarray(0, 4).toString('ascii') === 'RIFF' && actualData.subarray(8, 12).toString('ascii') === 'WEBP';
    if (ext === '.bmp') return actualData.length >= 2 && actualData[0] === 0x42 && actualData[1] === 0x4d;
    if (ext === '.pdf') return actualData.length >= 5 && actualData.subarray(0, 5).toString('ascii') === '%PDF-';
    if (ext === '.docx' || ext === '.xlsx' || ext === '.pptx' || ext === '.pptm' || ext === '.ppsm' || ext === '.ofd') return actualData.length >= 4 && actualData[0] === 0x50 && actualData[1] === 0x4b && actualData[2] === 0x03 && actualData[3] === 0x04;
    if (ext === '.doc' || ext === '.xls') return actualData.length >= 4 && actualData[0] === 0xd0 && actualData[1] === 0xcf && actualData[2] === 0x11 && actualData[3] === 0xe0;
    if (ext === '.sqlite' || ext === '.sqlite3' || ext === '.db') return actualData.length >= 16 && actualData.subarray(0, 16).toString('ascii') === 'SQLite format 3\u0000';
    if (ext === '.zip') return actualData.length >= 4 && actualData.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    if (ext === '.ttf') return actualData.length >= 4 && actualData[0] === 0x00 && actualData[1] === 0x01 && actualData[2] === 0x00 && actualData[3] === 0x00;
    if (ext === '.otf') return actualData.length >= 4 && actualData.subarray(0, 4).toString('ascii') === 'OTTO';
    if (ext === '.woff') return actualData.length >= 4 && actualData.subarray(0, 4).toString('ascii') === 'wOFF';
    if (ext === '.woff2') return actualData.length >= 4 && actualData.subarray(0, 4).toString('ascii') === 'wOF2';
    if (ext === '.wav') return actualData.length >= 12 && actualData.subarray(0, 4).toString('ascii') === 'RIFF' && actualData.subarray(8, 12).toString('ascii') === 'WAVE';
    if (ext === '.aac') return actualData.length >= 2 && actualData[0] === 0xff && (actualData[1] & 0xf6) === 0xf0;
    if (ext === '.mp3') return actualData.length >= 3 && (actualData.subarray(0, 3).toString('ascii') === 'ID3' || (actualData[0] === 0xff && (actualData[1] & 0xe0) === 0xe0));
    if (ext === '.ogg') return actualData.length >= 4 && actualData.subarray(0, 4).toString('ascii') === 'OggS';
    if (ext === '.flac') return actualData.length >= 4 && actualData.subarray(0, 4).toString('ascii') === 'fLaC';
    if (ext === '.mp4' || ext === '.m4a' || ext === '.m4v') return actualData.length >= 12 && actualData.subarray(4, 8).toString('ascii') === 'ftyp';
    if (ext === '.mov') return actualData.length >= 8 && ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].includes(actualData.subarray(4, 8).toString('ascii'));
    if (ext === '.webm' || ext === '.mkv') return actualData.length >= 4 && actualData[0] === 0x1a && actualData[1] === 0x45 && actualData[2] === 0xdf && actualData[3] === 0xa3;
    if (ext === '.avi') return actualData.length >= 12 && actualData.subarray(0, 4).toString('ascii') === 'RIFF' && actualData.subarray(8, 12).toString('ascii') === 'AVI ';

    if (ext === '.csv' && allowUtf16Csv) {
        const marker = actualData.length >= 2 ? actualData.readUInt16BE(0) : 0;
        if (marker === 0xfffe || marker === 0xfeff) {
            try {
                // 样本末尾可能落在字符中间，完整文件由 CSV 导入器继续校验。
                return !new TextDecoder(marker === 0xfffe ? 'utf-16le' : 'utf-16be', { fatal: true })
                    .decode(actualData, { stream: true }).includes('\0');
            } catch {
                return false;
            }
        }
    }
    const checkLen = Math.min(actualData.length, 512);
    return checkLen === 0 || !actualData.subarray(0, checkLen).includes(0);
}

module.exports = { matchesUploadedMagic };
