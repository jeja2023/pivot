'use strict';

const { getReplyTarget } = require('../repositories/chat-reply-versions');
const { listMessagePage } = require('../repositories/sessions');

// 按围栏边界核对完整代码块，跳过其他代码块里的示例。文稿不能从客户端另行指定内容。
function hasBlock(content, language, raw) {
    const lines = String(content).replace(/\r\n?/g, '\n').split('\n');
    let fence = '', start = -1;
    for (let i = 0; i < lines.length; i++) {
        const marker = lines[i].match(/^[ \t]*(`{3,}|~{3,})(.*)$/u);
        if (!marker) continue;
        if (!fence) {
            fence = marker[1];
            start = marker[2].trim().toLowerCase() === language ? i + 1 : -1;
        } else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
            if (start >= 0 && lines.slice(start, i).join('\n').trim() === raw) return true;
            fence = '';
        }
    }
    return false;
}

async function readChatDocumentSource(user, { sessionId, messageId, source }, language, unavailable) {
    const target = { sessionId, userId: user.id, messageId };
    const reply = await getReplyTarget(target);
    if (!reply) throw unavailable();
    const { messages } = await listMessagePage(sessionId, user.id, { beforeId: messageId + 1, limit: 1 });
    const message = messages[0];
    const raw = source.replace(/\r\n?/g, '\n').trim();
    if (Number(message?.id) !== messageId || message.reply_revision !== reply.reply_revision || message.knowledge_access?.current === false
        || !hasBlock(message.content, language, raw)) throw unavailable();
    return { raw, target, reply, message };
}

module.exports = { readChatDocumentSource };
