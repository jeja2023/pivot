'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createPwaAssets } = require('../server/services/pwa-assets');
const { loadChatHtmlTemplate } = require('../server/chat-template');

test('版本摘要异步合并并发冷启动，读取失败可重试，文件更新后新进程得到新版本', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-vendor-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const vendor = path.join(root, 'common/vendor');
    const assets = createPwaAssets(root, true);
    await assert.rejects(assets.revision(), { code: 'ENOENT' });
    await fs.mkdir(path.join(vendor, 'lib'), { recursive: true });
    await fs.writeFile(path.join(root, 'sw.js'), 'revision=__PIVOT_VENDOR_REVISION__');
    await fs.writeFile(path.join(vendor, 'lib/b.js'), 'beta');
    await fs.writeFile(path.join(vendor, 'a.js'), 'alpha');
    const expected = 'vendor-' + createHash('sha256').update('a.js').update('alpha')
        .update(path.join('lib', 'b.js')).update('beta').digest('hex').slice(0, 16);
    const pending = assets.revision();
    assert.equal(assets.revision(), pending);
    assert.equal(await assets.serviceWorker(), 'revision=' + expected);
    assert.equal(await pending, expected);
    await fs.writeFile(path.join(vendor, 'a.js'), 'edited');
    assert.equal(await assets.revision(), expected);
    assert.notEqual(await createPwaAssets(root, true).revision(), expected);
});

test('工作台保留语音可用性判断，首次加载不读取导图、录音和朗读实现', () => {
    const html = loadChatHtmlTemplate();
    assert.match(html, /voice-platform\.js/);
    assert.doesNotMatch(html, /(?:share-target-tree|share-collaborators-dialog|mindmap-document|mindmap-editor|realtime-voice|voice-audio|voice-speech-gate|voice-streaming-recognition|server-voice-synthesis|reply-read-aloud|voice-text)\.js/);
});
