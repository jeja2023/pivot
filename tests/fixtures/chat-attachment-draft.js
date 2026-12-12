'use strict';

const assert = require('node:assert/strict');

// 模拟已有的云端附件草稿，验证旧草稿仍可跨页恢复，编辑器本身不再提前上传。
async function seedAttachmentDraft(page, headers, sessionId, text, file) {
    const upload = () => page.request.post('/api/upload?sessionId=' + encodeURIComponent(sessionId), {
        headers, multipart: { file }
    });
    let response = await upload();
    // 附件用例共用测试账号，批量运行时遵循上传接口返回的重试时间。
    if (response.status() === 429) {
        const seconds = Number(response.headers()['retry-after']);
        assert.ok(seconds > 0 && seconds <= 60);
        await new Promise(resolve => setTimeout(resolve, seconds * 1000));
        response = await upload();
    }
    assert.equal(response.status(), 200);
    const { attachmentId } = await response.json();
    const saved = await page.request.put('/api/sessions/' + encodeURIComponent(sessionId) + '/draft', {
        headers, data: { revision: 0, text, attachmentIds: [attachmentId] }
    });
    assert.equal(saved.status(), 200);
}

module.exports = { seedAttachmentDraft };
