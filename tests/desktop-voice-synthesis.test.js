'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createDesktopVoiceSynthesis, installDesktopVoiceSynthesis } = require('../desktop/voice-synthesis');

test('桌面朗读只接受受信页面的有界纯文本，停止必须匹配请求与页面', async () => {
    const spawned = [];
    const broker = createDesktopVoiceSynthesis({ platform: 'win32', readScript: () => '固定朗读脚本',
        spawnProcess(executable, args, options) {
            const child = new EventEmitter();
            child.stdin = Object.assign(new EventEmitter(), { end(data) { child.data = data; } });
            child.kill = () => { child.killed = true; };
            spawned.push({ executable, args, options, child });
            return child;
        } });
    const handlers = new Map();
    installDesktopVoiceSynthesis({ broker, ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
        authorize(event) { if (!event.trusted) throw new Error('非主页面'); } });
    const speak = handlers.get('pivot-voice:speak-reply');
    const stop = handlers.get('pivot-voice:stop-reply');
    const sender = { trusted: true, sender: { id: 3 } };
    const input = { id: 'reply-native-1', language: 'zh-CN', text: '只朗读这段正文。' };
    await assert.rejects(speak({ trusted: false, sender: { id: 3 } }, input), /非主页面/);
    assert.equal((await speak(sender, { ...input, text: '长'.repeat(1201) })).code, 'invalid');
    assert.equal(spawned.length, 0);

    const pending = speak(sender, input);
    const { executable, args, options, child } = spawned[0];
    assert.match(executable, /WindowsPowerShell.*powershell\.exe$/i);
    assert.ok(args.includes('-EncodedCommand'));
    assert.equal(args.some(arg => arg.includes(input.text)), false);
    assert.equal(options.windowsHide, true);
    assert.equal(options.shell, undefined);
    assert.deepEqual(JSON.parse(child.data), { language: input.language, text: input.text });
    assert.equal(stop({ ...sender, sender: { id: 4 } }, input.id), false);
    assert.equal(stop(sender, ''), false);
    assert.equal(stop(sender, 'reply-native-other'), false);
    assert.equal(stop(sender, input.id), true);
    assert.equal(child.killed, true);
    assert.equal((await pending).code, 'cancelled');
    child.emit('close', 0);

    const next = speak(sender, { ...input, id: 'reply-native-2' });
    spawned[1].child.emit('close', 0);
    assert.equal((await next).success, true);
    const unavailable = speak(sender, { ...input, id: 'reply-native-3' });
    spawned[2].child.emit('close', 2);
    assert.equal((await unavailable).code, 'voice-not-installed');
});

test('Windows 原生朗读可合成中文 WAV，缺少对应声音时返回明确状态', { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
    const worker = readFileSync(path.resolve(__dirname, '../desktop/voice-synthesis.ps1'), 'utf8');
    // 仅替换输出设备，仍走实际系统语音引擎和相同的输入与语言选择。
    const memoryWorker = worker.replace('$engine.SetOutputToDefaultAudioDevice()',
        '$testWave = New-Object System.IO.MemoryStream; $engine.SetOutputToWaveStream($testWave)')
        .replace('$engine.Speak([string]$request.text)', '$engine.Speak([string]$request.text)\n        if ($testWave.Length -le 44) { throw "没有有效 WAV 音频" }');
    assert.notEqual(memoryWorker, worker);
    const broker = createDesktopVoiceSynthesis({ readScript: () => memoryWorker });
    const unknownVoice = await broker.speak(1, { id: 'reply-unknown-voice', text: '测试文字', language: 'zhx-AQ' });
    assert.equal(unknownVoice.code, 'voice-not-installed');
    const chinese = await broker.speak(1, { id: 'reply-system-voice', text: '你好，这是系统语音朗读。', language: 'zh-CN' });
    if (chinese.code === 'voice-not-installed') { t.skip('Windows 未安装中文系统声音'); return; }
    assert.equal(chinese.success, true, chinese.error);
});
