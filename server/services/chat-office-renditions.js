'use strict';

const { transaction } = require('../db/client');
const { findReplyDocumentForUpdate } = require('../repositories/chat-reply-versions');
const { readChatDocumentSource } = require('./chat-document-source');
const { parse: parseOfficeDocument, formats } = require('../../client/common/chat-office');
const { createStandaloneArtifact } = require('./agent-artifacts');
const { createRendition } = require('./agent-artifact-renditions');
const { validateDocumentIr } = require('./document-ir');

function invalid(message, status = 400) {
    return Object.assign(new Error(message), { status, statusCode: status, expose: true, code: 'CHAT_OFFICE_INVALID' });
}

async function createChatOfficeRendition(user, body) {
    const { sessionId, messageId, source, language } = body;
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 160 || !Number.isSafeInteger(messageId) || messageId < 1
        || typeof source !== 'string' || !source.trim() || source.length > 160000 || typeof language !== 'string' || !Object.hasOwn(formats, language)
        || Object.keys(body).some(key => !['sessionId', 'messageId', 'source', 'language'].includes(key))) {
        throw invalid('文稿参数无效，请重新打开原回复。');
    }
    const format = formats[language];
    const { raw, reply, message } = await readChatDocumentSource(user, body, language, () => invalid('原回复已更改或不可访问，请重新打开会话。', 404));
    if (message.knowledge_evidence) throw invalid('回复包含受控知识库资料，请通过原任务导出有权使用的内容。', 403);
    let data;
    try { data = parseOfficeDocument(raw, format); } catch (error) { throw invalid(error.message); }
    // IR 校验会为段落补上 runs，保留转换前的原始文稿结构供复用。
    const content = JSON.stringify(data);
    const blocks = data.blocks || data.sheets.map(({ name, rows }) => ({
        type: 'table', sheet_name: name, header: rows[0], rows: rows.slice(1)
    }));
    const isExcel = format === 'xlsx';
    const { ir, errors } = validateDocumentIr({
        doc_type: isExcel ? 'table' : 'official_document',
        meta: isExcel ? { title: data.title } : { title: data.title, layout: 'plain', security_level: 'public' },
        blocks
    });
    if (!ir) throw invalid(errors?.length ? '无法排版当前文稿：' + errors.join('；') : '无法排版当前文稿，请检查段落和表格后重新生成。');
    const note = '对话文稿 · 消息 ' + messageId + ' · 版本 ' + reply.reply_revision + ' · ' + format.toUpperCase();
    // 短事务串行核对重答版本和重复点击，渲染与文件存储不占用会话锁。
    const artifact = await transaction(async trx => {
        const existing = await findReplyDocumentForUpdate(trx, { target: reply, sessionId, userId: user.id, note, title: data.title, content });
        return existing || createStandaloneArtifact(user, { type: 'document', title: data.title, content, note }, { executor: trx });
    });
    const { rendition, reused } = await createRendition({ user, artifactId: artifact.id, ir, format,
        toolCallId: 'user:' + user.id + ':chat-office:' + messageId + ':' + artifact.id });
    return { rendition: { id: rendition.id, format }, reused };
}

module.exports = { createChatOfficeRendition };
