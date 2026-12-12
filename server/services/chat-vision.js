const { getOwnedAttachmentByFilePath, attachmentFileTarget } = require('../repositories/attachments');
const { imageFileToDataUrl, getMaxImagesPerMessage } = require('../image-safety');
const { resolveUploadUrlPath, toProjectRelativePath } = require('../security');

async function getImageDataUrl(uploadUrl, userId, sessionId) {
    const target = resolveUploadUrlPath(uploadUrl);
    const filePath = target ? toProjectRelativePath(target) : '';
    if (!filePath) return null;
    const attachment = await getOwnedAttachmentByFilePath(filePath, userId, sessionId);
    const physical = attachmentFileTarget(attachment);
    if (!physical || (attachment.expires_at && Date.parse(attachment.expires_at) <= Date.now())) return null;
    return imageFileToDataUrl(physical);
}

async function buildVisionHistory(history, origin, userId, sessionId, { requireComplete = false } = {}) {
    if (!origin) return history;
    const maxImagesPerMessage = getMaxImagesPerMessage();
    const uploadUrlPattern = String.raw`\/uploads\/(?:[^()]|\([^)]*\))+`;
    const imageMarkdown = new RegExp(String.raw`!\[([^\]]*)\]\((${uploadUrlPattern})\)`, 'g');
    const nextHistory = [];
    for (const message of history) {
        if (message.role !== 'user' || typeof message.content !== 'string' || !message.content.includes('/uploads/')) {
            nextHistory.push(message);
            continue;
        }

        const imageParts = [];
        let text = '';
        let lastIndex = 0;
        let match;
        while ((match = imageMarkdown.exec(message.content)) !== null) {
            const [, alt, url] = match;
            text += message.content.slice(lastIndex, match.index);
            lastIndex = imageMarkdown.lastIndex;
            if (imageParts.length >= maxImagesPerMessage) {
                if (requireComplete) throw Object.assign(new Error('待核验图片超过单次图像上限，请分批处理。'), { code: 'VERIFICATION_CONTEXT_LIMIT' });
                text += alt ? `[图片已跳过: ${alt}]` : '[图片已跳过]';
                continue;
            }
            const imageUrl = await getImageDataUrl(url, userId, sessionId);
            if (!imageUrl) {
                if (requireComplete) throw Object.assign(new Error('待核验图片已失效或无法读取，请重新提供资料。'), { code: 'VERIFICATION_EVIDENCE_INCOMPLETE' });
                text += alt ? `[图片不可用: ${alt}]` : '[图片不可用]';
                continue;
            }
            imageParts.push({
                type: 'image_url',
                image_url: { url: imageUrl }
            });
            text += alt ? `[图片: ${alt}]` : '[图片]';
        }
        text += message.content.slice(lastIndex);
        text = text.trim();

        if (imageParts.length === 0) {
            nextHistory.push(message);
            continue;
        }
        nextHistory.push({
            ...message,
            content: [
                { type: 'text', text: text || '请分析这张图片。' },
                ...imageParts
            ]
        });
    }
    return nextHistory;
}

function limitVisionImages(history) {
    const maxImagesPerMessage = getMaxImagesPerMessage();
    // 倒序统计配额，优先保留最新消息上传的图片，避免历史旧图把本轮新图挤出上下文。
    const keepMask = history.map(message => (Array.isArray(message.content) ? new Array(message.content.length).fill(true) : null));
    let remaining = maxImagesPerMessage;
    for (let i = history.length - 1; i >= 0; i -= 1) {
        const parts = history[i]?.content;
        if (!Array.isArray(parts)) continue;
        for (let j = parts.length - 1; j >= 0; j -= 1) {
            if (parts[j]?.type !== 'image_url') continue;
            if (remaining > 0) {
                remaining -= 1;
            } else {
                keepMask[i][j] = false;
            }
        }
    }
    return history.map((message, i) => {
        if (!Array.isArray(message.content)) return message;
        const content = message.content.map((part, j) => {
            if (part?.type === 'image_url' && !keepMask[i][j]) {
                return { type: 'text', text: `[图片已跳过：当前单次最多解析 ${maxImagesPerMessage} 张图片]` };
            }
            return part;
        });
        return { ...message, content };
    });
}

function buildVisionUnsupportedMessage(modelCfg) {
    const name = modelCfg?.name || modelCfg?.model_name || '当前模型';
    return `${name} 未配置视觉输入能力，不能处理图片或扫描件内容。请切换到已开启视觉输入的模型，或联系管理员在模型配置中启用该能力。`;
}

async function handleUnsupportedChatVision({ state, modelCfg, application, user, userMessageId, turn, persist, writeSse, log, audit }) {
    const { modelSupportsVision, contentContainsVisionInput } = require('./models');
    if (['ocr', 'pdf-tools'].includes(application) || !contentContainsVisionInput(state.modelContent) || modelSupportsVision(modelCfg)) return false;
    const assistantContent = buildVisionUnsupportedMessage(modelCfg);
    if (state.replyTarget || state.editMessageId) {
        const code = 'CHAT_VISION_UNSUPPORTED';
        await require('./chat-turn-ledger').releaseChatTurn(turn, log, { status: 'error', code });
        writeSse(JSON.stringify({ error: assistantContent, code }));
        return true;
    }
    const { sessionId, userId, visibleContent } = state;
    const assistantTokens = require('../llm').estimateTokens(assistantContent);
    const saved = await persist({ sessionId, userId, userMessageId, user, modelCfg, visibleContent, assistantContent, assistantTokens });
    await audit('模型多模态能力拦截', `模型: ${modelCfg.name}, 会话: ${sessionId}`);
    writeSse(JSON.stringify({ unsupportedCapability: 'vision_input', content: assistantContent,
        messageId: saved.assistantMessageId || saved.assistantMessageResult?.lastInsertRowid }));
    writeSse('[DONE]');
    return true;
}

module.exports = {
    buildVisionHistory,
    handleUnsupportedChatVision,
    limitVisionImages
};
