'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { ReadableStream, WritableStream } = require('node:stream/web');

test('用量 CSV 流直接写入所选文件，中断不报成功，取消选择不发请求，兼容普通下载', async () => {
    const messages = [], chunks = [];
    let fetches = 0, aborted = false, downloaded = 0, fail = false;
    const context = {
        window: { Pivot: { legacy: {}, exposeModule() {} }, URL: { createObjectURL: () => 'blob:fixture', revokeObjectURL() {} } },
        document: { addEventListener() {}, body: { appendChild() {} }, createElement: () => ({ click() { downloaded++; }, remove() {} }) },
        showToast(message) { messages.push(message); }, ReadableStream,
        showSaveFilePicker: async () => ({
            createWritable: async () => new WritableStream({ write(value) { chunks.push(value); }, abort() { aborted = true; } })
        }),
        async apiFetch() {
            fetches++;
            const body = new ReadableStream({ start(controller) {
                if (fail) controller.error(new Error('传输中断'));
                else { controller.enqueue('头'); controller.enqueue('行'); controller.close(); }
            } });
            return { ok: true, body, blob: async () => 'fixture' };
        }
    };
    const source = fs.readFileSync(path.join(__dirname, '../client/chat/admin.js'), 'utf8');
    const download = vm.runInNewContext(source + '\ndownloadFileByFetch', context);
    const run = () => download('/api/stats/details/export', 'usage_details.csv', { streamCsv: true });
    await run();
    assert.deepEqual(chunks, ['头', '行']);
    assert.equal(downloaded, 0);
    assert.equal(messages.at(-1), '导出成功');
    fail = true;
    await run();
    assert.equal(aborted, true);
    assert.match(messages.at(-1), /失败/);
    context.showSaveFilePicker = async () => { throw Object.assign(new Error(), { name: 'AbortError' }); };
    await run();
    assert.equal(fetches, 2);
    context.showSaveFilePicker = undefined;
    fail = false;
    assert.equal(await run(), true);
    assert.equal(downloaded, 1);

    // 模拟 createWritable 权限被拒（如受限内嵌浏览器）：不掐断响应流，自动回退普通 Blob 下载
    let pickerCalls = 0;
    context.showSaveFilePicker = async () => {
        pickerCalls++;
        return {
            createWritable: async () => { throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }); }
        };
    };
    assert.equal(await run(), true);
    assert.equal(pickerCalls, 1);
    assert.equal(downloaded, 2);

    // 模拟 Electron 桌面端：直接跳过 showSaveFilePicker 走原生下载，不弹出多余系统框
    context.navigator = { userAgent: 'Mozilla/5.0 Electron/43.8.7 Chrome/134.0.0.0' };
    assert.equal(await run(), true);
    assert.equal(pickerCalls, 1);
    assert.equal(downloaded, 3);
});
