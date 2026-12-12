'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { referencedAttachmentPaths, rewriteChatAttachmentLinks } = require('../server/services/chat-attachment-links');

test('fork preserves Markdown attachment names with spaces and parentheses', () => {
    const file = 'uploads/1/source/space file (1).png';
    const messages = [{ content: `![a](/${file}) [b](/uploads/1/source/b.png) /uploads/1/source/c.png text` }];
    assert.deepEqual([...referencedAttachmentPaths(messages)], [file, 'uploads/1/source/b.png', 'uploads/1/source/c.png']);
    const copied = rewriteChatAttachmentLinks(messages, [{ user_id: 1, session_id: 'copy', file_path: file }]);
    assert.equal(copied[0].content, '![a](/uploads/1/copy/space%20file%20%281%29.png) [b](/uploads/1/source/b.png) /uploads/1/source/c.png text');
});
