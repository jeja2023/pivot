/* 普通回复按段朗读，优先使用设备端声音。 */
(function initializeReplyReadAloud() {
    'use strict';

    let active = null;
    let nextNativeRequest = 0;
    const legacy = window.Pivot.legacy;
    const serverVoice = () => window.Pivot.moduleApi('chat.serverVoiceSynthesis');
    const playbackError = voiceMessage => Object.assign(new Error(voiceMessage), { voiceMessage });

    function showState(button, reading) {
        button.classList.toggle('is-speaking', reading);
        button.setAttribute('aria-pressed', String(reading));
        button.title = reading ? '停止朗读这条回复' : '朗读这条回复';
    }

    function stop() {
        if (!active) return;
        const job = active;
        active = null;
        job.controller.abort();
        if (job.backend === 'desktop' && job.nativeId) void window.pivotDesktop?.stopReplySpeech?.(job.nativeId).catch(() => {});
        if (job.backend === 'local') globalThis.speechSynthesis?.cancel();
        if (job.backend === 'server') serverVoice().cancel?.();
        showState(job.button, false);
    }

    function replyText(message, voiceText) {
        const content = message.querySelector('.message-content');
        const raw = content?._rawMessageContent || message._rawMessageContent;
        if (typeof raw === 'string' && /[\p{L}\p{N}]/u.test(raw) && !content?.dataset.chatAgentRunId) {
            const clean = window.Pivot.moduleApi('chat.sessionActions').cleanRawMarkdownForClipboard;
            return voiceText.toSpokenText(clean ? clean(raw) : raw);
        }
        const copy = content?.querySelector('.text-body')?.cloneNode(true);
        copy?.querySelectorAll('.thought-block, pre, button, svg, [data-copy-ignore]').forEach(node => node.remove());
        copy?.querySelectorAll('p, li, br, h1, h2, h3, h4, h5, h6, td, th').forEach(node => node.after('\n'));
        return voiceText.toSpokenText(copy?.textContent);
    }

    function findLocalVoice(synthesis, language, signal) {
        if (!synthesis || typeof globalThis.SpeechSynthesisUtterance !== 'function') return Promise.resolve(null);
        const languagePrefix = language.toLowerCase().split('-')[0];
        const find = () => {
            const voices = synthesis.getVoices().filter(voice => voice.localService === true);
            return voices.find(voice => voice.lang?.toLowerCase() === language.toLowerCase())
                || voices.find(voice => voice.lang?.toLowerCase().split('-')[0] === languagePrefix) || null;
        };
        const voice = find();
        if (voice || synthesis.getVoices().length || signal.aborted) return Promise.resolve(voice);
        return new Promise(resolve => {
            const timer = window.setTimeout(finish, 1500);
            synthesis.addEventListener('voiceschanged', finish);
            signal.addEventListener('abort', finish, { once: true });
            function finish() {
                window.clearTimeout(timer);
                synthesis.removeEventListener('voiceschanged', finish);
                signal.removeEventListener('abort', finish);
                resolve(signal.aborted ? null : find());
            }
        });
    }

    function speakSegment(job, dispatch) {
        const { signal } = job.controller;
        signal.throwIfAborted();
        return new Promise((resolve, reject) => {
            let timer;
            let settled = false;
            const finish = error => {
                if (settled) return;
                settled = true;
                window.clearTimeout(timer);
                signal.removeEventListener('abort', abort);
                if (error) reject(error);
                else { job.started = true; resolve(); }
            };
            const abort = () => finish(signal.reason);
            signal.addEventListener('abort', abort, { once: true });
            const onstart = () => {
                if (settled) return;
                window.clearTimeout(timer);
                job.started = true;
            };
            if (job.backend === 'local') {
                timer = window.setTimeout(() => {
                    if (globalThis.speechSynthesis.speaking) onstart();
                    else finish(playbackError('设备端朗读未能开始，请检查系统语音与音频输出设置。'));
                }, 15000);
            }
            try { dispatch({ onstart, onend: () => finish(), onerror: error => finish(error || playbackError('朗读未能播放，请检查音频输出。')) }); }
            catch (error) { finish(error); }
        });
    }

    async function play(job, text, voiceText) {
        const { signal } = job.controller;
        const language = /\p{Script=Han}/u.test(text) ? 'zh-CN' : (window.Pivot.moduleApi('chat.voicePlatform').language?.() || 'en-US');
        const desktop = window.pivotDesktop;
        let nativeFailure;
        if (desktop?.speakReply && desktop?.stopReplySpeech) {
            job.backend = 'desktop';
            try {
                for (const segment of voiceText.speechSegments(text, 360)) {
                    const id = `reply-speech-${Date.now()}-${++nextNativeRequest}`;
                    job.nativeId = id;
                    await speakSegment(job, callbacks => {
                        void desktop.speakReply({ id, text: segment, language }).then(result => {
                            if (result?.success) callbacks.onend();
                            else callbacks.onerror(Object.assign(playbackError(result?.error || '系统朗读未能播放。'), { code: result?.code }));
                        }).catch(() => callbacks.onerror(Object.assign(playbackError('客户端原生朗读通道不可用，请更新并重启客户端。'), { code: 'voice-unavailable' })));
                    });
                }
                return;
            } catch (error) {
                if (signal.aborted || job.started || !['unsupported', 'voice-not-installed', 'voice-unavailable'].includes(error.code)) throw error;
                if (error.code !== 'unsupported') nativeFailure = error;
            }
        } else if (desktop && /Windows/i.test(navigator.userAgent)) {
            nativeFailure = playbackError('此版本客户端缺少 Windows 原生朗读通道，请更新并重启客户端。');
        }
        const synthesis = globalThis.speechSynthesis;
        const voice = await findLocalVoice(synthesis, language, signal);
        signal.throwIfAborted();
        if (voice) {
            job.backend = 'local';
            try {
                for (const segment of voiceText.speechSegments(text, 160)) {
                    await speakSegment(job, callbacks => {
                        const utterance = new globalThis.SpeechSynthesisUtterance(segment);
                        utterance.voice = voice;
                        utterance.lang = voice.lang;
                        Object.assign(utterance, callbacks);
                        synthesis.resume?.();
                        synthesis.speak(utterance);
                    });
                }
                return;
            } catch (error) {
                if (signal.aborted || job.started) throw error;
                synthesis.cancel();
            }
        }
        const server = serverVoice();
        const capabilities = await server.capabilities?.({ signal });
        if (capabilities?.available !== true || !server.speak) {
            throw nativeFailure || playbackError('没有可用的朗读声音。请启用设备上的对应语言语音，或联系管理员配置内网朗读服务。');
        }
        job.backend = 'server';
        for (const segment of voiceText.speechSegments(text, 1800)) {
            await speakSegment(job, callbacks => { void server.speak(segment, callbacks).catch(callbacks.onerror); });
        }
    }

    async function toggle(message, button) {
        if (active?.message === message) { stop(); return; }
        const realtime = document.getElementById('chat-realtime-voice');
        if (['aria-busy', 'aria-pressed'].some(attribute => realtime?.getAttribute(attribute) === 'true')) {
            legacy.showToast?.('请先结束实时语音，再朗读这条回复。', 'info');
            return;
        }
        const voiceText = window.Pivot.moduleApi('chat.voiceText');
        const text = voiceText.toSpokenText && replyText(message, voiceText);
        if (!text || !/[\p{L}\p{N}]/u.test(text)) { legacy.showToast?.('这条回复没有可朗读的正文。', 'warning'); return; }

        stop();
        const job = { message, button, controller: new AbortController(), backend: '', started: false };
        active = job;
        showState(button, true);
        try { await play(job, text, voiceText); }
        catch (error) {
            if (active === job && !job.controller.signal.aborted) {
                const message = error?.name === 'NotAllowedError' ? '浏览器阻止了音频播放，请允许此页面播放声音后重试。'
                    : error?.voiceMessage || '朗读未能播放，请检查语音和音频输出设置。';
                legacy.showToast?.(message, 'warning');
            }
        } finally { if (active === job) stop(); }
    }

    document.addEventListener('pivot:chat-session-changing', stop);
    document.addEventListener('pivot:chat-session-updated', () => { if (active && !active.button.isConnected) stop(); });
    window.addEventListener('pagehide', stop);
    new window.MutationObserver(() => {
        if (document.body.dataset.activeWorkspace !== 'chat') stop();
    }).observe(document.body, { attributeFilter: ['data-active-workspace'] });
    window.Pivot.exposeModule('chat.replyReadAloud', { toggle, stop });
})();
