'use strict';

const { encodeAttachmentUrl } = require('../security');
const { attachmentAccessPath } = require('../repositories/attachments');

// Markdown 目标允许文件名含空格和成对括号，裸链接仍以空白为界。
const uploadLink = /(?<=\]\()\/uploads\/(?:[^\r\n()<>"'\]]|\([^()\r\n]*\))+(?=\))|\/uploads\/[^\s)<>"'\]]+/g;

function attachmentLinkPath(value) {
    try { return decodeURIComponent(value.split(/[?#]/)[0]).slice(1); }
    catch (_) { return ''; }
}

function referencedAttachmentPaths(messages) {
    const paths = new Set();
    for (const message of messages) {
        const visible = require('./chat-request-constraints').currentUserText(message.content, { stripAttachmentLinks: false });
        for (const [link] of visible.matchAll(uploadLink)) paths.add(attachmentLinkPath(link));
    }
    return paths;
}

function rewriteChatAttachmentLinks(messages, attachments, { useTokens = false } = {}) {
    const urls = new Map();
    for (const row of attachments) {
        const path = attachmentAccessPath(row);
        const url = encodeAttachmentUrl(path, useTokens ? row.access_token : null);
        if (!url) continue;
        urls.set(row.original_access_path || path, url);
        urls.set(row.file_path, url);
    }
    if (!urls.size) return messages;
    return messages.map(message => ({ ...message, content: String(message.content || '').replace(uploadLink,
        link => urls.get(attachmentLinkPath(link)) || link) }));
}

module.exports = { referencedAttachmentPaths, rewriteChatAttachmentLinks };
