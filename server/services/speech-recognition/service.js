'use strict';

const { readSpeechSetting } = require('./settings');
const { validateAudio, audioQuality, speechError } = require('./audio');
const { normalizeHotwords, transcribeWithProvider, providerRequestOptions, probeGateway } = require('./provider');
const { speechCapacity } = require('./capacity');
const { embeddedSpeech } = require('./embedded');
const { configuredSpeechProvider, resolveSpeechProvider, configuredFileSpeechProvider } = require('./config');

function createSpeechService({ localService, read = readSpeechSetting, transcribeProvider = transcribeWithProvider, checkEndpoint = providerRequestOptions, probe = probeGateway, capacity = speechCapacity, embedded = embeddedSpeech, fileConfig = configuredFileSpeechProvider } = {}) {
    const circuits = new Map([[false, { failures: 0, until: 0 }], [true, { failures: 0, until: 0 }]]);
    const probeStates = new Map();
    const activeRequests = new Set();
    const config = (forFile = false) => {
        const configured = configuredSpeechProvider(read);
        return forFile ? fileConfig(configured) : configured;
    };

    async function capabilities({ forFile = false } = {}) {
        const circuit = circuits.get(forFile);
        let cfg;
        try { cfg = config(forFile); }
        catch (_) { return { available: false, languages: [], provider: 'unavailable', reason: '语音配置无法读取，请联系管理员检查加密配置。' }; }
        const base = { maxSeconds: 20, audioRetention: 'none', serverPreferred: cfg.kind !== 'local', provider: cfg.kind,
            thirdPartyForwarding: false, recognitionMode: 'utterance', capture: { endSilenceMs: read('PIVOT_VOICE_END_SILENCE_MS') } };
        if (!read('PIVOT_SERVER_VOICE_ENABLED')) return { ...base, available: false, languages: [], reason: '管理员已关闭服务器语音识别。' };
        if (cfg.kind === 'local') return { ...base, ...await localService.capabilities(), supportsHotwords: false };
        if (cfg.kind === 'embedded') {
            if (embedded.status().state !== 'ready') {
                embedded.ensureReady().catch(() => {});
                const state = embedded.status();
                return { ...base, available: false, languages: [], readiness: state.state, ...(state.code ? { reasonCode: state.code } : {}),
                    reason: state.state === 'starting' ? '内置中文语音模型正在加载，请稍后重试。' : state.reason || '内置中文语音未就绪，请检查模型目录与语音运行依赖。' };
            }
            try { cfg = await resolveSpeechProvider(read, embedded); }
            catch (_) { return { ...base, available: false, languages: [], reason: '内置中文语音未就绪，请检查模型目录与语音运行依赖。' }; }
        }
        if (!cfg.endpoint || (cfg.kind !== 'gateway' && !cfg.model)) return { ...base, available: false, languages: [], reason: '统一语音服务尚未配置完整，请联系管理员。' };
        try {
            const options = await checkEndpoint(cfg.endpoint, forFile ? false : cfg.allowExternal);
            options.httpAgent?.destroy(); options.httpsAgent?.destroy();
            let health = null;
            if (cfg.kind === 'gateway') {
                const key = JSON.stringify([cfg.endpoint, cfg.apiKey, forFile ? false : cfg.allowExternal]);
                let probeState = probeStates.get(forFile);
                if (!probeState || probeState.key !== key || probeState.until < Date.now()) {
                    probeState = { key, until: Date.now() + 15000, pending: probe(forFile ? { ...cfg, allowExternal: false } : cfg) };
                    probeStates.set(forFile, probeState);
                }
                try { health = await probeState.pending; }
                catch (error) { if (probeStates.get(forFile) === probeState) probeStates.delete(forFile); throw error; }
            }
            const languages = ['zh-CN', ...(forFile && cfg.kind === 'gateway'
                ? (health?.fileLanguages || []).filter(language => ['auto', 'yue-HK'].includes(language)) : [])];
            return { ...base, thirdPartyForwarding: !options.internal, available: Date.now() >= circuit.until, readiness: health ? 'ready' : 'configured', languages,
                supportsHotwords: true, retryable: Date.now() < circuit.until,
                streaming: health?.streaming === true && Boolean(cfg.streamEndpoint),
                reason: Date.now() < circuit.until ? '语音服务暂时熔断，请稍后重试。' : '' };
        } catch (error) {
            const status = error.response?.status;
            const retryable = status ? status === 429 || status >= 500
                : ['VOICE_PROVIDER_UNAVAILABLE', 'ECONNABORTED', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN'].includes(error.code);
            return { ...base, available: false, languages: [], retryable,
                reason: '语音服务尚未就绪，或连接、凭据和地址策略校验失败，请联系管理员。' };
        }
    }

    async function transcribe(user, input, { signal, fileHotwords = null } = {}) {
        if (!user?.id) throw speechError('语音识别需要登录。', 'VOICE_AUTH_REQUIRED', 401);
        if (!read('PIVOT_SERVER_VOICE_ENABLED')) throw speechError('管理员已关闭服务器语音识别。', 'VOICE_ENGINE_UNAVAILABLE', 503);
        if (signal?.aborted) throw speechError('语音请求已取消。', 'VOICE_ABORTED', 499);
        const forFile = Boolean(fileHotwords);
        const circuit = circuits.get(forFile);
        const { audio, language } = validateAudio(input, { allowAuto: forFile });
        const configurationController = new AbortController(); activeRequests.add(configurationController);
        const configurationSignal = signal ? AbortSignal.any([signal, configurationController.signal]) : configurationController.signal;
        let releaseCapacity;
        try {
            releaseCapacity = capacity.claim(user.id, read('PIVOT_VOICE_MAX_CONCURRENT'));
            const selected = config(forFile);
            if (forFile) {
                const supported = await capabilities({ forFile: true });
                if (!supported.available) throw speechError(supported.reason,
                    supported.readiness === 'starting' || supported.retryable ? 'VOICE_BUSY' : 'VOICE_ENGINE_UNAVAILABLE', 503);
                if (!supported.languages.includes(language)) throw speechError('当前语音引擎不支持任务所选语言。', 'VOICE_LANGUAGE_INVALID');
            } else if (selected.kind !== 'local' && language.toLowerCase() !== 'zh-cn') {
                throw speechError('当前统一语音服务仅启用中文识别，请使用中文语言设置。', 'VOICE_LANGUAGE_INVALID');
            }
            const quality = audioQuality(audio);
            if (quality.silent) return { text: '', noSpeech: true, provider: selected.kind, audioRetention: 'none', confidence: null, requiresReview: false };
            if (Date.now() < circuit.until) throw speechError('语音服务暂时熔断，请稍后重试。', 'VOICE_PROVIDER_UNAVAILABLE', 503);
            const cfg = selected.kind === 'embedded' ? await resolveSpeechProvider(read, embedded, { signal: configurationSignal }) : selected;
            if (configurationSignal.aborted) throw speechError('语音配置已更新或请求已取消，请重新开始录音。', 'VOICE_ABORTED', 499);
            if (forFile) cfg.allowExternal = false;
            cfg.hotwords = normalizeHotwords([...(fileHotwords || []), read('PIVOT_VOICE_HOTWORDS')].join('\n'));
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
            const requestSignal = AbortSignal.any([configurationSignal, controller.signal]);
            try {
                if (cfg.kind !== 'local' && (!cfg.endpoint || cfg.kind !== 'gateway' && !cfg.model)) throw speechError('语音服务配置不完整，请联系管理员。', 'VOICE_PROVIDER_CONFIG', 503);
                const result = cfg.kind === 'local' ? await localService.transcribe(user, input, { signal: requestSignal, timeoutMs: cfg.timeoutMs })
                    : await transcribeProvider({ audio, language, config: cfg, signal: requestSignal });
                if (requestSignal.aborted) throw speechError('语音识别已取消或超时，请重新录制。', 'VOICE_ABORTED', 499);
                circuit.failures = 0;
                const warnings = [...new Set([...(result.warnings || []), ...quality.warnings])];
                return { ...result, language, provider: cfg.kind === 'local' ? result.provider : selected.kind, audioRetention: 'none',
                    requiresReview: result.requiresReview === true || warnings.includes('clipping'), warnings, durationMs: quality.durationMs };
            } catch (error) {
                if (controller.signal.aborted && !signal?.aborted) throw speechError('语音服务识别超时，请稍后重试。', 'VOICE_TIMEOUT', 504);
                if (!signal?.aborted && ['VOICE_PROVIDER_UNAVAILABLE', 'VOICE_ENGINE_FAILED', 'VOICE_RESULT_INVALID'].includes(error.code) && ++circuit.failures >= 3) {
                    circuit.until = Date.now() + 15000;
                    circuit.failures = 0;
                }
                throw error;
            } finally { clearTimeout(timer); }
        } finally { activeRequests.delete(configurationController); audio.fill(0); releaseCapacity?.(); }
    }
    return { capabilities, transcribe, reset() {
        for (const controller of activeRequests) controller.abort();
        for (const circuit of circuits.values()) { circuit.failures = 0; circuit.until = 0; }
        probeStates.clear();
    } };
}

module.exports = { createSpeechService };
