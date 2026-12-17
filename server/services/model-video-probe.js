'use strict';
const { auxiliaryTimeoutMs } = require('./model-timeouts');

const { decryptSecret } = require('../security');
const { shouldUseResponsesApi } = require('./model-adapter');
const { buildVideoProbePart, videoError } = require('./chat-video-media');
const { callModelTextWithBudget } = require('./model-text-call');

async function verifyModelVideoInput(model, user) {
    if (model.status !== 'active' || !model.model_name || shouldUseResponsesApi(model.model_name, model)) {
        throw videoError('请先启用并保存使用 Chat Completions 的模型配置。', 'CHAT_VIDEO_MODEL_CONFIG');
    }
    const timeout = auxiliaryTimeoutMs();
    const signal = AbortSignal.timeout(timeout + 15000);
    const video = await buildVideoProbePart(signal);
    const modelCfg = { ...model, api_key: model.api_key ? decryptSecret(model.api_key, 'models.api_key') : '', chat_thinking_enabled: 0 };
    const result = await callModelTextWithBudget({
        modelCfg, user, allowVideo: true, signal, timeout, source: 'chat_video_probe', maxTokens: 256,
        messages: [{ role: 'user', content: [
            { type: 'text', text: '看这段视频。按先后顺序给出两段纯色画面的英文颜色，每段一个英文颜色单词，用半角逗号隔开。只输出颜色顺序。' },
            { ...video, videoInputTokens: 128 }
        ] }]
    });
    return { verified: /^\s*blue\s*[,，]\s*red[.。]?\s*$/i.test(result.content), usage: result.usage };
}

module.exports = { verifyModelVideoInput };
