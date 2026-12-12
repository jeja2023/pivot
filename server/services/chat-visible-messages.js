'use strict';

const { sanitizeUserVisibleText } = require('../llm');
const { currentUserText } = require('./chat-request-constraints');

const attachmentUrl = String.raw`(?:https?:\/\/[^\s)<>"']+?)?(?:\/|%2f)(?:uploads|api(?:\/|%2f)attachments)(?:\/|%2f)[^\s)<>"'\]]+`;
const attachmentMarkdown = new RegExp(String.raw`!?\[((?:\\.|[^\]\\\r\n])*)\]\(<?${attachmentUrl}>?(?:\s+["'][^\r\n]*?["'])?\)`, 'gi');
const bareAttachmentUrl = new RegExp(attachmentUrl, 'gi');

function visibleMessageContent(content) {
    return sanitizeUserVisibleText(currentUserText(content || '', { stripAttachmentLinks: false }))
        .replace(attachmentMarkdown, (_, label) => {
            const fileName = label.replace(/^(?:附件|文件)\s*[:：]\s*/u, '').replace(/\\([\\[\]])/g, '$1');
            const baseName = fileName.split(/[\\/]+/).filter(Boolean).at(-1)?.trim() || '附件';
            return '附件：' + baseName.replace(/[\\\x60*_{}[\]<>!]/g, '\\$&');
        })
        .replace(bareAttachmentUrl, '')
        .trim();
}

function visibleConversationMessages(rows) {
    return rows.filter(row => ['user', 'assistant'].includes(row.role) && !Number(row.is_summary))
        .map(row => ({ ...row, content: visibleMessageContent(row.content) }));
}

module.exports = { visibleMessageContent, visibleConversationMessages };
