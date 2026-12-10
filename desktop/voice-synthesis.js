'use strict';

const { readFileSync } = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const failures = {
    unsupported: '当前系统不支持客户端原生朗读。',
    'voice-not-installed': 'Windows 尚未安装对应语言的朗读声音，请在系统语音设置中安装后重试。',
    'voice-unavailable': 'Windows 系统语音暂不可用，请检查语音组件。',
    'audio-output': 'Windows 未能播放朗读，请检查默认输出设备和客户端音量。',
    timeout: 'Windows 朗读超时，请检查语音和音频输出设置后重试。',
    cancelled: '已停止朗读。',
    invalid: '朗读请求的语言或文字长度无效。'
};

function failure(code) {
    return { success: false, code, error: failures[code] };
}

function createDesktopVoiceSynthesis({ spawnProcess = spawn, platform = process.platform,
    readScript = () => readFileSync(path.join(__dirname, 'voice-synthesis.ps1'), 'utf8') } = {}) {
    let active;
    let encodedScript;

    function stop(owner, id) {
        if (!active || (owner != null && active.owner !== owner) || (id != null && active.id !== id)) return false;
        active.finish(failure('cancelled'), true);
        return true;
    }

    async function speak(owner, input) {
        if (platform !== 'win32') return failure('unsupported');
        const { id, language, text } = input || {};
        if (typeof id !== 'string' || !/^[a-z0-9_-]{8,100}$/i.test(id)
            || typeof language !== 'string' || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}$/i.test(language)
            || typeof text !== 'string' || !text.trim() || text.length > 1200) return failure('invalid');

        stop();
        let child;
        try {
            encodedScript ||= Buffer.from(readScript(), 'utf16le').toString('base64');
            const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
            // 正文只通过标准输入交给固定脚本，避免进入命令行、环境变量或日志。
            child = spawnProcess(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodedScript],
                { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
        } catch (_) { return failure('voice-unavailable'); }

        return new Promise(resolve => {
            const request = { owner, id, finish };
            const timer = setTimeout(() => finish(failure('timeout'), true), 120000);
            timer.unref?.();
            active = request;
            function finish(result, kill = false) {
                if (active !== request) return;
                active = null;
                clearTimeout(timer);
                if (kill) child.kill();
                resolve(result);
            }
            child.once('close', code => finish(code === 0 ? { success: true } : failure(
                code === 2 ? 'voice-not-installed' : code === 3 ? 'audio-output' : 'voice-unavailable')));
            child.once('error', () => finish(failure('voice-unavailable')));
            // 进程提前退出时 close 会提供实际错误码，忽略对应的管道关闭异常。
            child.stdin.on('error', () => {});
            child.stdin.end(JSON.stringify({ language, text }), 'utf8');
        });
    }

    return { speak, stop };
}

function installDesktopVoiceSynthesis({ ipcMain, authorize, broker = createDesktopVoiceSynthesis() }) {
    ipcMain.handle('pivot-voice:speak-reply', async (event, input) => {
        authorize(event);
        return broker.speak(event.sender.id, input);
    });
    ipcMain.handle('pivot-voice:stop-reply', (event, id) => {
        authorize(event);
        return typeof id === 'string' && /^[a-z0-9_-]{8,100}$/i.test(id) && broker.stop(event.sender.id, id);
    });
    return broker;
}

module.exports = { createDesktopVoiceSynthesis, installDesktopVoiceSynthesis };
